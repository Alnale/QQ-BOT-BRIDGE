#include "webhook.h"
#include "backend.h"
#include "core.h"
#include "../third_party/monocypher/monocypher-ed25519.h"
#include <stdlib.h>
#include <string.h>

static bool decimal_time(const char *s) { return s && strlen(s) == 10 && strspn(s, "0123456789") == 10; }

static int nibble(char c) {
  if (c >= '0' && c <= '9')
    return c - '0';
  if (c >= 'a' && c <= 'f')
    return c - 'a' + 10;
  if (c >= 'A' && c <= 'F')
    return c - 'A' + 10;
  return -1;
}

static bool authentic(HttpIn *req, const uint8_t pub[32]) {
  const char *ts = http_header(req, "x-signature-timestamp");
  const char *hex = http_header(req, "x-signature-ed25519");
  if (!decimal_time(ts) || llabs(now_ms() / 1000 - _strtoi64(ts, NULL, 10)) > 300 || !hex || strlen(hex) != 128)
    return false;
  uint8_t sig[64];
  for (size_t i = 0; i < sizeof sig; i++) {
    int hi = nibble(hex[2 * i]), lo = nibble(hex[2 * i + 1]);
    if (hi < 0 || lo < 0)
      return false;
    sig[i] = (uint8_t)((hi << 4) | lo);
  }
  Buf msg = {0};
  buf_puts(&msg, ts);
  buf_put(&msg, req->body, req->bodyLen);
  bool ok = crypto_ed25519_check(sig, pub, (uint8_t *)msg.p, msg.len) == 0;
  buf_free(&msg);
  return ok;
}

void webhook_http(HttpIn *req, void *ctx) {
  if (!str_eq(req->path, "/qq/webhook")) {
    http_respond_text(req, 404, "not found");
    return;
  }
  if (!str_eq(req->method, "POST")) {
    http_respond_text(req, 405, "POST required");
    return;
  }
  if (!gateway_webhook_enabled()) {
    http_respond_text(req, 503, "webhook inactive");
    return;
  }
  const Config *cfg = config_load();
  size_t secretLen = strlen(cfg->appSecret);
  if (!secretLen || !*cfg->appId || !str_eq(cfg->appId, http_header(req, "x-bot-appid"))) {
    http_respond_text(req, 403, "wrong app");
    return;
  }
  if (req->bodyLen > 2 * 1024 * 1024) {
    http_respond_text(req, 413, "body too large");
    return;
  }
  // Only QQ's short endpoint-validation challenge may arrive unsigned.
  if (!http_header(req, "x-signature-ed25519") && req->bodyLen > 2048) {
    http_respond_text(req, 401, "signature required");
    return;
  }
  Jv *p = jv_parsen(req->body, req->bodyLen);
  int op = (int)jv_geti(p, "op", -1);
  uint8_t seed[32], sk[64], pk[32];
  for (size_t i = 0; i < sizeof seed; i++)
    seed[i] = (uint8_t)cfg->appSecret[i % secretLen];
  crypto_ed25519_key_pair(sk, pk, seed);
  Jv *response = jv_obj();
  int status = 200;
  if (op == 13) {
    const Jv *d = jv_get(p, "d");
    const char *ts = jv_gets(d, "event_ts", ""), *token = jv_gets(d, "plain_token", "");
    // QQ's initial challenge may be unsigned. A challenge is an opaque token:
    // never sign a JSON event body as a challenge.
    size_t n = strlen(token);
    if (!decimal_time(ts) || !n || n > 256 || strspn(token, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.+/=") != n)
      status = 400;
    else {
      uint8_t sig[64];
      char *msg = tfmt("%s%s", ts, token);
      crypto_ed25519_sign(sig, sk, (uint8_t *)msg, strlen(msg));
      jv_sets(response, "plain_token", token);
      jv_set(response, "signature", jv_str_own(hex_of(sig, sizeof sig)));
    }
  } else if (!authentic(req, pk))
    status = 401;
  else if (op == 0 && *jv_gets(p, "t", "") && jv_is(jv_get(p, "d"), JV_OBJ)) {
    gateway_webhook_dispatch(jv_gets(p, "t", ""), p);
    jv_setn(response, "op", 12);
    jv_setn(response, "d", 0);
  } else
    status = 400;
  crypto_wipe(sk, sizeof sk);
  crypto_wipe(seed, sizeof seed);
  http_respond_json(req, status, response, NULL);
  jv_free(response);
  jv_free(p);
}
