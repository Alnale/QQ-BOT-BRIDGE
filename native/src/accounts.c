// The login screen's accounts: every QQ bot account this computer has signed in with, so the owner
// can sign in with any of them again. data\qq-accounts.dat holds them, encrypted with DPAPI for the
// current Windows user like qq-credentials.dat:
//   {"autoLogin": true, "lastId": "…", "accounts": [{id, appId, appSecret, remember, ownerOpenid,
//    botName, addedAt, usedAt}]}
// An account whose AppSecret is not remembered (remember: false) keeps its AppID and 主人 OpenID only.
// Secrets never leave this file except into the credentials in use.
// The account in use stays where it always was (qq-credentials.dat, or .env), so nothing that reads
// those changes: the list follows it (an account saved in 设置 or imported from a backup joins the
// list the next time it is read), and signing in writes the chosen account there and restarts the
// bot. Without the file, automatic sign-in is on: an existing install starts as it always did.
#include "accounts.h"
#include "core.h"
#include "fsx.h"
#include <wincrypt.h>
#include <stdlib.h>
#include <string.h>

#define STORE "qq-accounts.dat"
enum { LIMIT = 256 * 1024, MAX_ACCOUNTS = 64 };

static void wipe(char *s) {
  if (s) SecureZeroMemory(s, strlen(s));
}

static void wipe_member(Jv *o, const char *key) {
  Jv *v = jv_get(o, key);
  if (jv_is(v, JV_STR)) wipe(v->s);
}

static void free_store(Jv *store) {
  Jv *list = jv_get(store, "accounts");
  for (size_t i = 0; i < jv_len(list); i++) wipe_member(jv_at(list, i), "appSecret");
  jv_free(store);
}

static bool remembered(const Jv *a) {
  return !jv_has(a, "remember") || jv_getb(a, "remember");
}

static bool auto_login(const Jv *store) {
  return !jv_has(store, "autoLogin") || jv_getb(store, "autoLogin");
}

// The store, empty when the file is missing or cannot be read (another Windows user's).
static Jv *load_store(void) {
  char *path = tkeep(data_path(STORE));
  size_t len = 0;
  char *bytes = file_read_limited(path, &len, LIMIT);
  Jv *store = NULL;
  if (bytes) {
    DATA_BLOB encrypted = {(DWORD)len, (BYTE *)bytes}, plain = {0};
    if (CryptUnprotectData(&encrypted, NULL, NULL, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &plain)) {
      store = jv_parsen((const char *)plain.pbData, plain.cbData);
      SecureZeroMemory(plain.pbData, plain.cbData);
      LocalFree(plain.pbData);
    }
    free(bytes);
  }
  if (!jv_is(store, JV_OBJ)) {
    jv_free(store);
    store = jv_obj();
  }
  if (!jv_is(jv_get(store, "accounts"), JV_ARR)) jv_child_arr(store, "accounts");
  Jv *list = jv_get(store, "accounts");
  for (size_t i = jv_len(list); i-- > 0;) { // drop anything malformed
    Jv *a = jv_at(list, i);
    if (!*jv_gets(a, "id", "") || !*jv_gets(a, "appId", "") || (remembered(a) && !*jv_gets(a, "appSecret", ""))) jv_free(jv_remove(list, i));
  }
  return store;
}

static bool save_store(const Jv *store) {
  char *path = tkeep(data_path(STORE));
  char *json = jv_stringify(store, 0);
  DATA_BLOB plain = {(DWORD)strlen(json), (BYTE *)json}, encrypted = {0};
  bool ok = CryptProtectData(&plain, L"QQ Bot accounts", NULL, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &encrypted) &&
            file_write_atomic(path, encrypted.pbData, encrypted.cbData);
  LocalFree(encrypted.pbData);
  wipe(json);
  free(json);
  return ok;
}

static Jv *find(const Jv *store, const char *key, const char *value) {
  Jv *list = jv_get(store, "accounts");
  for (size_t i = 0; i < jv_len(list); i++)
    if (str_eq(jv_gets(jv_at(list, i), key, NULL), value)) return jv_at(list, i);
  return NULL;
}

static bool set_if(Jv *o, const char *key, const char *value) {
  const char *now = jv_gets(o, key, NULL);
  if (str_eq(now, value)) return false;
  if (str_eq(key, "appSecret")) wipe_member(o, key);
  jv_sets(o, key, value);
  return true;
}

enum { KEEP = -1 };

// Adds the account (or brings it up to date). `keep`: whether its AppSecret is remembered (1, 0, or
// KEEP as it was); `used`: it was just put to work.
static Jv *remember(Jv *store, const char *appId, const char *secret, const char *owner, int keep, bool used, bool *changed) {
  Jv *a = find(store, "appId", appId);
  char *now = tkeep(iso_time(now_ms()));
  if (!a) {
    Jv *list = jv_get(store, "accounts");
    if (jv_len(list) >= MAX_ACCOUNTS) return NULL;
    a = jv_push(list, jv_obj());
    jv_set(a, "id", jv_str_own(random_hex(8)));
    jv_sets(a, "appId", appId);
    jv_sets(a, "addedAt", now);
    *changed = true;
  }
  if (keep != KEEP && remembered(a) != (keep == 1)) {
    jv_setb(a, "remember", keep == 1);
    *changed = true;
  }
  *changed |= set_if(a, "appSecret", remembered(a) ? secret : "");
  *changed |= set_if(a, "ownerOpenid", owner);
  if (used) {
    *changed |= set_if(a, "usedAt", now);
    *changed |= set_if(store, "lastId", jv_gets(a, "id", ""));
  }
  return a;
}

// The list follows the credentials in use, whichever way they were saved, and learns the bot's name
// once the gateway has signed in with them.
static void follow_active(Jv *store) {
  const Config *cfg = config_load();
  if (!*cfg->appId || !*cfg->appSecret) return;
  bool changed = false;
  Jv *a = remember(store, cfg->appId, cfg->appSecret, cfg->ownerOpenid, KEEP, false, &changed);
  if (a) {
    Jv *st = state_read(), *gw = jv_get(st, "gateway");
    const char *name = jv_gets(gw, "botName", "");
    // only a sign-in after this account was put to work: until then the name is the last account's
    if (*name && str_eq(jv_gets(gw, "state", ""), "online") && strcmp(jv_gets(gw, "connectedAt", ""), jv_gets(a, "usedAt", "")) >= 0)
      changed |= set_if(a, "botName", name);
    jv_free(st);
  }
  if (changed) save_store(store);
}

static Jv *view(Jv *store) {
  follow_active(store);
  const Config *cfg = config_load();
  Jv *o = jv_obj(), *out = jv_child_arr(o, "accounts"), *list = jv_get(store, "accounts");
  for (size_t i = 0; i < jv_len(list); i++) {
    const Jv *a = jv_at(list, i);
    Jv *v = jv_push(out, jv_obj());
    for (const char *const *k = (const char *const[]){"id", "appId", "ownerOpenid", "botName", "addedAt", "usedAt", NULL}; *k; k++)
      jv_sets(v, *k, jv_gets(a, *k, ""));
    jv_setb(v, "remembered", remembered(a));
    jv_setb(v, "active", *cfg->appSecret && str_eq(jv_gets(a, "appId", NULL), cfg->appId));
  }
  jv_setb(o, "autoLogin", auto_login(store));
  jv_sets(o, "lastId", jv_gets(store, "lastId", ""));
  jv_setb(o, "needsCredentials", !*cfg->appId || !*cfg->appSecret);
  return o;
}

static Jv *error_body(const char *message) {
  Jv *o = jv_obj();
  jv_sets(o, "error", message);
  return o;
}

static bool credential_text(const char *value, size_t limit) {
  if (strlen(value) > limit) return false;
  for (const unsigned char *p = (const unsigned char *)value; *p; p++)
    if (*p < 33 || *p > 126) return false;
  return true;
}

// -1 when the member is missing, else its truthiness
static int flag(const Jv *body, const char *key) {
  return jv_has(body, key) ? jv_getb(body, key) : KEEP;
}

// The bot restarted on the account; on success it is remembered as the one in use (with the sign-in
// preferences that came with it) and the answer is the new list, carrying anything the restart
// reported (connectError).
static int put_to_work(const char *appId, const char *secret, const char *owner, int keep, int autoLogin, Jv **out, AccountActivate activate) {
  Jv *draft = jv_obj();
  jv_sets(draft, "appId", appId);
  jv_sets(draft, "appSecret", secret);
  jv_sets(draft, "ownerOpenid", owner);
  Jv *reply = NULL;
  int status = activate(draft, &reply);
  wipe_member(draft, "appSecret");
  jv_free(draft);
  if (status != 200) {
    *out = reply ? reply : error_body("无法登录这个账号。");
    return status;
  }
  Jv *store = load_store();
  bool changed = false;
  remember(store, appId, secret, owner, keep, true, &changed);
  if (autoLogin != KEEP && auto_login(store) != (autoLogin == 1)) {
    jv_setb(store, "autoLogin", autoLogin == 1);
    changed = true;
  }
  if (changed) save_store(store);
  *out = view(store);
  free_store(store);
  jv_setb(*out, "ok", true);
  const char *connectError = jv_gets(reply, "connectError", NULL);
  if (connectError) jv_sets(*out, "connectError", connectError);
  jv_free(reply);
  return 200;
}

static int login(const Jv *body, Jv **out, AccountActivate activate) {
  const char *appId = ttrim(jv_gets(body, "appId", ""));
  const char *secret = ttrim(jv_gets(body, "appSecret", ""));
  const char *owner = ttrim(jv_gets(body, "ownerOpenid", ""));
  int keep = flag(body, "remember");
  if (keep == KEEP) keep = 1;
  if (!*appId || !credential_text(appId, 256)) return *out = error_body("请输入有效的 AppID。"), 400;
  if (*owner && !credential_text(owner, 256)) return *out = error_body("主人 OpenID 格式不正确。"), 400;
  if (!*secret) { // a remembered account keeps its secret
    Jv *store = load_store();
    secret = tdup(jv_gets(find(store, "appId", appId), "appSecret", ""));
    free_store(store);
  }
  if (!*secret || !credential_text(secret, 512)) return *out = error_body("请输入有效的 AppSecret。"), 400;
  QErr e = {0};
  if (!qq_verify_token(appId, secret, &e)) { // yields: nothing of the store is held across it
    *out = error_body(e.status ? tfmt("QQ 没有通过这个 AppID 和 AppSecret，请检查后重试。（%s）", e.message) : "无法连接 QQ 凭证服务，请检查网络后重试。");
    jv_setb(*out, "rejected", e.status != 0);
    return 400;
  }
  return put_to_work(appId, secret, owner, keep, flag(body, "autoLogin"), out, activate);
}

static int switch_to(const Jv *body, Jv **out, AccountActivate activate) {
  Jv *store = load_store();
  const Jv *a = find(store, "id", jv_gets(body, "id", ""));
  if (!a) {
    free_store(store);
    return *out = error_body("找不到这个账号，可能已被删除。"), 404;
  }
  if (!remembered(a)) {
    free_store(store);
    *out = error_body("这个账号没有记住 AppSecret，请输入后登录。");
    jv_setb(*out, "needSecret", true);
    return 400;
  }
  char *appId = tdup(jv_gets(a, "appId", "")), *secret = tdup(jv_gets(a, "appSecret", "")), *owner = tdup(jv_gets(a, "ownerOpenid", ""));
  free_store(store);
  return put_to_work(appId, secret, owner, KEEP, flag(body, "autoLogin"), out, activate);
}

static int remove_account(const Jv *body, Jv **out) {
  Jv *store = load_store();
  const char *id = jv_gets(body, "id", "");
  Jv *list = jv_get(store, "accounts");
  const Config *cfg = config_load();
  int status = 404;
  for (size_t i = 0; i < jv_len(list); i++) {
    Jv *a = jv_at(list, i);
    if (!str_eq(jv_gets(a, "id", NULL), id)) continue;
    if (*cfg->appSecret && str_eq(jv_gets(a, "appId", NULL), cfg->appId)) {
      status = 400;
      break;
    }
    Jv *gone = jv_remove(list, i);
    wipe_member(gone, "appSecret");
    jv_free(gone);
    status = save_store(store) ? 200 : 500;
    break;
  }
  if (status == 200) {
    *out = view(store);
    jv_setb(*out, "ok", true);
  } else {
    *out = error_body(status == 400 ? "正在使用的账号不能删除，请先登录其他账号。" : status == 404 ? "找不到这个账号，可能已被删除。" : "无法写入账号列表，请检查数据文件夹的写入权限。");
  }
  free_store(store);
  return status;
}

static int prefs(const Jv *body, Jv **out) {
  Jv *store = load_store();
  int autoLogin = flag(body, "autoLogin");
  bool ok = true;
  if (autoLogin != KEEP && auto_login(store) != (autoLogin == 1)) {
    jv_setb(store, "autoLogin", autoLogin == 1);
    ok = save_store(store);
  }
  *out = ok ? view(store) : error_body("无法写入登录设置，请检查数据文件夹的写入权限。");
  free_store(store);
  return ok ? 200 : 500;
}

int accounts_request(const char *method, const char *path, const Jv *body, Jv **out, AccountActivate activate) {
  if (!str_starts(path, "/api/accounts")) return 0;
  bool post = str_eq(method, "POST");
  if (str_eq(path, "/api/accounts")) {
    Jv *store = load_store();
    *out = view(store);
    free_store(store);
    return 200;
  }
  if (post && str_eq(path, "/api/accounts/login")) return login(body, out, activate);
  if (post && str_eq(path, "/api/accounts/switch")) return switch_to(body, out, activate);
  if (post && str_eq(path, "/api/accounts/remove")) return remove_account(body, out);
  if (post && str_eq(path, "/api/accounts/prefs")) return prefs(body, out);
  return 0;
}

bool accounts_boot(void) {
  Jv *store = load_store();
  const Config *cfg = config_load();
  bool has = *cfg->appId && *cfg->appSecret;
  const Jv *a = has ? find(store, "appId", cfg->appId) : NULL;
  bool forget = a && !remembered(a);
  bool autoLogin = auto_login(store);
  free_store(store);
  if (forget) {
    // the secret was for that session only: the desktop-saved credentials go with it (.env is the
    // owner's own file and stays as it is)
    if (cfg->credentialVersion && *cfg->credentialVersion) file_remove(tkeep(data_path("qq-credentials.dat")));
    return false;
  }
  return has && autoLogin;
}

void accounts_sync_owner(const char *appId, const char *ownerOpenid) {
  if (!appId || !*appId) return;
  Jv *store = load_store();
  Jv *a = find(store, "appId", appId);
  if (a && set_if(a, "ownerOpenid", ownerOpenid ? ownerOpenid : "")) save_store(store);
  free_store(store);
}
