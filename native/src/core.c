#include "core.h"
#include "cli_detect.h"
#include "fsx.h"
#include "history.h"
#include "net.h"
#include "rt.h"
#include <bcrypt.h>
#include <wincrypt.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

// ---------------------------------------------------------------------------------------------
// owner and commands
// ---------------------------------------------------------------------------------------------

bool is_owner(const char *openid) {
  if (!openid || !*openid) return false;
  const Config *cfg = config_load();
  return *cfg->ownerOpenid && str_eq(openid, cfg->ownerOpenid);
}

// Whitelists are per scene: ALLOWED_USERS only opens private chats, GROUP_ALLOWED_USERS only
// opens groups. The owner always passes.
bool is_scene_whitelisted(const Config *cfg, const char *type, const char *openid) {
  if (!cfg || !openid || !*openid) return false;
  if (*cfg->ownerOpenid && str_eq(openid, cfg->ownerOpenid)) return true;
  return str_eq(type, "group") ? strlist_has(&cfg->groupAllowedUsers, openid) : strlist_has(&cfg->allowedUsers, openid);
}

// ASCII case-insensitive prefix match of `word` at s; returns the byte length or 0.
static size_t match_word(const char *s, const char *word) {
  size_t n = strlen(word);
  return _strnicmp(s, word, n) == 0 ? n : 0;
}

static bool at_boundary(const char *p) {
  size_t l;
  return !*p || js_space_at(p, &l);
}

bool starts_with_command(const char *text, const char *const *words) {
  const char *t = ttrim(text);
  for (size_t i = 0; words[i]; i++) {
    size_t n = match_word(t, words[i]);
    if (n && at_boundary(t + n)) return true;
  }
  return false;
}

char *command_rest(const char *text, const char *const *words) {
  const char *t = ttrim(text);
  size_t best = 0;
  for (size_t i = 0; words[i]; i++) {
    size_t n = match_word(t, words[i]);
    if (n > best && at_boundary(t + n)) best = n; // the longest command word that fits (/推理等级 before /推理)
  }
  return ttrim(t + best);
}

bool is_stop_command(const char *text) {
  const char *t = ttrim(text);
  return str_eq(t, "/stop") || str_eq(t, "/停止");
}

bool is_recall_command(const char *text) {
  const char *t = ttrim(text);
  return str_eq(t, "/撤回") || str_eq(t, "/recall");
}

static const char *const EFFORT_WORDS[] = {"/effort", "/推理等级", "/推理", "/等级", NULL};
static const char *const MODEL_WORDS[] = {"/model", "/模型", NULL};
static const char *const REMIND_WORDS[] = {"/提醒", NULL};

bool is_effort_command(const char *text) { return starts_with_command(text, EFFORT_WORDS); }
bool is_model_command(const char *text) { return starts_with_command(text, MODEL_WORDS); }

bool is_owner_only_command(const char *text) {
  const char *t = ttrim(text);
  return is_recall_command(t) || starts_with_command(t, REMIND_WORDS); // recall and reminders are sensitive
}

// Features a whitelisted member may use (but a stranger may not): context reset, stop, effort, model.
bool is_feature_command(const char *text) {
  const char *t = ttrim(text);
  return str_eq(t, "/new") || str_eq(t, "/reset") || is_stop_command(t) || is_effort_command(t) || is_model_command(t);
}

// ---------------------------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------------------------

bool strlist_has(const StrList *l, const char *s) {
  for (size_t i = 0; i < l->len; i++)
    if (str_eq(l->items[i], s)) return true;
  return false;
}

static void strlist_add(StrList *l, const char *s) {
  char **items = talloc((l->len + 1) * sizeof *items);
  if (l->len) memcpy(items, l->items, l->len * sizeof *items);
  items[l->len++] = tdup(s);
  l->items = items;
}

static char *env_value(const char *key) {
  wchar_t *wk = u8_to_w(key);
  DWORD n = GetEnvironmentVariableW(wk, NULL, 0);
  char *out = NULL;
  if (n > 1) {
    wchar_t *w = xmalloc(n * sizeof(wchar_t));
    GetEnvironmentVariableW(wk, w, n);
    out = tkeep(w_to_u8(w));
    free(w);
  }
  free(wk);
  return out;
}

// Merged .env files (legacy app\.env, then the project's), like loadConfig — but the files change
// rarely, so the merged object is cached and keyed by their mtime/size.
static Jv *g_envCache;
static char *g_envActive; // heap: the file whose values win
static int64_t g_envMtime[2] = {-1, -1}, g_envSize[2] = {-1, -1};
// config_load runs on the gateway, MCP and console threads; the .env cache is shared state and
// must not be freed/rebuilt while another thread is cloning it.
static INIT_ONCE g_envOnce = INIT_ONCE_STATIC_INIT;
static CRITICAL_SECTION g_envLock;
static BOOL CALLBACK env_lock_init(PINIT_ONCE once, PVOID param, PVOID *ctx) {
  InitializeCriticalSection(&g_envLock);
  return TRUE;
}
static void env_lock(void) {
  InitOnceExecuteOnce(&g_envOnce, env_lock_init, NULL, NULL);
  EnterCriticalSection(&g_envLock);
}
static void env_unlock(void) { LeaveCriticalSection(&g_envLock); }

static Jv *load_env_files(char **activePath) {
  env_lock();
  char *legacy = tkeep(path_join(PROJECT_DIR, "app\\.env"));
  const char *paths[] = {legacy, ENV_PATH};
  int64_t mtime[2], size[2];
  for (int i = 0; i < 2; i++) {
    bool there = file_exists(paths[i]);
    mtime[i] = there ? file_mtime_ms(paths[i]) : -2;
    size[i] = there ? file_size(paths[i]) : 0;
  }
  if (g_envCache && mtime[0] == g_envMtime[0] && mtime[1] == g_envMtime[1] &&
      size[0] == g_envSize[0] && size[1] == g_envSize[1]) {
    *activePath = g_envActive ? tdup(g_envActive) : NULL;
    Jv *cached = jv_clone(g_envCache);
    env_unlock();
    return cached;
  }
  Jv *merged = jv_obj();
  *activePath = NULL;
  for (int i = 0; i < 2; i++) {
    if (mtime[i] == -2) continue;
    Jv *e = env_parse_file(paths[i]);
    for (size_t k = 0; k < e->len; k++) jv_set(merged, e->keys[k], jv_clone(e->items[k]));
    jv_free(e);
    *activePath = tdup(paths[i]);
  }
  jv_free(g_envCache);
  g_envCache = jv_clone(merged);
  free(g_envActive);
  g_envActive = *activePath ? xstrdup(*activePath) : NULL;
  for (int i = 0; i < 2; i++) g_envMtime[i] = mtime[i], g_envSize[i] = size[i];
  env_unlock();
  return merged;
}

static char *get_from(const Jv *merged, const char *key, const char *fallback) {
  char *env = env_value(key);
  if (env && *env) return ttrim(env);
  const char *v = jv_gets(merged, key, NULL);
  if (v) return ttrim(v);
  return tdup(fallback);
}

// A desktop configuration takes precedence as one complete set of credentials.
static Jv *g_credentials;
static bool g_credentialsLoaded, g_credentialsUnreadable;
static int64_t g_credentialsMtime, g_credentialsSize;

static const Jv *load_credentials(void) {
  char *path = tkeep(data_path("qq-credentials.dat"));
  int64_t mtime = file_mtime_ms(path), size = file_size(path);
  if (g_credentialsLoaded && mtime == g_credentialsMtime && size == g_credentialsSize) return g_credentials;

  g_credentialsLoaded = true;
  g_credentialsMtime = mtime;
  g_credentialsSize = size;
  jv_free(g_credentials);
  g_credentials = NULL;
  size_t len = 0;
  char *bytes = size > 8192 ? NULL : file_read(path, &len);
  DWORD error = bytes || size > 8192 ? ERROR_INVALID_DATA : GetLastError();
  g_credentialsUnreadable = error != ERROR_FILE_NOT_FOUND && error != ERROR_PATH_NOT_FOUND;
  if (!bytes) return NULL;

  DATA_BLOB encrypted = {(DWORD)len, (BYTE *)bytes}, plain = {0};
  if (CryptUnprotectData(&encrypted, NULL, NULL, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &plain)) {
    Jv *saved = jv_parsen((const char *)plain.pbData, plain.cbData);
    SecureZeroMemory(plain.pbData, plain.cbData);
    LocalFree(plain.pbData);
    if (*jv_gets(saved, "appId", "") && *jv_gets(saved, "appSecret", "") && *jv_gets(saved, "version", "")) {
      g_credentials = saved;
      g_credentialsUnreadable = false;
    } else {
      jv_free(saved);
    }
  }
  free(bytes);
  return g_credentials;
}

bool config_save_credentials(const char *appId, const char *appSecret, const char *ownerOpenid) {
  char *path = tkeep(data_path("qq-credentials.dat"));
  FileLock *lock = flock_acquire(path);
  if (!lock) return false;

  const Jv *current = load_credentials();
  Jv *saved = jv_obj();
  jv_sets(saved, "appId", appId);
  jv_sets(saved, "appSecret", appSecret);
  jv_sets(saved, "ownerOpenid", ownerOpenid);
  if (str_eq(jv_gets(current, "appId", NULL), appId) && str_eq(jv_gets(current, "appSecret", NULL), appSecret))
    jv_sets(saved, "version", jv_gets(current, "version", ""));
  else
    jv_set(saved, "version", jv_str_own(random_hex(16)));

  char *json = jv_stringify(saved, 0);
  DATA_BLOB plain = {(DWORD)strlen(json), (BYTE *)json}, encrypted = {0};
  bool ok = CryptProtectData(&plain, L"QQ Bot", NULL, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &encrypted) &&
            file_write_atomic(path, encrypted.pbData, encrypted.cbData);
  LocalFree(encrypted.pbData);
  SecureZeroMemory(json, plain.cbData);
  free(json);
  jv_free(saved);
  if (ok) g_credentialsLoaded = false;
  flock_release(lock);
  return ok;
}

char *config_get(const char *key, const char *fallback) {
  char *active;
  Jv *merged = load_env_files(&active);
  char *v = get_from(merged, key, fallback);
  jv_free(merged);
  return v;
}

static bool env_is_set(const char *key) {
  wchar_t *wk = u8_to_w(key);
  DWORD n = GetEnvironmentVariableW(wk, NULL, 0);
  free(wk);
  return n > 0;
}

bool config_save_list(const char *key, const StrList *values, char **error) {
  *error = NULL;
  if (!key || !*key) { *error = "缺少配置项名称"; return false; }
  if (env_is_set(key)) { *error = tfmt("%s 由系统环境变量设置，机器人无法修改；请改环境变量后重启。", key); return false; }
  const Config *cfg = config_load();
  const char *path = cfg->activeEnvPath;
  FileLock *lock = flock_acquire(path);
  if (!lock) { *error = "无法锁定 .env 文件"; return false; }

  char *line = tfmt("%s=%s", key, values && values->len ? tjoin(values->items, values->len, ",") : "");
  size_t n = 0;
  char *text = file_read(path, &n);
  const char *nl = text && strstr(text, "\r\n") ? "\r\n" : "\n";
  Buf out = {0};
  bool replaced = false;
  size_t kl = strlen(key);
  if (text) {
    for (char *p = text; *p;) {
      char *eol = strchr(p, '\n');
      size_t len = eol ? (size_t)(eol - p) + 1 : strlen(p);
      size_t bodyLen = len;
      while (bodyLen && (p[bodyLen - 1] == '\n' || p[bodyLen - 1] == '\r')) bodyLen--;
      char *body = tndup(p, bodyLen);
      bool match = strncmp(body, key, kl) == 0;
      if (match) {
        const char *q = body + kl;
        while (*q == ' ' || *q == '\t') q++;
        match = *q == '=';
      }
      if (match) {
        if (!replaced) {
          buf_puts(&out, line);
          buf_puts(&out, nl);
          replaced = true;
        }
      } else {
        buf_put(&out, p, len);
      }
      p += len;
    }
  }
  if (!replaced) {
    if (out.len && out.p[out.len - 1] != '\n') buf_puts(&out, nl);
    buf_puts(&out, line);
    buf_puts(&out, nl);
  }
  bool ok = file_write_atomic(path, out.p, out.len);
  buf_free(&out);
  free(text);
  flock_release(lock);
  if (!ok) { *error = tfmt("写入 %s 失败", path); return false; }
  return true;
}

// Number(s) || fallback, as the Node config did: "" and garbage give the fallback.
static double js_number_or(const char *s, double fallback) {
  const char *t = ttrim(s);
  if (!*t) return fallback;
  char *end;
  double d = strtod(t, &end);
  if (*end || !isfinite(d) || d == 0) return fallback;
  return d;
}

static bool word_in(const char *v, const char *const *words) {
  char *l = tlower(v);
  for (size_t i = 0; words[i]; i++)
    if (str_eq(l, words[i])) return true;
  return false;
}

static const char *const TRUE_WORDS[] = {"1", "true", "yes", "on", NULL};
static const char *const FALSE_WORDS[] = {"0", "false", "no", "off", NULL};

static StrList split_list(const char *v) {
  StrList l = {0};
  const char *p = v;
  while (p && *p) {
    const char *comma = strchr(p, ',');
    char *item = ttrim(tndup(p, comma ? (size_t)(comma - p) : strlen(p)));
    if (*item) strlist_add(&l, item);
    p = comma ? comma + 1 : NULL;
  }
  return l;
}

static int clampi(double v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : (int)v; }

const Config *config_load(void) {
  char *active;
  Jv *m = load_env_files(&active);
  Config *c = talloc(sizeof *c);
  memset(c, 0, sizeof *c);
#define GET(k, f) get_from(m, k, f)
  const Jv *saved = load_credentials();
  c->credentialsUnreadable = g_credentialsUnreadable;
  if (saved || c->credentialsUnreadable) {
    c->appId = tdup(jv_gets(saved, "appId", ""));
    c->appSecret = tdup(jv_gets(saved, "appSecret", ""));
    c->ownerOpenid = tdup(jv_gets(saved, "ownerOpenid", ""));
    c->credentialVersion = tdup(jv_gets(saved, "version", ""));
  } else {
    c->appId = GET("QQ_APP_ID", "");
    c->appSecret = GET("QQ_APP_SECRET", "");
    c->ownerOpenid = GET("QQ_OWNER_OPENID", "");
  }
  c->sandbox = word_in(GET("QQ_SANDBOX", "false"), TRUE_WORDS);
  char *base = GET("QQ_API_BASE", c->sandbox ? "https://sandbox.api.sgroup.qq.com" : "https://api.bot.qq.com");
  size_t bl = strlen(base);
  while (bl && base[bl - 1] == '/') base[--bl] = 0;
  c->apiBase = base;
  c->useMarkdownMode = tlower(GET("QQ_USE_MARKDOWN", "auto"));
  c->typingNotify = !word_in(GET("QQ_TYPING_NOTIFY", "true"), FALSE_WORDS);
  c->agyModel = GET("AGY_MODEL", "");
  c->agyProfile = GET("AGY_PROFILE", "");
  c->agyMcpClient = normalize_client_name(GET("QQ_AGY_MCP_CLIENT", ""));
  double grl = js_number_or(GET("QQ_GROUP_REPLY_LIMIT", "0"), 0);
  c->groupReplyLimit = grl > 0 ? (grl > 50 ? 50 : (int)grl) : 0;
  c->streamC2c = !word_in(GET("QQ_STREAM_C2C", "true"), FALSE_WORDS);
  c->enableInteraction = word_in(GET("QQ_ENABLE_INTERACTION", "false"), TRUE_WORDS);
  c->enableGroupMemberEvent = word_in(GET("QQ_ENABLE_GROUP_MEMBER_EVENT", "false"), TRUE_WORDS);
  c->groupContext = !word_in(GET("QQ_GROUP_CONTEXT", "true"), FALSE_WORDS);
  c->claudeBin = GET("CLAUDE_BIN", "");
  double cts = js_number_or(GET("CLAUDE_TIMEOUT_SEC", "900"), 900);
  c->claudeTimeoutSec = cts < 30 ? 30 : (int)cts;
  c->agyBin = GET("AGY_BIN", "");
  double ats = js_number_or(GET("AGY_TIMEOUT_SEC", GET("CLAUDE_TIMEOUT_SEC", "900")), 900);
  c->agyTimeoutSec = ats < 30 ? 30 : (int)ats;
  c->dshBin = GET("DSH_BIN", "");
  c->dshProvider = GET("DSH_PROVIDER", "");
  double dts = js_number_or(GET("DSH_TIMEOUT_SEC", GET("CLAUDE_TIMEOUT_SEC", "900")), 900);
  c->dshTimeoutSec = dts < 30 ? 30 : (int)dts;
  double idle = js_number_or(GET("CLI_IDLE_MINUTES", "15"), 15);
  c->cliIdleMinutes = idle < 1 ? 1 : (int)idle;
  double maxr = js_number_or(GET("CLI_MAX_RESIDENT", "4"), 4);
  c->cliMaxResident = maxr < 1 ? 1 : (int)maxr;
  c->mcpPort = clampi(js_number_or(GET("QQ_MCP_PORT", "18790"), 0), 0, 65535);
  c->mcpToken = GET("QQ_MCP_TOKEN", "");

  // The owner (QQ_OWNER_OPENID) always may chat. ALLOWED_USERS adds private-chat guests.
  StrList listed = split_list(GET("ALLOWED_USERS", ""));
  for (size_t i = 0; i < listed.len; i++)
    if (!*c->ownerOpenid || !str_eq(listed.items[i], c->ownerOpenid)) strlist_add(&c->guestUsers, listed.items[i]);
  if (*c->ownerOpenid) strlist_add(&c->allowedUsers, c->ownerOpenid);
  for (size_t i = 0; i < c->guestUsers.len; i++) strlist_add(&c->allowedUsers, c->guestUsers.items[i]);
  // GROUP_ALLOWED_USERS opens group chats only; it grants no private-chat access.
  StrList groupListed = split_list(GET("GROUP_ALLOWED_USERS", ""));
  if (*c->ownerOpenid) strlist_add(&c->groupAllowedUsers, c->ownerOpenid);
  for (size_t i = 0; i < groupListed.len; i++)
    if (!*c->ownerOpenid || !str_eq(groupListed.items[i], c->ownerOpenid)) strlist_add(&c->groupAllowedUsers, groupListed.items[i]);
  if (*c->ownerOpenid) {
    strlist_add(&c->claudeAllowedUsers, c->ownerOpenid);
    strlist_add(&c->adminUsers, c->ownerOpenid);
  }
  // Whitelisted members may also pick Claude: they are trusted chat partners, not strangers.
  for (size_t i = 0; i < c->guestUsers.len; i++) strlist_add(&c->claudeAllowedUsers, c->guestUsers.items[i]);
  for (size_t i = 0; i < c->groupAllowedUsers.len; i++) strlist_add(&c->claudeAllowedUsers, c->groupAllowedUsers.items[i]);
  StrList groups = split_list(GET("ALLOWED_GROUPS", ""));
  bool disabledByList = groups.len > 0;
  for (size_t i = 0; i < groups.len; i++)
    if (!str_eq(tlower(groups.items[i]), "none")) disabledByList = false;
  c->allowGroups = !disabledByList && !word_in(GET("ALLOW_GROUPS", "true"), FALSE_WORDS);
  if (!disabledByList) c->allowedGroups = groups;
  c->activeEnvPath = active ? active : tdup(ENV_PATH);
#undef GET
  jv_free(m);
  return c;
}

// ---------------------------------------------------------------------------------------------
// models
// ---------------------------------------------------------------------------------------------

// Gemini runs on the agy CLI the same way Claude runs on claude: --model <prefix> --effort <tier>.
// DeepSeek runs on DeepSeek Harness (`dsh --profile acp`) with off/low/high/max reasoning efforts.
const Family FAMILIES[] = {
    {"carbon", "gemini-4-carbon", "Gemini 4 Carbon", NULL, NULL, {"low", "medium", "high"}, {"c", "g4c", "gemini-carbon"}, "4 Carbon"},
    {"neon", "gemini-4-neon", "Gemini 4 Neon", NULL, NULL, {"low", "medium", "high", "xhigh"}, {"n", "g4n", "gemini-neon"}, "4 Neon"},
    {"hydrogen", "gemini-4-hydrogen", "Gemini 4 Hydrogen", NULL, NULL, {"low", "medium", "high", "xhigh"}, {"h", "g4h", "gemini-hydrogen"}, "4 Hydrogen"},
    {"claude-opus", "claude-code-opus", "Claude Opus 5.5 (直连)", "claude-opus-5-5", NULL, {"low", "medium", "high", "xhigh", "max"},
     {"claude", "cc", "opus", "opus5.5", "claude-opus-5.5", "5.5-opus", "claude-5.5-opus"}, "5.5 Opus"},
    {"claude-sonnet", "claude-code-sonnet", "Claude Sonnet 5.5 (直连)", "claude-sonnet-5-5", NULL, {"low", "medium", "high", "xhigh", "max"},
     {"sonnet", "sonnet5.5", "claude-sonnet-5.5", "cs", "5.5-sonnet", "claude-5.5-sonnet"}, "5.5 Sonnet"},
    {"claude-haiku", "claude-code-haiku", "Claude Haiku 5.5 (直连)", "claude-haiku-5-5", NULL, {"low", "medium", "high", "xhigh", "max"},
     {"haiku", "haiku5.5", "claude-haiku-5.5", "ch", "5.5-haiku", "claude-5.5-haiku"}, "5.5 Haiku"},
    {"deepseek-flash", "deepseek-flash", "DeepSeek V4.1 Flash (直连)", NULL, "deepseek-flash", {"off", "low", "high", "max"},
     {"deepseek", "ds", "dsh", "flash", "v4.1-flash", "deepseek-v4.1-flash", "ds-flash"}, "V4.1 Flash"},
    {"deepseek-pro", "deepseek-v4-pro", "DeepSeek V4 Pro (直连)", NULL, "deepseek-v4-pro", {"off", "low", "high", "max"},
     {"ds-pro", "dsh-pro", "v4-pro", "deepseek-v4-pro", "pro"}, "V4 Pro"},
};
const size_t N_FAMILIES = sizeof FAMILIES / sizeof *FAMILIES;

static const char *const TIERS[] = {"off", "low", "medium", "high", "xhigh", "max"};
static const char *const TIER_LABELS[] = {"Off", "Low", "Medium", "High", "XHigh", "Max"};
static const size_t N_TIERS = sizeof TIERS / sizeof *TIERS;

bool family_has_tier(const Family *f, const char *tier) {
  for (int i = 0; f->tiers[i]; i++)
    if (str_eq(f->tiers[i], tier)) return true;
  return false;
}

char *family_tiers_text(const Family *f, const char *sep) {
  char *parts[6];
  size_t n = 0;
  for (; f->tiers[n]; n++) parts[n] = (char *)f->tiers[n];
  return tjoin(parts, n, sep);
}

static const char *tier_label(const char *tier) {
  for (size_t i = 0; i < N_TIERS; i++)
    if (str_eq(TIERS[i], tier)) return TIER_LABELS[i];
  return tier;
}

bool parse_model_id(const char *modelId, ParsedModel *out) {
  char *id = tlower(modelId ? modelId : "");
  for (size_t i = 0; i < N_FAMILIES; i++) {
    const Family *f = &FAMILIES[i];
    if (str_eq(id, f->prefix)) {
      *out = (ParsedModel){f, "high"};
      return true;
    }
    size_t n = strlen(f->prefix);
    if (strncmp(id, f->prefix, n) == 0 && id[n] == '-') {
      for (int t = 0; f->tiers[t]; t++)
        if (str_eq(id + n + 1, f->tiers[t])) {
          *out = (ParsedModel){f, f->tiers[t]};
          return true;
        }
    }
  }
  return false;
}

char *model_id_for(const Family *f, const char *tier) { return tfmt("%s-%s", f->prefix, tier); }

Jv *model_catalog(void) {
  Jv *models = jv_arr();
  for (size_t i = 0; i < N_FAMILIES; i++) {
    const Family *f = &FAMILIES[i];
    if (!f->menuLabel) continue;
    Jv *entry = jv_obj();
    jv_sets(entry, "id", model_id_for(f, "high"));
    jv_sets(entry, "prefix", f->prefix);
    jv_sets(entry, "family", f->claude ? "Claude" : f->deepseek ? "DeepSeek" : "Gemini");
    jv_sets(entry, "label", f->menuLabel);
    jv_sets(entry, "command", f->key);
    Jv *tiers = jv_arr();
    for (int t = 0; f->tiers[t]; t++) jv_push(tiers, jv_str(f->tiers[t]));
    jv_set(entry, "tiers", tiers);
    jv_sets(entry, "defaultTier", family_has_tier(f, "medium") ? "medium" : "high");
    jv_push(models, entry);
  }
  return models;
}

bool is_claude_model(const char *id) {
  ParsedModel p;
  return parse_model_id(id, &p) && p.fam->claude;
}

bool is_deepseek_model(const char *id) {
  ParsedModel p;
  return parse_model_id(id, &p) && p.fam->deepseek;
}

bool claude_model_info(const char *modelId, ClaudeModelInfo *out) {
  ParsedModel p;
  if (!parse_model_id(modelId, &p) || !p.fam->claude) return false;
  *out = (ClaudeModelInfo){p.fam->claude, p.tier, p.fam->prefix};
  return true;
}

bool deepseek_model_info(const char *modelId, ClaudeModelInfo *out) {
  ParsedModel p;
  if (!parse_model_id(modelId, &p) || !p.fam->deepseek) return false;
  *out = (ClaudeModelInfo){p.fam->deepseek, p.tier, p.fam->prefix};
  return true;
}

bool agy_model_info(const char *modelId, ClaudeModelInfo *out) {
  ParsedModel p;
  if (!parse_model_id(modelId, &p) || p.fam->claude || p.fam->deepseek) return false;
  *out = (ClaudeModelInfo){p.fam->prefix, p.tier, p.fam->prefix};
  return true;
}

const char *model_session_key(const char *modelId) {
  ParsedModel p;
  if (parse_model_id(modelId, &p)) return p.fam->prefix;
  return modelId && *modelId ? modelId : "default";
}

static char *plain_label(const Family *f) { return treplace(f->label, " (直连)", ""); }

// MODEL_PRESETS[id]: exact "<prefix>-<tier>" ids plus Antigravity's own Claude models.
static char *preset_label(const char *id) {
  if (!id) return NULL;
  if (str_eq(id, "claude-sonnet-5-5-high")) return tdup("Claude Sonnet 5.5 (Antigravity, High)");
  if (str_eq(id, "claude-opus-5-5-high")) return tdup("Claude Opus 5.5 (Antigravity, High)");
  for (size_t i = 0; i < N_FAMILIES; i++) {
    const Family *f = &FAMILIES[i];
    size_t n = strlen(f->prefix);
    if (strncmp(id, f->prefix, n) != 0 || id[n] != '-') continue;
    for (int t = 0; f->tiers[t]; t++)
      if (str_eq(id + n + 1, f->tiers[t])) return tfmt("%s (%s)%s", plain_label(f), tier_label(f->tiers[t]), (f->claude || f->deepseek) ? " 直连" : "");
  }
  return NULL;
}

char *normalize_client_name(const char *name) {
  char *l = tlower(ttrim(name ? name : ""));
  Buf b = {0};
  bool inRun = false;
  for (const char *p = l; *p; p++) {
    char c = *p;
    bool ok = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '.' || c == '-';
    if (ok) {
      buf_putc(&b, c);
      inRun = false;
    } else if (!inRun) {
      buf_putc(&b, '-');
      inRun = true;
    }
  }
  char *n = tkeep(buf_take(&b));
  while (*n == '-' || *n == '_' || *n == '.') n++;
  size_t len = strlen(n);
  while (len && (n[len - 1] == '-' || n[len - 1] == '_' || n[len - 1] == '.')) n[--len] = 0;
  if (len > 32) n[len = 32] = 0;
  if (!len || !((n[0] >= 'a' && n[0] <= 'z') || (n[0] >= '0' && n[0] <= '9'))) return NULL;
  return n;
}

char *client_name_of(const char *modelId) {
  if (!modelId || _strnicmp(modelId, "client:", 7) != 0 || !modelId[7]) return NULL;
  return normalize_client_name(modelId + 7);
}

char *format_model_label(const char *id) {
  if (!id || !*id) return tdup("默认模型");
  char *client = client_name_of(id);
  if (client) return tfmt("MCP 客户端 %s", client);
  char *preset = preset_label(id);
  if (preset) return preset;
  ParsedModel p;
  if (parse_model_id(id, &p)) return preset_label(model_id_for(p.fam, p.tier));
  return tdup(id);
}

const char *backend_of(const char *modelId) {
  if (client_name_of(modelId)) return "client";
  if (is_claude_model(modelId)) return "claude";
  if (is_deepseek_model(modelId)) return "deepseek";
  return "agy";
}

const char *normalize_tier(const char *word) {
  char *w = tlower(ttrim(word ? word : ""));
  for (size_t i = 0; i < N_TIERS; i++)
    if (str_eq(w, TIERS[i])) return TIERS[i];
  static const char *const aliases[][2] = {{"关", "off"}, {"关闭", "off"}, {"none", "off"},
                                           {"med", "medium"}, {"mid", "medium"}, {"低", "low"},  {"中", "medium"},
                                           {"高", "high"},   {"超高", "xhigh"}, {"最高", "max"}};
  for (size_t i = 0; i < sizeof aliases / sizeof *aliases; i++)
    if (str_eq(w, aliases[i][0])) return aliases[i][1];
  return NULL;
}

static const Family *family_by_name(const char *name) {
  char *n = tlower(name);
  for (size_t i = 0; i < N_FAMILIES; i++) {
    const Family *f = &FAMILIES[i];
    if (str_eq(n, f->key) || str_eq(n, f->prefix)) return f;
    for (int a = 0; f->aliases[a]; a++)
      if (str_eq(n, f->aliases[a])) return f;
  }
  return NULL;
}

static Resolved resolved_id(const char *id, bool known) {
  return (Resolved){.found = true, .modelId = tdup(id), .displayName = format_model_label(id), .known = known};
}

static Resolved resolved_error(char *error) { return (Resolved){.found = true, .error = error}; }

// /^(?:client|客户端|mcp)\s*[:：\s]\s*(\S+)$/i -> the name, or NULL
static char *match_client_spec(const char *t) {
  static const char *const words[] = {"client", "客户端", "mcp"};
  for (int i = 0; i < 3; i++) {
    size_t n = match_word(t, words[i]);
    if (!n) continue;
    const char *p = t + n, *q = skip_js_space(p);
    bool sep = q > p;
    if (str_starts(q, ":")) q += 1, sep = true;
    else if (str_starts(q, "：")) q += strlen("："), sep = true;
    if (!sep) continue;
    q = skip_js_space(q);
    if (!*q) continue;
    size_t l;
    for (const char *r = q; *r; r++)
      if (js_space_at(r, &l)) return NULL;
    return tdup(q);
  }
  return NULL;
}

static bool all_model_chars(const char *s) {
  if (!*s) return false;
  for (; *s; s++) {
    char c = *s;
    if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-')) return false;
  }
  return true;
}

// lower.replace(/[()（）]/g,' ').replace(/^gemini\s*4[\s._-]*/i,'').replace(/^gemini\s*3\.8[\s._-]*/i,'')
//      .replace(/[\s_]+/g,'-').replace(/-+/g,'-').replace(/^-|-$/g,'')
static char *normalize_model_words(const char *lower) {
  char *s = treplace(treplace(treplace(treplace(lower, "(", " "), ")", " "), "（", " "), "）", " ");
  for (int pass = 0; pass < 2; pass++) {
    const char *ver = pass == 0 ? "4" : "3.8";
    if (_strnicmp(s, "gemini", 6) == 0) {
      const char *p = skip_js_space(s + 6);
      if (strncmp(p, ver, strlen(ver)) == 0) {
        p += strlen(ver);
        size_t l;
        while (*p == '.' || *p == '_' || *p == '-' || js_space_at(p, &l)) p += (*p == '.' || *p == '_' || *p == '-') ? 1 : l;
        s = tdup(p);
      }
    }
  }
  Buf b = {0};
  for (const char *p = s; *p;) {
    size_t l;
    if (*p == '_' || *p == '-' || js_space_at(p, &l)) {
      for (;;) {
        if (*p == '_' || *p == '-') p++;
        else if (js_space_at(p, &l)) p += l;
        else break;
      }
      buf_putc(&b, '-');
    } else {
      buf_putc(&b, *p++);
    }
  }
  char *out = tkeep(buf_take(&b));
  if (*out == '-') out++;
  size_t n = strlen(out);
  if (n && out[n - 1] == '-') out[n - 1] = 0;
  return out;
}

Resolved resolve_model_input(const char *raw) {
  char *trimmed = ttrim(raw);
  if (!*trimmed) return (Resolved){0};
  char *lower = tlower(trimmed);
  char *client = match_client_spec(trimmed);
  if (client) {
    char *name = normalize_client_name(client);
    if (!name) return resolved_error(tfmt("客户端名字只能用字母、数字、- _ .（最多 32 个字符），\"%s\" 不行。", client));
    return resolved_id(tfmt("client:%s", name), true);
  }
  static const char *const resets[] = {"default", "auto", "clear", "none", "默认", NULL};
  if (word_in(lower, resets)) return (Resolved){.found = true, .modelId = NULL, .displayName = tdup("默认模型"), .isReset = true, .known = true};
  char *preset = preset_label(lower);
  if (preset) return (Resolved){.found = true, .modelId = lower, .displayName = preset, .known = true};
  ParsedModel p;
  if (parse_model_id(lower, &p)) return resolved_id(model_id_for(p.fam, p.tier), true);
  static const char *const legacy[][2] = {{"agy-sonnet", "claude-sonnet-5-5-high"}, {"agy-opus", "claude-opus-5-5-high"}};
  for (size_t i = 0; i < 2; i++)
    if (str_eq(lower, legacy[i][0])) return resolved_id(legacy[i][1], true);

  char *normalized = normalize_model_words(lower);
  const Family *direct = family_by_name(normalized);
  if (direct) return resolved_id(model_id_for(direct, "high"), true);
  char *cut = strrchr(normalized, '-');
  if (cut && cut > normalized) {
    const Family *f = family_by_name(tndup(normalized, (size_t)(cut - normalized)));
    const char *tier = normalize_tier(cut + 1);
    if (f && tier) {
      if (!family_has_tier(f, tier)) return resolved_error(tfmt("%s 没有 %s 档，可选：%s", f->label, tier, family_tiers_text(f, " / ")));
      return resolved_id(model_id_for(f, tier), true);
    }
  }
  if (all_model_chars(trimmed)) return resolved_id(lower, false);
  return (Resolved){0};
}

Resolved with_tier(const char *modelId, const char *tierWord) {
  ParsedModel p;
  if (!parse_model_id(modelId, &p)) return resolved_error(tfmt("当前模型 %s 不支持选择推理等级。", format_model_label(modelId)));
  const char *tier = normalize_tier(tierWord);
  if (!tier || !family_has_tier(p.fam, tier)) return resolved_error(tfmt("%s 可选的推理等级：%s", p.fam->label, family_tiers_text(p.fam, " / ")));
  return resolved_id(model_id_for(p.fam, tier), true);
}

ModelArgs parse_model_command_args(const char *argText) {
  size_t n;
  char **tokens = tsplit_ws(argText, &n);
  if (!n) return (ModelArgs){0};
  static const char *const clientWords[] = {"client", "客户端", "mcp", NULL};
  if (word_in(tokens[0], clientWords)) {
    if (n < 2) return (ModelArgs){.found = true, .error = tdup("要指定客户端名字，例如 /model client cursor")};
    Resolved r = resolve_model_input(tfmt("client:%s", tokens[1]));
    if (r.error) return (ModelArgs){.found = true, .error = r.error};
    return (ModelArgs){.found = true, .resolved = r, .inlinePrompt = tjoin(tokens + 2, n - 2, " ")};
  }
  Resolved whole = resolve_model_input(tjoin(tokens, n, " "));
  if (whole.found && !whole.error && (n == 1 || whole.known)) return (ModelArgs){.found = true, .resolved = whole, .inlinePrompt = tdup("")};
  Resolved first = resolve_model_input(tokens[0]);
  if (!first.found || (!first.known && !first.error)) {
    if (whole.found && whole.error) return (ModelArgs){.found = true, .error = whole.error};
    return (ModelArgs){0};
  }
  if (first.error) return (ModelArgs){.found = true, .error = first.error};
  size_t rest = 1;
  Resolved resolved = first;
  if (rest < n && normalize_tier(tokens[rest]) && first.modelId) {
    Resolved t = with_tier(first.modelId, tokens[rest]);
    if (t.error) return (ModelArgs){.found = true, .error = t.error};
    resolved = t;
    rest++;
  }
  return (ModelArgs){.found = true, .resolved = resolved, .inlinePrompt = tjoin(tokens + rest, n - rest, " ")};
}

static char *model_without_lock(const Jv *state, const Config *cfg, const char *chatKey) {
  const char *model = chatKey ? jv_gets(jv_get(jv_get(state, "chats"), chatKey), "model", "") : "";
  if (!*model) model = jv_gets(state, "defaultModel", "");
  if (!*model && cfg && *cfg->agyModel) {
    Resolved r = resolve_model_input(cfg->agyModel);
    model = r.modelId ? r.modelId : cfg->agyModel;
  }
  const char *fallback = cli_detect_default_model(cfg);
  // A Gemini model agy no longer offers (Argon, Flash...) left in state.json falls back to the default.
  ParsedModel pm;
  if (model && _strnicmp(model, "gemini", 6) == 0 && !parse_model_id(model, &pm)) model = fallback;
  if (cfg && cfg->agyMcpClient && str_eq(backend_of(model), "agy")) return client_model_id(cfg->agyMcpClient);
  return tdup(*model ? model : fallback);
}

char *model_lock_client(const Jv *state, const char *chatKey) {
  if (!chatKey) return NULL;
  const char *name = jv_gets(jv_get(jv_get(jv_get(state, "chats"), chatKey), "modelLock"), "client", "");
  if (!*name) return NULL;
  char *n = normalize_client_name(name);
  return n ? tdup(n) : NULL;
}

char *effective_model(const Jv *state, const Config *cfg, const char *chatKey) {
  char *lock = model_lock_client(state, chatKey);
  return lock ? client_model_id(lock) : model_without_lock(state, cfg, chatKey);
}

char *effective_model_base(const Jv *state, const Config *cfg, const char *chatKey) {
  return model_without_lock(state, cfg, chatKey);
}

char *model_lock_label(const Jv *state, const char *chatKey) {
  if (!chatKey) return NULL;
  const Jv *lock = jv_get(jv_get(jv_get(state, "chats"), chatKey), "modelLock");
  const char *client = jv_gets(lock, "client", "");
  if (!*client) return NULL;
  const char *model = jv_gets(lock, "model", "");
  if (*model) return tdup(model);
  char *n = normalize_client_name(client);
  return format_model_label(client_model_id(n ? n : "client"));
}

char *effective_model_label(const Jv *state, const Config *cfg, const char *chatKey) {
  char *lock = model_lock_label(state, chatKey);
  return lock ? lock : format_model_label(effective_model(state, cfg, chatKey));
}

// A temporary takeover: the chat's own model stays in place, the lock only changes who answers.
// modelName is what the third-party client calls its model; it is shown while the lock is held.
bool set_model_lock(const char *chatKey, const char *client, const char *modelName) {
  char *name = normalize_client_name(client);
  if (!chatKey || !*chatKey || !name) return false;
  Jv *s = state_begin();
  if (!s) return false;
  Jv *chat = jv_child(jv_get(s, "chats"), chatKey);
  Jv *lock = jv_child(chat, "modelLock");
  jv_sets(lock, "client", name);
  if (modelName && *modelName) jv_sets(lock, "model", modelName);
  else jv_del(lock, "model");
  jv_setn(lock, "at", (double)now_ms());
  jv_setn(chat, "updatedAt", (double)now_ms());
  return state_commit(s);
}

bool clear_model_lock(const char *chatKey, const char *onlyClient, char **wasClient) {
  if (wasClient) *wasClient = NULL;
  char *only = onlyClient ? normalize_client_name(onlyClient) : NULL;
  Jv *s = state_begin();
  if (!s) return false;
  Jv *chat = chatKey && *chatKey ? jv_get(jv_get(s, "chats"), chatKey) : NULL;
  const char *name = jv_gets(chat ? jv_get(chat, "modelLock") : NULL, "client", NULL);
  if (!chat || !name || (only && !str_eq(name, only))) {
    state_abort(s);
    return true;
  }
  if (wasClient) *wasClient = xstrdup(name);
  jv_del(chat, "modelLock");
  jv_setn(chat, "updatedAt", (double)now_ms());
  if (!state_commit(s)) {
    if (wasClient) { free(*wasClient); *wasClient = NULL; }
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// state.json
// ---------------------------------------------------------------------------------------------

static char *state_file(void) { return tkeep(data_path("state.json")); }
static char *ledger_file(void) { return tkeep(data_path("reply-ledger.json")); }

static Jv *default_gateway(void) {
  Jv *g = jv_obj();
  jv_sets(g, "state", "stopped");
  static const char *const nulls[] = {"botName", "botId", "connectedAt", "lastEventAt", "lastError", "pid", "updatedAt"};
  for (size_t i = 0; i < 7; i++) jv_setnull(g, nulls[i]);
  return g;
}

static Jv *default_state(void) {
  Jv *s = jv_obj();
  jv_setnull(s, "defaultModel");
  jv_set(s, "memberNicks", jv_obj());
  jv_set(s, "chats", jv_obj());
  jv_set(s, "inbox", jv_obj());
  jv_set(s, "msgSeq", jv_obj());
  jv_set(s, "msgIdxMap", jv_obj());
  jv_set(s, "gateway", default_gateway());
  return s;
}

static Jv *normalize_state(Jv *parsed) {
  Jv *s = default_state();
  if (!jv_is(parsed, JV_OBJ)) {
    jv_free(parsed);
    return s;
  }
  for (size_t i = 0; i < parsed->len; i++) {
    const char *k = parsed->keys[i];
    if (str_eq(k, "gateway")) continue;
    jv_set(s, k, parsed->items[i]);
    parsed->items[i] = NULL;
  }
  // These must be objects for the code that fills them.
  static const char *const objs[] = {"memberNicks", "msgIdxMap", "chats", "inbox"};
  for (size_t i = 0; i < 4; i++)
    if (!jv_is(jv_get(s, objs[i]), JV_OBJ)) jv_set(s, objs[i], jv_obj());
  Jv *g = jv_get(s, "gateway");
  Jv *pg = jv_get(parsed, "gateway");
  for (size_t i = 0; pg && pg->t == JV_OBJ && i < pg->len; i++) {
    jv_set(g, pg->keys[i], pg->items[i]);
    pg->items[i] = NULL;
  }
  jv_free(parsed);
  return s;
}

// state.json is the hottest read (the desktop watcher polls it every second); reuse the last parsed
// tree while the file's mtime and size are unchanged. Callers own the returned tree. All callers run
// under the GIL, so no extra lock is needed here.
static Jv *g_stateCache;
static int64_t g_stateCacheMtime = -1, g_stateCacheSize = -1;

static const Jv *state_cached(void) {
  char *f = state_file();
  if (!file_exists(f)) return NULL;
  int64_t mtime = file_mtime_ms(f), size = file_size(f);
  if (!g_stateCache || mtime != g_stateCacheMtime || size != g_stateCacheSize) {
    Jv *state = normalize_state(json_read_file(f));
    jv_free(g_stateCache);
    g_stateCache = state;
    g_stateCacheMtime = mtime;
    g_stateCacheSize = size;
  }
  return g_stateCache;
}

Jv *state_read(void) {
  const Jv *state = state_cached();
  return state ? jv_clone(state) : default_state();
}

Jv *state_gateway_read(void) {
  const Jv *state = state_cached();
  return state ? jv_clone(jv_get(state, "gateway")) : default_gateway();
}

static FileLock *g_stateLock;

Jv *state_begin(void) {
  if (g_stateLock) die("state_begin while another state update is open");
  g_stateLock = flock_acquire(state_file());
  if (!g_stateLock) return NULL;
  Jv *parsed = json_read_for_update(state_file(), JV_OBJ, NULL);
  if (!parsed) {
    state_abort(NULL);
    return NULL;
  }
  return normalize_state(parsed);
}

typedef struct {
  const char *key;
  double ts;
} KeyTs;

static int cmp_ts(const void *a, const void *b) {
  double x = ((const KeyTs *)a)->ts, y = ((const KeyTs *)b)->ts;
  return x < y ? -1 : x > y;
}

// Drops members beyond the newest `keep` (by numeric field tsKey) and those older than maxAgeMs.
static void prune_by_age(Jv *obj, const char *tsKey, size_t keep, int64_t maxAgeMs) {
  if (!jv_is(obj, JV_OBJ) || !obj->len) return;
  size_t n = obj->len;
  size_t mark = tmp_mark();
  KeyTs *list = talloc(n * sizeof *list);
  for (size_t i = 0; i < n; i++) list[i] = (KeyTs){obj->keys[i], jv_getn(obj->items[i], tsKey, 0)};
  qsort(list, n, sizeof *list, cmp_ts); // qsort is not stable; ties are equally old, either order is fine
  int64_t now = now_ms();
  // Deleting a key leaves the other key allocations intact.
  for (size_t i = 0; i < n; i++)
    if ((n > keep && i < n - keep) || now - list[i].ts > maxAgeMs) jv_del(obj, list[i].key);
  tmp_release(mark);
}

// Drops the oldest inserted members of an object once it grows past `cap` (JSON objects keep
// insertion order, so the first keys are the oldest). Slightly overshoots so this runs rarely.
static void prune_object_cap(Jv *obj, size_t cap) {
  if (!jv_is(obj, JV_OBJ) || obj->len <= cap) return;
  size_t drop = obj->len - cap + cap / 5;
  for (size_t k = 0; k < drop && obj->len; k++) jv_free(jv_take(obj, obj->keys[0]));
}

bool state_commit(Jv *s) {
  if (!s) return false;
  prune_object_cap(jv_get(s, "memberNicks"), 2000);
  prune_by_age(jv_get(s, "inbox"), "receivedAt", 200, 24LL * 60 * 60 * 1000);
  // Reply counters moved to reply-ledger.json; drop the old copy once the ledger exists.
  if (jv_has(s, "msgSeq") && jv_truthy(jv_get(s, "msgSeq")) && file_exists(ledger_file())) jv_del(s, "msgSeq");
  prune_by_age(jv_get(s, "msgIdxMap"), "ts", 400, 14LL * 24 * 60 * 60 * 1000);
  Jv *chats = jv_get(s, "chats");
  for (size_t i = 0; jv_is(chats, JV_OBJ) && i < chats->len; i++) {
    prune_object_cap(jv_get(chats->items[i], "memberNames"), 500);
    prune_object_cap(jv_get(chats->items[i], "memberMap"), 500);
  }
  Jv *subs = jv_get(s, "qqSubscriptions");
  if (jv_is(subs, JV_OBJ)) {
    prune_object_cap(subs, 500);
    for (size_t i = 0; i < subs->len; i++) prune_object_cap(subs->items[i], 200);
  }
  bool saved = json_write_atomic(state_file(), s);
  if (saved) {
    jv_free(g_stateCache);
    g_stateCache = s;
    g_stateCacheMtime = file_mtime_ms(state_file());
    g_stateCacheSize = file_size(state_file());
    s = NULL;
  }
  state_abort(s);
  return saved;
}

void state_abort(Jv *s) {
  jv_free(s);
  flock_release(g_stateLock);
  g_stateLock = NULL;
}

void set_gateway_state(Jv *patch) {
  Jv *s = state_begin();
  if (!s) { jv_free(patch); return; }
  Jv *g = jv_child(s, "gateway");
  for (size_t i = 0; i < patch->len; i++) jv_set(g, patch->keys[i], jv_clone(patch->items[i]));
  jv_setn(g, "pid", GetCurrentProcessId());
  jv_set(g, "updatedAt", jv_str_own(iso_time(now_ms())));
  state_commit(s);
  jv_free(patch);
}

static char *short_id(const char *id) { return tslice(id, 6); }

char *get_member_label(const Jv *state, const char *chatKey, const char *senderId) {
  if (!senderId || !*senderId) return tdup("未知用户");
  const char *nick = jv_gets(jv_get(state, "memberNicks"), senderId, NULL);
  if (nick && *nick) return tdup(nick);
  const Jv *chat = jv_get(jv_get(state, "chats"), chatKey);
  const char *name = jv_gets(jv_get(chat, "memberNames"), senderId, NULL);
  if (name && *name) return tdup(name);
  if (str_starts(chatKey, "c2c:")) return tfmt("私聊用户(%s)", short_id(senderId));
  const char *mapped = jv_gets(jv_get(chat, "memberMap"), senderId, NULL);
  if (mapped && *mapped) return tdup(mapped);
  return tfmt("群成员(%s)", short_id(senderId));
}

char *ensure_member_label(Jv *state, const char *chatKey, const char *senderId, const char *nickname) {
  if (!senderId || !*senderId) return tdup("未知用户");
  Jv *chat = jv_child(jv_child(state, "chats"), chatKey);
  if (nickname && *nickname) jv_sets(jv_child(chat, "memberNames"), senderId, nickname);
  const char *nick = jv_gets(jv_get(state, "memberNicks"), senderId, NULL);
  if (nick && *nick) return tdup(nick);
  const char *name = jv_gets(jv_get(chat, "memberNames"), senderId, NULL);
  if (name && *name) return tdup(name);
  if (str_starts(chatKey, "c2c:")) return tfmt("私聊用户(%s)", short_id(senderId));
  Jv *map = jv_child(chat, "memberMap");
  if (!jv_getb(map, senderId)) jv_set(map, senderId, jv_str_own(xasprintf("群成员%zu", map->len + 1)));
  return tdup(jv_gets(map, senderId, ""));
}

static Jv *context_entry(const char *role, const char *sender, const char *text, Jv *media, double seq) {
  Jv *entry = jv_obj();
  if (seq) jv_setn(entry, "seq", seq);
  jv_sets(entry, "role", role);
  jv_sets(entry, "sender", sender && *sender ? sender : role);
  jv_sets(entry, "text", text ? text : "");
  jv_set(entry, "media", media ? media : jv_arr());
  jv_setn(entry, "ts", (double)now_ms());
  return entry;
}

void append_chat_history(Jv *state, const char *chatKey, const char *role, const char *sender, const char *text, Jv *media, const Jv *attachments) {
  Jv *chat = jv_get(jv_get(state, "chats"), chatKey);
  if (!chatKey || !chat) {
    jv_free(media);
    return;
  }
  Jv *hist = jv_child_arr(chat, "history");
  double seq = jv_getn(chat, "historySeq", 0) + 1;
  jv_setn(chat, "historySeq", seq);
  bool detailed = jv_len(attachments) != 0;
  Jv *e = context_entry(role, sender, text, detailed ? jv_clone(attachments) : media, seq);
  history_record(chatKey, "agy", jv_geti(chat, "contextEpoch", 0), hist, e);
  if (detailed) jv_set(e, "media", media ? media : jv_arr());
  jv_sets(e, "text", tslice(text ? text : "", 800));
  if (str_eq(role, "assistant")) {
    jv_sets(e, "sender", "哈基米");
    jv_set(e, "media", jv_arr());
  }
  jv_push(hist, e);
  while (hist->len > 24) jv_free(jv_remove(hist, 0));
}

bool reset_gemini_context(const char *chatKey, bool *existed) {
  Jv *state = state_begin();
  if (!state) return false;
  Jv *chat = chatKey ? jv_get(jv_get(state, "chats"), chatKey) : NULL;
  if (existed) *existed = chat != NULL;
  if (!chat) { state_abort(state); return true; }
  int64_t epoch = jv_geti(chat, "contextEpoch", 0);
  if (!history_record(chatKey, "agy", epoch, jv_get(chat, "history"), NULL)) {
    state_abort(state);
    return false;
  }
  jv_setn(chat, "contextEpoch", (double)epoch + 1);
  jv_setnull(chat, "conversationId");
  jv_setnull(chat, "conversationModel");
  jv_set(chat, "conversationsByModel", jv_obj());
  jv_set(chat, "history", jv_arr());
  jv_setn(chat, "historySeq", 0);
  jv_setn(chat, "updatedAt", (double)now_ms());
  return state_commit(state);
}

// ---------------------------------------------------------------------------------------------
// reply ledger
// ---------------------------------------------------------------------------------------------

static Jv *ledger_load(void) { return json_read_file(ledger_file()); }

// First run after the upgrade: carry over msg_seq values from state.json so they are not reused.
static Jv *ledger_seed(void) {
  Jv *out = jv_obj();
  Jv *st = state_read();
  Jv *legacy = jv_get(st, "msgSeq");
  int64_t now = now_ms();
  for (size_t i = 0; jv_is(legacy, JV_OBJ) && i < legacy->len; i++) {
    Jv *e = jv_obj();
    double v = jv_getn(legacy->items[i], NULL, 0);
    jv_setn(e, "seq", isfinite(v) ? v : 0);
    jv_setn(e, "sent", 0);
    jv_setn(e, "at", (double)now);
    jv_setn(e, "touched", (double)now);
    jv_set(out, legacy->keys[i], e);
  }
  jv_free(st);
  return out;
}

static Jv *ledger_entry(Jv *d, const char *ref) {
  Jv *e = jv_get(d, ref);
  if (e) return e;
  e = jv_obj();
  int64_t now = now_ms();
  jv_setn(e, "seq", 0);
  jv_setn(e, "sent", 0);
  jv_setn(e, "at", (double)now);
  jv_setn(e, "touched", (double)now);
  return jv_set(d, ref, e);
}

static FileLock *g_ledgerLock;

static Jv *ledger_begin(void) {
  g_ledgerLock = flock_acquire(ledger_file());
  if (!g_ledgerLock) return NULL;
  bool missing = false;
  Jv *d = json_read_for_update(ledger_file(), JV_OBJ, &missing);
  if (!d) {
    flock_release(g_ledgerLock);
    g_ledgerLock = NULL;
  } else if (missing) {
    jv_free(d);
    d = ledger_seed();
  }
  return d;
}

static bool ledger_commit(Jv *d) {
  prune_by_age(d, "touched", 600, 3LL * 60 * 60 * 1000);
  bool saved = json_write_atomic(ledger_file(), d);
  jv_free(d);
  flock_release(g_ledgerLock);
  g_ledgerLock = NULL;
  return saved;
}

void ledger_tag(const char *ref, Jv *patch) {
  if (!ref || !*ref) {
    jv_free(patch);
    return;
  }
  Jv *d = ledger_begin();
  if (!d) { jv_free(patch); return; }
  Jv *e = ledger_entry(d, ref);
  for (size_t i = 0; i < patch->len; i++) jv_set(e, patch->keys[i], jv_clone(patch->items[i]));
  jv_setn(e, "touched", (double)now_ms());
  ledger_commit(d);
  jv_free(patch);
}

int ledger_next_seq(const char *ref) {
  Jv *d = ledger_begin();
  if (!d) return 0;
  Jv *e = ledger_entry(d, ref);
  jv_setn(e, "touched", (double)now_ms());
  int seq = (int)jv_getn(e, "seq", 0) + 1;
  jv_setn(e, "seq", seq);
  return ledger_commit(d) ? seq : 0;
}

void ledger_mark_sent(const char *ref, bool answered) {
  if (!ref || !*ref) return;
  Jv *d = ledger_begin();
  if (!d) return;
  Jv *e = ledger_entry(d, ref);
  jv_setn(e, "touched", (double)now_ms());
  jv_setn(e, "sent", jv_getn(e, "sent", 0) + 1);
  if (answered) jv_setb(e, "replied", true);
  ledger_commit(d);
}

int ledger_cancel_chat(const char *chatKey, const char *via, const char *extraRef) {
  Jv *d = ledger_begin();
  if (!d) return -1;
  int64_t since = now_ms() - 60LL * 60 * 1000;
  int unanswered = 0;
  for (size_t i = 0; i < d->len; i++) {
    Jv *e = d->items[i];
    if (!str_eq(jv_gets(e, "chatKey", NULL), chatKey) || !str_eq(jv_gets(e, "via", NULL), via) || jv_getb(e, "cancelled") || jv_getn(e, "at", 0) < since) continue;
    jv_setb(e, "cancelled", true);
    if (!jv_getb(e, "replied")) unanswered++;
  }
  if (extraRef && *extraRef) jv_setb(ledger_entry(d, extraRef), "cancelled", true);
  return ledger_commit(d) ? unanswered : -1;
}

int ledger_pending(const char *chatKey, const char *via, int64_t horizonMs) {
  Jv *d = ledger_load();
  int64_t since = now_ms() - horizonMs;
  int n = 0;
  for (size_t i = 0; jv_is(d, JV_OBJ) && i < d->len; i++) {
    Jv *e = d->items[i];
    if (str_eq(jv_gets(e, "chatKey", NULL), chatKey) && str_eq(jv_gets(e, "via", NULL), via) && !jv_getb(e, "replied") && !jv_getb(e, "cancelled") &&
        jv_getn(e, "at", 0) >= since)
      n++;
  }
  jv_free(d);
  return n;
}

Jv *ledger_get(const char *ref) {
  if (!ref || !*ref) return NULL;
  Jv *d = ledger_load();
  Jv *e = jv_clone(jv_get(d, ref));
  jv_free(d);
  return e;
}

bool ledger_flag(const char *ref, const char *key) {
  Jv *e = ledger_get(ref);
  bool v = jv_getb(e, key);
  jv_free(e);
  return v;
}

int ledger_remaining(const char *ref) {
  Jv *e = ledger_get(ref);
  double limit = jv_getn(e, "limit", 0);
  int r = (int)((limit ? limit : PASSIVE_REPLY_LIMIT) - jv_getn(e, "sent", 0));
  jv_free(e);
  return r;
}

int passive_usable(const char *ref, const char *type) {
  (void)type; // both scenes use the same 60-minute window
  if (!ref || !*ref) return 0;
  Jv *e = ledger_get(ref);
  double at = jv_getn(e, "at", 0);
  jv_free(e);
  if (at && now_ms() - at >= PASSIVE_WINDOW_MS) return 0;
  int r = ledger_remaining(ref);
  return r > 0 ? r : 0;
}

static int passive_limit_for(const char *type, const Config *cfg) {
  if (str_eq(type, "group")) return cfg && cfg->groupReplyLimit ? cfg->groupReplyLimit : 5;
  return 4;
}

void note_incoming_msg(const char *msgId, const char *type, const Config *cfg) {
  if (!msgId || !*msgId) return;
  Jv *p = jv_obj();
  jv_setn(p, "limit", passive_limit_for(type, cfg));
  ledger_tag(msgId, p);
}

bool is_cancelled_msg(const char *ref) { return ref && *ref && ledger_flag(ref, "cancelled"); }

// ---------------------------------------------------------------------------------------------
// outbox (outbox.json): replies QQ refused, sent with the user's next message
// ---------------------------------------------------------------------------------------------

static char *outbox_file(void) { return tkeep(data_path("outbox.json")); }

static bool outbox_queue(const char *chatKey, const char *text, const char *senderName) {
  FileLock *l = flock_acquire(outbox_file());
  if (!l) return false;
  Jv *data = json_read_for_update(outbox_file(), JV_OBJ, NULL);
  if (!data) { flock_release(l); return false; }
  int64_t cutoff = now_ms() - 24LL * 60 * 60 * 1000;
  Jv *old = jv_get(data, chatKey), *list = jv_arr();
  for (size_t i = 0; i < jv_len(old); i++) {
    Jv *e = old->items[i];
    if (jv_getn(e, "at", 0) > cutoff && !str_eq(jv_gets(e, "text", NULL), text)) jv_push(list, jv_clone(e));
  }
  Jv *e = jv_obj();
  jv_sets(e, "text", text);
  if (senderName) jv_sets(e, "senderName", senderName);
  jv_setn(e, "at", (double)now_ms());
  jv_push(list, e);
  while (list->len > 3) jv_free(jv_remove(list, 0));
  jv_set(data, chatKey, list);
  // Drop stale (>24h) entries from inactive chats so outbox.json does not grow forever.
  for (size_t i = data->len; i-- > 0;) {
    if (str_eq(data->keys[i], chatKey)) continue;
    Jv *other = data->items[i];
    if (!jv_is(other, JV_ARR)) { jv_del(data, data->keys[i]); continue; }
    for (size_t j = other->len; j-- > 0;)
      if (jv_getn(other->items[j], "at", 0) <= cutoff) jv_free(jv_remove(other, j));
    if (!other->len) jv_del(data, data->keys[i]);
  }
  bool saved = json_write_atomic(outbox_file(), data);
  jv_free(data);
  flock_release(l);
  return saved;
}

static Jv *outbox_take(const char *chatKey) {
  FileLock *l = flock_acquire(outbox_file());
  if (!l) return NULL;
  Jv *data = json_read_for_update(outbox_file(), JV_OBJ, NULL);
  if (!data) { flock_release(l); return NULL; }
  Jv *out = jv_arr();
  int64_t cutoff = now_ms() - 24LL * 60 * 60 * 1000;
  Jv *list = jv_get(data, chatKey);
  if (list) {
    for (size_t i = 0; i < jv_len(list); i++)
      if (jv_getn(list->items[i], "at", 0) > cutoff) jv_push(out, jv_clone(list->items[i]));
    jv_del(data, chatKey);
    if (!json_write_atomic(outbox_file(), data)) { jv_free(out); out = NULL; }
  }
  jv_free(data);
  flock_release(l);
  return out;
}

// ---------------------------------------------------------------------------------------------
// OpenAPI
// ---------------------------------------------------------------------------------------------

bool qerr_has(const QErr *e, const char *needle) { return e && e->detail && strstr(e->detail, needle); }

static void set_err(QErr *err, int status, const char *message, const Jv *data) {
  if (!err) return;
  err->status = status;
  err->message = tdup(message);
  char *d = data ? jv_stringify(data, 0) : xstrdup("{}");
  err->detail = tfmt("%s %s", message, d);
  free(d);
  err->code = NULL;
  err->deliveryUncertain = false;
}

static char *qq_fetch_token(const char *appId, const char *appSecret, const Config *cacheFor, QErr *err) {
  Jv *body = jv_obj();
  jv_sets(body, "appId", appId);
  jv_sets(body, "clientSecret", appSecret);
  char *json = tkeep(jv_stringify(body, 0));
  jv_free(body);
  char *url = config_get("QQ_TOKEN_ENDPOINT", "https://bots.qq.com/app/getAppAccessToken");
  HttpReq req = {.method = "POST", .url = url, .headers = "Content-Type: application/json\r\n", .body = json, .len = strlen(json), .timeout_ms = 30000};
  HttpResp *r = http_request(&req);
  if (!r->status) {
    set_err(err, 0, tfmt("getAppAccessToken: %s", r->error), NULL);
    http_resp_free(r);
    return NULL;
  }
  Jv *data = jv_parsen(r->body, r->len);
  if (!data) {
    set_err(err, r->status, tfmt("getAppAccessToken returned non-JSON (%d)", r->status), NULL);
    http_resp_free(r);
    return NULL;
  }
  const char *tok = jv_gets(data, "access_token", NULL);
  if (r->status < 200 || r->status >= 300 || !tok || !*tok) {
    int64_t code = jv_geti(data, "code", jv_geti(data, "ret", 0));
    set_err(err, r->status, tfmt("getAppAccessToken failed (HTTP %d, QQ %lld)", r->status, (long long)code), NULL);
    jv_free(data);
    http_resp_free(r);
    return NULL;
  }
  if (cacheFor) {
    double expires = 0;
    Jv *ein = jv_get(data, "expires_in");
    if (jv_is(ein, JV_NUM)) expires = ein->n;
    else if (jv_is(ein, JV_STR)) expires = atof(ein->s);
    if (!(expires > 0)) expires = 7200;
    char *cacheFile = tkeep(data_path("token-cache.json"));
    Jv *cache = jv_obj();
    jv_sets(cache, "appId", appId);
    if (cacheFor->credentialVersion) jv_sets(cache, "credentialVersion", cacheFor->credentialVersion);
    jv_sets(cache, "accessToken", tok);
    jv_setn(cache, "expiresAt", (double)now_ms() + expires * 1000);
    jv_set(cache, "fetchedAt", jv_str_own(iso_time(now_ms())));
    json_write_atomic(cacheFile, cache);
    jv_free(cache);
  }
  char *out = tdup(tok);
  jv_free(data);
  http_resp_free(r);
  return out;
}

char *qq_verify_token(const char *appId, const char *appSecret, QErr *err) {
  return qq_fetch_token(appId, appSecret, NULL, err);
}

char *qq_access_token(const Config *cfg, bool force, QErr *err) {
  if (!*cfg->appId || !*cfg->appSecret) {
    set_err(err, 0, tfmt("Missing QQ_APP_ID or QQ_APP_SECRET in %s", cfg->activeEnvPath), NULL);
    return NULL;
  }
  char *cacheFile = tkeep(data_path("token-cache.json"));
  if (!force) {
    Jv *c = json_read_file(cacheFile);
    const char *tok = jv_gets(c, "accessToken", NULL);
    Jv *exp = jv_get(c, "expiresAt");
    if (str_eq(jv_gets(c, "appId", NULL), cfg->appId) &&
        str_eq(jv_gets(c, "credentialVersion", NULL), cfg->credentialVersion) &&
        tok && *tok && jv_is(exp, JV_NUM) && now_ms() < exp->n - 90000) {
      char *t = tdup(tok);
      jv_free(c);
      return t;
    }
    jv_free(c);
  }
  return qq_fetch_token(cfg->appId, cfg->appSecret, cfg, err);
}

static Jv *qq_api_once(const char *path, const char *method, const Jv *body, const Config *cfg, bool retryAuth, QErr *err) {
  char *token = qq_access_token(cfg, false, err);
  if (!token) return NULL;
  char *url = tfmt("%s%s", cfg->apiBase, path);
  char *json = body ? tkeep(jv_stringify(body, 0)) : NULL;
  HttpReq req = {.method = method,
                 .url = url,
                 .headers = tfmt("Authorization: QQBot %s\r\nContent-Type: application/json\r\n", token),
                 .body = json,
                 .len = json ? strlen(json) : 0,
                 .timeout_ms = 120000};
  HttpResp *r = http_request(&req);
  if (!r->status) {
    set_err(err, 0, tfmt("QQ OpenAPI %s %s failed: %s", method, path, r->error), NULL);
    err->deliveryUncertain = str_eq(method, "POST");
    http_resp_free(r);
    return NULL;
  }
  if (r->status == 401 && retryAuth) {
    http_resp_free(r);
    if (!qq_access_token(cfg, true, err)) return NULL;
    return qq_api_once(path, method, body, cfg, false, err);
  }
  Jv *data = r->len ? jv_parsen(r->body, r->len) : jv_obj();
  if (!data) {
    data = jv_obj();
    jv_sets(data, "raw", r->body);
  }
  if (r->status < 200 || r->status >= 300) {
    char *d = tkeep(jv_stringify(data, 0));
    set_err(err, r->status, tfmt("QQ OpenAPI %s %s failed (%d): %s", method, path, r->status, d), data);
    err->deliveryUncertain = str_eq(method, "POST") && (r->status == 408 || r->status >= 500);
    jv_free(data);
    http_resp_free(r);
    return NULL;
  }
  http_resp_free(r);
  return data;
}

Jv *qq_api(const char *path, const char *method, const Jv *body, const Config *cfg, QErr *err) {
  QErr local = {0};
  return qq_api_once(path, method ? method : "GET", body, cfg ? cfg : config_load(), true, err ? err : &local);
}

char *qq_gateway_url(const Config *cfg, QErr *err) {
  Jv *d = qq_api("/gateway", "GET", NULL, cfg, err);
  if (!d) return NULL;
  const char *u = jv_gets(d, "url", NULL);
  char *out = u && *u ? tdup(u) : NULL;
  if (!out) set_err(err, 0, tfmt("Unexpected /gateway response: %s", tkeep(jv_stringify(d, 0))), NULL);
  jv_free(d);
  return out;
}

// ---------------------------------------------------------------------------------------------
// text helpers working in UTF-16, so lengths and cuts match JavaScript exactly
// ---------------------------------------------------------------------------------------------

static bool wspace(wchar_t c) {
  return c == ' ' || (c >= 9 && c <= 13) || c == 0xA0 || c == 0x1680 || (c >= 0x2000 && c <= 0x200A) || c == 0x2028 || c == 0x2029 || c == 0x202F ||
         c == 0x205F || c == 0x3000 || c == 0xFEFF;
}

static char *wslice_u8(const wchar_t *w, size_t from, size_t to) {
  wchar_t *tmp = xmalloc((to - from + 1) * sizeof(wchar_t));
  memcpy(tmp, w + from, (to - from) * sizeof(wchar_t));
  tmp[to - from] = 0;
  char *s = tkeep(w_to_u8(tmp));
  free(tmp);
  return s;
}

// String(text).trim() then cut into chunks of at most maxLen, preferring line breaks past the middle.
static char **split_chunks(const char *text, size_t maxLen, size_t *count) {
  wchar_t *w = u8_to_w(text ? text : "");
  size_t a = 0, b = wcslen(w);
  while (a < b && wspace(w[a])) a++;
  while (b > a && wspace(w[b - 1])) b--;
  size_t cap = 4, n = 0;
  char **out = talloc(cap * sizeof *out);
#define PUSH(s)                                                                                                                                      \
  do {                                                                                                                                               \
    if (n == cap) {                                                                                                                                  \
      char **o2 = talloc(cap * 2 * sizeof *out);                                                                                                     \
      memcpy(o2, out, n * sizeof *out);                                                                                                              \
      out = o2;                                                                                                                                      \
      cap *= 2;                                                                                                                                      \
    }                                                                                                                                                \
    out[n++] = (s);                                                                                                                                  \
  } while (0)
  if (b > a) {
    if (b - a <= maxLen) PUSH(wslice_u8(w, a, b));
    else {
      size_t pos = a;
      while (b - pos > maxLen) {
        // remaining.lastIndexOf('\n', maxLen)
        long splitAt = -1;
        for (long i = (long)maxLen; i >= 0; i--)
          if (pos + (size_t)i < b && w[pos + (size_t)i] == '\n') {
            splitAt = i;
            break;
          }
        if (splitAt < (long)(maxLen / 2)) splitAt = (long)maxLen;
        size_t end = pos + (size_t)splitAt, e = end;
        while (e > pos && wspace(w[e - 1])) e--; // trimEnd
        PUSH(wslice_u8(w, pos, e));
        pos = end;
        while (pos < b && wspace(w[pos])) pos++; // trimStart
      }
      if (pos < b) PUSH(wslice_u8(w, pos, b));
    }
  }
#undef PUSH
  free(w);
  *count = n;
  return out;
}

static char *js_slice_units(const char *s, size_t units) {
  wchar_t *w = u8_to_w(s ? s : "");
  size_t n = wcslen(w), cut = n < units ? n : units;
  if (cut && cut < n && w[cut - 1] >= 0xD800 && w[cut - 1] <= 0xDBFF) cut--; // never split a surrogate pair
  char *out = wslice_u8(w, 0, cut);
  free(w);
  return out;
}

static bool md_line_start(const char *p) {
  size_t l;
  while (*p && js_space_at(p, &l)) p += l;
  if (*p == '#') {
    int k = 0;
    while (p[k] == '#') k++;
    return k <= 3 && js_space_at(p + k, &l);
  }
  if (*p == '>' || *p == '-' || *p == '*') return js_space_at(p + 1, &l);
  if (*p >= '0' && *p <= '9') {
    while (*p >= '0' && *p <= '9') p++;
    return *p == '.' && js_space_at(p + 1, &l);
  }
  return str_starts(p, "```");
}

static bool has_markdown(const char *t) {
  if (md_line_start(t)) return true;
  for (const char *p = t; *p; p++)
    if (*p == '\n' && md_line_start(p + 1)) return true;
  for (const char *p = t; (p = strstr(p, "**")); p += 2) {
    const char *q = p + 2;
    while (*q && *q != '*' && *q != '\n') q++;
    if (q > p + 2 && str_starts(q, "**")) return true;
  }
  for (const char *p = t; (p = strchr(p, '[')); p++) {
    const char *q = strchr(p + 1, ']');
    if (!q) break;
    bool img = p > t && p[-1] == '!';
    if (q > p + 1 && (str_starts(q, "](http://") || str_starts(q, "](https://"))) return true;
    if (img && str_starts(q, "](qqbot-media://")) return true;
  }
  return false;
}

// https://a.b/c -> https[:]//a[.]b/c, so QQ's link filter lets the text through.
static char *sanitize_urls(const char *text) {
  Buf b = {0};
  for (const char *p = text; *p;) {
    size_t proto = _strnicmp(p, "http://", 7) == 0 ? 7 : _strnicmp(p, "https://", 8) == 0 ? 8 : 0;
    if (!proto) {
      buf_putc(&b, *p++);
      continue;
    }
    const char *e = p + proto;
    size_t l;
    while (*e && !js_space_at(e, &l) && !strchr("<>()", *e)) e++;
    if (e == p + proto) {
      buf_putc(&b, *p++);
      continue;
    }
    buf_put(&b, p, proto - 3);
    buf_puts(&b, "[:]//");
    for (const char *q = p + proto; q < e; q++) {
      if (*q == '.') buf_puts(&b, "[.]");
      else buf_putc(&b, *q);
    }
    p = e;
  }
  return tkeep(buf_take(&b));
}

// ---------------------------------------------------------------------------------------------
// sending
// ---------------------------------------------------------------------------------------------

typedef struct {
  char *type, *targetId, *scope, *base, *messages, *files, *destKey;
} Endpoints;

static bool chat_endpoints(const char *chatKey, const char *privateTo, Endpoints *ep, QErr *err) {
  const char *colon = chatKey ? strchr(chatKey, ':') : NULL;
  char *type = colon ? tndup(chatKey, (size_t)(colon - chatKey)) : NULL;
  if (!colon || colon == chatKey || !colon[1] || !(str_eq(type, "c2c") || str_eq(type, "group"))) {
    set_err(err, 0, tfmt("Invalid chat_key \"%s\". Expected \"c2c:<openid>\" or \"group:<group_openid>\".", chatKey ? chatKey : ""), NULL);
    return false;
  }
  ep->type = type;
  ep->targetId = tdup(colon + 1);
  bool priv = privateTo && *privateTo;
  ep->scope = tdup(priv || str_eq(type, "c2c") ? "users" : "groups");
  ep->base = tfmt("/v2/%s/%s", ep->scope, tkeep(url_encode(priv ? privateTo : ep->targetId)));
  ep->messages = tfmt("%s/messages", ep->base);
  ep->files = tfmt("%s/files", ep->base);
  ep->destKey = priv ? tfmt("c2c:%s", privateTo) : tdup(chatKey);
  return true;
}

bool proactive_allowed(const char *chatKey) {
  Jv *s = state_read();
  Jv *chat = jv_get(jv_get(s, "chats"), chatKey);
  Jv *allow = jv_get(chat, "allowProactive");
  bool ok = !(jv_is(allow, JV_BOOL) && !allow->b) && !(jv_getn(chat, "proactiveBlockedUntil", 0) > (double)now_ms());
  jv_free(s);
  return ok;
}

static void block_proactive(const char *chatKey, const char *reason) {
  log_line("INFO", tfmt("Proactive send to %s failed, pausing it for 6h: %s", chatKey, tslice(reason, 160)), NULL);
  Jv *s = state_begin();
  if (!s) return;
  jv_setn(jv_child(jv_child(s, "chats"), chatKey), "proactiveBlockedUntil", (double)(now_ms() + 6LL * 60 * 60 * 1000));
  state_commit(s);
}

// The msg_id to answer with when the caller gave none: the chat's latest one, if still inside QQ's window.
static char *resolve_passive_msg_id(const char *chatKey, const char *msgId, const char *eventId) {
  if (msgId && *msgId) return tdup(msgId);
  if (eventId && *eventId) return NULL;
  Jv *s = state_read();
  Jv *chat = jv_get(jv_get(s, "chats"), chatKey);
  const char *last = jv_gets(chat, "lastMsgId", NULL);
  char *out = NULL;
  if (last && *last) {
    double at = jv_getn(chat, "lastMsgAt", 0);
    if (!at) at = jv_getn(chat, "updatedAt", 0);
    if ((double)now_ms() - at < PASSIVE_WINDOW_MS) out = tdup(last);
  }
  jv_free(s);
  return out;
}

static void record_sent_into(Jv *s, const char *destKey, const char *id, const char *senderName, const char *preview, const char *kind) {
  if (!id || !*id) return;
  Jv *chat = jv_child(jv_child(s, "chats"), destKey);
  Jv *old = jv_get(chat, "sentLog"), *log = jv_arr();
  int64_t now = now_ms();
  for (size_t i = 0; i < jv_len(old); i++)
    if (now - jv_getn(old->items[i], "ts", 0) < 24LL * 60 * 60 * 1000) jv_push(log, jv_clone(old->items[i]));
  Jv *e = jv_obj();
  jv_sets(e, "id", id);
  jv_setn(e, "ts", (double)now);
  if (senderName) jv_sets(e, "sender", senderName);
  jv_sets(e, "kind", kind);
  jv_sets(e, "preview", js_slice_units(preview ? preview : "", 60));
  jv_push(log, e);
  while (log->len > 30) jv_free(jv_remove(log, 0));
  jv_set(chat, "sentLog", log);
}

static void record_sent(const char *destKey, const char *id, const char *senderName, const char *preview, const char *kind) {
  if (!id || !*id) return;
  Jv *s = state_begin();
  if (!s) return;
  record_sent_into(s, destKey, id, senderName, preview, kind);
  state_commit(s);
}

Jv *recent_sent(const char *chatKey, const char *sender, int64_t withinMs) {
  Jv *s = state_read();
  Jv *log = jv_get(jv_get(jv_get(s, "chats"), chatKey), "sentLog");
  Jv *out = jv_arr();
  int64_t now = now_ms();
  for (size_t i = 0; i < jv_len(log); i++) {
    Jv *e = log->items[i];
    if (!jv_getb(e, "recalled") && now - jv_getn(e, "ts", 0) < withinMs && (!sender || str_eq(jv_gets(e, "sender", NULL), sender))) jv_push(out, jv_clone(e));
  }
  jv_free(s);
  return out;
}

static Jv *build_keyboard(const Button *buttons, size_t n, bool c2c) {
  if (!buttons || !n) return NULL;
  Jv *rows = jv_arr();
  for (size_t start = 0, r = 0; start < n && r < 5; start += 3, r++) {
    Jv *row = jv_obj(), *list = jv_arr();
    for (size_t i = start, col = 0; i < n && i < start + 3; i++) {
      const Button *b = &buttons[i];
      if (!b->label || !*b->label || !b->command || !*b->command) continue;
      Jv *btn = jv_obj();
      jv_set(btn, "id", jv_str_own(xasprintf("b%zu_%zu", r, col++)));
      Jv *rd = jv_obj();
      char *label = js_slice_units(b->label, 10);
      jv_sets(rd, "label", label);
      jv_sets(rd, "visited_label", label);
      jv_setn(rd, "style", 1);
      jv_set(btn, "render_data", rd);
      Jv *action = jv_obj();
      jv_setn(action, "type", 2);
      Jv *perm = jv_obj();
      jv_setn(perm, "type", 2);
      jv_set(action, "permission", perm);
      jv_sets(action, "data", js_slice_units(b->command, 100));
      if (c2c && !b->noEnter) jv_setb(action, "enter", true);
      jv_set(btn, "action", action);
      jv_push(list, btn);
    }
    jv_set(row, "buttons", list);
    if (list->len) jv_push(rows, row);
    else jv_free(row);
  }
  Jv *kb = jv_obj(), *content = jv_obj();
  jv_set(content, "rows", rows);
  jv_set(kb, "content", content);
  return kb;
}

static bool is_passive_limit(const QErr *e) { return qerr_has(e, "40034128") || qerr_has(e, "被动回复"); }

static bool is_url_err(const QErr *e) {
  char *s = tlower(e && e->detail ? e->detail : "");
  return strstr(s, "url") || strstr(s, "链接") || strstr(s, "40054005") || strstr(s, "304003") || strstr(s, "40054010");
}

typedef struct {
  const SendOpts *o;
  const Config *cfg;
  Endpoints ep;
  char *effectiveMsgId, *ref;
  const char *mdSetting, *senderName;
  Jv *keyboard;
} SendCtx;

static const char *sent_reference(const Jv *res) {
  Jv *ext = jv_get(res, "ext_info");
  const char *ref = jv_gets(ext, "ref_idx", NULL);
  return ref && *ref ? ref : jv_gets(ext, "msg_idx", NULL);
}

static Jv *send_once(SendCtx *c, bool asMarkdown, const char *text, bool passive, bool withKeyboard, QErr *err) {
  Jv *p = jv_obj();
  if (asMarkdown) {
    jv_setn(p, "msg_type", 2);
    Jv *md = c->o->markdownTemplate ? jv_clone(c->o->markdownTemplate) : jv_obj();
    if (!c->o->markdownTemplate) jv_sets(md, "content", text);
    if (c->o->verifyImage) jv_setb(md, "force_verify_image_resource", true);
    jv_set(p, "markdown", md);
  } else {
    jv_setn(p, "msg_type", 0);
    jv_sets(p, "content", text);
  }
  if (c->o->referenceId && *c->o->referenceId) jv_sets(jv_child(p, "message_reference"), "message_id", c->o->referenceId);
  if (withKeyboard && c->keyboard) jv_set(p, "keyboard", jv_clone(c->keyboard));
  if (passive && c->ref) {
    int seq = ledger_next_seq(c->ref);
    if (!seq) {
      jv_free(p);
      set_err(err, 0, STATE_SAVE_ERROR, NULL);
      err->code = "storage";
      return NULL;
    }
    jv_sets(p, c->effectiveMsgId ? "msg_id" : "event_id", c->ref);
    jv_setn(p, "msg_seq", seq);
  } else if (c->o->isWakeup && str_eq(c->ep.type, "c2c")) {
    jv_setb(p, "is_wakeup", true);
  }
  Jv *res = qq_api(c->ep.messages, "POST", p, c->cfg, err);
  jv_free(p);
  if (!res) return NULL;
  if (passive && c->ref) ledger_mark_sent(c->ref, !c->o->notAnswer);
  const char *sentId = jv_gets(res, "id", NULL);
  const char *idx = sent_reference(res);
  if ((sentId && *sentId) || (idx && *idx)) { // one state update instead of two
    Jv *s = state_begin();
    if (!s) return res;
    record_sent_into(s, c->ep.destKey, sentId, c->senderName, text, "text");
    if (idx && *idx) {
      Jv *e = jv_obj();
      jv_sets(e, "chatKey", c->ep.destKey);
      jv_sets(e, "sender", c->senderName);
      jv_sets(e, "text", js_slice_units(text, 500));
      jv_setn(e, "ts", (double)now_ms());
      jv_set(jv_child(s, "msgIdxMap"), idx, e);
    }
    state_commit(s);
  }
  return res;
}

static Jv *chunk_result(const Jv *res, bool markdown, bool sanitized, bool passive, bool buttons) {
  Jv *r = jv_obj();
  jv_setb(r, "ok", true);
  const char *id = jv_gets(res, "id", NULL);
  jv_set(r, "id", id && *id ? jv_str(id) : jv_null());
  const char *idx = sent_reference(res);
  if (idx) jv_sets(r, "ref_idx", idx);
  jv_setb(r, "markdown", markdown);
  jv_setb(r, "sanitized", sanitized);
  jv_setb(r, "passive", passive);
  jv_setb(r, "buttons", buttons);
  return r;
}

static Jv *send_chunk(SendCtx *c, const char *chunk, bool passive, bool withKeyboard, QErr *err) {
  bool kb = withKeyboard && c->keyboard;
  bool wantMd = kb || c->o->markdownTemplate || c->o->mentionUser || c->o->verifyImage || str_eq(c->mdSetting, "true") || (str_eq(c->mdSetting, "auto") && has_markdown(chunk));
  Jv *res = send_once(c, wantMd, chunk, passive, withKeyboard, err);
  if (res) {
    Jv *r = chunk_result(res, wantMd, false, passive, kb);
    jv_free(res);
    return r;
  }
  if ((c->o->trackDelivery && err->deliveryUncertain) || str_eq(err->code, "storage") || is_passive_limit(err) || c->o->verifyImage || c->o->keyboard || c->o->markdownTemplate || c->o->mentionUser) return NULL;
  bool urlErr = is_url_err(err);
  if (wantMd) {
    // Fall back from Markdown (maybe with buttons) to plain text.
    QErr e2 = {0};
    res = send_once(c, false, urlErr ? sanitize_urls(chunk) : chunk, passive, false, &e2);
    if (res) {
      Jv *r = chunk_result(res, false, urlErr, passive, false);
      jv_free(res);
      return r;
    }
    if (!(c->o->trackDelivery && e2.deliveryUncertain) && !urlErr && !is_passive_limit(&e2) && is_url_err(&e2)) {
      res = send_once(c, false, sanitize_urls(chunk), passive, false, err);
      if (!res) return NULL;
      Jv *r = chunk_result(res, false, true, passive, false);
      jv_free(res);
      return r;
    }
    if (err) *err = e2;
    return NULL;
  }
  if (urlErr) {
    res = send_once(c, false, sanitize_urls(chunk), passive, false, err);
    if (!res) return NULL;
    Jv *r = chunk_result(res, false, true, passive, false);
    jv_free(res);
    return r;
  }
  return NULL;
}

#define OVERFLOW_NOTE "\n（后面还有内容，QQ 限制了回复次数，你再发一条消息我就接着发）"

// Removes every <qqbot-at-everyone .../> a model may have written.
static char *strip_at_everyone(const char *s) {
  Buf b = {0};
  for (const char *p = s; *p;) {
    if (_strnicmp(p, "<qqbot-at-everyone", 18) == 0) {
      const char *q = p + 18;
      size_t l;
      while (js_space_at(q, &l)) q += l;
      if (*q == '/') q++;
      if (*q == '>') {
        p = q + 1;
        continue;
      }
    }
    buf_putc(&b, *p++);
  }
  return tkeep(buf_take(&b));
}

typedef struct { int64_t epoch; const char *separateBackend; } ReplyContext;

static ReplyContext reply_context(const char *chatKey, const char *ref) {
  Jv *link = ledger_get(ref);
  bool bound = str_eq(jv_gets(link, "chatKey", ""), chatKey) && jv_has(link, "contextEpoch");
  const char *via = jv_gets(link, "via", "");
  const char *sep = str_eq(via, "claude") ? "claude" : str_eq(via, "deepseek") ? "deepseek" : NULL;
  ReplyContext context = {jv_geti(link, "contextEpoch", 0), sep};
  jv_free(link);
  if (!bound) {
    Jv *snapshot = state_read();
    context = (ReplyContext){jv_geti(jv_get(jv_get(snapshot, "chats"), chatKey), "contextEpoch", 0), NULL};
    jv_free(snapshot);
  }
  return context;
}

static void record_reply_context(const char *chatKey, ReplyContext context, const char *sender, const char *text, Jv *media) {
  if (context.separateBackend) {
    Jv *entry = context_entry("assistant", sender, text, media, 0);
    history_record(chatKey, context.separateBackend, context.epoch, NULL, entry);
    jv_free(entry);
    return;
  }
  Jv *state = state_begin();
  if (!state) { jv_free(media); return; }
  Jv *chat = jv_get(jv_get(state, "chats"), chatKey);
  if (chat && jv_geti(chat, "contextEpoch", 0) == context.epoch) {
    bool isText = media == NULL;
    append_chat_history(state, chatKey, "assistant", sender, text, media, NULL);
    const char *model = jv_gets(chat, "conversationModel", NULL);
    Jv *warm = model ? jv_get(jv_get(chat, "conversationsByModel"), model_session_key(model)) : NULL;
    if (warm && isText) jv_setn(warm, "lastSyncedSeq", jv_getn(chat, "historySeq", 0));
    state_commit(state);
  } else {
    bool existed = chat != NULL;
    state_abort(state);
    if (!existed) { jv_free(media); return; }
    Jv *entry = context_entry("assistant", sender, text, media, 0);
    history_record(chatKey, "agy", context.epoch, NULL, entry);
    jv_free(entry);
  }
}

Jv *qq_send(const SendOpts *o, QErr *err) {
  ReplyContext context = o->noRecordHistory ? (ReplyContext){0} : reply_context(o->chatKey, o->msgId);
  QErr local = {0};
  if (!err) err = &local;
  SendCtx c = {.o = o, .cfg = o->cfg ? o->cfg : config_load(), .senderName = o->senderName ? o->senderName : "哈基米"};
  if (!chat_endpoints(o->chatKey, o->privateTo, &c.ep, err)) return NULL;
  bool priv = o->privateTo && *o->privateTo;
  if (o->isWakeup && (!str_eq(c.ep.type, "c2c") || (o->eventId && *o->eventId))) {
    set_err(err, 0, "Wakeup messages require a C2C destination and cannot carry event_id.", NULL);
    return NULL;
  }
  c.effectiveMsgId = o->isWakeup ? NULL : priv ? (o->msgId && *o->msgId ? tdup(o->msgId) : NULL) : resolve_passive_msg_id(o->chatKey, o->msgId, o->eventId);
  c.ref = c.effectiveMsgId ? c.effectiveMsgId : (o->eventId && *o->eventId ? tdup(o->eventId) : NULL);

  char *body = strip_at_everyone(o->content ? o->content : "");
  if (o->mentionUser) {
    size_t n = strlen(o->mentionUser);
    if (!str_eq(c.ep.scope, "groups") || !n || n > 128 ||
        strspn(o->mentionUser, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") != n) {
      set_err(err, 0, "mention_user requires a group destination and a member_openid.", NULL);
      return NULL;
    }
    body = tfmt("<qqbot-at-user id=\"%s\" /> %s", o->mentionUser, body);
  }
  if (o->atEveryone && str_eq(c.ep.scope, "groups")) body = tfmt("<qqbot-at-everyone /> %s", body);
  if (!*ttrim(body)) {
    set_err(err, 0, "Cannot send an empty message to QQ.", NULL);
    return NULL;
  }
  bool hasEvent = o->eventId && *o->eventId;
  bool canProactive = !o->noProactive && !o->isWakeup && !hasEvent && proactive_allowed(c.ep.destKey);
  long slots = c.ref ? (hasEvent && !c.effectiveMsgId ? ledger_remaining(c.ref) : passive_usable(c.ref, c.ep.type)) : 1L << 30;
  bool noteOverflow = !o->trackDelivery && !o->noDeferOnLimit && !canProactive;
  size_t nChunks;
  char **chunks = split_chunks(body, noteOverflow ? 1400 - js_length(OVERFLOW_NOTE) : 1400, &nChunks);
  if (o->markdownTemplate && nChunks != 1) {
    set_err(err, 0, "A template reply needs a single short history preview in content.", NULL);
    return NULL;
  }
  size_t nowN = slots <= 0 ? 0 : (size_t)slots >= nChunks ? nChunks : (size_t)slots;
  char **nowList = chunks, **later = chunks + nowN;
  size_t laterN = nChunks - nowN;
  if (laterN > 0 && o->noDeferOnLimit) {
    set_err(err, 0, "这条 QQ 消息的回复次数（私聊 4 次、群聊 5 次）已经用完或不够用了。", NULL);
    err->code = "passive_limit";
    return NULL;
  }
  if (noteOverflow && laterN > 0 && nowN > 0) nowList[nowN - 1] = tfmt("%s%s", nowList[nowN - 1], OVERFLOW_NOTE);

  c.mdSetting = o->useMarkdown > 0 ? "true" : o->useMarkdown < 0 ? "false" : (*c.cfg->useMarkdownMode ? c.cfg->useMarkdownMode : "auto");
  c.keyboard = o->keyboard ? jv_clone(o->keyboard) : build_keyboard(o->buttons, o->nButtons, str_eq(c.ep.scope, "users"));

  Jv *results = jv_arr();
  char **unsent = later;
  size_t unsentN = laterN;
  bool passiveMode = c.ref != NULL;
  Jv *out = NULL;
  for (size_t i = 0; i < nowN; i++) {
    bool isLast = i == nowN - 1 && laterN == 0;
    Jv *r = send_chunk(&c, nowList[i], passiveMode, isLast, err);
    if (r) {
      jv_push(results, r);
      continue;
    }
    if ((o->trackDelivery && err->deliveryUncertain) || !is_passive_limit(err) || o->noDeferOnLimit) goto fail;
    // QQ says this msg_id is used up (too late or too many replies): keep what is left.
    unsentN = nowN - i + laterN;
    unsent = talloc(unsentN * sizeof *unsent);
    for (size_t k = i; k < nowN; k++) unsent[k - i] = treplace(nowList[k], OVERFLOW_NOTE, "");
    for (size_t k = 0; k < laterN; k++) unsent[nowN - i + k] = later[k];
    break;
  }

  // Out of passive replies: send the rest right away as proactive messages if QQ lets us.
  int proactiveSent = 0;
  if (unsentN > 0 && canProactive) {
    QErr pe = {0};
    for (size_t i = 0; i < unsentN; i++) {
      Jv *r = send_chunk(&c, unsent[i], false, i == unsentN - 1, &pe);
      if (!r) {
        if (o->trackDelivery) { *err = pe; goto fail; }
        break;
      }
      jv_push(results, r);
      proactiveSent++;
    }
    if ((size_t)proactiveSent == unsentN) unsentN = 0;
    else {
      unsent += proactiveSent;
      unsentN -= (size_t)proactiveSent;
      block_proactive(c.ep.destKey, pe.message ? pe.message : "");
    }
  }

  bool deferred = unsentN > 0;
  if (deferred) {
    if (o->trackDelivery) {
      if (!err->message) set_err(err, 0, "QQ 回复次数已用完，当前无法主动发送。", NULL);
      goto fail;
    }
    if (!outbox_queue(c.ep.destKey, tjoin(unsent, unsentN, "\n"), c.senderName)) {
      set_err(err, 0, results->len ? "QQ 已收到部分回复，但剩余内容保存失败。" : STATE_SAVE_ERROR, NULL);
      goto fail;
    }
    log_line("INFO", tfmt("Deferred %zu chunk(s) for %s until the next incoming message", unsentN, c.ep.destKey), NULL);
  }

  if (!o->noRecordHistory) record_reply_context(o->chatKey, context, c.senderName, body, NULL);

  out = jv_obj();
  jv_sets(out, "chatKey", o->chatKey);
  jv_sets(out, "type", c.ep.type);
  jv_sets(out, "targetId", c.ep.targetId);
  if (priv) jv_sets(out, "privateTo", o->privateTo);
  jv_set(out, "usedMsgId", c.effectiveMsgId ? jv_str(c.effectiveMsgId) : jv_null());
  jv_setn(out, "chunksSent", (double)results->len);
  jv_set(out, "results", results);
  results = NULL;
  if (proactiveSent) jv_setn(out, "proactiveChunks", proactiveSent);
  if (deferred) {
    jv_setb(out, "deferred", true);
    jv_setn(out, "deferredChunks", (double)unsentN);
    jv_sets(out, "note", "QQ 的被动回复次数或时限已用完，主动消息也发不出去，没发出的部分已存起来，用户下次发消息时会自动补发。不要重试发送。");
  }
fail:
  if (!out && o->trackDelivery && jv_len(results)) err->deliveryUncertain = true;
  jv_free(results);
  jv_free(c.keyboard);
  return out;
}

bool qq_say(const SendOpts *o) {
  QErr e = {0};
  Jv *r = qq_send(o, &e);
  if (!r) {
    log_line("ERROR", tfmt("Send to %s failed", o->chatKey), e.message);
    return false;
  }
  jv_free(r);
  return true;
}

int flush_outbox(const char *chatKey, const char *msgId, const Config *cfg, QErr *err) {
  Jv *entries = outbox_take(chatKey);
  if (!entries) { set_err(err, 0, STATE_SAVE_ERROR, NULL); return -1; }
  int n = (int)entries->len;
  if (!n) {
    jv_free(entries);
    return 0;
  }
  Buf b = {0};
  for (size_t i = 0; i < entries->len; i++) {
    Jv *e = entries->items[i];
    if (i) buf_puts(&b, "\n\n");
    const char *sn = jv_gets(e, "senderName", NULL);
    buf_printf(&b, "（补发%s刚才没送达的回复）\n%s", str_eq(sn, "Claude") ? " Claude " : str_eq(sn, "DeepSeek") ? " DeepSeek " : "", jv_gets(e, "text", ""));
  }
  char *body = tkeep(buf_take(&b));
  if (js_length(body) > 2700) body = tfmt("%s\n（太长了，后面的省略）", js_slice_units(body, 2700));
  // At most two chunks, so the new message keeps replies for its own answer.
  SendOpts o = {.chatKey = chatKey, .msgId = msgId, .content = body, .noRecordHistory = true,
                .senderName = jv_gets(entries->items[entries->len - 1], "senderName", NULL),
                .noDeferOnLimit = true, .notAnswer = true, .noProactive = true, .cfg = cfg};
  Jv *r = qq_send(&o, err);
  if (!r) {
    bool saved = true;
    for (size_t i = 0; i < entries->len; i++)
      if (!outbox_queue(chatKey, jv_gets(entries->items[i], "text", ""), jv_gets(entries->items[i], "senderName", NULL))) saved = false;
    if (!saved) set_err(err, 0, STATE_SAVE_ERROR, NULL);
    jv_free(entries);
    return -1;
  }
  jv_free(r);
  jv_free(entries);
  return n;
}

bool send_typing_notify(const char *chatKey, const char *msgId, int seconds, const Config *cfg) {
  if (!cfg) cfg = config_load();
  if (!cfg->typingNotify || !msgId || !*msgId || !str_starts(chatKey, "c2c:")) return false;
  // The indicator may use up one of the few replies; keep enough for the answer itself.
  if (ledger_remaining(msgId) < 3) return false;
  Jv *p = jv_obj();
  jv_setn(p, "msg_type", 6);
  Jv *n = jv_obj();
  jv_setn(n, "input_type", 1);
  jv_setn(n, "input_second", seconds < 5 ? 5 : seconds > 60 ? 60 : seconds);
  jv_set(p, "input_notify", n);
  jv_sets(p, "msg_id", msgId);
  int seq = ledger_next_seq(msgId);
  if (!seq) { jv_free(p); return false; }
  jv_setn(p, "msg_seq", seq);
  QErr e = {0};
  Jv *r = qq_api(tfmt("/v2/users/%s/messages", tkeep(url_encode(chatKey + 4))), "POST", p, cfg, &e);
  jv_free(p);
  if (!r) {
    log_line("INFO", tfmt("Typing notify (msg_type=6) ignored: %s", e.message), NULL);
    return false;
  }
  jv_free(r);
  ledger_mark_sent(msgId, false);
  return true;
}

bool recall_message(const char *chatKey, const char *messageId, const Config *cfg, QErr *err) {
  Endpoints ep;
  if (!chat_endpoints(chatKey, NULL, &ep, err)) return false;
  Jv *r = qq_api(tfmt("%s/%s", ep.messages, tkeep(url_encode(messageId))), "DELETE", NULL, cfg, err);
  if (!r) {
    static const char *const codes[][2] = {{"40064004", "超过 2 分钟，QQ 不允许撤回了。"},
                                          {"40064009", "这条消息已经被其他成员撤回了。"},
                                          {"40064010", "这条消息已经撤回过了。"},
                                          {"40062003", "没有权限撤回（撤回别人的消息需要机器人是群管理员）。"}};
    for (size_t i = 0; i < 4; i++)
      if (qerr_has(err, codes[i][0])) err->message = tdup(codes[i][1]);
    return false;
  }
  jv_free(r);
  Jv *s = state_begin();
  Jv *log = jv_get(jv_get(jv_get(s, "chats"), chatKey), "sentLog");
  for (size_t i = 0; i < jv_len(log); i++)
    if (str_eq(jv_gets(log->items[i], "id", NULL), messageId)) jv_setb(log->items[i], "recalled", true);
  state_commit(s);
  return true;
}

// ---------------------------------------------------------------------------------------------
// C2C streaming (stream_messages)
// ---------------------------------------------------------------------------------------------

#define STREAM_TAIL 4        // characters held back each time, so the closing chunk is never empty
#define STREAM_INTERVAL_MS 1200

struct Streamer {
  char *chatKey, *msgId, *endpoint, *senderName, *chainKey;
  char *streamId;           // NULL until QQ accepted the first chunk
  int index, refs;
  Buf pending, shown;
  char *failed;             // error message once a chunk was refused
  bool finishing, ended, timerArmed;
};

static void streamer_unref(Streamer *s) {
  if (--s->refs) return;
  free(s->chatKey);
  free(s->msgId);
  free(s->endpoint);
  free(s->senderName);
  free(s->chainKey);
  free(s->streamId);
  free(s->failed);
  buf_free(&s->pending);
  buf_free(&s->shown);
  free(s);
}

Streamer *c2c_streamer_new(const char *chatKey, const char *msgId, const char *senderName) {
  if (!str_starts(chatKey, "c2c:") || !msgId || !*msgId) return NULL;
  Streamer *s = xcalloc(1, sizeof *s);
  s->chatKey = xstrdup(chatKey);
  s->msgId = xstrdup(msgId);
  char *target = url_encode(chatKey + 4);
  s->endpoint = xasprintf("/v2/users/%s/stream_messages", target);
  free(target);
  s->senderName = xstrdup(senderName ? senderName : "Claude");
  s->chainKey = xasprintf("stream:%p", (void *)s);
  s->refs = 1;
  return s;
}

static bool stream_post(Streamer *s, const char *text, int inputState, QErr *err) {
  Jv *body = jv_obj();
  jv_sets(body, "input_mode", "append");
  jv_setn(body, "input_state", inputState);
  jv_setn(body, "index", s->index);
  jv_sets(body, "content_type", "markdown");
  jv_sets(body, "content_raw", text);
  jv_sets(body, "msg_id", s->msgId);
  int seq = ledger_next_seq(s->msgId);
  if (!seq) { jv_free(body); set_err(err, 0, STATE_SAVE_ERROR, NULL); return false; }
  jv_setn(body, "msg_seq", seq);
  if (s->streamId) jv_sets(body, "stream_msg_id", s->streamId);
  Jv *res = qq_api(s->endpoint, "POST", body, NULL, err);
  jv_free(body);
  if (!res) return false;
  s->index++;
  if (!s->streamId) {
    const char *id = jv_gets(res, "id", NULL);
    if (id && *id) s->streamId = xstrdup(id);
    ledger_mark_sent(s->msgId, true);
    if (s->streamId) record_sent(s->chatKey, s->streamId, s->senderName, text, "stream");
  }
  buf_puts(&s->shown, text);
  if (inputState == 10) s->ended = true;
  jv_free(res);
  return true;
}

static bool started(const Streamer *s) { return s->streamId != NULL; }

// Ends an open stream with whatever is safe to send; called after errors too.
static void stream_close(Streamer *s) {
  if (!started(s) || s->ended) return;
  const char *texts[] = {"", " "};
  for (int i = 0; i < 2; i++) {
    QErr e = {0};
    if (stream_post(s, texts[i], 10, &e)) return;
    log_line("INFO", tfmt("C2C stream close (%s) failed for %s: %s", i ? "\" \"" : "\"\"", s->chatKey, e.message), NULL);
  }
}

static void stream_flush(Streamer *s, int inputState) {
  RtChain *chain = rt_chain_enter(s->chainKey);
  if (!s->failed && !s->ended) {
    char *all = tdup(s->pending.p ? s->pending.p : "");
    // Mid-stream, keep a short tail so the final chunk carries text; at the end send everything.
    size_t units = js_length(all);
    char *text = inputState == 10 ? all : js_slice_units(all, units > STREAM_TAIL ? units - STREAM_TAIL : 0);
    bool skip = (!*text && inputState == 1) || (!started(s) && !*text); // nothing to show or close
    if (!skip) {
      buf_free(&s->pending);
      buf_puts(&s->pending, all + strlen(text));
      QErr e = {0};
      if (!stream_post(s, text, inputState, &e)) {
        s->failed = xstrdup(e.message ? e.message : "stream failed");
        char *rest = tfmt("%s%s", text, s->pending.p ? s->pending.p : "");
        buf_free(&s->pending);
        buf_puts(&s->pending, rest);
        log_line("INFO", tfmt("C2C stream stopped for %s: %s", s->chatKey, e.message), NULL);
        stream_close(s);
      }
    }
  }
  rt_chain_leave(chain);
}

static void stream_timer(void *p) {
  Streamer *s = p;
  rt_sleep(STREAM_INTERVAL_MS);
  s->timerArmed = false;
  if (!s->finishing) stream_flush(s, 1);
  streamer_unref(s);
}

void c2c_streamer_push(Streamer *s, const char *delta) {
  if (!s || s->finishing || s->failed || !delta || !*delta) return;
  buf_puts(&s->pending, delta);
  if (!s->timerArmed) {
    s->timerArmed = true;
    s->refs++;
    rt_spawn("qq-stream-timer", stream_timer, s);
  }
}

StreamResult c2c_streamer_finish(Streamer *s) {
  s->finishing = true;
  stream_flush(s, 10);
  if (started(s) && !s->ended) stream_close(s);
  StreamResult r = {.started = started(s), .ok = !s->failed, .closed = !started(s) || s->ended,
                    .shownText = tdup(s->shown.p ? s->shown.p : ""), .error = s->failed ? tdup(s->failed) : NULL};
  streamer_unref(s);
  return r;
}

// Nothing if the stream showed the whole final answer, the unseen tail if it stopped partway
// through it, or the whole answer if it never got to it.
char *remaining_after_stream(const char *answer, const StreamResult *shown) {
  if (!shown->started) return tdup(answer);
  const char *seen = shown->shownText ? shown->shownText : "";
  if (shown->ok && str_ends(ttrim(tcollapse_space(seen)), ttrim(tcollapse_space(answer)))) return tdup("");
  wchar_t *a = u8_to_w(answer), *s = u8_to_w(seen);
  size_t al = wcslen(a), sl = wcslen(s);
  char *out = NULL;
  for (size_t k = al < sl ? al : sl; k >= 20 && !out; k--)
    if (wmemcmp(s + sl - k, a, k) == 0) out = ttrim(wslice_u8(a, k, al));
  free(a);
  free(s);
  return out ? out : tdup(answer);
}

// ---------------------------------------------------------------------------------------------
// inbound helpers
// ---------------------------------------------------------------------------------------------

SceneExt parse_scene_ext(const Jv *scene) {
  SceneExt out = {0};
  Jv *ext = jv_get(scene, "ext");
  char *ref = NULL, *refIdx = NULL;
  for (size_t i = 0; i < jv_len(ext); i++) {
    const char *item = jv_gets(ext->items[i], NULL, NULL);
    const char *eq = item ? strchr(item, '=') : NULL;
    if (!eq || eq == item) continue;
    char *k = ttrim(tndup(item, (size_t)(eq - item))), *v = ttrim(eq + 1);
    if (str_eq(k, "msg_idx")) out.msgIdx = *v ? v : NULL;
    if (str_eq(k, "ref_msg_idx")) ref = *v ? v : NULL;
    if (str_eq(k, "ref_idx")) refIdx = *v ? v : NULL;
  }
  out.refMsgIdx = ref ? ref : refIdx;
  return out;
}

char *extract_voice_text(const Jv *attachments) {
  Buf b = {0};
  for (size_t i = 0; i < jv_len(attachments); i++) {
    Jv *a = attachments->items[i];
    const char *asr = jv_gets(a, "asr_refer_text", NULL);
    if (!str_eq(tlower(jv_gets(a, "content_type", "")), "voice") || !asr || !*asr) continue;
    char *t = ttrim(asr);
    if (!*t) continue;
    if (b.len) buf_putc(&b, ' ');
    buf_puts(&b, t);
  }
  return tkeep(buf_take(&b));
}

typedef struct {
  wchar_t *path;
  ULONGLONG mtime;
} MediaFile;

static int cmp_mtime_desc(const void *a, const void *b) {
  ULONGLONG x = ((const MediaFile *)a)->mtime, y = ((const MediaFile *)b)->mtime;
  return x > y ? -1 : x < y;
}

// Keeps the newest 80 files in data\media.
static void prune_media(void) {
  wchar_t *dir = u8_to_w(MEDIA_DIR);
  size_t n = wcslen(dir) + 4;
  wchar_t *pattern = xmalloc(n * sizeof(wchar_t));
  swprintf(pattern, n, L"%ls\\*", dir);
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(pattern, &fd);
  MediaFile *files = NULL;
  size_t count = 0, cap = 0;
  if (h != INVALID_HANDLE_VALUE) {
    do {
      if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
      if (count == cap) files = xrealloc(files, (cap = cap ? cap * 2 : 64) * sizeof *files);
      size_t pl = wcslen(dir) + wcslen(fd.cFileName) + 2;
      files[count].path = xmalloc(pl * sizeof(wchar_t));
      swprintf(files[count].path, pl, L"%ls\\%ls", dir, fd.cFileName);
      files[count].mtime = (ULONGLONG)fd.ftLastWriteTime.dwHighDateTime << 32 | fd.ftLastWriteTime.dwLowDateTime;
      count++;
    } while (FindNextFileW(h, &fd));
    FindClose(h);
  }
  if (count > 80) {
    qsort(files, count, sizeof *files, cmp_mtime_desc);
    for (size_t i = 80; i < count; i++) DeleteFileW(files[i].path);
  }
  for (size_t i = 0; i < count; i++) free(files[i].path);
  free(files);
  free(pattern);
  free(dir);
}

static char *ext_of_filename(const char *name) {
  const char *slash = strrchr(name, '/'), *bs = strrchr(name, '\\');
  const char *base = slash > bs ? slash + 1 : bs ? bs + 1 : name;
  const char *dot = strrchr(base, '.');
  if (!dot || dot == base) return tdup("");
  Buf b = {0};
  for (const char *p = dot; *p; p++) {
    char c = *p;
    if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.') buf_putc(&b, c);
  }
  return tkeep(buf_take(&b));
}

Jv *download_attachments(const Jv *attachments, const char *msgId) {
  Jv *saved = jv_arr();
  if (!jv_len(attachments)) return saved;
  const char *idSrc = msgId && *msgId ? msgId : tfmt("%lld", (long long)now_ms());
  char *safeId = tslice(tkeep(hash_hex(BCRYPT_SHA1_ALGORITHM, idSrc, strlen(idSrc))), 12);
  for (size_t i = 0; i < attachments->len; i++) {
    Jv *att = attachments->items[i];
    char *ct = tlower(jv_gets(att, "content_type", ""));
    const char *wav = jv_gets(att, "voice_wav_url", NULL);
    bool useWav = str_eq(ct, "voice") && wav && *wav; // QQ also offers a .wav copy of the .amr voice
    const char *rawUrl = useWav ? wav : jv_gets(att, "url", NULL);
    if (!rawUrl || !*rawUrl) continue;
    char *url = str_starts(rawUrl, "//") ? tfmt("https:%s", rawUrl) : tdup(rawUrl);
    char *ext = useWav ? tdup(".wav") : ext_of_filename(jv_gets(att, "filename", ""));
    if (!*ext || str_eq(ext, ".bin")) {
      ext = strstr(ct, "png") ? ".png"
            : strstr(ct, "jpeg") || strstr(ct, "jpg") ? ".jpg"
            : strstr(ct, "gif") ? ".gif"
            : strstr(ct, "webp") ? ".webp"
            : strstr(ct, "webm") ? ".webm"
            : strstr(ct, "mp4") ? (str_starts(ct, "audio") ? ".m4a" : ".mp4")
            : strstr(ct, "quicktime") ? ".mov"
            : strstr(ct, "mpeg") && str_starts(ct, "audio") ? ".mp3"
            : strstr(ct, "ogg") ? (str_starts(ct, "video") ? ".ogv" : ".ogg")
            : strstr(ct, "opus") ? ".opus"
            : strstr(ct, "aac") ? ".aac"
            : strstr(ct, "flac") ? ".flac"
            : strstr(ct, "amr") || str_eq(ct, "voice") ? ".amr"
            : strstr(ct, "wav") ? ".wav"
            : ".bin";
    }
    char *localPath = tkeep(path_join(MEDIA_DIR, tfmt("%s_%zu%s", safeId, i, ext)));
    HttpReq req = {.url = url, .timeout_ms = 15000, .maxResponseBytes = 15u*1024*1024};
    HttpResp *r = http_request(&req);
    if (!r->status) log_line("ERROR", tfmt("Failed to download QQ attachment %zu", i), r->error);
    if (r->status >= 200 && r->status < 300 && r->len <= 15 * 1024 * 1024 && file_write(localPath, r->body, r->len)) {
      Jv *e = jv_obj();
      jv_set(e, "localPath", jv_str_own(str_replace(localPath, "\\", "/")));
      const char *ctype = jv_gets(att, "content_type", NULL);
      jv_sets(e, "contentType", ctype && *ctype ? ctype : "application/octet-stream");
      const char *fn = jv_gets(att, "filename", NULL);
      jv_set(e, "filename", fn && *fn ? jv_str(fn) : jv_str_own(path_basename(localPath)));
      jv_setn(e, "size", (double)r->len);
      Jv *w = jv_get(att, "width"), *hgt = jv_get(att, "height");
      jv_set(e, "width", jv_truthy(w) ? jv_clone(w) : jv_null());
      jv_set(e, "height", jv_truthy(hgt) ? jv_clone(hgt) : jv_null());
      const char *asr = jv_gets(att, "asr_refer_text", NULL);
      if (asr && *asr) jv_sets(e, "asrText", asr);
      jv_push(saved, e);
    }
    http_resp_free(r);
  }
  prune_media();
  return saved;
}

// ---------------------------------------------------------------------------------------------
// media, cards and the Markdown image library (sendQqMedia, sendQqCard, uploadMarkdownImage)
// ---------------------------------------------------------------------------------------------

#define LIMIT_TEXT "QQ 拒绝了这次发送：这条消息的回复时限或次数已用完（60 分钟内，私聊最多 4 次、群聊最多 5 次）"


char *reply_target_msg_id(const char *chatKey, const char *msgId) {
  if (msgId && *msgId) return tdup(msgId);
  Jv *s = state_read();
  const char *last = jv_gets(jv_get(jv_get(s, "chats"), chatKey), "lastMsgId", NULL);
  char *out = last && *last ? tdup(last) : NULL;
  jv_free(s);
  return out;
}

char *client_model_id(const char *name) {
  char *n = normalize_client_name(name);
  return n ? tfmt("client:%s", n) : NULL;
}

static char *md5_hex(const void *p, size_t n) { return tkeep(hash_hex(BCRYPT_MD5_ALGORITHM, p, n)); }
static char *sha1_hex(const void *p, size_t n) { return tkeep(hash_hex(BCRYPT_SHA1_ALGORITHM, p, n)); }

// A passive reply when the message still has one, else a proactive message if QQ lets us.
static Jv *post_reply_or_proactive(const Endpoints *ep, const Jv *payload, const char *ref, const Config *cfg, bool *proactive, QErr *err) {
  *proactive = false;
  if (ref && passive_usable(ref, ep->type) > 0) {
    Jv *body = jv_clone(payload);
    jv_sets(body, "msg_id", ref);
    int seq = ledger_next_seq(ref);
    if (!seq) {
      jv_free(body);
      set_err(err, 0, STATE_SAVE_ERROR, NULL);
      return NULL;
    }
    jv_setn(body, "msg_seq", seq);
    QErr e = {0};
    Jv *res = qq_api(ep->messages, "POST", body, cfg, &e);
    jv_free(body);
    if (res) {
      ledger_mark_sent(ref, true);
      return res;
    }
    if (!is_passive_limit(&e)) {
      if (err) *err = e;
      return NULL;
    }
  }
  if (!proactive_allowed(ep->destKey)) {
    set_err(err, 0, LIMIT_TEXT "，主动消息也不可用；可以把内容写进文字回答里。", NULL);
    return NULL;
  }
  QErr e = {0};
  Jv *res = qq_api(ep->messages, "POST", payload, cfg, &e);
  if (!res) {
    block_proactive(ep->destKey, e.message ? e.message : "");
    set_err(err, 0, tfmt(LIMIT_TEXT "，主动发送也失败了：%s", tslice(e.message ? e.message : "", 160)), NULL);
    return NULL;
  }
  *proactive = true;
  return res;
}

static bool presigned_put(const char *url, const void *data, HANDLE file, size_t len, const char *contentType, uint32_t timeoutMs, char **etag, QErr *err) {
  HttpReq rq = {.method = "PUT", .url = url, .body = data, .bodyFile = file, .len = len, .timeout_ms = timeoutMs,
                .headers = contentType ? tfmt("Content-Type: %s\r\n", contentType) : NULL};
  HttpResp *r = http_request(&rq);
  bool ok = r->status >= 200 && r->status < 300;
  if (!ok) set_err(err, r->status, r->status ? tfmt("PUT failed (%d)", r->status) : (r->error ? r->error : "PUT failed"), NULL);
  if (ok && etag) {
    char *e = http_resp_header(r, "ETag");
    *etag = e ? tkeep(e) : NULL;
  }
  http_resp_free(r);
  return ok;
}

// Hash a file range with bounded memory. The prefix and full digests are computed in one pass.
static bool media_hashes(HANDLE file, size_t offset, size_t length, Jv *body, bool whole) {
  BCRYPT_ALG_HANDLE algorithms[] = {BCRYPT_MD5_ALG_HANDLE, BCRYPT_SHA1_ALG_HANDLE, BCRYPT_MD5_ALG_HANDLE};
  BCRYPT_HASH_HANDLE hashes[3] = {0};
  const char *keys[] = {"md5", "sha1", "md5_10m"};
  const DWORD sizes[] = {16, 20, 16};
  int count = whole ? 3 : 1;
  unsigned char *buffer = xmalloc(65536), digests[3][20];
  LARGE_INTEGER position = {.QuadPart = (LONGLONG)offset};
  rt_yield_begin();
  bool ok = SetFilePointerEx(file, position, NULL, FILE_BEGIN);
  for (int i = 0; i < count && ok; i++)
    ok = BCryptCreateHash(algorithms[i], &hashes[i], NULL, 0, NULL, 0, 0) == 0;
  for (size_t pos = 0; ok && pos < length;) {
    DWORD n = (DWORD)fmin(65536, (double)(length - pos)), got = 0;
    ok = ReadFile(file, buffer, n, &got, NULL) && got == n;
    for (int i = 0; ok && i < count; i++) {
      DWORD used = i < 2 ? n : pos >= 10002432 ? 0 : (DWORD)fmin(n, (double)(10002432 - pos));
      if (used) ok = BCryptHashData(hashes[i], buffer, used, 0) == 0;
    }
    pos += n;
  }
  for (int i = 0; i < count; i++) {
    if (ok) ok = BCryptFinishHash(hashes[i], digests[i], sizes[i], 0) == 0;
    if (hashes[i]) BCryptDestroyHash(hashes[i]);
  }
  rt_yield_end();
  free(buffer);
  if (ok) for (int i = 0; i < count; i++) jv_set(body, keys[i], jv_str_own(hex_of(digests[i], sizes[i])));
  return ok;
}

// Large files: upload_prepare -> PUT each part to its presigned URL -> upload_part_finish -> files.
static Jv *upload_chunked(const char *base, const char *filePath, int fileType, const Config *cfg, QErr *err) {
  wchar_t *path = u8_to_w(filePath);
  HANDLE file = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  free(path);
  LARGE_INTEGER length;
  if (file == INVALID_HANDLE_VALUE || !GetFileSizeEx(file, &length) || length.QuadPart <= 0 || length.QuadPart > MEDIA_HARD_LIMIT) {
    if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
    set_err(err, 0, "Cannot open media or file exceeds 200 MB", NULL);
    return NULL;
  }
  size_t len = (size_t)length.QuadPart;
  Jv *result = NULL, *prep = NULL;
  char *fileName = tkeep(path_basename(filePath));
  Jv *body = jv_obj();
  jv_setn(body, "file_type", fileType ? fileType : 4);
  jv_sets(body, "file_size", tfmt("%zu", len));
  jv_sets(body, "file_name", fileName);
  if (!media_hashes(file, 0, len, body, true)) {
    jv_free(body);
    set_err(err, 0, "Cannot hash local media", NULL);
    goto out;
  }
  prep = qq_api(tfmt("%s/upload_prepare", base), "POST", body, cfg, err);
  jv_free(body);
  if (!prep) goto out;
  const char *uploadId = jv_gets(prep, "upload_id", NULL);
  if (!uploadId || !*uploadId) {
    set_err(err, 0, tfmt("upload_prepare returned no upload_id: %s", tslice(tkeep(jv_stringify(prep, 0)), 200)), NULL);
    goto out;
  }
  double bs = jv_getn(prep, "block_size", 0);
  size_t blockSize = bs >= 1 ? (size_t)fmin(bs, (double)len) : 5 * 1024 * 1024;
  double rt = jv_getn(jv_get(prep, "upload_config"), "retry_times", 0);
  int retries = rt > 0 ? (int)fmax(1, fmin(5, rt)) : 3;
  Jv *parts = jv_get(prep, "parts");
  for (size_t i = 0; i < jv_len(parts); i++) {
    Jv *part = parts->items[i];
    double partIndex = jv_getn(part, "index", -1);
    if (partIndex < 0 || partIndex > (len - 1) / blockSize || floor(partIndex) != partIndex) {
      set_err(err, 0, "Invalid upload part index", NULL);
      goto out;
    }
    size_t index = (size_t)partIndex, start = index * blockSize;
    size_t n = len - start < blockSize ? len - start : blockSize;
    bool ok = false;
    for (int a = 0; a < retries && !ok; a++) {
      QErr pe = {0};
      LARGE_INTEGER pos = {.QuadPart = (LONGLONG)start};
      if (!SetFilePointerEx(file, pos, NULL, FILE_BEGIN)) {
        set_err(err, 0, "Cannot seek local media", NULL);
        goto out;
      }
      ok = presigned_put(jv_gets(part, "presigned_url", ""), NULL, file, n, NULL, 300000, NULL, &pe);
      if (!ok) set_err(err, pe.status, pe.status ? tfmt("part %zu PUT failed (%d)", index, pe.status) : pe.message, NULL);
    }
    if (!ok) goto out;
    Jv *fin = jv_obj();
    jv_sets(fin, "upload_id", uploadId);
    jv_setn(fin, "part_index", (double)index);
    jv_sets(fin, "block_size", tfmt("%zu", n));
    if (!media_hashes(file, start, n, fin, false)) {
      jv_free(fin);
      set_err(err, 0, "Cannot hash media part", NULL);
      goto out;
    }
    Jv *r = qq_api(tfmt("%s/upload_part_finish", base), "POST", fin, cfg, err);
    jv_free(fin);
    if (!r) goto out;
    jv_free(r);
  }
  Jv *files = jv_obj();
  jv_setn(files, "file_type", fileType ? fileType : 4);
  jv_sets(files, "upload_id", uploadId);
  jv_sets(files, "file_name", fileName);
  jv_setb(files, "srv_send_msg", false);
  result = qq_api(tfmt("%s/files", base), "POST", files, cfg, err);
  jv_free(files);
out:
  jv_free(prep);
  CloseHandle(file);
  return result;
}

static Jv *upload_media(const Endpoints *ep, const MediaOpts *o, int ft, const Config *cfg, QErr *err) {
  if (o->filePath && *o->filePath) {
    int64_t size = file_size(o->filePath);
    if (size < 0) {
      set_err(err, 0, tfmt("Local media file not found: %s", o->filePath), NULL);
      return NULL;
    }
    if (size > MEDIA_HARD_LIMIT) {
      set_err(err, 0, tfmt("File is %.1fMB, over QQ's 200MB limit. Compress it or share a link instead.", size / 1024.0 / 1024.0), NULL);
      return NULL;
    }
    if (size > MEDIA_UPLOAD_LIMIT) return upload_chunked(ep->base, o->filePath, ft, cfg, err);
    size_t len = 0;
    char *buf = file_read(o->filePath, &len);
    if (!buf) {
      set_err(err, 0, tfmt("Local media file not found: %s", o->filePath), NULL);
      return NULL;
    }
    Jv *body = jv_obj();
    jv_setn(body, "file_type", ft);
    jv_setb(body, "srv_send_msg", false);
    jv_set(body, "file_name", jv_str_own(path_basename(o->filePath)));
    jv_set(body, "file_data", jv_str_own(base64_encode(buf, len, false)));
    free(buf);
    Jv *r = qq_api(ep->files, "POST", body, cfg, err);
    jv_free(body);
    return r;
  }
  if (o->url && *o->url) {
    Jv *body = jv_obj();
    jv_setn(body, "file_type", ft);
    jv_setb(body, "srv_send_msg", false);
    jv_sets(body, "url", o->url);
    Jv *r = qq_api(ep->files, "POST", body, cfg, err);
    jv_free(body);
    return r;
  }
  set_err(err, 0, "Either file_path or url is required for qq_bot_send_media.", NULL);
  return NULL;
}

Jv *qq_send_media(const MediaOpts *o, QErr *err) {
  ReplyContext context = o->noRecordHistory ? (ReplyContext){0} : reply_context(o->chatKey, o->msgId);
  const Config *cfg = o->cfg ? o->cfg : config_load();
  Endpoints ep;
  if (!chat_endpoints(o->chatKey, o->privateTo, &ep, err)) return NULL;
  bool priv = o->privateTo && *o->privateTo;
  char *ref = priv ? (o->msgId && *o->msgId ? tdup(o->msgId) : NULL) : resolve_passive_msg_id(o->chatKey, o->msgId, NULL);
  if (ref && passive_usable(ref, ep.type) <= 0 && !proactive_allowed(ep.destKey)) {
    set_err(err, 0, "这条 QQ 消息的回复次数（私聊 4 次、群聊 5 次）已经用完，发不了图片/文件了；可以把内容写进文字回答里。", NULL);
    return NULL;
  }
  int asked = o->fileType ? o->fileType : 1, ft = asked;
  QErr ue = {0};
  Jv *up = upload_media(&ep, o, ft, cfg, &ue);
  // Voice must be silk for QQ; anything else still gets through as a downloadable file.
  if (!up && ft == 3 && qerr_has(&ue, "850019")) {
    ft = 4;
    ue = (QErr){0};
    up = upload_media(&ep, o, ft, cfg, &ue);
  }
  if (!up) {
    if (err) *err = ue;
    return NULL;
  }
  const char *fileInfo = jv_gets(up, "file_info", NULL);
  if (!fileInfo || !*fileInfo) {
    set_err(err, 0, tfmt("QQ files upload did not return file_info: %s", tkeep(jv_stringify(up, 0))), NULL);
    jv_free(up);
    return NULL;
  }
  Jv *payload = jv_obj(), *media = jv_obj();
  jv_setn(payload, "msg_type", 7);
  jv_sets(media, "file_info", fileInfo);
  jv_set(payload, "media", media);
  char *content = ttrim(o->content ? o->content : "");
  if (*content) jv_sets(payload, "content", content);
  bool proactive = false;
  Jv *sent = post_reply_or_proactive(&ep, payload, ref, cfg, &proactive, err);
  jv_free(payload);
  if (!sent) {
    jv_free(up);
    return NULL;
  }
  const char *shownName = o->filePath && *o->filePath ? tkeep(path_basename(o->filePath)) : o->url;
  const char *id = jv_gets(sent, "id", NULL);
  record_sent(ep.destKey, id, o->senderName ? o->senderName : "哈基米", o->content && *o->content ? o->content : shownName, "media");
  if (!o->noRecordHistory) {
    Jv *attachments = jv_arr();
    if (o->filePath && *o->filePath) jv_pushs(attachments, o->filePath);
    else if (o->url && *o->url) jv_pushs(attachments, o->url);
    record_reply_context(o->chatKey, context, o->senderName ? o->senderName : "哈基米",
                         tfmt("%s[发送媒体: %s]", o->content && *o->content ? tfmt("%s ", o->content) : "", shownName ? shownName : "undefined"), attachments);
  }
  Jv *out = jv_obj();
  jv_setb(out, "ok", true);
  jv_sets(out, "chatKey", o->chatKey);
  if (priv) jv_sets(out, "privateTo", o->privateTo);
  const char *uuid = jv_gets(up, "file_uuid", NULL);
  jv_set(out, "fileUuid", uuid && *uuid ? jv_str(uuid) : jv_null());
  jv_set(out, "id", id && *id ? jv_str(id) : jv_null());
  jv_set(out, "usedMsgId", !proactive && ref ? jv_str(ref) : jv_null());
  if (proactive) jv_setb(out, "proactive", true);
  if (sent_reference(sent)) jv_sets(out, "ref_idx", sent_reference(sent));
  if (ft != asked) jv_setn(out, "sentAsFileType", ft);
  jv_free(up);
  jv_free(sent);
  return out;
}

static bool https_url_ok(const char *v) { return !v || !*v || (_strnicmp(v, "https://", 8) == 0 && js_length(v) <= 1024); }

static Jv *fail(QErr *err, const char *message) {
  set_err(err, 0, message, NULL);
  return NULL;
}

// 图文卡片 (msg_type 8): title, description, an https link and an optional https picture.
Jv *qq_send_card(const CardOpts *o, QErr *err) {
  const Config *cfg = o->cfg ? o->cfg : config_load();
  char *t = ttrim(o->title ? o->title : ""), *d = ttrim(o->description ? o->description : "");
  size_t tl = js_length(t), dl = js_length(d);
  if (tl < 1 || tl > 50) return fail(err, "title must be 1-50 characters.");
  if (dl < 1 || dl > 200) return fail(err, "description must be 1-200 characters.");
  if (!https_url_ok(o->url)) return fail(err, "url must be an https URL of at most 1024 characters.");
  if (!https_url_ok(o->picUrl)) return fail(err, "pic_url must be an https URL of at most 1024 characters.");
  if (!o->url || !*o->url) return fail(err, "url is required.");
  Endpoints ep;
  if (!chat_endpoints(o->chatKey, o->privateTo, &ep, err)) return NULL;
  bool priv = o->privateTo && *o->privateTo;
  char *ref = priv ? (o->msgId && *o->msgId ? tdup(o->msgId) : NULL) : resolve_passive_msg_id(o->chatKey, o->msgId, NULL);
  Jv *payload = jv_obj(), *card = jv_obj(), *content = jv_obj();
  jv_setn(payload, "msg_type", 8);
  jv_sets(card, "type", "tuwen");
  jv_sets(content, "title", t);
  jv_sets(content, "description", d);
  jv_sets(content, "url", o->url);
  if (o->picUrl && *o->picUrl) jv_sets(content, "pic_url", o->picUrl);
  jv_set(card, "content", content);
  jv_set(payload, "card", card);
  bool proactive = false;
  Jv *res = post_reply_or_proactive(&ep, payload, ref, cfg, &proactive, err);
  jv_free(payload);
  if (!res) return NULL;
  const char *id = jv_gets(res, "id", NULL);
  record_sent(ep.destKey, id, o->senderName ? o->senderName : "哈基米", t, "card");
  Jv *out = jv_obj();
  jv_setb(out, "ok", true);
  jv_sets(out, "chatKey", o->chatKey);
  jv_set(out, "id", id && *id ? jv_str(id) : jv_null());
  if (sent_reference(res)) jv_sets(out, "ref_idx", sent_reference(res));
  if (proactive) jv_setb(out, "proactive", true);
  jv_free(res);
  return out;
}

// 素材管理: uploads an image once and returns a qqbot-media:// link for Markdown messages (90-day sliding TTL).
Jv *upload_markdown_image(const char *filePath, const char *alt, double width, double height, const Config *cfg, QErr *err) {
  if (!cfg) cfg = config_load();
  if (!filePath || !*filePath || !file_exists(filePath)) return fail(err, tfmt("Image not found: %s", filePath ? filePath : "undefined"));
  char *base = tkeep(path_basename(filePath));
  const char *dot = strrchr(base, '.');
  char *ext = dot ? tlower(dot) : "";
  const char *ct = str_eq(ext, ".png")                          ? "image/png"
                   : str_eq(ext, ".jpg") || str_eq(ext, ".jpeg") ? "image/jpeg"
                   : str_eq(ext, ".gif")                        ? "image/gif"
                   : str_eq(ext, ".webp")                       ? "image/webp"
                                                                : NULL;
  if (!ct) return fail(err, "Only png, jpg, gif and webp images can be uploaded.");
  size_t len = 0;
  char *buf = file_read(filePath, &len);
  if (!buf) return fail(err, tfmt("Image not found: %s", filePath));
  Jv *out = NULL, *prep = NULL, *done = NULL;
  if (len > 10 * 1024 * 1024) {
    set_err(err, 0, "Image is over the 10MB limit.", NULL);
    goto end;
  }
  Jv *body = jv_obj();
  jv_sets(body, "file_name", base);
  jv_setn(body, "file_size", (double)len);
  jv_sets(body, "content_type", ct);
  jv_sets(body, "md5", md5_hex(buf, len));
  jv_sets(body, "sha1", sha1_hex(buf, len));
  prep = qq_api("/v2/media-images/prepare", "POST", body, cfg, err);
  jv_free(body);
  if (!prep) goto end;
  const char *uploadId = jv_gets(prep, "upload_id", NULL), *presigned = jv_gets(prep, "presigned_url", NULL);
  if (!uploadId || !*uploadId || !presigned || !*presigned) {
    set_err(err, 0, tfmt("media-images/prepare failed: %s", tslice(tkeep(jv_stringify(prep, 0)), 200)), NULL);
    goto end;
  }
  char *etag = NULL;
  QErr pe = {0};
  if (!presigned_put(presigned, buf, NULL, len, ct, 120000, &etag, &pe)) {
    set_err(err, pe.status, pe.status ? tfmt("Image upload PUT failed (%d).", pe.status) : pe.message, NULL);
    goto end;
  }
  Jv *fin = jv_obj();
  jv_sets(fin, "upload_id", uploadId);
  jv_sets(fin, "md5", treplace(etag && *etag ? etag : md5_hex(buf, len), "\"", ""));
  done = qq_api("/v2/media-images/complete", "POST", fin, cfg, err);
  jv_free(fin);
  if (!done) goto end;
  const char *url = jv_gets(done, "url", NULL);
  if (!url || !*url) {
    set_err(err, 0, tfmt("media-images/complete returned no url: %s", tslice(tkeep(jv_stringify(done, 0)), 200)), NULL);
    goto end;
  }
  char w[40], h[40];
  jv_fmt_num(width, w);
  jv_fmt_num(height, h);
  char *size = tfmt("%s%s%s", width ? tfmt("#%spx", w) : "", width && height ? " " : "", height ? tfmt("#%spx", h) : "");
  char *name = alt && *alt ? tdup(alt) : (dot ? tndup(base, (size_t)(dot - base)) : base);
  name = treplace(treplace(name, "[", ""), "]", "");
  char *label = *name && *size ? tfmt("%s %s", name, size) : *name ? name : size;
  out = jv_obj();
  jv_setb(out, "ok", true);
  Jv *imageId = jv_get(done, "image_id");
  jv_set(out, "imageId", jv_truthy(imageId) ? jv_clone(imageId) : jv_null());
  jv_sets(out, "url", url);
  jv_set(out, "markdown", jv_str(tfmt("![%s](%s)", label, url)));
  Jv *ttl = jv_get(done, "ttl");
  jv_set(out, "ttlSec", jv_truthy(ttl) ? jv_clone(ttl) : jv_null());
end:
  jv_free(prep);
  jv_free(done);
  free(buf);
  return out;
}

// String.prototype.slice(0, units) on UTF-16 units, never splitting a surrogate pair.
char *tslice_units(const char *s, size_t units) { return js_slice_units(s, units); }
