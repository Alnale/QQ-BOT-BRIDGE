#include "platform.h"
#include "fsx.h"
#include "net.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
  const char *name, *method, *path;
  bool local;
} Operation;
// The last four low-level send operations are for local operators. Chat tools
// send through qq_send so owner restrictions, quotas and history still apply.
static const Operation operations[] = {
    {"event-list", "LOCAL", "qqEvents"},
    {"subscription-status", "LOCAL", "qqSubscriptions"},
    {"user-info", "GET", "/v2/users/{id}/info"},
    {"group-mute-set", "POST", "/v2/groups/{id}/restrict_chat_setting"},
    {"bot-info", "GET", "/users/@me"},
    {"share-link", "POST", "/v2/generate_url_link"},
    {"group-info", "GET", "/v2/groups/{id}/info"},
    {"group-bot-state", "GET", "/v2/groups/{id}/bot_state"},
    {"menu-get", "GET", "/v2/menu"},
    {"menu-set", "PUT", "/v2/menu"},
    {"panel-list", "GET", "/v2/panels"},
    {"panel-create", "POST", "/v2/panels"},
    {"panel-get", "GET", "/v2/panels/{id}"},
    {"panel-update", "PUT", "/v2/panels/{id}"},
    {"panel-delete", "DELETE", "/v2/panels/{id}"},
    {"panel-target", "PUT", "/v2/panels/{id}/target"},
    {"strategy-list", "GET", "/v2/groups/join_approval_strategy"},
    {"strategy-create", "POST", "/v2/groups/join_approval_strategy"},
    {"strategy-update", "PATCH", "/v2/groups/join_approval_strategy/{id}"},
    {"strategy-delete", "DELETE", "/v2/groups/join_approval_strategy/{id}"},
    {"strategy-execute", "POST", "/v2/groups/join_approval_strategy/{id}/execute"},
    {"strategy-whitelist", "POST", "/v2/groups/join_approval_strategy/{id}/whitelist_users"},
    {"image-list", "GET", "/v2/media-images"},
    {"image-delete", "DELETE", "/v2/media-images/{id}/delete"},
    {"gateway-info", "GET", "/gateway/bot"},
    {"c2c-send", "POST", "/v2/users/{id}/messages", true},
    {"group-send", "POST", "/v2/groups/{id}/messages", true},
    {"c2c-stream", "POST", "/v2/users/{id}/stream_messages", true},
    {"interaction-ack", "PUT", "/interactions/{id}", true},
};

static Jv *invalid(QErr *err, const char *message) {
  err->message = tdup(message);
  return NULL;
}

Jv *platform_call(const char *operation, const Jv *args, bool local, QErr *err) {
  const Operation *op = NULL;
  for (size_t i = 0; i < sizeof operations / sizeof *operations; i++)
    if (str_eq(operation, operations[i].name) && (local || !operations[i].local))
      op = &operations[i];
  if (!op)
    return invalid(err, "Unknown or unavailable platform operation.");
  if (!jv_is(args, JV_OBJ))
    return invalid(err, "Expected a JSON object.");
  if (str_eq(op->method, "LOCAL")) {
    Jv *state = state_read(), *entry = jv_get(state, op->path);
    const char *target = jv_gets(args, "id", "");
    bool events = str_eq(operation, "event-list");
    if (!events && *target)
      entry = jv_get(entry, target);
    Jv *out = entry ? jv_clone(entry) : events ? jv_arr() : jv_obj();
    jv_free(state);
    return out;
  }
  const char *path = op->path;
  if (strstr(path, "{id}")) {
    const char *id = jv_gets(args, "id", "");
    if (!*id || str_eq(id, ".") || str_eq(id, "..") || strpbrk(id, "/\\?#%"))
      return invalid(err, "Expected one non-empty resource ID.");
    path = treplace(path, "{id}", tkeep(url_encode(id)));
  }
  const Jv *q = jv_get(args, "query"), *body = jv_get(args, "body");
  if ((q && !jv_is(q, JV_OBJ)) || (body && !jv_is(body, JV_OBJ)))
    return invalid(err, "query and body must be objects.");
  if (str_eq(op->method, "GET") && body)
    return invalid(err, "GET takes query parameters, not a request body.");
  if (str_eq(operation, "panel-list") || str_eq(operation, "panel-create")) {
    const char *scope = jv_gets(str_eq(operation, "panel-list") ? q : body, "scope", "");
    if (!str_eq(scope, "c2c") && !str_eq(scope, "group"))
      return invalid(err, "scope must be c2c or group.");
  }
  for (size_t i = 0; i < jv_len(q); i++) {
    Jv *v = q->items[i];
    if (!jv_is(v, JV_STR) && !jv_is(v, JV_NUM) && !jv_is(v, JV_BOOL))
      return invalid(err, "Query values must be scalar.");
    const char *value = jv_is(v, JV_STR) ? v->s : tkeep(jv_stringify(v, 0));
    path = tfmt("%s%c%s=%s", path, i ? '&' : '?', tkeep(url_encode(q->keys[i])), tkeep(url_encode(value)));
  }
  Jv *empty = !body && !str_eq(op->method, "GET") && !str_eq(op->method, "DELETE") ? jv_obj() : NULL;
  Jv *result = qq_api(path, op->method, body ? body : empty, config_load(), err);
  jv_free(empty);
  return result;
}

int platform_cli(int argc, char **argv) {
  if (!argc || str_eq(argv[0], "--help")) {
    puts("QQBot.exe platform <operation> [request.json|-]\nRequest: {\"id\":\"...\", \"query\":{...}, \"body\":{...}}");
    for (size_t i = 0; i < sizeof operations / sizeof *operations; i++)
      printf("  %-20s %-6s %s\n", operations[i].name, operations[i].method, operations[i].path);
    return 0;
  }
  if (argc > 2)
    return 2;
  Jv *args = NULL;
  if (argc == 1)
    args = jv_obj();
  else if (str_eq(argv[1], "-")) {
    Buf input = {0};
    char part[4096];
    size_t n;
    while ((n = fread(part, 1, sizeof part, stdin)))
      buf_put(&input, part, n);
    args = jv_parsen(input.p ? input.p : "", input.len);
    buf_free(&input);
  } else
    args = json_read_file(argv[1]);
  QErr error = {0};
  Jv *result = platform_call(argv[0], args, true, &error);
  jv_free(args);
  if (!result) {
    fprintf(stderr, "%s\n", error.message);
    return 1;
  }
  puts(tkeep(jv_stringify(result, 2)));
  jv_free(result);
  return 0;
}
