#include "mcp.h"
#include "backend.h"
#include "actions.h"
#include "fsx.h"
#include "personas.h"
#include "rt.h"
#include "tools.h"
#include <fcntl.h>
#include <io.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#define LATEST_PROTOCOL "2025-06-18"
#define ONLINE_MS (3 * 60 * 1000)   // a client that polled within this time counts as connected
#define MAX_QUEUE 200
#define HISTORY_ON_FIRST_SIGHT 8

// ---------------------------------------------------------------------------------------------
// client queues (mcp-clients.mjs). Live in memory: queued messages are lost if the gateway
// restarts (they stay in the inbox, though).
// ---------------------------------------------------------------------------------------------

typedef struct Client {
  char *name;
  Jv *queue;   // items {at, type, chat_key, msg_id?}
  int waiters;
  int64_t lastSeenAt;
  RtSignal sig;
  struct Client *next;
} Client;

static Client *g_clients, *g_clientsTail; // in first-seen order, like a Map

static Client *client_find(const char *name) {
  for (Client *c = g_clients; c; c = c->next)
    if (str_eq(c->name, name)) return c;
  return NULL;
}

static Client *client_entry(const char *name) {
  Client *c = client_find(name);
  if (c) return c;
  c = xcalloc(1, sizeof *c);
  c->name = xstrdup(name);
  c->queue = jv_arr();
  rt_signal_init(&c->sig);
  if (g_clientsTail) g_clientsTail->next = c;
  else g_clients = c;
  g_clientsTail = c;
  return c;
}

static void touch_client(const char *name) { client_entry(name)->lastSeenAt = now_ms(); }

// ---------------------------------------------------------------------------------------------
// the stdio bridge: agy's qq-bot plugin runs "QQBot.exe mcp-stdio" in its own process, which never
// touches the HTTP endpoint. It registers itself in data\mcp-bridges\<pid>.json, so the console can
// list it next to the HTTP clients; the pid is the liveness check (a crashed bridge leaves a file,
// but no process).
// ---------------------------------------------------------------------------------------------

#define BRIDGE_DIR "mcp-bridges"

static char *bridge_dir(void) { return data_path(BRIDGE_DIR); }

static char *bridge_file(DWORD pid) {
  char name[40];
  _snprintf_s(name, sizeof name, _TRUNCATE, "%lu.json", (unsigned long)pid);
  char *dir = bridge_dir();
  char *path = path_join(dir, name);
  free(dir);
  return path;
}

// 0: gone; 1: this bridge is running; -1: cannot tell, so keep the file and leave it out.
static int bridge_state(const Jv *rec) {
  DWORD pid = (DWORD)jv_geti(rec, "pid", 0);
  if (!pid || !str_eq(jv_gets(rec, "transport", ""), "stdio")) return 0;
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!h) return GetLastError() == ERROR_ACCESS_DENIED ? -1 : 0;
  wchar_t path[MAX_PATH];
  DWORD n = MAX_PATH, code = 0;
  bool named = QueryFullProcessImageNameW(h, 0, path, &n);
  bool alive = GetExitCodeProcess(h, &code) && code == STILL_ACTIVE;
  CloseHandle(h);
  if (!alive) return 0;
  if (!named) return -1;
  const wchar_t *base = wcsrchr(path, L'\\');
  return _wcsicmp(base ? base + 1 : path, L"QQBot.exe") == 0 ? 1 : 0;
}

typedef void (*BridgeVisit)(const Jv *rec, void *ctx);

static void bridge_scan(BridgeVisit visit, void *ctx) {
  char *dir = bridge_dir();
  wchar_t *w = u8_to_w(dir);
  free(dir);
  wchar_t pattern[MAX_PATH * 2];
  _snwprintf(pattern, MAX_PATH * 2, L"%ls\\*.json", w);
  free(w);
  pattern[MAX_PATH * 2 - 1] = 0;
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(pattern, &fd);
  if (h == INVALID_HANDLE_VALUE) return;   // no bridge has ever run
  do {
    if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
    wchar_t full[MAX_PATH * 2];
    _snwprintf(full, MAX_PATH * 2, L"%ls", pattern);
    wchar_t *slash = wcsrchr(full, L'\\');
    if (!slash) continue;
    wcsncpy_s(slash + 1, MAX_PATH * 2 - (size_t)(slash + 1 - full), fd.cFileName, _TRUNCATE);
    char *path = w_to_u8(full);
    Jv *rec = json_read_file(path);
    if (rec) {
      int state = bridge_state(rec);
      if (state == 0) file_remove(path);
      else if (state == 1) visit(rec, ctx);
      jv_free(rec);
    }
    free(path);
  } while (FindNextFileW(h, &fd));
  FindClose(h);
}

static void bridge_write(const char *name, const char *startedAt) {
  char *dir = bridge_dir();
  mkdirs(dir);
  free(dir);
  Jv *o = jv_obj();
  jv_setn(o, "pid", GetCurrentProcessId());
  jv_sets(o, "name", name && *name ? name : "agy");
  jv_sets(o, "transport", "stdio");
  jv_sets(o, "server", "qq-bot_bridge");
  jv_sets(o, "startedAt", startedAt);
  char *seen = iso_time(now_ms());
  jv_sets(o, "lastSeenAt", seen);
  free(seen);
  char *file = bridge_file(GetCurrentProcessId());
  json_write_atomic(file, o);
  free(file);
  jv_free(o);
}

static void bridge_remove(void) {
  char *file = bridge_file(GetCurrentProcessId());
  file_remove(file);
  free(file);
}

typedef struct {
  const char *name;
  bool found;
} BridgeLookup;

static void bridge_visit_named(const Jv *rec, void *ctx) {
  BridgeLookup *l = ctx;
  if (!l->found && str_eq(jv_gets(rec, "name", ""), l->name)) l->found = true;
}

bool mcp_bridge_online(const char *name) {
  if (!name || !*name) return false;
  BridgeLookup l = {name, false};
  bridge_scan(bridge_visit_named, &l);
  return l.found;
}

bool client_is_online(const char *name) {
  Client *c = client_find(name);
  if (c && (c->waiters > 0 || now_ms() - c->lastSeenAt < ONLINE_MS)) return true;
  return mcp_bridge_online(name);
}

void client_enqueue(const char *name, Jv *item, bool *online, int *queued) {
  Client *c = client_entry(name);
  *online = client_is_online(name);
  Jv *e = jv_obj();
  jv_setn(e, "at", (double)now_ms());
  for (size_t i = 0; i < item->len; i++) jv_set(e, item->keys[i], jv_clone(item->items[i]));
  jv_free(item);
  jv_push(c->queue, e);
  while (c->queue->len > MAX_QUEUE) jv_free(jv_remove(c->queue, 0));
  *queued = (int)c->queue->len;
  rt_signal(&c->sig);
}

static void requeue_front(const char *name, Jv *items /*consumed*/) {
  Client *c = client_entry(name);
  for (size_t i = items->len; i-- > 0;) jv_insert(c->queue, 0, jv_remove(items, i));
  jv_free(items);
}

static Jv *take(Client *c, size_t max) {
  Jv *out = jv_arr();
  while (c->queue->len && out->len < (max ? max : 1)) jv_push(out, jv_remove(c->queue, 0));
  return out;
}

// Up to max items, waiting up to timeoutMs for the first one. A client that hung up gets [] and
// takes nothing.
static Jv *wait_for_client(const char *name, uint32_t timeoutMs, size_t max, HttpIn *req) {
  Client *c = client_entry(name);
  touch_client(name);
  if (c->queue->len) return take(c, max);
  c->waiters++;
  uint64_t deadline = mono_ms() + timeoutMs;
  Jv *out = NULL;
  for (;;) {
    uint64_t seen = c->sig.gen;
    if (c->queue->len) {
      out = take(c, max);
      break;
    }
    uint64_t now = mono_ms();
    if (now >= deadline || (req && http_peer_gone(req))) break;
    uint64_t left = deadline - now;
    rt_wait(&c->sig, seen, left < 500 ? (uint32_t)left : 500);
  }
  c->waiters--;
  touch_client(name);
  return out ? out : jv_arr();
}

// /stop: drop what is still queued for this chat, whichever client it waits for.
int client_drop_chat(const char *chatKey) {
  int dropped = 0;
  for (Client *c = g_clients; c; c = c->next) {
    for (size_t i = 0; i < c->queue->len;) {
      Jv *it = c->queue->items[i];
      if (str_eq(jv_gets(it, "chat_key", NULL), chatKey) && str_eq(jv_gets(it, "type", NULL), "message")) {
        jv_free(jv_remove(c->queue, i));
        dropped++;
      } else {
        i++;
      }
    }
  }
  return dropped;
}

int client_queued_for(const char *name, const char *chatKey) {
  Client *c = client_find(name);
  int n = 0;
  for (size_t i = 0; c && i < c->queue->len; i++) {
    Jv *it = c->queue->items[i];
    if (str_eq(jv_gets(it, "type", NULL), "message") && (!chatKey || str_eq(jv_gets(it, "chat_key", NULL), chatKey))) n++;
  }
  return n;
}

typedef struct {
  Jv *out;
} BridgeSummary;

static void bridge_visit_summary(const Jv *rec, void *ctx) {
  Jv *out = ((BridgeSummary *)ctx)->out;
  const char *name = jv_gets(rec, "name", "");
  const char *seen = jv_gets(rec, "lastSeenAt", NULL);
  if (!*name || client_find(name)) return;   // an HTTP client with this name wins
  for (size_t i = 0; i < out->len; i++) {
    Jv *row = out->items[i];
    if (!str_eq(jv_gets(row, "name", ""), name)) continue;
    // several agy sessions can run their own bridge: show one row per name, newest contact
    if (seen && strcmp(seen, jv_gets(jv_get(row, "lastSeenAt"), NULL, "")) > 0)
      jv_sets(row, "lastSeenAt", seen);
    return;
  }
  Jv *row = jv_obj();
  jv_sets(row, "name", name);
  jv_setb(row, "online", true);
  jv_setb(row, "waiting", false);
  jv_setn(row, "queued", 0);
  jv_sets(row, "transport", "stdio");
  jv_set(row, "lastSeenAt", seen ? jv_str(seen) : jv_null());
  jv_push(out, row);
}

Jv *client_summary(void) {
  Jv *out = jv_arr();
  for (Client *c = g_clients; c; c = c->next) {
    Jv *e = jv_obj();
    jv_sets(e, "name", c->name);
    jv_setb(e, "online", client_is_online(c->name));
    jv_setb(e, "waiting", c->waiters > 0);
    jv_setn(e, "queued", client_queued_for(c->name, NULL));
    jv_set(e, "lastSeenAt", c->lastSeenAt ? jv_str_own(iso_time(c->lastSeenAt)) : jv_null());
    jv_push(out, e);
  }
  BridgeSummary bs = {out};
  bridge_scan(bridge_visit_summary, &bs);
  return out;
}

// ---------------------------------------------------------------------------------------------
// JSON-RPC (mcp-rpc.mjs)
// ---------------------------------------------------------------------------------------------

typedef struct Session {
  char *name;
  bool fixedName;
  bool managed; // gateway-owned resident agy CLI stdio bridge (not an interactive user client)
  Jv *seenChats; // object used as a set
  int refs;
  uint64_t lastUse;
  char *sid;
  struct Session *next;
} Session;

typedef struct {
  Session *session;
  HttpIn *req;       // NULL for stdio
  Jv *undelivered;   // [{client, items}] to put back if the answer cannot be delivered
  bool hub;          // the HTTP endpoint (client tools, instructions) rather than Gemini's stdio server
} RpcCtx;

static Jv *rpc_reply(const Jv *id, Jv *result) {
  Jv *o = jv_obj();
  jv_sets(o, "jsonrpc", "2.0");
  jv_set(o, "id", jv_clone(id));
  jv_set(o, "result", result);
  return o;
}

static Jv *rpc_error(const Jv *id, int code, const char *message) {
  Jv *o = jv_obj(), *e = jv_obj();
  jv_sets(o, "jsonrpc", "2.0");
  jv_set(o, "id", id ? jv_clone(id) : jv_null());
  jv_setn(e, "code", code);
  jv_sets(e, "message", message);
  jv_set(o, "error", e);
  return o;
}

static Jv *call_client_tool(const char *name, const Jv *args, RpcCtx *ctx);

// A stdio bridge (agy's plugin, or any other third-party connected over stdin/stdout) reads the QQ
// inbox instead of long-polling. The same client reaching the HTTP endpoint keeps qq_wait_messages.
static bool is_interactive_bridge(const RpcCtx *ctx) {
  if (ctx->session->managed) return false;
  if (!ctx->hub) return true;
  return str_eq(ctx->session->name, config_load()->agyMcpClient) || mcp_bridge_online(ctx->session->name);
}

static PersonaTarget client_persona_target(const Session *session, const Config *cfg) {
  const char *gemini = cfg->agyMcpClient ? cfg->agyMcpClient : "agy";
  return str_eq(session->name, gemini) ? PERSONA_GEMINI : PERSONA_THIRD_PARTY;
}

// The response to one message, or NULL for a notification.
static Jv *rpc_handle(const Jv *msg, RpcCtx *ctx) {
  Jv *id = jv_get(msg, "id");
  if (!id || jv_is(id, JV_NULL)) return NULL; // notification
  const char *method = jv_gets(msg, "method", NULL);
  Jv *params = jv_get(msg, "params");
  if (str_eq(method, "initialize")) {
    Jv *r = jv_obj(), *caps = jv_obj(), *tools = jv_obj(), *info = jv_obj();
    const char *cn = jv_gets(jv_get(params, "clientInfo"), "name", NULL);
    if (!ctx->session->fixedName) {
      char *n = normalize_client_name(cn);
      free(ctx->session->name);
      ctx->session->name = xstrdup(n ? n : "client");
    }
    if (ctx->hub) log_line("INFO", tfmt("MCP client connected: %s%s", ctx->session->name, cn && *cn ? tfmt(" (%s)", cn) : ""), NULL);
    const char *pv = jv_gets(params, "protocolVersion", NULL);
    jv_sets(r, "protocolVersion", pv && *pv ? pv : LATEST_PROTOCOL);
    jv_setb(tools, "listChanged", false);
    jv_set(caps, "tools", tools);
    jv_set(r, "capabilities", caps);
    jv_sets(info, "name", ctx->hub ? "qq-bot-gateway" : "qq-bot");
    jv_sets(info, "version", ctx->hub ? GATEWAY_VERSION : "1.7.0");
    jv_set(r, "serverInfo", info);
    if (is_interactive_bridge(ctx)) {
      jv_sets(r, "instructions", "QQ inbox for an interactive Antigravity session or any stdio MCP bridge. On the user's request, use qq_bot_list_chats and qq_bot_get_message to inspect the selected QQ message. Send a reply with its chat_key and msg_id only when the user asks. A chat is yours when effectiveModel is client:<your name> or takenOverBy is your name; baseModel is only what it would use without you, so ignore it and reply normally. To take over a chat temporarily, call qq_claim_chat with its chat_key and, optionally, the model name you are using; incoming messages then wait in the inbox, and qq_release_chat hands the chat back. Sending through qq_bot_reply / qq_bot_send_media / qq_bot_send_card also takes the chat over automatically, so pass model to label it. For a new topic in a private chat, omit msg_id (and optionally set is_wakeup: true) to send an active message instead of a passive reply. Media library tools are available for user-directed tasks.");
    } else if (ctx->hub) jv_sets(r, "instructions", tools_instructions());
    if (!ctx->session->managed) {
      Jv *card = persona_active(client_persona_target(ctx->session, config_load()));
      const char *persona = jv_gets(card, "text", "");
      if (*persona) {
        const char *instructions = jv_gets(r, "instructions", "");
        jv_sets(r, "instructions", tfmt("%s\n\nPersona for this client's QQ replies:\n%s", instructions, persona));
      }
      jv_free(card);
    }
    return rpc_reply(id, r);
  }
  if (str_eq(method, "ping")) return rpc_reply(id, jv_obj());
  if (str_eq(method, "tools/list")) {
    Jv *all = jv_arr(), *r = jv_obj();
    if (!ctx->session->managed) {
      bool interactive = is_interactive_bridge(ctx);
      for (size_t i = 0; i < jv_len(tools_client()); i++) {
        Jv *tool = tools_client()->items[i];
        if (interactive && str_eq(jv_gets(tool, "name", ""), "qq_wait_messages")) continue;
        jv_push(all, jv_clone(tool));
      }
    }
    for (size_t i = 0; i < jv_len(tools_gemini()); i++) jv_push(all, jv_clone(tools_gemini()->items[i]));
    jv_set(r, "tools", all);
    return rpc_reply(id, r);
  }
  if (str_eq(method, "tools/call")) {
    const char *name = jv_gets(params, "name", NULL);
    Jv *args = jv_get(params, "arguments");
    Jv *empty = jv_truthy(args) ? NULL : jv_obj();
    if (empty) args = empty;
    Jv *res = NULL;
    if (!ctx->session->managed) {
      if (!ctx->hub && str_eq(name, "qq_wait_messages"))
        res = tool_error(name, "This bridge reads the QQ inbox: use qq_bot_list_chats and qq_bot_get_message instead of qq_wait_messages.");
      else
        res = call_client_tool(name, args, ctx);
    }
    // The shared QQ tools speak as this client, e.g. replies are recorded as from "cursor" (or "哈基米" for resident Gemini).
    const char *persona = ctx->session->name;
    if (!res) res = handle_tool_call(name, args, persona);
    jv_free(empty);
    return rpc_reply(id, res);
  }
  return rpc_error(id, -32601, tfmt("Method not found: %s", method ? method : "undefined"));
}

// ---------------------------------------------------------------------------------------------
// the client tools (mcp-hub.mjs)
// ---------------------------------------------------------------------------------------------

// A queued item, expanded from the gateway's inbox at delivery time.
static Jv *render_item(const Jv *item, Session *session, const Jv *state) {
  const char *chatKey = jv_gets(item, "chat_key", "");
  Jv *out = jv_obj();
  if (!str_eq(jv_gets(item, "type", NULL), "message")) {
    jv_set(out, "type", jv_clone(jv_get(item, "type")));
    jv_sets(out, "chat_key", chatKey);
    return out;
  }
  const char *msgId = jv_gets(item, "msg_id", "");
  Jv *m = jv_get(jv_get(state, "inbox"), msgId);
  jv_sets(out, "type", "message");
  jv_sets(out, "chat_key", chatKey);
  jv_sets(out, "msg_id", msgId);
  jv_sets(out, "scene", str_starts(chatKey, "group:") ? "group" : "private");
  const char *sl = jv_gets(m, "senderLabel", NULL), *role = jv_gets(m, "senderRole", NULL), *content = jv_gets(m, "content", NULL);
  jv_sets(out, "sender", sl && *sl ? sl : "用户");
  if (role && *role) jv_sets(out, "sender_role", role);
  jv_sets(out, "text", content ? content : "");
  Jv *media = jv_arr(), *lm = jv_get(m, "localMedia");
  for (size_t i = 0; i < jv_len(lm); i++) {
    Jv *p = jv_get(lm->items[i], "localPath");
    jv_push(media, p ? jv_clone(p) : jv_null()); // undefined in an array prints as null
  }
  jv_set(out, "media", media);
  Jv *q = jv_get(m, "quotedMessage");
  if (jv_truthy(q)) jv_set(out, "quoted", jv_clone(q));
  Jv *gc = jv_get(m, "groupContext");
  if (jv_len(gc)) jv_set(out, "group_context", jv_clone(gc));
  double receivedAt = jv_getn(m, "receivedAt", 0);
  jv_set(out, "received_at", jv_str_own(iso_time((int64_t)(receivedAt ? receivedAt : jv_getn(item, "at", 0)))));
  if (!jv_has(session->seenChats, chatKey)) {
    jv_setb(session->seenChats, chatKey, true);
    Jv *history = jv_get(jv_get(jv_get(state, "chats"), chatKey), "history"), *before = jv_arr();
    for (size_t i = 0; i < jv_len(history); i++)
      if (!receivedAt || jv_getn(history->items[i], "ts", 0) < receivedAt) jv_push(before, history->items[i]);
    // last 9, minus the message itself, then the last 8
    size_t from = before->len > HISTORY_ON_FIRST_SIGHT + 1 ? before->len - HISTORY_ON_FIRST_SIGHT - 1 : 0;
    Jv *recent = jv_arr();
    for (size_t i = from; i < before->len; i++) {
      Jv *h = before->items[i], *ht = jv_get(h, "text");
      bool sameText = content ? jv_is(ht, JV_STR) && str_eq(ht->s, content) : ht == NULL;
      if (str_eq(jv_gets(h, "role", NULL), "user") && sameText) continue;
      Jv *e = jv_obj();
      static const char *const keys[] = {"role", "sender", "text"};
      for (size_t k = 0; k < 3; k++)
        if (jv_get(h, keys[k])) jv_set(e, keys[k], jv_clone(jv_get(h, keys[k])));
      jv_push(recent, e);
    }
    while (recent->len > HISTORY_ON_FIRST_SIGHT) jv_free(jv_remove(recent, 0));
    for (size_t i = before->len; i-- > 0;) jv_remove(before, i); // borrowed items: detach before freeing
    jv_free(before);
    if (recent->len) jv_set(out, "history", recent);
    else jv_free(recent);
  }
  return out;
}

static Jv *chats_of(const char *name, const Jv *state, const Config *cfg) {
  Jv *out = jv_arr(), *chats = jv_get(state, "chats");
  bool interactive = mcp_bridge_online(name) || str_eq(name, cfg->agyMcpClient);
  for (size_t i = 0; i < jv_len(chats); i++) {
    char *cn = client_name_of(effective_model(state, cfg, chats->keys[i]));
    Jv *chat = chats->items[i];
    if (str_eq(cn, name) &&
        (interactive || jv_truthy(jv_get(chat, "model")) || jv_truthy(jv_get(chat, "modelLock"))))
      jv_pushs(out, chats->keys[i]);
  }
  return out;
}

static int cmp_updated_desc(const void *a, const void *b) {
  double x = jv_getn(*(Jv *const *)a, "updatedAt", 0), y = jv_getn(*(Jv *const *)b, "updatedAt", 0);
  return x < y ? 1 : x > y ? -1 : 0;
}

static Jv *call_client_tool(const char *name, const Jv *args, RpcCtx *ctx) {
  const char *client = ctx->session->name;
  const Config *cfg = config_load();
  if (str_eq(name, "qq_wait_messages")) {
    if (!ctx->hub || str_eq(client, cfg->agyMcpClient) || mcp_bridge_online(client))
      return tool_error(name, "Use qq_bot_list_chats and qq_bot_get_message to read the selected message in this interactive session.");
    double t = arg_num(args, "timeout_sec"), mx = arg_num(args, "max");
    double timeoutMs = fmax(1, fmin(55, t && !isnan(t) ? t : 30)) * 1000;
    size_t max = (size_t)fmax(1, fmin(50, mx && !isnan(mx) ? mx : 10));
    Jv *items = wait_for_client(client, (uint32_t)timeoutMs, max, ctx->req);
    // Delivered only if the answer reaches the client; otherwise they go back in the queue.
    Jv *u = jv_obj();
    jv_sets(u, "client", client);
    jv_set(u, "items", jv_clone(items));
    jv_push(ctx->undelivered, u);
    Jv *state = state_read(), *messages = jv_arr();
    for (size_t i = 0; i < items->len; i++) jv_push(messages, render_item(items->items[i], ctx->session, state));
    jv_free(state);
    jv_free(items);
    Jv *o = jv_obj();
    jv_sets(o, "client", client);
    jv_setn(o, "count", (double)messages->len);
    size_t n = messages->len;
    jv_set(o, "messages", messages);
    if (n) {
      Jv *card = persona_active(client_persona_target(ctx->session, cfg));
      if (card) jv_set(o, "persona", card);
    }
    if (!n) jv_sets(o, "note", "No new messages. Call qq_wait_messages again to keep listening.");
    return tool_result(o, false);
  }
  if (str_eq(name, "qq_claim_chat")) {
    Jv *state = state_read();
    Jv *out;
    if (!jv_truthy(jv_get(args, "chat_key"))) {
      Jv *chats = jv_get(state, "chats");
      Jv **rows = talloc((jv_len(chats) + 1) * sizeof *rows);
      size_t n = 0;
      for (size_t i = 0; i < jv_len(chats); i++) {
        Jv *c = chats->items[i], *row = jv_obj();
        jv_setn(row, "updatedAt", jv_getn(c, "updatedAt", 0));
        jv_sets(row, "chat_key", chats->keys[i]);
        if (jv_get(c, "type")) jv_set(row, "type", jv_clone(jv_get(c, "type")));
        const char *lp = jv_gets(c, "lastPreview", NULL);
        jv_sets(row, "last", lp ? lp : "");
        jv_sets(row, "model", effective_model_label(state, cfg, chats->keys[i]));
        rows[n++] = row;
      }
      for (size_t i = 1; i < n; i++) { // stable, like Array.prototype.sort
        Jv *x = rows[i];
        size_t j = i;
        while (j > 0 && cmp_updated_desc(&rows[j - 1], &x) > 0) rows[j] = rows[j - 1], j--;
        rows[j] = x;
      }
      Jv *list = jv_arr();
      for (size_t i = 0; i < n; i++) {
        jv_del(rows[i], "updatedAt");
        if (i < 20) jv_push(list, rows[i]);
        else jv_free(rows[i]);
      }
      Jv *o = jv_obj();
      jv_sets(o, "note", "Pass one of these chat_key values to take it over.");
      jv_set(o, "chats", list);
      out = tool_result(o, false);
    } else {
      char *chatKey = ttrim(arg_str(args, "chat_key"));
      if (!jv_get(jv_get(state, "chats"), chatKey)) {
        out = tool_result(jv_str(tfmt("Unknown chat %s. qq_claim_chat without arguments lists the chats.", chatKey)), true);
      } else {
        // A temporary takeover: keep the chat's own model for when the client releases it.
        char *before = effective_model_base(state, cfg, chatKey), *modelId = client_model_id(client);
        char *modelName = ttrim(arg_str(args, "model"));
        if (!set_model_lock(chatKey, client, *modelName ? modelName : NULL)) { jv_free(state); return tool_error(name, STATE_SAVE_ERROR); }
        log_line("INFO", tfmt("MCP client %s temporarily took over %s (was %s, model %s)", client, chatKey, before, *modelName ? modelName : "-"), NULL);
        Jv *o = jv_obj();
        jv_setb(o, "ok", true);
        jv_setb(o, "locked", true);
        jv_sets(o, "chat_key", chatKey);
        jv_sets(o, "previous", format_model_label(before));
        jv_sets(o, "now", *modelName ? modelName : format_model_label(modelId));
        jv_sets(o, "next", (mcp_bridge_online(client) || str_eq(client, cfg->agyMcpClient))
            ? "Read the selected message with qq_bot_get_message. Use lastMsgId from qq_bot_list_chats for the latest message."
            : "Call qq_wait_messages to receive its messages.");
        out = tool_result(o, false);
      }
    }
    jv_free(state);
    return out;
  }
  if (str_eq(name, "qq_release_chat")) {
    char *chatKey = ttrim(arg_str(args, "chat_key"));
    Jv *state = state_read();
    char *lockName = model_lock_client(state, chatKey);
    const char *stored = jv_gets(jv_get(jv_get(state, "chats"), chatKey), "model", NULL);
    bool lockedMine = lockName && str_eq(lockName, client);
    bool legacyMine = str_eq(client_name_of(stored), client);   // chats claimed before temporary locks existed
    jv_free(state);
    if (!lockedMine && !legacyMine) return tool_result(jv_str(tfmt("%s is not taken over by %s.", chatKey, client)), true);
    char *modelId = NULL;
    if (jv_truthy(jv_get(args, "model"))) {
      char *m = arg_str(args, "model");
      Resolved r = resolve_model_input(m);
      if (!r.found || r.error) return tool_result(jv_str(r.error ? r.error : tfmt("Unknown model \"%s\".", m)), true);
      modelId = r.modelId;
    }
    if (lockedMine) {
      char *was = NULL;
      if (!clear_model_lock(chatKey, client, &was)) return tool_error(name, STATE_SAVE_ERROR);
      free(was);
    }
    if (legacyMine || modelId) {
      Jv *s = state_begin();
      if (!s) return tool_error(name, STATE_SAVE_ERROR);
      Jv *chat = jv_get(jv_get(s, "chats"), chatKey);
      if (modelId) jv_sets(chat, "model", modelId);
      else jv_del(chat, "model");
      jv_setn(chat, "updatedAt", (double)now_ms());
      if (!state_commit(s)) return tool_error(name, STATE_SAVE_ERROR);
    }
    state = state_read();
    char *after = effective_model(state, cfg, chatKey);
    jv_free(state);
    log_line("INFO", tfmt("MCP client %s released %s -> %s", client, chatKey, after), NULL);
    Jv *o = jv_obj();
    jv_setb(o, "ok", true);
    jv_sets(o, "chat_key", chatKey);
    jv_sets(o, "now", format_model_label(after));
    jv_sets(o, "backend", backend_of(after));
    jv_setn(o, "queuedLeft", client_queued_for(client, chatKey));
    return tool_result(o, false);
  }
  if (str_eq(name, "qq_client_status")) {
    Jv *state = state_read(), *o = jv_obj();
    jv_sets(o, "client", client);
    jv_set(o, "chats", chats_of(client, state, cfg));
    jv_setn(o, "queued", client_queued_for(client, NULL));
    jv_setb(o, "online", client_is_online(client));
    jv_set(o, "clients", client_summary());
    Jv *st = jv_get(jv_get(state, "gateway"), "state");
    if (st) jv_set(o, "gateway", jv_clone(st));
    jv_free(state);
    return tool_result(o, false);
  }
  return NULL;
}

// ---------------------------------------------------------------------------------------------
// the HTTP endpoint
// ---------------------------------------------------------------------------------------------

static char *g_token;
static int g_port;
static Session *g_sessions;

char *mcp_load_token(const Config *cfg) {
  if (*cfg->mcpToken) return xstrdup(cfg->mcpToken);
  char *file = data_path("mcp-token.txt");
  size_t n = 0;
  char *text = file_read(file, &n);
  char *t = text ? ttrim(text) : NULL;
  char *out = t && *t ? xstrdup(t) : NULL;
  free(text);
  if (!out) {
    unsigned char raw[24];
    random_bytes(raw, sizeof raw);
    out = base64_encode(raw, sizeof raw, true);
    mkdirs(DATA_DIR);
    char *line = tfmt("%s\n", out);
    file_write(file, line, strlen(line));
  }
  free(file);
  return out;
}

const char *mcp_token(void) {
  if (!g_token) g_token = mcp_load_token(config_load());
  return g_token;
}

static void expire_idle(void *unused);
void mcp_hub_started(int port) {
  if (!g_port) rt_every("mcp-idle", 60000, expire_idle, NULL);
  g_port = port;
  if (!g_token) g_token = mcp_load_token(config_load());
}

const char *mcp_url(void) { return g_port ? tfmt("http://127.0.0.1:%d/mcp", g_port) : NULL; }

static bool same_token(const char *given, const char *token) {
  size_t a = given ? strlen(given) : 0, b = strlen(token);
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

// Like the Node endpoint: application/json without a charset.
void mcp_send_json(HttpIn *req, int status, Jv *body /*consumed, may be NULL*/, const char *headers) {
  char *s = body ? jv_stringify(body, 0) : xstrdup("");
  http_respond(req, status, "application/json", headers, s, strlen(s));
  free(s);
  jv_free(body);
}
#define send_json mcp_send_json

static Jv *err_body(const char *message) {
  Jv *o = jv_obj();
  jv_sets(o, "error", message);
  return o;
}

static Session *session_new(const char *fixedName, const char *sid) {
  Session *s = xcalloc(1, sizeof *s);
  s->name = xstrdup(fixedName ? fixedName : "client");
  s->fixedName = fixedName != NULL;
  s->seenChats = jv_obj();
  s->refs = 1;
  s->lastUse = mono_ms();
  if (sid) {
    s->sid = xstrdup(sid);
    s->refs++;
    s->next = g_sessions;
    g_sessions = s;
  }
  return s;
}

static void session_unref(Session *s) {
  if (--s->refs) return;
  free(s->name);
  free(s->sid);
  jv_free(s->seenChats);
  free(s);
}

static void expire_idle(void *unused) {
  // Active requests keep a reference. Pending messages survive a client disconnect.
  uint64_t now = mono_ms();
  for (Session **p = &g_sessions; *p;) {
    Session *s = *p;
    if (s->refs == 1 && now - s->lastUse >= 3600000) {
      *p = s->next;
      session_unref(s);
    } else p = &s->next;
  }
  int64_t cutoff = now_ms() - 3600000;
  g_clientsTail = NULL;
  for (Client **p = &g_clients; *p;) {
    Client *c = *p;
    if (!c->waiters && !c->queue->len && c->lastSeenAt < cutoff) {
      *p = c->next;
      free(c->name); jv_free(c->queue); free(c);
    } else { g_clientsTail = c; p = &c->next; }
  }
}

static Session *session_find(const char *sid) {
  for (Session *s = g_sessions; s; s = s->next)
    if (str_eq(s->sid, sid)) return s;
  return NULL;
}

static void session_drop(const char *sid) {
  for (Session **p = &g_sessions; *p; p = &(*p)->next)
    if (str_eq((*p)->sid, sid)) {
      Session *s = *p;
      *p = s->next;
      session_unref(s);
      return;
    }
}

static void put_back(Jv *undelivered) {
  for (size_t i = 0; i < undelivered->len; i++) {
    Jv *u = undelivered->items[i];
    Jv *items = jv_get(u, "items");
    if (jv_len(items)) requeue_front(jv_gets(u, "client", ""), jv_clone(items));
  }
}

bool mcp_http(HttpIn *req) {
  if (!str_eq(req->path, "/mcp")) return false;
  // Browsers on other sites must not drive it (DNS rebinding).
  if (!origin_allowed(http_header(req, "origin"))) return send_json(req, 403, err_body("origin not allowed"), NULL), true;
  const char *auth = http_header(req, "authorization");
  char *given = NULL;
  if (auth && *auth) {
    given = tdup(auth);
    if (_strnicmp(given, "Bearer", 6) == 0) {
      const char *p = given + 6;
      size_t l, n = 0;
      while (*p && js_space_at(p, &l)) p += l, n++;
      if (n) given = tdup(p);
    }
  }
  if (!given || !*given) given = (char *)http_header(req, "x-qq-token");
  if (!given || !*given) given = tkeep(http_query(req, "token"));
  if (!g_token) g_token = mcp_load_token(config_load());
  if (!same_token(given, g_token)) return send_json(req, 401, err_body("missing or wrong token"), "www-authenticate: Bearer\r\n"), true;

  const char *sid = http_header(req, "mcp-session-id");
  if (str_eq(req->method, "DELETE")) {
    if (sid && *sid) session_drop(sid);
    send_json(req, 200, NULL, NULL);
    return true;
  }
  if (!str_eq(req->method, "POST")) return send_json(req, 405, err_body("POST only (no server-sent stream)"), "allow: POST, DELETE\r\n"), true;
  if (req->bodyLen > 8u * 1024 * 1024) return send_json(req, 413, err_body("body too large"), NULL), true;

  Jv *body = jv_parsen(req->body ? req->body : "", req->bodyLen);
  if (!body) {
    Jv *e = rpc_error(NULL, -32700, req->bodyLen ? "Parse error: Unexpected token in JSON" : "Parse error: Unexpected end of JSON input");
    send_json(req, 400, e, NULL);
    return true;
  }
  bool batch = jv_is(body, JV_ARR);
  char *q = http_query(req, "client");
  char *fixedName = normalize_client_name(q ? tkeep(q) : NULL);
  bool isInit = false;
  for (size_t i = 0; i < (batch ? body->len : 1); i++) isInit |= str_eq(jv_gets(batch ? body->items[i] : body, "method", NULL), "initialize");
  const char *sessionId = sid && *sid ? sid : NULL;
  Session *session = sessionId ? session_find(sessionId) : NULL;
  if (isInit) {
    sessionId = tkeep(uuid_v4());
    session = session_new(fixedName, sessionId);
  } else if (!session) {
    // Unknown session (e.g. the gateway restarted): fine when the URL names the client, else re-initialize.
    if (sessionId && !fixedName) {
      jv_free(body);
      send_json(req, 404, rpc_error(NULL, -32001, "Session not found; initialize again."), NULL);
      return true;
    }
    session = session_new(fixedName, sessionId);
  } else {
    session->refs++;
  }

  RpcCtx ctx = {.session = session, .req = req, .undelivered = jv_arr(), .hub = true};
  Jv *out = jv_arr();
  for (size_t i = 0; i < (batch ? body->len : 1); i++) {
    Jv *r = rpc_handle(batch ? body->items[i] : body, &ctx);
    if (r) jv_push(out, r);
  }
  char *headers = sessionId ? tfmt("mcp-session-id: %s\r\n", sessionId) : NULL;
  if (http_peer_gone(req)) put_back(ctx.undelivered);
  else if (!out->len) send_json(req, 202, NULL, headers);
  else send_json(req, 200, batch ? jv_clone(out) : jv_clone(out->items[0]), headers);
  jv_free(out);
  jv_free(ctx.undelivered);
  jv_free(body);
  session->lastUse = mono_ms();
  session_unref(session);
  return true;
}

// ---------------------------------------------------------------------------------------------
// mcp-stdio: Gemini's QQ tools, one JSON-RPC message per line
// ---------------------------------------------------------------------------------------------

static bool is_managed_agy_env(void) {
  wchar_t buf[32];
  DWORD n = GetEnvironmentVariableW(L"QQ_BOT_MANAGED_AGY", buf, 32);
  if (!n || n >= 32) return false;
  return _wcsicmp(buf, L"1") == 0 || _wcsicmp(buf, L"true") == 0 || _wcsicmp(buf, L"yes") == 0 || _wcsicmp(buf, L"on") == 0;
}

int mcp_stdio_main(void) {
  rt_lock();
  log_echo = false; // stdout carries the protocol
  _setmode(_fileno(stdout), _O_BINARY);
  const Config *cfg = config_load();
  bool managed = is_managed_agy_env();
  char *bridgeName = xstrdup(cfg->agyMcpClient && *cfg->agyMcpClient ? cfg->agyMcpClient : "agy");
  char *bridgeStartedAt = iso_time(now_ms());
  if (!managed) bridge_write(bridgeName, bridgeStartedAt);
  HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
  Session *session = session_new(managed ? "哈基米" : (cfg->agyMcpClient && *cfg->agyMcpClient ? bridgeName : NULL), NULL);
  session->managed = managed;
  Buf line = {0};
  char chunk[65536];
  for (;;) {
    DWORD got = 0;
    rt_yield_begin();
    BOOL ok = ReadFile(in, chunk, sizeof chunk, &got, NULL);
    rt_yield_end();
    if (!ok || !got) break;
    if (line.len + got > 16u*1024*1024) { fputs("MCP input line exceeds limit\n",stderr); break; }
    buf_put(&line, chunk, got);
    char *nl;
    size_t start = 0;
    while ((nl = memchr(line.p + start, '\n', line.len - start))) {
      char *one = ttrim(tndup(line.p + start, (size_t)(nl - (line.p + start))));
      start = (size_t)(nl - line.p) + 1;
      if (!*one) continue;
      Jv *msg = jv_parse(one);
      if (!msg) {
        fprintf(stderr, "[qq-bot-mcp] Invalid JSON: %s\n", tslice(one, 80));
        fflush(stderr);
        continue;
      }
      RpcCtx ctx = {.session = session, .undelivered = jv_arr()};
      Jv *res = rpc_handle(msg, &ctx);
      if (res) {
        char *text = jv_stringify(res, 0);
        fwrite(text, 1, strlen(text), stdout);
        fputc('\n', stdout);
        fflush(stdout);
        free(text);
        jv_free(res);
      }
      jv_free(ctx.undelivered);
      jv_free(msg);
      if (!managed) bridge_write(session->name, bridgeStartedAt);
    }
    memmove(line.p, line.p + start, line.len - start);
    line.len -= start;
    if (line.p) line.p[line.len] = 0;
    if (!line.len && line.cap > 1024*1024) buf_free(&line);
    tmp_reset();
  }
  buf_free(&line);
  if (!managed) bridge_remove();
  free(bridgeName);
  free(bridgeStartedAt);
  session_unref(session);
  tmp_reset();
  rt_unlock();
  return 0;
}
