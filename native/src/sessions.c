#include "backend.h"
#include "cli_detect.h"
#include "instance.h"
#include "sessions.h"
#include "fsx.h"
#include "mcp.h"
#include "personas.h"
#include "rt.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>
#include <wctype.h>

#define LOG_LIMIT 200
#define KEEP_EXITED 8

void (*cli_on_change)(void);
void (*cli_on_log)(const char *sessionId, const Jv *entry);
void (*cli_on_delta)(const char *sessionId, const char *text);

// ---------------------------------------------------------------------------------------------
// adapters
// ---------------------------------------------------------------------------------------------

typedef struct {
  bool sawText, needGap; // claude: a new assistant message after tool use gets a blank line
} ParseState;

typedef struct {
  char *init, *text, *tool;
  bool hasResult, ok, hasDuration;
  char *resText, *error, *convId;
  double durationMs;
} Parsed;

typedef struct {
  char *bin;
  char **args;
  size_t nargs;
  char *cwd;
  bool stripQQ;    // drop QQ_* variables from the environment (claude)
  bool managedAgy; // mark gateway-owned agy so its mcp-stdio bridge never pretends to be an external client
} SpawnSpec;

typedef struct Session Session;

typedef struct {
  const char *name;
  bool (*spawnSpec)(const Session *s, const Config *cfg, SpawnSpec *out, char **err);
  char *(*encode)(const char *text);
  void (*parse)(const Jv *ev, ParseState *st, Parsed *out);
} Adapter;

static void add_arg(SpawnSpec *sp, const char *a) {
  char **n = talloc((sp->nargs + 1) * sizeof *n);
  if (sp->nargs) memcpy(n, sp->args, sp->nargs * sizeof *n);
  n[sp->nargs++] = tdup(a);
  sp->args = n;
}

static char *env_or(const char *key) {
  wchar_t *wk = u8_to_w(key), buf[1024];
  DWORD n = GetEnvironmentVariableW(wk, buf, 1024);
  free(wk);
  return n && n < 1024 ? tkeep(w_to_u8(buf)) : NULL;
}

// ---- agy (Gemini) ----

char *agy_bin(const Config *cfg) {
  return cli_detect_resolve("agy", cfg);
}

static bool agy_spec(const Session *s, const Config *cfg, SpawnSpec *sp, char **err);
static char *agy_encode(const char *text) {
  Jv *o = jv_obj(), *m = jv_obj();
  jv_sets(o, "event", "user");
  jv_sets(m, "role", "user");
  jv_sets(m, "content", text);
  jv_set(o, "message", m);
  char *s = tkeep(jv_stringify(o, 0));
  jv_free(o);
  return s;
}

static void agy_parse(const Jv *ev, ParseState *st, Parsed *out) {
  (void)st;
  const char *event = jv_gets(ev, "event", "");
  if (str_eq(event, "init")) {
    const char *c = jv_gets(ev, "conversation_id", NULL);
    if (c && *c) out->init = tdup(c);
    return;
  }
  if (str_eq(event, "step_update") && jv_truthy(jv_get(ev, "step_update"))) {
    Jv *u = jv_get(ev, "step_update");
    const char *type = jv_gets(u, "step_type", "");
    const char *delta = jv_gets(u, "text_delta", NULL);
    if (str_eq(type, "agent_response") && delta && *delta) out->text = tdup(delta);
    else if (str_eq(type, "tool") && str_eq(jv_gets(u, "state", NULL), "ACTIVE")) {
      Jv *info = jv_get(u, "tool_info");
      Jv *p = jv_get(info, "parameters");
      const char *tool = jv_gets(p, "ToolName", NULL), *server = jv_gets(p, "ServerName", NULL);
      char *name = NULL;
      if (tool && *tool) name = tfmt("%s/%s", server && *server ? server : "mcp", tool);
      else {
        const char *n = jv_gets(u, "tool_name", NULL);
        if (!n || !*n) n = jv_gets(info, "name", NULL);
        if (n && *n) name = tdup(n);
      }
      if (name) out->tool = tfmt("工具：%s", name);
    }
    return;
  }
  if (str_eq(event, "result") && jv_truthy(jv_get(ev, "result"))) {
    Jv *r = jv_get(ev, "result");
    out->hasResult = true;
    out->ok = str_eq(jv_gets(r, "status", NULL), "SUCCESS");
    out->resText = tdup(jv_gets(r, "response", ""));
    const char *e = jv_gets(r, "error", NULL);
    if (!e || !*e) e = jv_gets(r, "response", NULL);
    if (!e || !*e) e = jv_gets(r, "status", "");
    out->error = tdup(e);
    out->hasDuration = true;
    out->durationMs = round(jv_getn(r, "duration_seconds", 0) * 1000);
    const char *c = jv_gets(r, "conversation_id", NULL);
    out->convId = c && *c ? tdup(c) : NULL;
  }
}

static const Adapter AGY = {"agy", agy_spec, agy_encode, agy_parse};

// ---- claude ----

static char *claude_bin(const Config *cfg) {
  return cli_detect_resolve("claude", cfg);
}

// The persona file, delegated to personas.c so unbound Claude runs with its default prompt.
static char *system_prompt_file(void) {
  return persona_claude_prompt_file();
}

static char *claude_encode(const char *text) {
  Jv *o = jv_obj(), *m = jv_obj();
  jv_sets(o, "type", "user");
  jv_sets(m, "role", "user");
  jv_sets(m, "content", text);
  jv_set(o, "message", m);
  char *s = tkeep(jv_stringify(o, 0));
  jv_free(o);
  return s;
}

static void claude_parse(const Jv *ev, ParseState *st, Parsed *out) {
  const char *type = jv_gets(ev, "type", "");
  if (str_eq(type, "system") && str_eq(jv_gets(ev, "subtype", NULL), "init")) {
    const char *sid = jv_gets(ev, "session_id", NULL);
    if (sid && *sid) out->init = tdup(sid);
    return;
  }
  if (str_eq(type, "stream_event") && jv_truthy(jv_get(ev, "event"))) {
    Jv *e = jv_get(ev, "event");
    const char *et = jv_gets(e, "type", "");
    if (str_eq(et, "message_start") && st->sawText) st->needGap = true;
    Jv *d = jv_get(e, "delta");
    const char *t = jv_gets(d, "text", NULL);
    if (str_eq(et, "content_block_delta") && str_eq(jv_gets(d, "type", NULL), "text_delta") && t && *t) {
      out->text = tfmt("%s%s", st->needGap ? "\n\n" : "", t);
      st->needGap = false;
      st->sawText = true;
    }
    return;
  }
  if (str_eq(type, "assistant")) {
    Jv *content = jv_get(jv_get(ev, "message"), "content");
    char **names = talloc((jv_len(content) + 1) * sizeof *names);
    size_t n = 0;
    for (size_t i = 0; i < jv_len(content); i++)
      if (str_eq(jv_gets(content->items[i], "type", NULL), "tool_use")) names[n++] = tdup(jv_gets(content->items[i], "name", ""));
    if (n) out->tool = tfmt("工具：%s", tjoin(names, n, ", "));
    return;
  }
  if (str_eq(type, "result")) {
    st->sawText = st->needGap = false;
    out->hasResult = true;
    out->ok = str_eq(jv_gets(ev, "subtype", NULL), "success") && !jv_getb(ev, "is_error");
    const char *res = jv_gets(ev, "result", NULL);
    out->resText = tdup(res ? res : "");
    char *parts[64];
    size_t n = 0;
    if (res && *res) parts[n++] = (char *)res;
    Jv *errs = jv_get(ev, "errors");
    for (size_t i = 0; i < jv_len(errs) && n < 63; i++) {
      const char *e = jv_gets(errs->items[i], NULL, NULL);
      char num[40];
      if (!e && jv_is(errs->items[i], JV_NUM)) e = (jv_fmt_num(errs->items[i]->n, num), tdup(num));
      if (e && *e) parts[n++] = (char *)e;
    }
    out->error = n ? tjoin(parts, n, " ") : tdup(jv_gets(ev, "subtype", ""));
    Jv *dur = jv_get(ev, "duration_ms");
    out->hasDuration = jv_is(dur, JV_NUM);
    out->durationMs = out->hasDuration ? dur->n : 0;
    const char *sid = jv_gets(ev, "session_id", NULL);
    out->convId = sid && *sid ? tdup(sid) : NULL;
  }
}

static bool claude_spec(const Session *s, const Config *cfg, SpawnSpec *sp, char **err);
static const Adapter CLAUDE = {"claude", claude_spec, claude_encode, claude_parse};

// ---- dsh (DeepSeek Harness via ACP JSON-RPC stdio) ----

static bool dsh_spec(const Session *s, const Config *cfg, SpawnSpec *sp, char **err);
static char *dsh_encode(const char *text) { return tdup(text ? text : ""); }
static void dsh_parse(const Jv *ev, ParseState *st, Parsed *out) { (void)ev; (void)st; (void)out; }
static const Adapter DSH = {"deepseek", dsh_spec, dsh_encode, dsh_parse};

// ---------------------------------------------------------------------------------------------
// one session
// ---------------------------------------------------------------------------------------------

typedef struct {
  RtSignal sig;
  bool finished, ok;
  const char *kind;
  char *error, *text, *convId; // heap, handed to the caller as temporaries
  double durationMs;
  int64_t startedAt;
  double timeoutSec;
  char *msgId; // heap
  Buf streamed;
  void (*onText)(void *, const char *);
  void (*onInit)(void *, const char *);
  void *ctx;
} Current;

struct Session {
  char id[9];
  char *key, *chatKey, *label, *model, *convId; // heap
  const Adapter *ad;
  bool resume;
  const char *state; // new -> starting -> idle <-> busy -> exited
  int turns, refs;
  int64_t startedAt, lastActiveAt;
  Jv *exitInfo, *log;
  Current *cur;
  ParseState ps;
  HANDLE proc, job, stdinW, stdoutR, stderrR;
  DWORD pid;
  const char *stopReason;
  Buf errTail;
  bool stdoutDone;
  RtSignal ioSig;
  // ACP protocol state (DeepSeek Harness `dsh --profile acp`)
  bool isAcp, acpReady, acpDidResume;
  int acpNextId, acpStage, acpWaitId;
  char *acpFail, *acpProvider, *acpApiModel, *acpEffort, *acpCwd;
  struct Session *next; // in the live or the exited list
};

static Session *g_live, *g_exited;
static int64_t g_idleMs = 15 * 60000;
static int g_maxResident = 4;

static void session_unref(Session *s) {
  if (--s->refs) return;
  free(s->key);
  free(s->chatKey);
  free(s->label);
  free(s->model);
  free(s->convId);
  free(s->acpFail);
  free(s->acpProvider);
  free(s->acpApiModel);
  free(s->acpEffort);
  free(s->acpCwd);
  jv_free(s->exitInfo);
  jv_free(s->log);
  buf_free(&s->errTail);
  if (s->stdinW) CloseHandle(s->stdinW);
  if (s->stdoutR) CloseHandle(s->stdoutR);
  if (s->stderrR) CloseHandle(s->stderrR);
  if (s->proc) CloseHandle(s->proc);
  if (s->job) CloseHandle(s->job);
  free(s);
}

static void emit_change(void) {
  if (cli_on_change) cli_on_change();
}

// How many log lines one session keeps in memory (QQ_CLI_LOG_LIMIT overrides it for tests).
static int log_limit(void) {
  static int limit = -1;
  if (limit < 0) {
    char *v = env_or("QQ_CLI_LOG_LIMIT");
    int n = v && *v ? atoi(v) : 0;
    limit = n > 0 ? n : LOG_LIMIT;
  }
  return limit;
}

static void add_log(Session *s, const char *kind, const char *text) {
  Jv *e = jv_obj();
  jv_setn(e, "ts", (double)now_ms());
  jv_sets(e, "kind", kind);
  wchar_t *w = u8_to_w(text ? text : "");
  if (wcslen(w) > 8000) w[8000] = 0; // .slice(0, 8000)
  jv_set(e, "text", jv_str_own(w_to_u8(w)));
  free(w);
  jv_push(s->log, e);
  while (s->log->len > (size_t)log_limit()) jv_free(jv_remove(s->log, 0));
  if (cli_on_log) cli_on_log(s->id, e);
}

static void list_remove(Session **list, Session *s) {
  for (Session **p = list; *p; p = &(*p)->next)
    if (*p == s) {
      *p = s->next;
      s->next = NULL;
      return;
    }
}

static bool in_list(Session *list, Session *s) {
  for (; list; list = list->next)
    if (list == s) return true;
  return false;
}

// An exited session leaves the live list for the short history the console shows.
static void retire(Session *s) {
  if (in_list(g_live, s)) {
    list_remove(&g_live, s);
  } else {
    s->refs++; // the live list had already let go (replaced); the history takes its own reference
  }
  s->next = g_exited;
  g_exited = s;
  int n = 0;
  for (Session **p = &g_exited; *p;) {
    if (++n > KEEP_EXITED) {
      Session *old = *p;
      *p = old->next;
      session_unref(old);
    } else {
      p = &(*p)->next;
    }
  }
}

static void set_state(Session *s, const char *state) {
  s->state = state;
  if (str_eq(state, "exited")) retire(s);
  emit_change();
}

static bool is_no_session(const char *detail) {
  char *l = tlower(detail ? detail : "");
  if (strstr(l, "no conversation found") || strstr(l, "not resumable") || strstr(l, "unknown session")) return true;
  const char *c = strstr(l, "conversation ");
  return c && strstr(c, "not found");
}

static void finish_current(Session *s, bool ok, const char *kind, const char *error, const char *text, const char *convId, double durationMs) {
  Current *c = s->cur;
  s->cur = NULL;
  c->finished = true;
  c->ok = ok;
  c->kind = kind;
  c->error = error ? xstrdup(error) : NULL;
  c->text = xstrdup(text ? text : "");
  c->convId = convId ? xstrdup(convId) : NULL;
  c->durationMs = durationMs;
  rt_signal(&c->sig);
}

static void finish_turn(Session *s, const Parsed *r) {
  Current *c = s->cur;
  if (!c) return;
  s->turns++;
  s->lastActiveAt = now_ms();
  if (r->convId) {
    free(s->convId);
    s->convId = xstrdup(r->convId);
  }
  char *text = ttrim(r->resText ? r->resText : (c->streamed.p ? c->streamed.p : ""));
  if (*text) add_log(s, "out", text);
  bool ok = r->ok;
  double dur = r->hasDuration ? r->durationMs : (double)(now_ms() - c->startedAt);
  if (!ok) {
    const char *e = r->error && *r->error ? r->error : *text ? text : "未知错误";
    char *detail = tslice(e, 300);
    add_log(s, "err", tfmt("本轮失败：%s", detail));
    if (!str_eq(s->state, "exited")) set_state(s, "idle");
    finish_current(s, false, is_no_session(detail) ? "no_session" : "failed", detail, text, s->convId, dur);
    return;
  }
  if (!str_eq(s->state, "exited")) set_state(s, "idle");
  finish_current(s, true, NULL, NULL, text, s->convId, dur);
}

#define CLI_OUTPUT_LIMIT (16u * 1024 * 1024)
static bool session_kill(Session *s, const char *reason);

static void write_stdin_line(Session *s, const char *jsonLine) {
  HANDLE in;
  if (!s->stdinW || !DuplicateHandle(GetCurrentProcess(), s->stdinW, GetCurrentProcess(), &in, 0, FALSE, DUPLICATE_SAME_ACCESS)) return;
  char *buf = xasprintf("%s\n", jsonLine);
  DWORD put = 0, len = (DWORD)strlen(buf);
  rt_yield_begin();
  WriteFile(in, buf, len, &put, NULL);
  CloseHandle(in);
  rt_yield_end();
  free(buf);
}

static void acp_send(Session *s, Jv *msg /*consumed*/) {
  char *json = jv_stringify(msg, 0);
  jv_free(msg);
  if (json) {
    write_stdin_line(s, json);
    free(json);
  }
}

static void acp_start_handshake(Session *s) {
  s->acpNextId = 1;
  s->acpStage = 0;
  s->acpWaitId = 1;
  Jv *req = jv_obj(), *params = jv_obj();
  jv_sets(req, "jsonrpc", "2.0");
  jv_setn(req, "id", 1);
  jv_sets(req, "method", "initialize");
  jv_setn(params, "protocolVersion", 1);
  jv_set(req, "params", params);
  acp_send(s, req);
}

static char *acp_pick_provider(const Jv *configOptions, const char *wantedProvider, const char *apiModel) {
  if (wantedProvider && *wantedProvider) return tdup(wantedProvider);
  const char *firstMatch = NULL;
  const char *officialMatch = NULL;
  for (size_t i = 0; i < jv_len(configOptions); i++) {
    const Jv *opt = jv_at(configOptions, i);
    if (!str_eq(jv_gets(opt, "id", ""), "model")) continue;
    const Jv *groups = jv_get(opt, "options");
    for (size_t g = 0; g < jv_len(groups); g++) {
      const Jv *grp = jv_at(groups, g);
      const char *groupId = jv_gets(grp, "group", "");
      const Jv *entries = jv_get(grp, "options");
      char *needle = tfmt("[\"%s\",\"%s\"]", groupId, apiModel);
      for (size_t k = 0; k < jv_len(entries); k++) {
        if (!str_eq(jv_gets(jv_at(entries, k), "value", ""), needle)) continue;
        if (str_eq(groupId, "deepseek-account")) return tdup(groupId);
        if (str_eq(groupId, "deepseek-official")) officialMatch = groupId;
        if (!firstMatch) firstMatch = groupId;
      }
    }
  }
  if (officialMatch) return tdup(officialMatch);
  if (firstMatch) return tdup(firstMatch);
  return tdup("deepseek-account");
}

static bool acp_has_reasoning(const Jv *configOptions) {
  for (size_t i = 0; i < jv_len(configOptions); i++)
    if (str_eq(jv_gets(jv_at(configOptions, i), "id", ""), "reasoning_effort")) return true;
  return false;
}

static Jv *acp_mcp_servers(void) {
  Jv *servers = jv_arr();
  const char *url = mcp_url();
  const char *tok = mcp_token();
  if (url && *url && tok && *tok) {
    Jv *srv = jv_obj(), *hdrs = jv_arr(), *auth = jv_obj();
    jv_sets(srv, "type", "http");
    jv_sets(srv, "name", "qq-bot");
    jv_sets(srv, "url", tfmt("%s?client=deepseek", url));
    jv_sets(auth, "name", "Authorization");
    jv_sets(auth, "value", tfmt("Bearer %s", tok));
    jv_push(hdrs, auth);
    jv_set(srv, "headers", hdrs);
    jv_push(servers, srv);
  }
  return servers;
}

static void acp_handle_event(Session *s, const Jv *ev, Parsed *r) {
  const char *method = jv_gets(ev, "method", NULL);
  const Jv *idv = jv_get(ev, "id");
  // Server -> client request (e.g. session/request_permission)
  if (method && idv) {
    Jv *resp = jv_obj();
    jv_sets(resp, "jsonrpc", "2.0");
    jv_set(resp, "id", jv_clone(idv));
    if (str_eq(method, "session/request_permission")) {
      Jv *res = jv_obj(), *out = jv_obj();
      jv_sets(out, "outcome", "selected");
      jv_sets(out, "optionId", "allow-once");
      jv_set(res, "outcome", out);
      jv_set(resp, "result", res);
      add_log(s, "sys", "自动批准 DeepSeek 工具权限");
    } else {
      Jv *err = jv_obj();
      jv_setn(err, "code", -32601);
      jv_sets(err, "message", "method not supported");
      jv_set(resp, "error", err);
    }
    acp_send(s, resp);
    return;
  }
  // Notification (session/update)
  if (method && !idv) {
    if (str_eq(method, "session/update")) {
      const Jv *up = jv_get(jv_get(ev, "params"), "update");
      const char *kind = jv_gets(up, "sessionUpdate", "");
      if (str_eq(kind, "agent_message_chunk")) {
        const Jv *content = jv_get(up, "content");
        const char *txt = jv_gets(content, "text", NULL);
        if (str_eq(jv_gets(content, "type", ""), "text") && txt && *txt) r->text = tdup(txt);
      } else if (str_eq(kind, "tool_call")) {
        const char *title = jv_gets(up, "title", NULL);
        if (title && *title) r->tool = tfmt("工具：%s", title);
      }
    }
    return;
  }
  // Response to our request
  if (!idv || !jv_is(idv, JV_NUM) || (int)idv->n != s->acpWaitId) return;
  const Jv *err = jv_get(ev, "error");
  if (err && jv_is(err, JV_OBJ)) {
    const char *msg = jv_gets(err, "message", "ACP error");
    if (!s->acpReady) {
      free(s->acpFail);
      s->acpFail = s->acpStage == 1 && s->acpDidResume
                       ? xasprintf("session is not resumable (%s)", msg)
                       : xstrdup(msg);
      rt_signal(&s->ioSig);
      if (!s->cur) {
        add_log(s, "err", tfmt("ACP 初始化失败：%s", s->acpFail));
        session_kill(s, "acp_init_failed");
      }
    } else {
      r->hasResult = true;
      r->ok = false;
      r->error = tdup(msg);
    }
    return;
  }
  const Jv *res = jv_get(ev, "result");
  if (s->acpStage == 0) {
    s->acpStage = 1;
    s->acpWaitId = ++s->acpNextId;
    Jv *req = jv_obj(), *params = jv_obj();
    jv_sets(req, "jsonrpc", "2.0");
    jv_setn(req, "id", s->acpWaitId);
    if (s->resume && s->convId && *s->convId) {
      s->acpDidResume = true;
      jv_sets(req, "method", "session/resume");
      jv_sets(params, "sessionId", s->convId);
    } else {
      s->acpDidResume = false;
      jv_sets(req, "method", "session/new");
    }
    jv_sets(params, "cwd", s->acpCwd ? s->acpCwd : DATA_DIR);
    jv_set(params, "mcpServers", acp_mcp_servers());
    jv_set(req, "params", params);
    acp_send(s, req);
  } else if (s->acpStage == 1) {
    const char *sid = jv_gets(res, "sessionId", NULL);
    if (sid && *sid) r->init = tdup(sid);
    const Jv *opts = jv_get(res, "configOptions");
    char *prov = acp_pick_provider(opts, s->acpProvider, s->acpApiModel ? s->acpApiModel : "deepseek-flash");
    s->acpStage = 2;
    s->acpWaitId = ++s->acpNextId;
    Jv *req = jv_obj(), *params = jv_obj();
    jv_sets(req, "jsonrpc", "2.0");
    jv_setn(req, "id", s->acpWaitId);
    jv_sets(req, "method", "session/set_config_option");
    jv_sets(params, "sessionId", sid && *sid ? sid : (s->convId ? s->convId : ""));
    jv_sets(params, "configId", "model");
    jv_sets(params, "value", tfmt("[\"%s\",\"%s\"]", prov, s->acpApiModel ? s->acpApiModel : "deepseek-flash"));
    jv_set(req, "params", params);
    acp_send(s, req);
  } else if (s->acpStage == 2) {
    const Jv *opts = jv_get(res, "configOptions");
    if (s->acpEffort && *s->acpEffort && acp_has_reasoning(opts)) {
      s->acpStage = 3;
      s->acpWaitId = ++s->acpNextId;
      Jv *req = jv_obj(), *params = jv_obj();
      jv_sets(req, "jsonrpc", "2.0");
      jv_setn(req, "id", s->acpWaitId);
      jv_sets(req, "method", "session/set_config_option");
      jv_sets(params, "sessionId", s->convId ? s->convId : "");
      jv_sets(params, "configId", "reasoning_effort");
      jv_sets(params, "value", s->acpEffort);
      jv_set(req, "params", params);
      acp_send(s, req);
    } else {
      s->acpStage = 4;
      s->acpReady = true;
      if (str_eq(s->state, "starting")) set_state(s, "idle");
      rt_signal(&s->ioSig);
    }
  } else if (s->acpStage == 3) {
    s->acpStage = 4;
    s->acpReady = true;
    if (str_eq(s->state, "starting")) set_state(s, "idle");
    rt_signal(&s->ioSig);
  } else if (s->acpStage == 4) {
    const char *stop = jv_gets(res, "stopReason", "end_turn");
    r->hasResult = true;
    r->ok = !str_eq(stop, "cancelled");
    r->resText = NULL; // use accumulated streamed text
    if (!r->ok) r->error = tdup("本轮已取消");
  }
}

static void on_event(Session *s, const Jv *ev) {
  Parsed r = {0};
  if (s->isAcp) acp_handle_event(s, ev, &r);
  else s->ad->parse(ev, &s->ps, &r);
  if (r.init && !str_eq(r.init, s->convId)) {
    free(s->convId);
    s->convId = xstrdup(r.init);
    add_log(s, "sys", tfmt("会话 %s", r.init));
    emit_change();
  }
  if (r.init && s->cur && s->cur->onInit) s->cur->onInit(s->cur->ctx, r.init);
  if (r.text && s->cur) {
    if (strlen(r.text) > CLI_OUTPUT_LIMIT - s->cur->streamed.len) {
      session_kill(s, "output_limit");
      return;
    }
    buf_puts(&s->cur->streamed, r.text);
    if (cli_on_delta) cli_on_delta(s->id, r.text);
    if (s->cur->onText) s->cur->onText(s->cur->ctx, r.text);
  }
  if (r.tool) add_log(s, "tool", r.tool);
  if (r.hasResult) finish_turn(s, &r);
}

static void on_exit(Session *s, long code, bool hasCode, const char *why) {
  if (str_eq(s->state, "exited")) return;
  jv_free(s->exitInfo);
  s->exitInfo = jv_obj();
  jv_set(s->exitInfo, "code", hasCode ? jv_num((double)code) : jv_null());
  jv_setn(s->exitInfo, "at", (double)now_ms());
  const char *reason = s->stopReason ? s->stopReason : why && *why ? why : tfmt("退出码 %ld", code);
  jv_sets(s->exitInfo, "reason", reason);
  add_log(s, "sys", tfmt("进程结束：%s", reason));
  Current *c = s->cur;
  if (c) {
    if (str_eq(s->stopReason, "user")) finish_current(s, false, "stopped", "已被 /stop 停止", "", s->convId, 0);
    else if (str_eq(s->stopReason, "output_limit")) finish_current(s, false, "failed", "CLI 输出超过 16 MiB", "", s->convId, 0);
    else if (str_eq(s->stopReason, "timeout")) {
      char num[40];
      jv_fmt_num(c->timeoutSec, num);
      finish_current(s, false, "timeout", tfmt("超过 %s 秒没有完成", num), "", s->convId, 0);
    } else {
      char *tail = ttrim(s->errTail.len ? s->errTail.p : why && *why ? why : tfmt("进程意外退出（退出码 %ld）", code));
      wchar_t *w = u8_to_w(tail);
      size_t n = wcslen(w);
      char *detail = tkeep(w_to_u8(n > 300 ? w + n - 300 : w)); // .slice(-300)
      free(w);
      finish_current(s, false, is_no_session(detail) ? "no_session" : "exited", detail, "", s->convId, 0);
    }
  }
  set_state(s, "exited"); // transfer the live-list reference to history after completing the turn
}

// ---- process plumbing ----

// One argument quoted for CommandLineToArgvW / the MSVC runtime.
static void quote_arg(Buf *b, const char *a) {
  if (*a && !strpbrk(a, " \t\n\v\"")) {
    buf_puts(b, a);
    return;
  }
  buf_putc(b, '"');
  for (const char *p = a;; p++) {
    size_t bs = 0;
    while (*p == '\\') p++, bs++;
    if (!*p) {
      for (size_t i = 0; i < bs * 2; i++) buf_putc(b, '\\');
      break;
    }
    if (*p == '"') {
      for (size_t i = 0; i < bs * 2 + 1; i++) buf_putc(b, '\\');
      buf_putc(b, '"');
    } else {
      for (size_t i = 0; i < bs; i++) buf_putc(b, '\\');
      buf_putc(b, *p);
    }
  }
  buf_putc(b, '"');
}

static const wchar_t *proxy_value_start(const wchar_t *value) {
  while (iswspace(*value)) value++;
  return value;
}

static bool has_http_proxy(const wchar_t *name) {
  wchar_t value[2048];
  DWORD n = GetEnvironmentVariableW(name, value, ARRAYSIZE(value));
  if (!n || n >= ARRAYSIZE(value)) return false;
  const wchar_t *url = proxy_value_start(value);
  return _wcsnicmp(url, L"http://", 7) == 0 || _wcsnicmp(url, L"https://", 8) == 0;
}

static bool is_socks_proxy(const wchar_t *value) {
  const wchar_t *url = proxy_value_start(value);
  return _wcsnicmp(url, L"socks://", 8) == 0 || _wcsnicmp(url, L"socks4://", 9) == 0 ||
         _wcsnicmp(url, L"socks4a://", 10) == 0 || _wcsnicmp(url, L"socks5://", 9) == 0 ||
         _wcsnicmp(url, L"socks5h://", 10) == 0;
}

static bool path_has_dir(const char *pathVal, const char *dir) {
  if (!pathVal || !dir || !*dir) return true;
  size_t dlen = strlen(dir);
  const char *p = pathVal;
  while (*p) {
    const char *semi = strchr(p, ';');
    size_t len = semi ? (size_t)(semi - p) : strlen(p);
    while (len && (p[len - 1] == '\\' || p[len - 1] == '/')) len--;
    if (len == dlen && _strnicmp(p, dir, dlen) == 0) return true;
    p = semi ? semi + 1 : p + strlen(p);
  }
  return false;
}

static char *dir_of_abs(const char *file) {
  if (!file || !*file || (!strchr(file, '\\') && !strchr(file, '/'))) return NULL;
  char *d = path_dirname(file);
  size_t n = strlen(d);
  while (n > 3 && (d[n - 1] == '\\' || d[n - 1] == '/')) d[--n] = 0;
  if (!dir_exists(d)) {
    free(d);
    return NULL;
  }
  return d;
}

// Build a child-only environment. Harness diagnoses ALL_PROXY even when HTTP(S)_PROXY takes precedence.
// Also appends detected tool / node directories to PATH so CLIs discovered outside a stale Explorer PATH still run cleanly.
static wchar_t *child_env(bool stripQQ, bool managedAgy, bool isAcp, const char *extraDir1, const char *extraDir2) {
  wchar_t *all = GetEnvironmentStringsW();
  bool maskSocksFallback = isAcp && (has_http_proxy(L"HTTP_PROXY") || has_http_proxy(L"HTTPS_PROXY"));
  size_t cap = 4096, len = 0;
  wchar_t *out = xmalloc(cap * sizeof *out);
  bool sawPath = false;
  for (wchar_t *p = all; *p; p += wcslen(p) + 1) {
    bool drop = _wcsnicmp(p, L"CLAUDECODE=", 11) == 0 || _wcsnicmp(p, L"CLAUDE_CODE_", 12) == 0 ||
                _wcsnicmp(p, L"QQ_BOT_MANAGED_AGY=", 19) == 0 || (stripQQ && _wcsnicmp(p, L"QQ_", 3) == 0);
    if (drop) continue;
    const wchar_t *entry = p;
    wchar_t *owned = NULL;
    if (maskSocksFallback && _wcsnicmp(p, L"ALL_PROXY=", 10) == 0 && is_socks_proxy(p + 10)) {
      entry = L"ALL_PROXY="; // An inherited blank also masks the fallback in Harness's .env layers.
    } else if (_wcsnicmp(p, L"PATH=", 5) == 0 && (extraDir1 || extraDir2)) {
      sawPath = true;
      char *cur = w_to_u8(p + 5);
      Buf b = {0};
      buf_puts(&b, "PATH=");
      buf_puts(&b, cur);
      if (extraDir1 && !path_has_dir(cur, extraDir1)) {
        if (b.len > 5) buf_putc(&b, ';');
        buf_puts(&b, extraDir1);
      }
      if (extraDir2 && !path_has_dir(cur, extraDir2) && (!extraDir1 || _stricmp(extraDir1, extraDir2) != 0)) {
        if (b.len > 5) buf_putc(&b, ';');
        buf_puts(&b, extraDir2);
      }
      owned = u8_to_w(b.p);
      entry = owned;
      buf_free(&b);
      free(cur);
    }
    size_t n = wcslen(entry);
    while (len + n + 2 > cap) out = xrealloc(out, (cap *= 2) * sizeof *out);
    memcpy(out + len, entry, (n + 1) * sizeof *out);
    len += n + 1;
    free(owned);
  }
  if (!sawPath && (extraDir1 || extraDir2)) {
    Buf b = {0};
    buf_puts(&b, "PATH=");
    if (extraDir1) buf_puts(&b, extraDir1);
    if (extraDir2 && (!extraDir1 || _stricmp(extraDir1, extraDir2) != 0)) {
      if (extraDir1) buf_putc(&b, ';');
      buf_puts(&b, extraDir2);
    }
    wchar_t *owned = u8_to_w(b.p);
    size_t n = wcslen(owned);
    while (len + n + 2 > cap) out = xrealloc(out, (cap *= 2) * sizeof *out);
    memcpy(out + len, owned, (n + 1) * sizeof *out);
    len += n + 1;
    free(owned);
    buf_free(&b);
  }
  if (managedAgy) {
    static const wchar_t flag[] = L"QQ_BOT_MANAGED_AGY=1";
    size_t n = wcslen(flag);
    while (len + n + 2 > cap) out = xrealloc(out, (cap *= 2) * sizeof *out);
    memcpy(out + len, flag, (n + 1) * sizeof *out);
    len += n + 1;
  }
  out[len] = 0;
  FreeEnvironmentStringsW(all);
  return out;
}

static char *find_node(const char *scriptPath) {
  return cli_detect_node(scriptPath);
}

static bool spawn_process(Session *s, const SpawnSpec *sp, char **err) {
  char *lowerBin = tlower(sp->bin);
  bool script = str_ends(lowerBin, ".js") || str_ends(lowerBin, ".mjs");
  bool batch = str_ends(lowerBin, ".cmd") || str_ends(lowerBin, ".bat");
  char *nodeExe = script ? find_node(sp->bin) : NULL;
  Buf cmd = {0};
  if (batch) {
    wchar_t comspec[MAX_PATH];
    DWORD cn = GetEnvironmentVariableW(L"ComSpec", comspec, MAX_PATH);
    quote_arg(&cmd, cn && cn < MAX_PATH ? tkeep(w_to_u8(comspec)) : "cmd.exe");
    buf_puts(&cmd, " /d /s /c \"");
    quote_arg(&cmd, sp->bin);
    for (size_t i = 0; i < sp->nargs; i++) {
      buf_putc(&cmd, ' ');
      quote_arg(&cmd, sp->args[i]);
    }
    buf_putc(&cmd, '"');
  } else {
    quote_arg(&cmd, script ? nodeExe : sp->bin);
    if (script) {
      buf_putc(&cmd, ' ');
      quote_arg(&cmd, sp->bin);
    }
    for (size_t i = 0; i < sp->nargs; i++) {
      buf_putc(&cmd, ' ');
      quote_arg(&cmd, sp->args[i]);
    }
  }
  SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
  HANDLE inR = NULL, inW = NULL, outR = NULL, outW = NULL, errR = NULL, errW = NULL;
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION lim = {0};
  lim.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  HANDLE job = CreateJobObjectW(NULL, NULL);
  bool ok = job && SetInformationJobObject(job, JobObjectExtendedLimitInformation, &lim, sizeof lim) &&
            CreatePipe(&inR, &inW, &sa, 1 << 20) && CreatePipe(&outR, &outW, &sa, 1 << 20) &&
            CreatePipe(&errR, &errW, &sa, 1 << 16);
  DWORD error = GetLastError();
  PROCESS_INFORMATION pi = {0};
  if (ok) {
    HANDLE inherit[] = {inR, outW, errW};
    char *binDir = dir_of_abs(sp->bin);
    char *nodeDir = dir_of_abs(nodeExe ? nodeExe : cli_detect_node(NULL));
    wchar_t *command = u8_to_w(cmd.p), *cwd = u8_to_w(sp->cwd),
            *env = child_env(sp->stripQQ, sp->managedAgy, s->isAcp, binDir, nodeDir);
    free(binDir);
    free(nodeDir);
    ok = SetHandleInformation(inW, HANDLE_FLAG_INHERIT, 0) && SetHandleInformation(outR, HANDLE_FLAG_INHERIT, 0) &&
         SetHandleInformation(errR, HANDLE_FLAG_INHERIT, 0) &&
         start_in_job(job, NULL, command, CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, env, cwd, inherit, &pi);
    error = GetLastError();
    free(command); free(cwd); free(env);
  }
  buf_free(&cmd);
  if (inR) CloseHandle(inR);
  if (outW) CloseHandle(outW);
  if (errW) CloseHandle(errW);
  if (!ok) {
    if (inW) CloseHandle(inW);
    if (outR) CloseHandle(outR);
    if (errR) CloseHandle(errR);
    if (job) CloseHandle(job);
    *err = tfmt("spawn %s failed (Windows %lu)", sp->bin, error);
    return false;
  }
  s->job = job;
  CloseHandle(pi.hThread);
  s->proc = pi.hProcess;
  s->pid = pi.dwProcessId;
  s->stdinW = inW;
  s->stdoutR = outR;
  s->stderrR = errR;
  return true;
}

static void stdout_task(void *p) {
  Session *s = p;
  Buf line = {0};
  char chunk[65536];
  for (;;) {
    DWORD got = 0;
    rt_yield_begin();
    BOOL ok = ReadFile(s->stdoutR, chunk, sizeof chunk, &got, NULL);
    rt_yield_end();
    if (!ok || !got) break;
    if (line.len + got > CLI_OUTPUT_LIMIT) {
      session_kill(s, "output_limit");
      break;
    }
    buf_put(&line, chunk, got);
    char *nl;
    size_t start = 0;
    while ((nl = memchr(line.p + start, '\n', line.len - start))) {
      size_t mark = tmp_mark();
      *nl = 0;
      char *one = ttrim(line.p + start);
      start = (size_t)(nl - line.p) + 1;
      if (*one) {
        Jv *ev = jv_parse(one);
        if (ev) on_event(s, ev);
        else add_log(s, "out", one);
        jv_free(ev);
      }
      tmp_release(mark);
    }
    memmove(line.p, line.p + start, line.len - start);
    line.len -= start;
    line.p[line.len] = 0;
    if (!line.len && line.cap > 1024*1024) buf_free(&line);
    tmp_reset();
  }
  buf_free(&line);
  CloseHandle(s->stdoutR);
  s->stdoutR = NULL;
  s->stdoutDone = true;
  rt_signal(&s->ioSig);
  session_unref(s);
}

static void stderr_log_line(Session *s, const char *line) {
  if (!line || !*line) return;
  size_t mark = tmp_mark();
  const char *text = ttrim_end(line);
  if (*text) {
    const char *kind = "err";
    if (s->isAcp) {
      const char *lower = tlower(ttrim_start(text));
      if (strstr(lower, "] model listing from ")) kind = strstr(lower, " loaded ") ? "info" : "warn";
      else if (str_starts(lower, "dsh: ") && strstr(lower, "proxy")) kind = "warn";
      else if (str_starts(lower, "warn") || strstr(lower, "] warn")) kind = "warn";
      else if (!str_starts(lower, "error") && !str_starts(lower, "fatal") &&
               !str_starts(lower, "uncaught") && !strstr(lower, "] error")) kind = "info";
    }
    add_log(s, kind, text);
  }
  tmp_release(mark);
}

static void stderr_task(void *p) {
  Session *s = p;
  char chunk[8192];
  Buf line = {0};
  for (;;) {
    DWORD got = 0;
    rt_yield_begin();
    BOOL ok = ReadFile(s->stderrR, chunk, sizeof chunk, &got, NULL);
    rt_yield_end();
    if (!ok || !got) break;
    buf_put(&s->errTail, chunk, got);
    if (s->errTail.len > 2000) { // keep the last 2000 bytes, starting at a character boundary
      size_t cut = s->errTail.len - 2000;
      while (cut < s->errTail.len && ((unsigned char)s->errTail.p[cut] & 0xC0) == 0x80) cut++;
      memmove(s->errTail.p, s->errTail.p + cut, s->errTail.len - cut);
      s->errTail.len -= cut;
      s->errTail.p[s->errTail.len] = 0;
    }
    for (const char *start = chunk, *end = chunk + got; start < end;) {
      const char *nl = memchr(start, '\n', (size_t)(end - start));
      size_t available = (size_t)((nl ? nl : end) - start);
      size_t room = sizeof chunk - line.len;
      if (room && available) buf_put(&line, start, available < room ? available : room);
      if (!nl) break;
      stderr_log_line(s, line.p);
      line.len = 0;
      if (line.p) line.p[0] = 0;
      start = nl + 1;
    }
  }
  stderr_log_line(s, line.p);
  buf_free(&line);
  CloseHandle(s->stderrR);
  s->stderrR = NULL;
  session_unref(s);
}

static void exit_task(void *p) {
  Session *s = p;
  DWORD code = 0;
  rt_yield_begin();
  WaitForSingleObject(s->proc, INFINITE);
  GetExitCodeProcess(s->proc, &code);
  rt_yield_end();
  // What it printed just before exiting is read first (a last answer must not look like a crash).
  uint64_t deadline = mono_ms() + 1500;
  while (!s->stdoutDone && mono_ms() < deadline) {
    uint64_t seen = s->ioSig.gen;
    if (s->stdoutDone) break;
    rt_wait(&s->ioSig, seen, 100);
  }
  on_exit(s, (long)code, true, NULL);
  TerminateJobObject(s->job, 1); // whatever it left running (its own MCP servers) goes with it
  CloseHandle(s->job); s->job = NULL;
  CloseHandle(s->proc); s->proc = NULL;
  if (s->stdinW) { CloseHandle(s->stdinW); s->stdinW = NULL; }
  session_unref(s);
}

static void session_start(Session *s, const Config *cfg) {
  SpawnSpec sp = {0};
  char *err = NULL;
  s->startedAt = s->lastActiveAt = now_ms();
  set_state(s, "starting");
  if (!s->ad->spawnSpec(s, cfg, &sp, &err)) {
    on_exit(s, 0, false, tfmt("无法启动：%s", err));
    return;
  }
  Buf shown = {0};
  for (size_t i = 0; i < sp.nargs; i++)
    if (strlen(sp.args[i]) < 60) buf_printf(&shown, " %s", sp.args[i]);
  add_log(s, "sys", tfmt("启动 %s：%s%s", s->ad->name, sp.bin, shown.p ? shown.p : ""));
  buf_free(&shown);
  if (!spawn_process(s, &sp, &err)) {
    on_exit(s, 0, false, tfmt("无法启动：%s", err));
    return;
  }
  s->refs += 3;
  rt_spawn("cli-stdout", stdout_task, s);
  rt_spawn("cli-stderr", stderr_task, s);
  rt_spawn("cli-exit", exit_task, s);
  if (s->isAcp) acp_start_handshake(s);
  else if (str_eq(s->state, "starting")) set_state(s, "idle");
}

static bool session_kill(Session *s, const char *reason) {
  if (str_eq(s->state, "exited")) return false;
  s->stopReason = reason;
  if (s->job) TerminateJobObject(s->job, 1);
  return true;
}

static void close_later(void *p) {
  Session *s = p;
  rt_sleep(5000);
  if (!str_eq(s->state, "exited") && s->job) TerminateJobObject(s->job, 1);
  session_unref(s);
}

// Lets the CLI finish and exit on its own (end of input), then makes sure it is gone.
static void session_close(Session *s, const char *reason) {
  if (str_eq(s->state, "exited")) return;
  s->stopReason = reason;
  if (s->stdinW) {
    CloseHandle(s->stdinW);
    s->stdinW = NULL;
  }
  s->refs++;
  rt_spawn("cli-close", close_later, s);
}

static Jv *session_info(const Session *s) {
  Jv *o = jv_obj();
  jv_sets(o, "id", s->id);
  jv_sets(o, "key", s->key);
  jv_sets(o, "backend", s->ad->name);
  jv_sets(o, "chatKey", s->chatKey);
  jv_sets(o, "label", s->label ? s->label : "");
  jv_set(o, "model", s->model ? jv_str(s->model) : jv_null());
  jv_set(o, "convId", s->convId ? jv_str(s->convId) : jv_null());
  jv_set(o, "pid", s->pid ? jv_num(s->pid) : jv_null());
  jv_sets(o, "state", s->state);
  jv_setn(o, "turns", s->turns);
  jv_set(o, "startedAt", s->startedAt ? jv_num((double)s->startedAt) : jv_null());
  jv_setn(o, "lastActiveAt", (double)s->lastActiveAt);
  jv_set(o, "busySince", s->cur ? jv_num((double)s->cur->startedAt) : jv_null());
  jv_set(o, "busyMsgId", s->cur && s->cur->msgId ? jv_str(s->cur->msgId) : jv_null());
  jv_set(o, "exit", s->exitInfo ? jv_clone(s->exitInfo) : jv_null());
  return o;
}

// One turn. The manager makes sure turns of one session do not overlap.
static CliResult session_run(Session *s, const CliRunOpts *o) {
  CliResult r = {0};
  if (str_eq(s->state, "exited")) {
    r.kind = "exited";
    r.error = tdup("进程已结束");
    return r;
  }
  Current c = {0};
  rt_signal_init(&c.sig);
  c.startedAt = now_ms();
  c.timeoutSec = o->timeoutSec > 0 ? o->timeoutSec : 900;
  c.msgId = o->msgId ? xstrdup(o->msgId) : NULL;
  c.onText = o->onText;
  c.onInit = o->onInit;
  c.ctx = o->ctx;
  s->cur = &c;
  s->lastActiveAt = now_ms();
  set_state(s, "busy");
  add_log(s, "in", o->prompt);
  uint64_t deadline = mono_ms() + (uint64_t)(c.timeoutSec * 1000);
  if (s->isAcp) {
    while (!s->acpReady && !s->acpFail && !str_eq(s->state, "exited") && !c.finished) {
      uint64_t seen = s->ioSig.gen;
      if (s->acpReady || s->acpFail || str_eq(s->state, "exited") || c.finished) break;
      uint64_t now = mono_ms();
      if (now >= deadline) {
        session_kill(s, "timeout");
        break;
      }
      rt_wait(&s->ioSig, seen, (uint32_t)((deadline - now) < 500 ? (deadline - now) : 500));
    }
    if (s->acpFail && !c.finished) {
      char *err = tdup(s->acpFail);
      add_log(s, "err", tfmt("ACP 初始化失败：%s", err));
      session_kill(s, "acp_init_failed");
      finish_current(s, false, is_no_session(err) ? "no_session" : "failed", err, "", s->convId, (double)(now_ms() - c.startedAt));
    }
  }
  if (!c.finished) {
    if (s->convId && o->onInit) o->onInit(o->ctx, s->convId);
    if (s->isAcp) {
      int reqId = ++s->acpNextId;
      s->acpWaitId = reqId;
      Jv *req = jv_obj(), *params = jv_obj(), *promptArr = jv_arr(), *block = jv_obj();
      jv_sets(req, "jsonrpc", "2.0");
      jv_setn(req, "id", reqId);
      jv_sets(req, "method", "session/prompt");
      jv_sets(params, "sessionId", s->convId ? s->convId : "");
      jv_sets(block, "type", "text");
      jv_sets(block, "text", o->prompt ? o->prompt : "");
      jv_push(promptArr, block);
      jv_set(params, "prompt", promptArr);
      jv_set(req, "params", params);
      acp_send(s, req);
    } else {
      char *line = s->ad->encode(o->prompt);
      write_stdin_line(s, line);
    }
  }
  bool timedOut = false;
  while (!c.finished) {
    uint64_t seen = c.sig.gen;
    if (c.finished) break;
    uint64_t now = mono_ms();
    if (!timedOut && now >= deadline) {
      timedOut = true;
      session_kill(s, "timeout");
      continue;
    }
    rt_wait(&c.sig, seen, timedOut ? 1000 : (uint32_t)(deadline - now));
  }
  r.ok = c.ok;
  r.kind = c.kind;
  r.error = tkeep(c.error);
  r.text = tkeep(c.text);
  r.convId = tkeep(c.convId);
  r.durationMs = c.durationMs;
  free(c.msgId);
  buf_free(&c.streamed);
  return r;
}

// ---- adapter spawn specs (need Session) ----

// Gemini (agy) reaches the QQ tools the way every other client does: a "qq-bot" MCP server in agy's
// global mcp_config.json running this exe's mcp-stdio. agy reads the file when a session starts, so
// it is (re)written before a managed agy session spawns and kept in sync if the exe moves.
static void ensure_agy_mcp_server(const char *agyBin) {
  char *lower = tlower(agyBin);
  if (str_ends(lower, ".js") || str_ends(lower, ".mjs")) return; // script stand-ins (the tests') are not agy
  wchar_t home[MAX_PATH];
  DWORD hn = GetEnvironmentVariableW(L"USERPROFILE", home, MAX_PATH);
  if (!hn || hn >= MAX_PATH) return;
  wchar_t configDir[MAX_PATH * 2];
  _snwprintf(configDir, MAX_PATH * 2, L"%ls\\.gemini\\config", home);
  configDir[MAX_PATH * 2 - 1] = 0;
  char *dir = w_to_u8(configDir);
  bool haveDir = dir_exists(dir);
  if (!haveDir) {
    free(dir);
    return; // agy has never run for this user
  }
  char *path = tkeep(path_join(dir, "mcp_config.json"));
  free(dir);
  Jv *root = json_read_file(path);
  if (!root) {
    if (file_exists(path)) {
      log_line("WARN", tfmt("agy MCP config is not valid JSON; leaving it alone: %s", path), NULL);
      return;
    }
    root = jv_obj();
  }
  Jv *servers = jv_get(root, "mcpServers");
  if (servers && !jv_is(servers, JV_OBJ)) {
    log_line("WARN", tfmt("agy MCP config has no mcpServers object; leaving it alone: %s", path), NULL);
    jv_free(root);
    return;
  }
  if (!servers) servers = jv_child(root, "mcpServers");
  wchar_t exeW[MAX_PATH * 2];
  DWORD en = GetModuleFileNameW(NULL, exeW, MAX_PATH * 2);
  if (!en || en >= MAX_PATH * 2) {
    jv_free(root);
    return;
  }
  char *exe = tkeep(w_to_u8(exeW));
  const Jv *cur = jv_get(servers, "qq-bot"), *args = jv_get(cur, "args");
  bool current = cur && jv_is(cur, JV_OBJ) && _stricmp(jv_gets(cur, "command", ""), exe) == 0 && jv_len(args) == 1 &&
                 str_eq(jv_gets(jv_at(args, 0), NULL, ""), "mcp-stdio");
  if (!current) {
    Jv *entry = jv_obj(), *argArr = jv_arr();
    jv_sets(entry, "command", exe);
    jv_pushs(argArr, "mcp-stdio");
    jv_set(entry, "args", argArr);
    jv_set(servers, "qq-bot", entry);
    if (json_write_atomic(path, root)) log_line("INFO", tfmt("Mounted QQ tools for Gemini (agy) from %s", exe), NULL);
    else log_line("WARN", tfmt("Could not update the agy MCP config: %s", path), NULL);
  }
  jv_free(root);
}

static bool agy_spec(const Session *s, const Config *cfg, SpawnSpec *sp, char **err) {
  if (cfg->agyMcpClient) {
    *err = tfmt("Gemini 使用 MCP 客户端 %s。请在独立启动的 agy 中处理 QQ 消息。", cfg->agyMcpClient);
    return false;
  }
  char *ws = tkeep(path_join(DATA_DIR, "agy-workspace"));
  mkdirs(ws);
  mkdirs(MEDIA_DIR);
  sp->bin = agy_bin(cfg);
  ensure_agy_mcp_server(sp->bin);
  sp->cwd = ws;
  sp->managedAgy = true;
  // Gemini draws with Antigravity's built-in generate_image (/画图).
  static const char *const fixed[] = {"--input-format", "stream-json", "--output-format", "stream-json", "--dangerously-skip-permissions"};
  for (size_t i = 0; i < sizeof fixed / sizeof *fixed; i++) add_arg(sp, fixed[i]);
  // Same shape as claude: the family as the model and the tier as --effort (agy checks the tier itself).
  ClaudeModelInfo info;
  if (agy_model_info(s->model, &info)) add_arg(sp, "--model"), add_arg(sp, info.apiModel), add_arg(sp, "--effort"), add_arg(sp, info.effort);
  else if (s->model && *s->model) add_arg(sp, "--model"), add_arg(sp, s->model);
  if (s->convId && *s->convId) add_arg(sp, "--conversation"), add_arg(sp, s->convId);
  add_arg(sp, "--add-dir");
  add_arg(sp, MEDIA_DIR); // downloaded QQ images and files
  add_arg(sp, "-p");     // print mode; the messages come on stdin
  add_arg(sp, "");
  return true;
}

static bool claude_spec(const Session *s, const Config *cfg, SpawnSpec *sp, char **err) {
  ClaudeModelInfo info;
  if (!claude_model_info(s->model, &info)) {
    *err = tfmt("不是 Claude 模型：%s", s->model ? s->model : "null");
    return false;
  }
  char *ws = tkeep(path_join(DATA_DIR, "claude-workspace"));
  mkdirs(ws);
  mkdirs(MEDIA_DIR);
  sp->bin = claude_bin(cfg);
  sp->cwd = ws;
  sp->stripQQ = true; // not a nested session, no gateway settings
  const char *args[] = {"-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
                        "--include-partial-messages", // text as it is written, for streaming private replies
                        "--model", info.apiModel, "--effort", info.effort, s->resume ? "--resume" : "--session-id", s->convId ? s->convId : "",
                        "--dangerously-skip-permissions",
                        "--disallowedTools", "mcp__blender__generate_image", // drawing is Gemini's alone
                        "--add-dir", MEDIA_DIR};
  for (size_t i = 0; i < sizeof args / sizeof *args; i++) add_arg(sp, args[i]);
  char *promptFile = system_prompt_file();
  if (promptFile) add_arg(sp, "--system-prompt-file"), add_arg(sp, promptFile);
  return true;
}

static char *dsh_bin(const Config *cfg) {
  return cli_detect_resolve("deepseek", cfg);
}

static void ensure_deepseek_agents_md(const char *ws) {
  char *path = tkeep(path_join(ws, "AGENTS.md"));
  if (file_exists(path)) return;
  static const char rules[] =
      "# QQ Bot 工作规则（DeepSeek）\n\n"
      "- 你通过 QQ Bot 网关回复 QQ 私聊或群聊消息。你的最终文字回答会由网关自动发到 QQ，直接写回复内容即可，不要描述发送过程。\n"
      "- 回复适合手机阅读，简洁自然，少用重型 Markdown 和表格。\n"
      "- 每条输入以 `[QQ] chat_key=... msg_id=...` 开头。如需发图片/文件/表情包/卡片/定时提醒/访问共享媒体库，可直接使用已挂载的 `qq-bot` MCP 工具（如 `qq_bot_send_media`、`qq_bot_library`、`qq_bot_send_card`、`qq_bot_reply`、`qq_bot_schedule`），参数里的 `chat_key` 和 `msg_id` 填消息头部的值。\n"
      "- 普通文字回复直接输出即可；若已调用 `qq_bot_reply` 发送文本，则无需重复输出。\n"
      "- 称呼对方用「你」，不要使用「主人」等称呼。\n";
  file_write(path, rules, sizeof rules - 1);
}

// An explicit official route also limits Harness model discovery to that route.
static bool dsh_provider_patch(SpawnSpec *sp, const char *provider, char **err) {
  bool account = str_eq(provider, "deepseek-account");
  if (!account && !str_eq(provider, "deepseek-official")) return true;
  char *path = tkeep(data_path(account ? "dsh-acp-account.patch.yml" : "dsh-acp-official.patch.yml"));
  char *patch = tfmt("- id: %s\n  disabled: true\n- id: acp\n  config:\n    provider: %s\n    model: deepseek-flash\n",
                     account ? "llm-deepseek" : "llm-deepseek-account", provider);
  char *previous = file_read_limited(path, NULL, 4096);
  bool ok = (previous && str_eq(previous, patch)) || file_write_atomic(path, patch, strlen(patch));
  free(previous);
  if (!ok) {
    *err = tfmt("无法写入 DeepSeek Harness 启动配置：%s", path);
    return false;
  }
  add_arg(sp, "--patch");
  add_arg(sp, path);
  return true;
}

static bool dsh_spec(const Session *s, const Config *cfg, SpawnSpec *sp, char **err) {
  ClaudeModelInfo info;
  if (!deepseek_model_info(s->model, &info)) {
    *err = tfmt("不是 DeepSeek 模型：%s", s->model ? s->model : "null");
    return false;
  }
  char *ws = tkeep(path_join(DATA_DIR, "deepseek-workspace"));
  mkdirs(ws);
  mkdirs(MEDIA_DIR);
  ensure_deepseek_agents_md(ws);
  Session *mut = (Session *)s;
  mut->isAcp = true;
  free(mut->acpProvider);
  mut->acpProvider = *cfg->dshProvider ? xstrdup(cfg->dshProvider) : NULL;
  free(mut->acpApiModel);
  mut->acpApiModel = xstrdup(info.apiModel);
  free(mut->acpEffort);
  mut->acpEffort = xstrdup(info.effort);
  free(mut->acpCwd);
  mut->acpCwd = xstrdup(ws);
  sp->bin = dsh_bin(cfg);
  sp->cwd = ws;
  sp->stripQQ = true;
  add_arg(sp, "--profile");
  add_arg(sp, "acp");
  return dsh_provider_patch(sp, cfg->dshProvider, err);
}

// ---------------------------------------------------------------------------------------------
// manager
// ---------------------------------------------------------------------------------------------

static const Adapter *adapter_of(const char *backend) {
  return str_eq(backend, "agy") ? &AGY : str_eq(backend, "claude") ? &CLAUDE : str_eq(backend, "deepseek") ? &DSH : NULL;
}

static char *key_of(const char *backend, const char *chatKey) { return tfmt("%s|%s", backend, chatKey); }

static Session *live_by_key(const char *key) {
  for (Session *s = g_live; s; s = s->next)
    if (str_eq(s->key, key)) return s;
  return NULL;
}

static int live_count(void) {
  int n = 0;
  for (Session *s = g_live; s; s = s->next)
    if (!s->stopReason && !str_eq(s->state, "exited")) n++;
  return n;
}

// Over the limit: close the idle sessions used longest ago.
static void make_room(int incoming) {
  int live = live_count();
  int toClose = live + incoming - g_maxResident;
  while (toClose-- > 0) {
    Session *oldest = NULL;
    for (Session *s = g_live; s; s = s->next)
      if (str_eq(s->state, "idle") && !s->stopReason && (!oldest || s->lastActiveAt < oldest->lastActiveAt)) oldest = s;
    if (!oldest) break;
    session_close(oldest, "evicted");
  }
}

static Session *spawn_session(const Adapter *ad, const char *chatKey, const char *model, const char *convId, bool resume, const Config *cfg, const char *label) {
  make_room(1);
  Session *s = xcalloc(1, sizeof *s);
  char *id = random_hex(4);
  memcpy(s->id, id, 8);
  free(id);
  s->ad = ad;
  s->key = xstrdup(key_of(ad->name, chatKey));
  s->chatKey = xstrdup(chatKey);
  s->label = xstrdup(label ? label : "");
  s->model = model ? xstrdup(model) : NULL;
  s->convId = convId && *convId ? xstrdup(convId) : NULL;
  s->resume = resume;
  s->state = "new";
  s->lastActiveAt = now_ms();
  s->log = jv_arr();
  s->refs = 1; // the live list
  rt_signal_init(&s->ioSig);
  // Appended, so the list keeps start order like the Map in the Node version.
  Session **tail = &g_live;
  while (*tail) tail = &(*tail)->next;
  *tail = s;
  session_start(s, cfg);
  emit_change();
  return s;
}

// The session for this chat, started (or restarted) to match the model and conversation asked for.
static Session *ensure(const CliRunOpts *o, const Adapter *ad) {
  Session *s = live_by_key(key_of(ad->name, o->chatKey));
  bool convDiffers = o->convId && *o->convId && s && s->convId && !str_eq(s->convId, o->convId);
  bool mismatch = s && (o->fresh || s->stopReason || str_eq(s->state, "exited") || !str_eq(s->model, o->model) || convDiffers);
  if (mismatch) {
    if (!str_eq(s->state, "exited")) {
      add_log(s, "sys", tfmt("切换到 %s%s，重启进程", o->model ? o->model : "null", o->convId && *o->convId ? tfmt(" / %s", o->convId) : ""));
      session_kill(s, "replaced");
    }
    if (in_list(g_live, s)) {
      list_remove(&g_live, s);
      session_unref(s);
    }
    s = NULL;
  }
  if (!s) {
    bool resume = o->convId && *o->convId && o->resume;
    s = spawn_session(ad, o->chatKey, o->model, o->convId, resume, o->cfg ? o->cfg : config_load(), o->label);
  } else if (o->label && *o->label) {
    free(s->label);
    s->label = xstrdup(o->label);
  }
  return s;
}

CliResult cli_run(const CliRunOpts *o) {
  const Adapter *ad = adapter_of(o->backend);
  if (!ad) return (CliResult){.kind = "failed", .error = tfmt("没有 %s 的适配器", o->backend)};
  RtChain *chain = rt_chain_enter(key_of(ad->name, o->chatKey));
  Session *s = ensure(o, ad);
  s->refs++;
  CliResult r = session_run(s, o);
  session_unref(s);
  rt_chain_leave(chain);
  return r;
}

Jv *cli_warm(const CliRunOpts *o) {
  const Adapter *ad = adapter_of(o->backend);
  if (!ad) return NULL;
  return session_info(ensure(o, ad));
}

static Session *find(const char *idOrKey) {
  for (Session *list = g_live; list; list = list->next)
    if (str_eq(list->id, idOrKey) || str_eq(list->key, idOrKey)) return list;
  for (Session *list = g_exited; list; list = list->next)
    if (str_eq(list->id, idOrKey) || str_eq(list->key, idOrKey)) return list;
  return NULL;
}

int cli_stop_busy_count(const char *chatKey, const char *backend) {
  int n = 0;
  for (Session *s = g_live; s; s = s->next)
    if (str_eq(s->chatKey, chatKey) && (!backend || str_eq(s->ad->name, backend)) && str_eq(s->state, "busy") && session_kill(s, "user")) n++;
  return n;
}

bool cli_busy(const char *chatKey, const char *backend) {
  for (Session *s = g_live; s; s = s->next)
    if (str_eq(s->chatKey, chatKey) && (!backend || str_eq(s->ad->name, backend)) && str_eq(s->state, "busy")) return true;
  return false;
}

bool cli_stop(const char *idOrKey, const char *reason) {
  Session *s = find(idOrKey);
  return s ? session_kill(s, reason ? reason : "user") : false;
}

// Same model and conversation, fresh process (e.g. after editing the persona or the CLI's own config).
Jv *cli_restart(const char *idOrKey) {
  Session *s = find(idOrKey);
  if (!s) return NULL;
  if (!str_eq(s->state, "exited")) session_kill(s, "restart");
  // Transfer the live-list reference to this call, or borrow a reference from history.
  if (in_list(g_live, s)) list_remove(&g_live, s);
  else s->refs++;
  Session *n = spawn_session(s->ad, s->chatKey, s->model, s->convId, s->convId != NULL, config_load(), s->label);
  session_unref(s);
  return session_info(n);
}

Jv *cli_list(void) {
  Jv *out = jv_arr();
  for (Session *s = g_live; s; s = s->next) jv_push(out, session_info(s));
  for (Session *s = g_exited; s; s = s->next) jv_push(out, session_info(s));
  return out;
}

Jv *cli_log_of(const char *id) {
  Session *s = find(id);
  return s ? jv_clone(s->log) : NULL;
}

Jv *cli_info(const char *idOrKey) {
  Session *s = find(idOrKey);
  return s ? session_info(s) : NULL;
}

int cli_live_count(void) { return live_count(); }

void cli_stop_all(void) {
  for (Session *s = g_live; s; s = s->next) session_kill(s, "shutdown");
}

void cli_set_policy(double idleMinutes, int maxResident) {
  if (idleMinutes > 0) g_idleMs = (int64_t)(idleMinutes * 60000);
  if (maxResident > 0) g_maxResident = maxResident;
}

void cli_get_policy(int64_t *idleMs, int *maxResident) {
  *idleMs = g_idleMs;
  *maxResident = g_maxResident;
}

static void sweep(void *unused) {
  (void)unused;
  make_room(0);
  int64_t now = now_ms();
  for (Session *s = g_live; s; s = s->next) {
    if (str_eq(s->state, "idle") && !s->stopReason && now - s->lastActiveAt > g_idleMs) {
      add_log(s, "sys", tfmt("空闲超过 %d 分钟，关闭", (int)llround(g_idleMs / 60000.0)));
      session_close(s, "idle");
    } else if (!s->cur && str_eq(s->state, "starting") && !s->stopReason && now - s->startedAt > 60000) {
      add_log(s, "err", "启动握手超时，关闭进程");
      session_kill(s, "acp_init_timeout");
    }
  }
}

void cli_sweep(void) { sweep(NULL); }

void sessions_init(double idleMinutes, int maxResident) {
  cli_set_policy(idleMinutes, maxResident);
  rt_every("cli-sweep", 30000, sweep, NULL);
}
