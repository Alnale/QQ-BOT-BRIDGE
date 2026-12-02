// The management API behind the desktop window (port of app\console-api.mjs and the console actions
// in gateway.mjs), served on the gateway's port next to /mcp. It shows and controls the resident CLI
// processes the way an IDE shows its language servers: state, output, memory (with the child processes
// each CLI started, e.g. its own MCP servers), stop / restart / start ahead, plus each chat's model,
// the MCP clients, the settings and the gateway log.
//
// Access: only from this machine, with the same token as /mcp (Authorization: Bearer <token>).
#include "console.h"
#include "backend.h"
#include "actions.h"
#include "claude.h"
#include "cli_detect.h"
#include "fsx.h"
#include "library.h"
#include "history.h"
#include "mcp.h"
#include "menu_config.h"
#include "personas.h"
#include "rt.h"
#include "sessions.h"
#include <math.h>
#include <psapi.h>
#include <stdlib.h>
#include <string.h>
#include <tlhelp32.h>

#define GEMINI_CARRYOVER_TURNS 12
#define GWLOG_KEEP 300
#define SUB_QUEUE_LIMIT 1000
#define SUB_QUEUE_BYTES (1024u * 1024u)
#define SUB_RESYNC_AFTER 200
#define DELTA_BATCH_BYTES 4096
#define DELTA_BATCH_MS 20

static int64_t g_startedAt;
static Jv *g_gwlog; // the last lines the gateway logged

// ---- live events: each listener (an /api/events connection, the desktop window) has its own queue,
// drained by its own task ----

typedef struct {
  const char *type; // static event name
  char *json;
  size_t bytes, refs;
} Event;

typedef struct SubEntry {
  Event *event;
  struct SubEntry *next;
} SubEntry;

typedef struct Sub {
  SubEntry *head, **tail;
  size_t entries, bytes;
  RtSignal sig;
  bool changePending;
  uint64_t changeAt;
  unsigned dropped;      // delta events dropped since the last resync
  bool resyncPending;    // the next turn of the loop sends a fresh snapshot
  struct Sub *next;
} Sub;

static Sub *g_subs;
static Buf g_delta;
static char *g_deltaId;
static uint64_t g_deltaAt;

static Event *event_new(const char *type, const Jv *data) {
  char *json = jv_stringify(data, 0);
  Event *e = xmalloc(sizeof *e);
  *e = (Event){.type = type, .json = json, .bytes = strlen(json) + 1 + sizeof(SubEntry) + sizeof(Event), .refs = 1};
  return e;
}

static void event_unref(Event *e) {
  if (--e->refs) return;
  free(e->json);
  free(e);
}

static Event *sub_remove(Sub *s, SubEntry **link) {
  SubEntry *entry = *link;
  Event *e = entry->event;
  *link = entry->next;
  if (!*link) s->tail = link;
  s->entries--;
  s->bytes -= e->bytes;
  free(entry);
  return e;
}

static void sub_drop(Sub *s) {
  if (++s->dropped >= SUB_RESYNC_AFTER) s->resyncPending = true;
}

// Keeps a slow subscriber's queue bounded: the oldest delta events go first, and once enough were
// dropped the loop below sends it a snapshot instead (the missing deltas are no longer useful).
static void sub_trim(Sub *s) {
  while (s->entries > SUB_QUEUE_LIMIT || s->bytes > SUB_QUEUE_BYTES) {
    SubEntry **victim = &s->head;
    while (*victim && !str_eq((*victim)->event->type, "delta")) victim = &(*victim)->next;
    event_unref(sub_remove(s, *victim ? victim : &s->head));
    sub_drop(s);
  }
}

static void sub_send(Sub *s, Event *e) {
  if (e->bytes <= SUB_QUEUE_BYTES) {
    SubEntry *entry = xmalloc(sizeof *entry);
    *entry = (SubEntry){.event = e};
    e->refs++;
    *s->tail = entry;
    s->tail = &entry->next;
    s->entries++;
    s->bytes += e->bytes;
    sub_trim(s);
  } else {
    s->resyncPending = true;
  }
  rt_signal(&s->sig);
}

static void publish(const char *type, const Jv *data) {
  if (!g_subs) return;
  Event *e = event_new(type, data);
  for (Sub *s = g_subs; s; s = s->next) sub_send(s, e);
  event_unref(e);
}

static void publish_delta(const char *id, const char *text, size_t len) {
  Jv *o = jv_obj();
  jv_sets(o, "id", id);
  jv_set(o, "text", jv_strn(text, len));
  publish("delta", o);
  jv_free(o);
}

static void flush_delta(void) {
  if (!g_delta.len) return;
  if (g_subs) publish_delta(g_deltaId, g_delta.p, g_delta.len);
  g_delta.len = 0;
  g_delta.p[0] = 0;
  free(g_deltaId);
  g_deltaId = NULL;
  g_deltaAt = 0;
}

static void broadcast(const char *type, const Jv *data) {
  flush_delta();
  publish(type, data);
}

void console_library_changed(const char *kind) {
  if (!g_subs) return;
  Jv *data = jv_str(kind);
  broadcast("library", data);
  jv_free(data);
}

void console_personas_changed(void) {
  if (!g_subs) return;
  Jv *data = jv_obj();
  broadcast("personas", data);
  jv_free(data);
}

void console_chats_changed(void) {
  if (!g_subs) return;
  Jv *data = jv_obj();
  broadcast("chats", data);
  jv_free(data);
}

static void on_change(void) {
  flush_delta();
  for (Sub *s = g_subs; s; s = s->next) {
    if (s->changePending) continue;
    s->changePending = true;
    s->changeAt = mono_ms() + 150;
    rt_signal(&s->sig);
  }
}

static void on_log(const char *id, const Jv *entry) {
  if (!g_subs) return;
  Jv *o = jv_obj();
  jv_sets(o, "id", id);
  jv_set(o, "entry", jv_clone(entry));
  broadcast("log", o);
  jv_free(o);
}

static void on_delta(const char *id, const char *text) {
  size_t len = strlen(text);
  if (!g_subs || !len) return;
  if (g_delta.len && (!str_eq(g_deltaId, id) || len > DELTA_BATCH_BYTES - g_delta.len)) flush_delta();
  while (len > DELTA_BATCH_BYTES) {
    size_t n = DELTA_BATCH_BYTES;
    while (n && ((unsigned char)text[n] & 0xC0) == 0x80) n--;
    if (!n) n = DELTA_BATCH_BYTES;
    publish_delta(id, text, n);
    text += n;
    len -= n;
  }
  if (!g_delta.len) {
    g_deltaId = xstrdup(id);
    g_deltaAt = mono_ms() + DELTA_BATCH_MS;
    for (Sub *s = g_subs; s; s = s->next) rt_signal(&s->sig);
  }
  buf_put(&g_delta, text, len);
}

static void on_gateway_log(const char *level, const char *message, const char *extra, int64_t at) {
  if (!str_eq(level, "INFO") && !str_eq(level, "ERROR")) return;
  Jv *line = jv_obj();
  jv_setn(line, "ts", (double)at);
  jv_sets(line, "level", level);
  jv_sets(line, "msg", message);
  if (extra) jv_sets(line, "extra", extra);
  broadcast("gwlog", line);
  jv_push(g_gwlog, line);
  while (g_gwlog->len > GWLOG_KEEP) jv_free(jv_remove(g_gwlog, 0));
}

void console_init(void) {
  g_startedAt = now_ms();
  g_gwlog = jv_arr();
  log_listener = on_gateway_log;
  cli_on_change = on_change;
  cli_on_log = on_log;
  cli_on_delta = on_delta;
}

// ---- views ----

static Jv *overview(void) {
  Jv *o = jv_obj();
  jv_sets(o, "version", GATEWAY_VERSION);
  jv_set(o, "gateway", state_gateway_read());
  jv_setn(o, "consoleUptimeSec", llround((now_ms() - g_startedAt) / 1000.0));
  const char *url = mcp_url();
  jv_set(o, "mcpUrl", url ? jv_str(url) : jv_null());
  jv_set(o, "clients", client_summary());
  int64_t idleMs;
  int max;
  cli_get_policy(&idleMs, &max);
  Jv *settings = jv_obj();
  jv_setn(settings, "idleMinutes", llround(idleMs / 60000.0));
  jv_setn(settings, "maxResident", max);
  jv_set(o, "settings", settings);
  jv_set(o, "backends", cli_detect_status_json(NULL));
  jv_setn(o, "live", cli_live_count());
  return o;
}

static Jv *error_body(const char *message) {
  Jv *o = jv_obj();
  jv_sets(o, "error", message);
  return o;
}

static Jv *credentials_view(bool reveal) {
  const Config *cfg = config_load();
  bool has = *cfg->appSecret;
  Jv *o = jv_obj();
  jv_sets(o, "appId", cfg->appId);
  jv_sets(o, "ownerOpenid", cfg->ownerOpenid);
  jv_setb(o, "hasAppSecret", has);
  jv_setb(o, "savedLocally", cfg->credentialVersion && !cfg->credentialsUnreadable);
  jv_setb(o, "unreadable", cfg->credentialsUnreadable);
  if (!cfg->credentialVersion) jv_sets(o, "envPath", cfg->activeEnvPath);
  // Keep the legacy reveal endpoint for .env users. Desktop-saved secrets are write-only to clients.
  if (reveal && !cfg->credentialVersion) jv_sets(o, "appSecret", cfg->appSecret);
  jv_sets(o, "appSecretMasked", has ? "••••••••••••••••" : "");
  return o;
}

static bool credential_text(const char *value, size_t limit) {
  if (strlen(value) > limit) return false;
  for (const unsigned char *p = (const unsigned char *)value; *p; p++)
    if (*p < 33 || *p > 126) return false;
  return true;
}

static const char *credential_pair(const Config *cfg, const Jv *draft, const char **appId, const char **secret) {
  *appId = ttrim(jv_gets(draft, "appId", cfg->appId));
  *secret = ttrim(jv_gets(draft, "appSecret", ""));
  if (!**secret && str_eq(*appId, cfg->appId)) *secret = cfg->appSecret;
  if (!**appId || !credential_text(*appId, 256)) return "请输入有效的 AppID。";
  if (!**secret || !credential_text(*secret, 512)) return "请输入有效的 AppSecret。更换 AppID 时需填写对应的新密钥。";
  return NULL;
}

Jv *console_verify_credentials(const Jv *draft) {
  const char *appId, *secret;
  const char *error = credential_pair(config_load(), draft, &appId, &secret);
  QErr e = {0};
  bool ok = !error && qq_verify_token(appId, secret, &e);
  Jv *o = jv_obj();
  jv_sets(o, "appId", appId);
  jv_setb(o, "ok", ok);
  if (!ok) jv_sets(o, "error", error ? error : e.status ? e.message : "无法连接 QQ 凭证服务，请检查网络后重试。");
  return o;
}

int console_save_credentials(const Jv *draft, Jv **out) {
  const Config *cfg = config_load();
  const char *appId, *secret;
  const char *error = credential_pair(cfg, draft, &appId, &secret);
  const char *owner = ttrim(jv_gets(draft, "ownerOpenid", str_eq(appId, cfg->appId) ? cfg->ownerOpenid : ""));
  if (!error && !credential_text(owner, 256)) error = "主人 OpenID 格式不正确。";
  if (error) {
    *out = error_body(error);
    return 400;
  }
  if (!config_save_credentials(appId, secret, owner)) {
    *out = error_body("无法加密或写入凭证，请检查数据文件夹的写入权限。");
    return 500;
  }
  *out = credentials_view(false);
  jv_setb(*out, "ok", true);
  return 200;
}

static int cmp_updated_desc(const void *a, const void *b) {
  double x = jv_getn(*(Jv *const *)a, "updatedAt", 0), y = jv_getn(*(Jv *const *)b, "updatedAt", 0);
  return x < y ? 1 : x > y ? -1 : 0;
}

// QQ sends emoji as <faceType=..,faceId=..> markup.
static char *faces_to_text(const char *s) {
  Buf b = {0};
  while (*s) {
    const char *end;
    if (str_starts(s, "<faceType=") && (end = strchr(s, '>'))) {
      buf_puts(&b, "[表情]");
      s = end + 1;
    } else {
      buf_putc(&b, *s++);
    }
  }
  return tkeep(b.p ? buf_take(&b) : xstrdup(""));
}

static Jv *chats_view(void) {
  Jv *state = state_read(), *sessions = cli_list(), *chats = jv_get(state, "chats");
  const Config *cfg = config_load();
  size_t n = jv_len(chats);
  Jv **rows = talloc((n + 1) * sizeof *rows);
  for (size_t i = 0; i < n; i++) {
    rows[i] = chats->items[i];
    jv_sets(rows[i], "\x01key", chats->keys[i]); // remember the key through the sort
  }
  for (size_t i = 1; i < n; i++) { // stable, like Array.prototype.sort
    Jv *x = rows[i];
    size_t j = i;
    while (j > 0 && cmp_updated_desc(&rows[j - 1], &x) > 0) rows[j] = rows[j - 1], j--;
    rows[j] = x;
  }
  Jv *out = jv_arr();
  for (size_t i = 0; i < n && i < 50; i++) {
    Jv *c = rows[i];
    const char *chatKey = jv_gets(c, "\x01key", "");
    char *model = effective_model(state, cfg, chatKey);
    char *lockedBy = model_lock_client(state, chatKey);
    const char *backend = backend_of(model);
    Jv *live = NULL;
    for (size_t k = 0; k < sessions->len && !live; k++) {
      Jv *s = sessions->items[k];
      if (str_eq(jv_gets(s, "chatKey", NULL), chatKey) && str_eq(jv_gets(s, "backend", NULL), backend) && !str_eq(jv_gets(s, "state", NULL), "exited")) live = s;
    }
    Jv *o = jv_obj();
    const char *colon = strchr(chatKey, ':');
    const char *tid = jv_gets(c, "targetId", NULL);
    if (!tid || !*tid) tid = colon ? colon + 1 : chatKey;
    bool isGroup = str_starts(chatKey, "group:");
    const char *gname = isGroup ? jv_gets(c, "groupName", NULL) : NULL;
    int64_t gmembers = isGroup ? jv_geti(c, "groupMemberNum", 0) : 0;
    if (isGroup && (!gname || !*gname || now_ms() - (int64_t)jv_getn(c, "groupInfoAt", 0) > 6LL * 60 * 60 * 1000)) {
      group_info_refresh_async(tid);
    }
    const char *lastSender = jv_gets(c, "lastSender", NULL);
    const char *lastSenderName = NULL;
    if (lastSender && *lastSender) {
      lastSenderName = jv_gets(jv_get(state, "memberNicks"), lastSender, NULL);
      if (!lastSenderName || !*lastSenderName) lastSenderName = jv_gets(jv_get(c, "memberNames"), lastSender, NULL);
    }
    jv_sets(o, "chatKey", chatKey);
    jv_sets(o, "targetId", tid);
    jv_sets(o, "label", chat_label(chatKey));
    if (gname && *gname) jv_sets(o, "groupName", gname);
    if (gmembers > 0) jv_setn(o, "groupMemberNum", (double)gmembers);
    if (lastSenderName && *lastSenderName) jv_sets(o, "lastSenderName", lastSenderName);
    if (jv_get(c, "type")) jv_set(o, "type", jv_clone(jv_get(c, "type")));
    jv_sets(o, "model", model);
    jv_sets(o, "modelLabel", effective_model_label(state, cfg, chatKey));
    jv_setb(o, "pinned", jv_truthy(jv_get(c, "model")));
    jv_sets(o, "backend", backend);
    if (lockedBy) {
      char *base = effective_model_base(state, cfg, chatKey);
      jv_setb(o, "locked", true);
      jv_sets(o, "lockedBy", lockedBy);
      jv_sets(o, "baseModel", base);
      jv_sets(o, "baseModelLabel", format_model_label(base));
    }
    const char *lp = jv_gets(c, "lastPreview", NULL);
    jv_sets(o, "lastPreview", faces_to_text(lp ? lp : ""));
    double up = jv_getn(c, "updatedAt", 0);
    jv_set(o, "updatedAt", up ? jv_num(up) : jv_null());
    if (live) {
      Jv *s = jv_obj();
      jv_set(s, "id", jv_clone(jv_get(live, "id")));
      jv_set(s, "state", jv_clone(jv_get(live, "state")));
      jv_set(o, "session", s);
    } else {
      jv_setnull(o, "session");
    }
    jv_push(out, o);
  }
  jv_free(sessions);
  jv_free(state);
  return out;
}

// Memory and child processes of each CLI, from one process snapshot, cached for a few seconds.
typedef struct {
  DWORD pid, parent;
  char *name;
} Proc;

static Proc *g_procs;
static size_t g_nProcs;
static uint64_t g_procsAt;
// Indices into g_procs sorted by pid and by parent pid: the tree walk then costs O(n log n)
// instead of scanning the whole table once per process.
static size_t *g_byPid, *g_byParent;

static int cmp_by_pid(const void *a, const void *b) {
  DWORD x = g_procs[*(const size_t *)a].pid, y = g_procs[*(const size_t *)b].pid;
  return x < y ? -1 : x > y;
}

static int cmp_by_parent(const void *a, const void *b) {
  DWORD x = g_procs[*(const size_t *)a].parent, y = g_procs[*(const size_t *)b].parent;
  return x < y ? -1 : x > y;
}

static void process_table(void) {
  if (g_procs && mono_ms() - g_procsAt < 4000) return;
  for (size_t i = 0; i < g_nProcs; i++) free(g_procs[i].name);
  free(g_procs);
  free(g_byPid);
  free(g_byParent);
  g_procs = NULL;
  g_byPid = g_byParent = NULL;
  g_nProcs = 0;
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return;
  PROCESSENTRY32W pe = {.dwSize = sizeof pe};
  size_t cap = 0;
  for (BOOL ok = Process32FirstW(snap, &pe); ok; ok = Process32NextW(snap, &pe)) {
    if (g_nProcs == cap) g_procs = xrealloc(g_procs, (cap = cap ? cap * 2 : 256) * sizeof *g_procs);
    g_procs[g_nProcs++] = (Proc){pe.th32ProcessID, pe.th32ParentProcessID, w_to_u8(pe.szExeFile)};
  }
  CloseHandle(snap);
  g_byPid = xmalloc(g_nProcs * sizeof *g_byPid);
  g_byParent = xmalloc(g_nProcs * sizeof *g_byParent);
  for (size_t i = 0; i < g_nProcs; i++) g_byPid[i] = g_byParent[i] = i;
  qsort(g_byPid, g_nProcs, sizeof *g_byPid, cmp_by_pid);
  qsort(g_byParent, g_nProcs, sizeof *g_byParent, cmp_by_parent);
  g_procsAt = mono_ms();
}

// First position in g_byPid whose pid is >= `pid`.
static size_t pid_lower(DWORD pid) {
  size_t lo = 0, hi = g_nProcs;
  while (lo < hi) {
    size_t mid = lo + (hi - lo) / 2;
    if (g_procs[g_byPid[mid]].pid < pid) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Range of g_byParent whose parent pid equals `parent`.
static size_t parent_lower(DWORD parent) {
  size_t lo = 0, hi = g_nProcs;
  while (lo < hi) {
    size_t mid = lo + (hi - lo) / 2;
    if (g_procs[g_byParent[mid]].parent < parent) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

static size_t parent_upper(DWORD parent) {
  size_t lo = 0, hi = g_nProcs;
  while (lo < hi) {
    size_t mid = lo + (hi - lo) / 2;
    if (g_procs[g_byParent[mid]].parent <= parent) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

static double working_set(DWORD pid) {
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!h) return 0;
  PROCESS_MEMORY_COUNTERS pmc = {.cb = sizeof pmc};
  double bytes = K32GetProcessMemoryInfo(h, &pmc, sizeof pmc) ? (double)pmc.WorkingSetSize : 0;
  CloseHandle(h);
  return bytes;
}

static void walk(DWORD pid, int depth, double *bytes, Jv *children) {
  size_t at = pid_lower(pid);
  if (at < g_nProcs && g_procs[g_byPid[at]].pid == pid) {
    double ws = working_set(pid);
    *bytes += ws;
    if (depth > 0) {
      Jv *c = jv_obj();
      jv_setn(c, "pid", pid);
      jv_sets(c, "name", g_procs[g_byPid[at]].name);
      jv_setn(c, "mb", llround(ws / 1048576));
      jv_push(children, c);
    }
  }
  if (depth > 16) return;
  for (size_t k = parent_lower(pid), end = parent_upper(pid); k < end; k++) {
    size_t i = g_byParent[k];
    if (g_procs[i].pid != pid) walk(g_procs[i].pid, depth + 1, bytes, children);
  }
}

static Jv *tree_stats(double pid) {
  if (!pid) return jv_null();
  size_t at = pid_lower((DWORD)pid);
  if (at >= g_nProcs || g_procs[g_byPid[at]].pid != (DWORD)pid) return jv_null();
  double bytes = 0;
  Jv *children = jv_arr(), *o = jv_obj();
  walk((DWORD)pid, 0, &bytes, children);
  jv_setn(o, "memoryMb", llround(bytes / 1048576));
  jv_set(o, "children", children);
  return o;
}

static Jv *sessions_with_stats(void) {
  process_table();
  Jv *list = cli_list();
  for (size_t i = 0; i < list->len; i++) {
    Jv *s = list->items[i];
    jv_set(s, "stats", str_eq(jv_gets(s, "state", NULL), "exited") ? jv_null() : tree_stats(jv_getn(s, "pid", 0)));
  }
  return list;
}

// ---- actions ----

static Jv *fail(const char *error) {
  Jv *o = jv_obj();
  jv_setb(o, "ok", false);
  jv_sets(o, "error", error);
  return o;
}

static bool chat_exists(const char *chatKey) {
  Jv *s = state_read();
  bool ok = chatKey && jv_get(jv_get(s, "chats"), chatKey);
  jv_free(s);
  return ok;
}

static Jv *set_default_model(const char *modelInput) {
  char *raw = ttrim(modelInput ? modelInput : "");
  bool reset = !*raw || str_eq(tlower(raw), "default") || str_eq(tlower(raw), "auto");
  Resolved r = {0};
  if (!reset) {
    r = resolve_model_input(raw);
    if (!r.found || r.error || !r.modelId) return fail(r.error ? r.error : tfmt("没认出模型 \"%s\"", raw));
  }
  Jv *s = state_begin();
  if (!s) return fail(STATE_SAVE_ERROR);
  if (reset) jv_setnull(s, "defaultModel");
  else jv_sets(s, "defaultModel", r.modelId);
  if (!state_commit(s)) return fail(STATE_SAVE_ERROR);
  Jv *o = cli_detect_status_json(NULL);
  log_line("INFO", tfmt("Console set default model to %s%s", jv_gets(o, "defaultModel", ""), reset ? " (auto)" : ""), NULL);
  on_change();
  jv_setb(o, "ok", true);
  return o;
}

static Jv *set_chat_model(const char *chatKey, const char *modelInput) {
  if (!chat_exists(chatKey)) return fail(tfmt("没有这个聊天：%s", chatKey ? chatKey : "undefined"));
  Resolved r = resolve_model_input(modelInput && *modelInput ? modelInput : "default");
  if (!r.found || r.error) return fail(r.error ? r.error : tfmt("没认出模型 \"%s\"", modelInput ? modelInput : "undefined"));
  Jv *s = state_begin();
  if (!s) return fail(STATE_SAVE_ERROR);
  Jv *chat = jv_get(jv_get(s, "chats"), chatKey);
  jv_del(chat, "modelLock");
  if (r.modelId) jv_sets(chat, "model", r.modelId);
  else jv_del(chat, "model");
  jv_setn(chat, "updatedAt", (double)now_ms());
  if (!state_commit(s)) return fail(STATE_SAVE_ERROR);
  s = state_read();
  char *now = effective_model(s, config_load(), chatKey);
  jv_free(s);
  log_line("INFO", tfmt("Console set %s to %s", chatKey, now), NULL);
  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  jv_sets(o, "model", now);
  jv_sets(o, "modelLabel", format_model_label(now));
  jv_sets(o, "backend", backend_of(now));
  return o;
}

// Lift a temporary MCP takeover; the chat's own model (if any) takes effect again.
static Jv *unlock_chat(const char *chatKey) {
  if (!chat_exists(chatKey)) return fail(tfmt("没有这个聊天：%s", chatKey ? chatKey : "undefined"));
  char *was = NULL;
  if (!clear_model_lock(chatKey, NULL, &was)) return fail(STATE_SAVE_ERROR);
  Jv *s = state_read();
  char *now = effective_model(s, config_load(), chatKey);
  jv_free(s);
  log_line("INFO", tfmt("Console released %s from %s", chatKey, was ? was : "no client"), NULL);
  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  jv_setb(o, "unlocked", was != NULL);
  if (was) jv_sets(o, "unlockedFrom", was);
  jv_sets(o, "model", now);
  jv_sets(o, "modelLabel", format_model_label(now));
  jv_sets(o, "backend", backend_of(now));
  free(was);
  return o;
}

typedef struct {
  char *sessionId, *chatKey, *modelKey;
  int64_t contextEpoch;
} WarmWatch;

// A new Gemini conversation started ahead: remember it once agy names it, with the recent turns still
// to catch up on.
static void warm_watch(void *p) {
  WarmWatch *w = p;
  for (int i = 0; i < 6000; i++) {
    Jv *info = cli_info(w->sessionId);
    const char *conv = jv_gets(info, "convId", NULL);
    bool exited = !info || str_eq(jv_gets(info, "state", NULL), "exited");
    bool committed = false;
    if (conv && *conv) {
      Jv *s = state_begin();
      Jv *c = jv_get(jv_get(s, "chats"), w->chatKey);
      if (c && jv_geti(c, "contextEpoch", 0) == w->contextEpoch) {
        Jv *e = jv_obj();
        jv_sets(e, "convId", conv);
        jv_setn(e, "lastSyncedSeq", fmax(0, jv_getn(c, "historySeq", 0) - GEMINI_CARRYOVER_TURNS));
        jv_set(jv_child(c, "conversationsByModel"), w->modelKey, e);
      }
      committed = state_commit(s);
    }
    jv_free(info);
    if (committed || exited) break;
    tmp_reset();
    rt_sleep(100);
  }
  free(w->sessionId);
  free(w->chatKey);
  free(w->modelKey);
  free(w);
}

// Starts the chat's CLI before its next message, on the session that message would use.
static Jv *warm_chat(const char *chatKey) {
  const Config *cfg = config_load();
  if (!chat_exists(chatKey)) return fail(tfmt("没有这个聊天：%s", chatKey ? chatKey : "undefined"));
  Jv *state = state_read();
  char *model = effective_model(state, cfg, chatKey);
  const char *backend = backend_of(model);
  char *label = chat_label(chatKey);
  Jv *info = NULL;
  if (str_eq(backend, "client")) {
    jv_free(state);
    return fail("这个聊天交给了 MCP 客户端，没有要启动的 CLI。");
  }
  if (str_eq(backend, "claude")) {
    ClaudeModelInfo ci;
    claude_model_info(model, &ci);
    Jv *store = claude_store_get(chatKey);
    Jv *existing = jv_get(jv_get(store, "sessions"), ci.sessionKey);
    const char *ec = jv_gets(existing, "convId", NULL);
    char *convId = ec && *ec ? tdup(ec) : tkeep(uuid_v4());
    if (!existing && !claude_store_prepare(chatKey, ci.sessionKey, convId, 12)) { jv_free(store); jv_free(state); return fail(STATE_SAVE_ERROR); }
    CliRunOpts o = {.backend = "claude", .chatKey = chatKey, .model = model, .convId = convId, .resume = existing != NULL, .cfg = cfg, .label = label};
    info = cli_warm(&o);
    jv_free(store);
  } else if (str_eq(backend, "deepseek")) {
    ClaudeModelInfo di;
    deepseek_model_info(model, &di);
    Jv *store = deepseek_store_get(chatKey);
    Jv *existing = jv_get(jv_get(store, "sessions"), di.sessionKey);
    const char *ec = jv_gets(existing, "convId", NULL);
    bool resume = ec && *ec;
    CliRunOpts o = {.backend = "deepseek", .chatKey = chatKey, .model = model, .convId = resume ? ec : NULL, .resume = resume, .fresh = !resume, .cfg = cfg, .label = label};
    info = cli_warm(&o);
    jv_free(store);
  } else {
    const char *modelKey = model_session_key(model);
    Jv *byModel = jv_get(jv_get(jv_get(state, "chats"), chatKey), "conversationsByModel");
    const char *conv = jv_gets(jv_get(byModel, modelKey), "convId", NULL);
    if (!conv && *model) conv = jv_gets(jv_get(byModel, model), "convId", NULL); // saved per tier, before families
    bool fresh = !conv || !*conv;
    CliRunOpts o = {.backend = "agy", .chatKey = chatKey, .model = *model ? model : NULL, .convId = fresh ? NULL : conv, .fresh = fresh, .cfg = cfg, .label = label};
    info = cli_warm(&o);
    if (fresh && info) {
      WarmWatch *w = xmalloc(sizeof *w);
      w->sessionId = xstrdup(jv_gets(info, "id", ""));
      w->chatKey = xstrdup(chatKey);
      w->modelKey = xstrdup(modelKey);
      w->contextEpoch = jv_geti(jv_get(jv_get(state, "chats"), chatKey), "contextEpoch", 0);
      rt_spawn("console-warm", warm_watch, w);
    }
  }
  jv_free(state);
  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  jv_set(o, "session", info ? info : jv_null());
  return o;
}

// ---- HTTP ----

static void json(HttpIn *req, int status, Jv *body /*consumed*/) {
  http_respond_json(req, status, body, "cache-control: no-store\r\n");
  jv_free(body);
}

static Event *view_event(const char *type, Jv *view) {
  Event *e = event_new(type, view);
  jv_free(view);
  return e;
}

static bool sub_snapshot(Sub *s, const EventSink *sink, bool initial) {
  Event *ov = view_event("overview", overview());
  Event *list = view_event("sessions", cli_list());
  Event *first = initial ? ov : list, *second = initial ? list : ov;
  bool ok = true;
  if (sink) {
    // Initial and recovery snapshots can be larger than the event backlog budget.
    ok = sink->send(sink->ctx, first->type, first->json) && sink->send(sink->ctx, second->type, second->json);
  } else {
    sub_send(s, first);
    sub_send(s, second);
  }
  event_unref(ov);
  event_unref(list);
  return ok;
}

void console_events(const EventSink *sink) {
  Sub *s = xcalloc(1, sizeof *s);
  s->tail = &s->head;
  rt_signal_init(&s->sig);
  flush_delta();
  s->next = g_subs;
  g_subs = s;
  bool connected = sub_snapshot(s, sink, true);
  tmp_reset();
  uint64_t nextPing = mono_ms() + 20000;
  while (connected) {
    uint64_t now = mono_ms();
    if (g_deltaAt && now >= g_deltaAt) flush_delta();
    if (s->resyncPending) {
      s->resyncPending = false;
      s->dropped = 0;
      for (SubEntry **link = &s->head; *link;) {
        const char *type = (*link)->event->type;
        if (str_eq(type, "sessions") || str_eq(type, "overview")) event_unref(sub_remove(s, link));
        else link = &(*link)->next;
      }
      connected = sub_snapshot(s, sink, false);
      tmp_reset();
      continue;
    }
    if (s->changePending && now >= s->changeAt) {
      s->changePending = false;
      sub_snapshot(s, NULL, false);
      tmp_reset();
      continue;
    }
    if (now >= nextPing) {
      if (sink->ping && !sink->ping(sink->ctx)) break;
      nextPing = now + 20000;
    }
    if (s->head) {
      Event *e = sub_remove(s, &s->head);
      connected = sink->send(sink->ctx, e->type, e->json); // may yield
      event_unref(e);
      tmp_reset();
      continue;
    }
    if (sink->gone && sink->gone(sink->ctx)) break;
    uint64_t wake = nextPing;
    if (s->changePending && s->changeAt < wake) wake = s->changeAt;
    if (g_deltaAt && g_deltaAt < wake) wake = g_deltaAt;
    uint64_t left = wake > now ? wake - now : 0;
    rt_wait(&s->sig, s->sig.gen, (uint32_t)(left < 1000 ? left : 1000));
    tmp_reset();
  }
  for (Sub **p = &g_subs; *p; p = &(*p)->next)
    if (*p == s) {
      *p = s->next;
      break;
    }
  while (s->head) event_unref(sub_remove(s, &s->head));
  free(s);
  if (!g_subs) {
    flush_delta();
    buf_free(&g_delta);
  }
}

// Server-sent events over an HTTP connection.
static bool sse_send(void *ctx, const char *event, const char *json) {
  char *text = tfmt("event: %s\ndata: %s\n\n", event, json);
  return http_stream_write(ctx, text, strlen(text));
}
static bool sse_ping(void *ctx) { return http_stream_write(ctx, ": ping\n\n", 8); }
static bool sse_gone(void *ctx) { return http_peer_gone(ctx); }

static void events(HttpIn *req) {
  if (!http_stream_begin(req, 200, "text/event-stream; charset=utf-8", NULL)) return;
  EventSink sink = {sse_send, sse_ping, sse_gone, req};
  console_events(&sink);
}

static bool same_token(const char *given, const char *token) {
  size_t a = strlen(given), b = strlen(token);
  if (a != b) return false;
  unsigned char diff = 0;
  for (size_t i = 0; i < a; i++) diff |= (unsigned char)(given[i] ^ token[i]);
  return diff == 0;
}

static bool origin_allowed(const char *origin) {
  if (!origin || !*origin) return true;
  char *o = tlower(origin);
  const char *rest = str_starts(o, "http://") ? o + 7 : str_starts(o, "https://") ? o + 8 : NULL;
  if (!rest) return false;
  static const char *const hosts[] = {"localhost", "127.0.0.1", "[::1]"};
  for (size_t i = 0; i < 3; i++) {
    size_t l = strlen(hosts[i]);
    if (strncmp(rest, hosts[i], l) != 0) continue;
    const char *p = rest + l;
    if (!*p) return true;
    if (*p++ != ':' || !*p) return false;
    while (*p >= '0' && *p <= '9') p++;
    return !*p;
  }
  return false;
}

// One API call, from HTTP or from the desktop window. body: the parsed JSON body (NULL: none).
// Returns the status; *out gets the answer. Not for /api/events.
int console_call(const char *method, const char *p, const Jv *body, Jv **out) {
  *out = NULL;
#define ANSWER(status, value) return (*out = (value), (status))
  if (str_eq(p, "/api/overview")) ANSWER(200, overview());
  if (str_eq(method, "POST") && str_eq(p, "/api/backends/rescan")) {
    cli_detect_rescan();
    on_change();
    ANSWER(200, cli_detect_status_json(NULL));
  }
  if (str_eq(method, "POST") && str_eq(p, "/api/backends/default-model")) {
    ANSWER(200, set_default_model(jv_gets(body, "model", NULL)));
  }
  if (str_eq(p, "/api/credentials")) ANSWER(200, credentials_view(false));
  if (str_eq(method, "POST") && str_eq(p, "/api/credentials/reveal")) ANSWER(200, credentials_view(true));
  if (str_eq(method, "POST") && str_eq(p, "/api/credentials/verify")) ANSWER(200, console_verify_credentials(NULL));
  if (str_eq(p, "/api/sessions")) ANSWER(200, sessions_with_stats());
  if (str_eq(p, "/api/chats")) ANSWER(200, chats_view());
  if (str_eq(p, "/api/models")) ANSWER(200, model_catalog());
  if (str_eq(method, "POST") && str_eq(p, "/api/context")) return history_view(body, out);
  if (str_eq(p, "/api/logs")) ANSWER(200, jv_clone(g_gwlog));
  if (str_eq(p, "/api/library")) {
    if (!str_eq(method, "POST")) ANSWER(405, error_body("POST"));
    return library_request(jv_gets(body, "action", ""), body, out);
  }
  if (str_eq(p, "/api/personas")) {
    if (!str_eq(method, "POST")) ANSWER(405, error_body("POST"));
    return personas_request(jv_gets(body, "action", ""), body, out);
  }
  if (str_eq(p, "/api/menu")) return menu_config_request(method, body, out);

  // /api/sessions/<hex id>/(log|stop|restart)
  if (str_starts(p, "/api/sessions/")) {
    const char *id = p + 14, *slash = strchr(id, '/');
    bool hex = slash && slash > id;
    for (const char *c = id; hex && c < slash; c++) hex = (*c >= '0' && *c <= '9') || (*c >= 'a' && *c <= 'f');
    const char *action = slash ? slash + 1 : "";
    if (hex && (str_eq(action, "log") || str_eq(action, "stop") || str_eq(action, "restart"))) {
      char *sid = tndup(id, (size_t)(slash - id));
      if (str_eq(action, "log")) {
        Jv *log = cli_log_of(sid);
        ANSWER(log ? 200 : 404, log ? log : error_body("no such session"));
      }
      if (!str_eq(method, "POST")) ANSWER(405, error_body("POST"));
      if (str_eq(action, "stop")) {
        Jv *o = jv_obj();
        jv_setb(o, "ok", cli_stop(sid, "console"));
        ANSWER(200, o);
      }
      Jv *info = cli_restart(sid);
      if (!info) ANSWER(404, error_body("no such session"));
      Jv *o = jv_obj();
      jv_setb(o, "ok", true);
      jv_set(o, "session", info);
      ANSWER(200, o);
    }
  }

  if (str_eq(method, "POST") && str_eq(p, "/api/chats/model")) ANSWER(200, set_chat_model(jv_gets(body, "chatKey", NULL), jv_gets(body, "model", NULL)));
  if (str_eq(method, "POST") && str_eq(p, "/api/chats/unlock")) ANSWER(200, unlock_chat(jv_gets(body, "chatKey", NULL)));
  if (str_eq(method, "POST") && str_eq(p, "/api/chats/warm")) ANSWER(200, warm_chat(jv_gets(body, "chatKey", NULL)));
  if (str_eq(method, "POST") && str_eq(p, "/api/settings")) {
    double i = arg_num(body, "idleMinutes"), m = arg_num(body, "maxResident");
    double idle = fmax(1, fmin(24 * 60, i && !isnan(i) ? i : 15));
    int max = (int)fmax(1, fmin(32, m && !isnan(m) ? m : 4));
    Jv *saved = jv_obj();
    jv_setn(saved, "idleMinutes", idle);
    jv_setn(saved, "maxResident", max);
    char *file = data_path("console-settings.json");
    FileLock *lock = flock_acquire(file);
    bool persisted = lock && json_write_atomic(file, saved);
    flock_release(lock);
    free(file);
    jv_free(saved);
    if (!persisted) ANSWER(500, fail(STATE_SAVE_ERROR));
    cli_set_policy(idle, max);
    cli_sweep();
    on_change();
    Jv *o = jv_obj();
    jv_setb(o, "ok", true);
    jv_setn(o, "idleMinutes", idle);
    jv_setn(o, "maxResident", max);
    ANSWER(200, o);
  }
  ANSWER(404, error_body("not found"));
#undef ANSWER
}

bool console_http(HttpIn *req) {
  const char *p = req->path;
  if (!str_starts(p, "/api/")) return false;
  const char *auth = http_header(req, "authorization");
  char *given = tdup(auth ? auth : "");
  if (_strnicmp(given, "Bearer", 6) == 0) { // .replace(/^Bearers+/i, '')
    const char *q = given + 6;
    size_t l, n = 0;
    while (*q && js_space_at(q, &l)) q += l, n++;
    if (n) given = tdup(q);
  }
  if (!same_token(given, mcp_token())) return json(req, 401, error_body("missing or wrong token")), true;
  // No web page uses this API; a browser on another site must not drive it.
  if (!origin_allowed(http_header(req, "origin"))) return json(req, 403, error_body("origin not allowed")), true;
  if (str_eq(p, "/api/events")) return events(req), true;

  Jv *body = NULL;
  if (str_eq(req->method, "POST") && req->bodyLen) {
    body = jv_parsen(req->body, req->bodyLen);
    // (Node answers a body it cannot parse with 500 and its parser's message.)
    if (!body) return json(req, 500, error_body("Unexpected token in JSON")), true;
  }
  Jv *out;
  int status = console_call(req->method, p, body, &out);
  jv_free(body);
  json(req, status, out);
  return true;
}
