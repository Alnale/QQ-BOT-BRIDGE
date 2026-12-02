// The gateway (port of app\gateway.mjs): keeps the WebSocket to QQ, turns each event into a task,
// answers the built-in commands and hands everything else to the chat's backend (backend.h).
#include "actions.h"
#include "backend.h"
#include "cli_detect.h"
#include "instance.h"
#include "base.h"
#include "claude.h"
#include "commands.h"
#include "core.h"
#include "fsx.h"
#include "history.h"
#include "inbound.h"
#include "jv.h"
#include "console.h"
#include "mcp.h"
#include "sessions.h"
#include "net.h"
#include "rt.h"
#include "webhook.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MISSED_ACKS_BEFORE_RECONNECT 2
#define INTENTS_GROUP_AND_C2C (1 << 25)
#define INTENT_INTERACTION (1 << 26)
#define INTENT_GROUP_MEMBER (1 << 24)
#define GEMINI_CARRYOVER_TURNS 12

// ---- logging: gateway.log + stdout + the console's live log ----

static void log_info(const char *msg, const Jv *extra) {
  char *e = extra ? tkeep(jv_is(extra, JV_STR) ? xstrdup(extra->s) : jv_stringify(extra, 0)) : NULL;
  log_line("INFO", msg, e);
}

static void log_error(const char *msg, const char *detail) { log_line("ERROR", msg, detail); }

// ---- connection state (all under the GIL) ----

typedef struct Shard {
  unsigned id, count, refs;
  uint64_t epoch, connection;
  WsConn *ws;
  char *session, *url;
  double seq;
  int missed, retries, intents;
  bool online;
  const char *abandon;
  struct Shard *next;
} Shard;

static Shard *g_shards;
static uint64_t g_epoch;
static char *g_activeConfigKey;
static bool g_reconnecting;
static int g_refusedIntents, g_hookPort;
static bool g_running, g_webhookMode, g_webhookAuthenticated;
static RtSignal g_change;
static int g_concurrency, g_remaining;
static uint64_t g_resetAt, *g_buckets;
static bool g_refreshing;

static bool active(uint64_t epoch) { return g_running && epoch == g_epoch; }

static void release_shard(Shard *sh) {
  if (--sh->refs) return;
  free(sh->session);
  free(sh->url);
  free(sh);
}

static bool all_ready(void) {
  for (Shard *sh = g_shards; sh; sh = sh->next) if (!sh->online) return false;
  return true;
}

static int current_intents(const Config *cfg) {
  int intents = INTENTS_GROUP_AND_C2C;
  if (cfg->enableInteraction && !(g_refusedIntents & INTENT_INTERACTION)) intents |= INTENT_INTERACTION;
  if (cfg->enableGroupMemberEvent && !(g_refusedIntents & INTENT_GROUP_MEMBER)) intents |= INTENT_GROUP_MEMBER;
  return intents;
}

static void gw_state(const char *state, const char *lastError, bool setError) {
  if (!g_running && !str_eq(state, "stopped")) return; // a connection attempt that ends after the bot was stopped
  Jv *p = jv_obj();
  if (state) jv_sets(p, "state", state);
  if (setError) jv_set(p, "lastError", lastError ? jv_str(lastError) : jv_null());
  set_gateway_state(p);
}

// ---- per-chat queues, one worker for each chat and backend with turns ready to run ----

#define CHAT_TURN_LIMIT 32

typedef struct QueuedTurn {
  Turn turn;
  TmpOwned *config;
  uint64_t generation;
  struct QueuedTurn *next;
} QueuedTurn;

typedef struct Slot {
  char *key;
  int pending, preparing;
  uint64_t generation;
  const char *backend; // "claude", "deepseek", or "agy"
  bool worker;
  QueuedTurn *head, **tail;
  struct Slot *next;
} Slot;

static Slot *g_claudeQ, *g_deepseekQ, *g_geminiQ;
static void typing_async(const char *chatKey, const char *msgId);

static Slot *slot_of(Slot **list, const char *key) {
  for (Slot *s = *list; s; s = s->next)
    if (str_eq(s->key, key)) return s;
  Slot *s = xcalloc(1, sizeof *s);
  s->key = xstrdup(key);
  s->backend = list == &g_claudeQ ? "claude" : list == &g_deepseekQ ? "deepseek" : "agy";
  s->tail = &s->head;
  s->next = *list;
  *list = s;
  return s;
}

// For other modules (Claude nudges): the Claude queue of a chat.
int *claude_queue_pending(const char *chatKey) { return &slot_of(&g_claudeQ, chatKey)->pending; }

static void queued_turn_free(QueuedTurn *job) {
  const Turn *t = &job->turn;
  free((void *)t->type);
  free((void *)t->targetId);
  free((void *)t->senderId);
  free((void *)t->senderLabel);
  free((void *)t->senderRole);
  free((void *)t->msgId);
  free((void *)t->text);
  free((void *)t->model);
  jv_free((Jv *)t->localMedia);
  jv_free((Jv *)t->quotedMessage);
  jv_free((Jv *)t->groupContext);
  tmp_owned_free(job->config);
  free(job);
}

static QueuedTurn *queue_remove(Slot *s, QueuedTurn **link) {
  QueuedTurn *job = *link;
  *link = job->next;
  if (!*link) s->tail = link;
  return job;
}

static void queue_cancel(Slot *s) {
  s->generation++;
  while (s->head) {
    QueuedTurn *job = queue_remove(s, &s->head);
    s->pending--;
    // An ingress task still owns each unfinished reservation.
    if (job->config) queued_turn_free(job);
  }
}

static void queue_worker(void *arg) {
  Slot *s = arg;
  while (s->head && s->head->config) {
    QueuedTurn *job = queue_remove(s, &s->head);
    const Turn *turn = &job->turn;
    bool isClaude = str_eq(s->backend, "claude");
    bool isDeepseek = str_eq(s->backend, "deepseek");
    RtChain *chain = isClaude ? rt_chain_enter(tfmt("%s#claude", s->key)) : NULL; // also used by proactive Claude turns
    if (s->generation == job->generation && (isClaude || isDeepseek || !is_cancelled_msg(turn->msgId))) {
      if (isClaude) {
        if (str_eq(turn->type, "c2c") && turn->msgId) typing_async(turn->chatKey, turn->msgId);
        claude_dispatch(turn);
      } else if (isDeepseek) {
        if (str_eq(turn->type, "c2c") && turn->msgId) typing_async(turn->chatKey, turn->msgId);
        deepseek_dispatch(turn);
      } else {
        gemini_run_turn(turn);
      }
    }
    if (chain) rt_chain_leave(chain);
    s->pending--;
    queued_turn_free(job);
    tmp_reset();
  }
  s->worker = false;
}

static QueuedTurn *queue_reserve(Slot *s) {
  if (!g_running || s->pending >= CHAT_TURN_LIMIT || s->preparing >= CHAT_TURN_LIMIT) return NULL;
  QueuedTurn *job = xcalloc(1, sizeof *job);
  job->generation = s->generation;
  *s->tail = job;
  s->tail = &job->next;
  s->pending++;
  s->preparing++;
  return job;
}

// Publish the completed turn or release its reservation. On success the worker owns its JSON trees.
static bool queue_finish(Slot *s, QueuedTurn *job, const Turn *t, size_t cfgStart, size_t cfgEnd) {
  s->preparing--;
  if (s->generation != job->generation) {
    free(job);
    return false;
  }
  if (t) {
    job->config = tmp_detach(cfgStart, cfgEnd);
    job->turn = *t;
    job->turn.chatKey = s->key;
    job->turn.type = xstrdup(t->type);
    job->turn.targetId = xstrdup(t->targetId);
    job->turn.senderId = xstrdup(t->senderId);
    job->turn.senderLabel = xstrdup(t->senderLabel);
    job->turn.senderRole = xstrdup(t->senderRole);
    job->turn.msgId = xstrdup(t->msgId);
    job->turn.text = xstrdup(t->text);
    job->turn.model = xstrdup(t->model);
  } else {
    QueuedTurn **link = &s->head;
    while (*link != job) link = &(*link)->next;
    free(queue_remove(s, link));
    s->pending--;
  }
  if (!s->worker && s->head && s->head->config) {
    s->worker = true;
    rt_spawn("qq-turn", queue_worker, s);
  }
  return t != NULL;
}

// ---- duplicate deliveries: by message id and by msg_idx ----

static Jv *g_seen; // id -> time

static bool is_duplicate_msg(const char *msgId, const char *msgIdx) {
  if (!msgId || !*msgId) return false;
  if (!g_seen) g_seen = jv_obj();
  char *idxKey = msgIdx && *msgIdx ? tfmt("idx:%s", msgIdx) : NULL;
  if (jv_has(g_seen, msgId) || (idxKey && jv_has(g_seen, idxKey))) return true;
  double now = (double)now_ms();
  jv_setn(g_seen, msgId, now);
  if (idxKey) jv_setn(g_seen, idxKey, now);
  if (g_seen->len > 1000) {
    double cutoff = now - 30 * 60 * 1000;
    for (size_t i = 0; i < g_seen->len;) {
      if (g_seen->items[i]->n < cutoff || g_seen->len > 800) jv_del(g_seen, g_seen->keys[i]);
      else i++;
    }
  }
  return false;
}

// ---- small helpers ----

static const Button STOP_BUTTON[] = {{"全部停止", "/stop"}};
static Jv *local_paths(const Jv *media) {
  Jv *out = jv_arr();
  for (size_t i = 0; i < jv_len(media); i++) jv_pushs(out, jv_gets(media->items[i], "localPath", ""));
  return out;
}

typedef struct {
  char *chatKey, *msgId;
} TypingArgs;

static void typing_task(void *p) {
  TypingArgs *a = p;
  send_typing_notify(a->chatKey, a->msgId, 60, NULL);
  free(a->chatKey);
  free(a->msgId);
  free(a);
}

// sendTypingNotify(...).catch(() => {}) without await.
static void typing_async(const char *chatKey, const char *msgId) {
  TypingArgs *a = xmalloc(sizeof *a);
  a->chatKey = xstrdup(chatKey);
  a->msgId = xstrdup(msgId);
  rt_spawn("typing", typing_task, a);
}

// Background fetch of QQ group metadata (/v2/groups/{group_openid}/info) with per-group cooldown.
#define GROUP_INFO_COOLDOWN_MS (10ULL * 60 * 1000)
#define GROUP_INFO_TTL_MS (6LL * 60 * 60 * 1000)

typedef struct {
  char id[128];
  uint64_t triedAt;
} GroupInfoTry;
static GroupInfoTry g_groupInfoTried[128];
static size_t g_groupInfoTriedNext;

static void group_info_task(void *p) {
  char *groupId = p;
  const Config *cfg = config_load();
  if (*cfg->appId && *cfg->appSecret && !cfg->credentialsUnreadable) {
    QErr e = {0};
    Jv *res = qq_api(tfmt("/v2/groups/%s/info", tkeep(url_encode(groupId))), "GET", NULL, cfg, &e);
    if (res) {
      const char *name = ttrim(jv_gets(res, "group_name", ""));
      int64_t members = jv_geti(res, "group_member_num", 0);
      if (*name || members > 0) {
        Jv *s = state_begin();
        if (s) {
          char *chatKey = tfmt("group:%s", groupId);
          Jv *chat = jv_get(jv_get(s, "chats"), chatKey);
          if (chat) {
            bool changed = (*name && !str_eq(jv_gets(chat, "groupName", ""), name)) ||
                           (members > 0 && jv_geti(chat, "groupMemberNum", 0) != members);
            if (*name) jv_sets(chat, "groupName", name);
            if (members > 0) jv_setn(chat, "groupMemberNum", (double)members);
            jv_setn(chat, "groupInfoAt", (double)now_ms());
            if (state_commit(s) && changed) console_chats_changed();
          } else {
            state_abort(s);
          }
        }
      }
      jv_free(res);
    }
  }
  free(groupId);
}

void group_info_refresh_async(const char *groupId) {
  if (!groupId || !*groupId || strlen(groupId) >= sizeof(g_groupInfoTried[0].id) || strpbrk(groupId, "/\\?#%")) return;
  const Config *cfg = config_load();
  if (!*cfg->appId || !*cfg->appSecret || cfg->credentialsUnreadable) return;
  uint64_t now = mono_ms();
  for (size_t i = 0; i < sizeof g_groupInfoTried / sizeof *g_groupInfoTried; i++) {
    if (g_groupInfoTried[i].id[0] && str_eq(g_groupInfoTried[i].id, groupId)) {
      if (now - g_groupInfoTried[i].triedAt < GROUP_INFO_COOLDOWN_MS) return;
      g_groupInfoTried[i].triedAt = now;
      rt_spawn("group-info", group_info_task, xstrdup(groupId));
      return;
    }
  }
  size_t slot = g_groupInfoTriedNext++ % (sizeof g_groupInfoTried / sizeof *g_groupInfoTried);
  snprintf(g_groupInfoTried[slot].id, sizeof g_groupInfoTried[slot].id, "%s", groupId);
  g_groupInfoTried[slot].triedAt = now;
  rt_spawn("group-info", group_info_task, xstrdup(groupId));
}

// A short name for a chat, for the console.
char *chat_label(const char *chatKey) {
  Jv *s = state_read();
  Jv *c = jv_get(jv_get(s, "chats"), chatKey);
  bool isGroup = str_starts(chatKey, "group:");
  const char *gname = isGroup ? jv_gets(c, "groupName", NULL) : NULL;
  const char *last = jv_gets(c, "lastSender", NULL);
  const char *who = NULL;
  if (last) {
    who = jv_gets(jv_get(s, "memberNicks"), last, NULL);
    if (!who || !*who) who = jv_gets(jv_get(c, "memberNames"), last, NULL);
  }
  const char *colon = strchr(chatKey, ':');
  const char *display = (isGroup && gname && *gname) ? gname : (who && *who ? who : tslice(colon ? colon + 1 : chatKey, 8));
  char *out = tfmt("%s %s", isGroup ? "群" : "私聊", display);
  jv_free(s);
  return out;
}

static char *gemini_task_label(const char *chatKey) {
  Slot *q = slot_of(&g_geminiQ, chatKey);
  bool running = cli_is_busy(chatKey, "agy");
  int queued = q->pending - (running ? 1 : 0);
  if (queued < 0) queued = 0;
  if (!running && !queued) return tdup("空闲");
  return tfmt("%s%s（/stop 可叫停）", running ? "正在处理" : "等待中", queued ? tfmt("，另有 %d 条排队", queued) : "");
}

static char *model_list_lines(const Jv *models) {
  Buf b = {0};
  const char *family = NULL;
  for (size_t i = 0; i < models->len; i++) {
    Jv *entry = models->items[i];
    const char *next = jv_gets(entry, "family", "");
    if (!str_eq(family, next)) {
      if (i) buf_putc(&b, '\n');
      buf_puts(&b, next);
      family = next;
    }
    buf_printf(&b, "\n- %s · /model %s", jv_gets(entry, "label", ""), jv_gets(entry, "command", ""));
  }
  return tkeep(buf_take(&b));
}

static bool word_is(const char *s, const char *const *words) {
  for (size_t i = 0; words[i]; i++)
    if (_stricmp(s, words[i]) == 0) return true;
  return false;
}

// ---- one incoming message ----

typedef struct {
  char *type, *targetId, *senderId, *msgId, *rawContent; // msgId NULL for button taps / menu items
  Jv *attachments, *messageScene, *raw;
} Incoming;

static void incoming_free(Incoming *in) {
  if (!in) return;
  free(in->type);
  free(in->targetId);
  free(in->senderId);
  free(in->msgId);
  free(in->rawContent);
  jv_free(in->attachments);
  jv_free(in->messageScene);
  jv_free(in->raw);
  free(in);
}

static Incoming *incoming_clone(const Incoming *in) {
  Incoming *copy = xcalloc(1, sizeof *copy);
  copy->type = xstrdup(in->type);
  copy->targetId = xstrdup(in->targetId);
  copy->senderId = xstrdup(in->senderId);
  copy->msgId = in->msgId ? xstrdup(in->msgId) : NULL;
  copy->rawContent = xstrdup(in->rawContent ? in->rawContent : "");
  copy->attachments = jv_clone(in->attachments);
  copy->messageScene = jv_clone(in->messageScene);
  copy->raw = jv_clone(in->raw);
  return copy;
}

typedef struct {
  char *senderId, *preview;
  int64_t at;
  Incoming *pending;
} BlockedC2c;

typedef struct {
  char *senderId, *msgId, *preview;
  int64_t at;
} PendingOwner;

static BlockedC2c g_blockedC2c;
static PendingOwner g_pendingOwner;
static Jv *g_rejectedOwners; // set: openid -> true (for this run/session)
void (*gateway_on_blocked_change)(void);

static void notify_blocked_change(void) {
  if (gateway_on_blocked_change) gateway_on_blocked_change();
}

static bool owner_was_rejected(const char *openid) {
  return openid && *openid && g_rejectedOwners && jv_getb(g_rejectedOwners, openid);
}

void gateway_clear_pending_owner(void) {
  bool had = g_pendingOwner.senderId != NULL;
  free(g_pendingOwner.senderId);
  free(g_pendingOwner.msgId);
  free(g_pendingOwner.preview);
  g_pendingOwner = (PendingOwner){0};
  if (had) notify_blocked_change();
}

void gateway_reject_pending_owner(const char *openid) {
  if (openid && *openid) {
    if (!g_rejectedOwners) g_rejectedOwners = jv_obj();
    jv_setb(g_rejectedOwners, openid, true);
  }
  gateway_clear_pending_owner();
}

bool gateway_is_provisional_owner(const char *openid, const char *msgId) {
  if (!g_running || !openid || !*openid || !g_pendingOwner.senderId) return false;
  if (!str_eq(g_pendingOwner.senderId, openid)) return false;
  return !msgId || !*msgId || (g_pendingOwner.msgId && str_eq(g_pendingOwner.msgId, msgId));
}

Jv *gateway_pending_owner(void) {
  if (!g_pendingOwner.senderId) return NULL;
  const Config *cfg = config_load();
  if (!g_running || *cfg->ownerOpenid || cfg->allowedUsers.len > 0) {
    gateway_clear_pending_owner();
    return NULL;
  }
  Jv *o = jv_obj();
  jv_sets(o, "openid", g_pendingOwner.senderId);
  jv_sets(o, "preview", g_pendingOwner.preview ? g_pendingOwner.preview : "");
  jv_setn(o, "at", (double)g_pendingOwner.at);
  jv_setb(o, "provisional", true);
  return o;
}

void gateway_clear_blocked_c2c(void) {
  bool had = g_blockedC2c.senderId != NULL;
  free(g_blockedC2c.senderId);
  free(g_blockedC2c.preview);
  incoming_free(g_blockedC2c.pending);
  g_blockedC2c = (BlockedC2c){0};
  if (had) notify_blocked_change();
}

Jv *gateway_blocked_c2c(void) {
  if (!g_blockedC2c.senderId) return NULL;
  const Config *cfg = config_load();
  if (!g_running || now_ms() - g_blockedC2c.at > 10LL * 60 * 1000 || strlist_has(&cfg->allowedUsers, g_blockedC2c.senderId)) {
    gateway_clear_blocked_c2c();
    return NULL;
  }
  Jv *o = jv_obj();
  jv_sets(o, "openid", g_blockedC2c.senderId);
  jv_sets(o, "preview", g_blockedC2c.preview ? g_blockedC2c.preview : "");
  jv_setn(o, "at", (double)g_blockedC2c.at);
  jv_setb(o, "ownerMissing", !*cfg->ownerOpenid);
  return o;
}

typedef struct {
  const Config *cfg;
  const char *chatKey, *msgId;
  const char *voiceName; // who speaks for the gateway: Claude or the MCP client
  bool claudeActive;
} Ctx;

// Plain notice in the active voice: Gemini's cat voice by default, a plain one for Claude / clients.
static void say(const Ctx *c, const char *content, const Button *buttons, size_t nButtons) {
  SendOpts o = {.chatKey = c->chatKey, .msgId = c->msgId, .noRecordHistory = true, .content = content, .buttons = buttons, .nButtons = nButtons, .cfg = c->cfg};
  if (c->claudeActive) o.senderName = c->voiceName;
  qq_say(&o);
}

static void say_as(const Ctx *c, const char *sender, const char *content) {
  SendOpts o = {.chatKey = c->chatKey, .msgId = c->msgId, .noRecordHistory = true, .senderName = sender, .content = content, .cfg = c->cfg};
  qq_say(&o);
}

// A chat taken over by an MCP client: queue the message for it (qq_wait_messages on the MCP endpoint).
static void route_to_client(const Ctx *c, const char *type, const char *senderLabel, const char *effectiveText, const Jv *localMedia,
                            const Jv *groupContext, const char *client) {
  SendOpts o = {.chatKey = c->chatKey, .msgId = c->msgId, .noRecordHistory = true, .notAnswer = true, .noDeferOnLimit = true, .senderName = client, .cfg = c->cfg};
  if (!c->msgId) {
    o.content = "按钮只能发指令；想聊天请直接打字。";
    qq_say(&o);
    return;
  }
  Jv *s = state_begin();
  if (!s) { say(c, STATE_SAVE_ERROR, NULL, 0); return; }
  Jv *inbox = jv_get(jv_get(s, "inbox"), c->msgId);
  if (jv_len(groupContext) && inbox) jv_set(inbox, "groupContext", jv_clone(groupContext));
  // Kept in the shared history, so switching back to Gemini later carries this conversation over.
  size_t nMedia = jv_len(localMedia);
  append_chat_history(s, c->chatKey, "user", senderLabel,
                      *effectiveText ? effectiveText : nMedia ? tfmt("[发送了 %zu 个图片/附件]", nMedia) : "", local_paths(localMedia), localMedia);
  int64_t contextEpoch = jv_geti(jv_get(jv_get(s, "chats"), c->chatKey), "contextEpoch", 0);
  if (inbox && *effectiveText) jv_sets(inbox, "content", effectiveText);
  if (!state_commit(s)) { say(c, STATE_SAVE_ERROR, NULL, 0); return; }
  Jv *tag = jv_obj();
  jv_sets(tag, "chatKey", c->chatKey);
  jv_sets(tag, "via", "client");
  jv_setn(tag, "contextEpoch", (double)contextEpoch);
  ledger_tag(c->msgId, tag);

  if (str_eq(client, c->cfg->agyMcpClient) || mcp_bridge_online(client)) {
    log_info(tfmt("Saved QQ message for interactive MCP client %s in %s", client, c->chatKey), NULL);
    return;
  }

  Jv *item = jv_obj();
  jv_sets(item, "type", "message");
  jv_sets(item, "chat_key", c->chatKey);
  jv_sets(item, "msg_id", c->msgId);
  bool online = false;
  int queued = 0;
  client_enqueue(client, item, &online, &queued);
  Jv *ex = jv_obj();
  jv_setb(ex, "online", online);
  jv_setn(ex, "queued", queued);
  log_info(tfmt("Queued %s in %s for MCP client %s", c->msgId, c->chatKey, client), ex);
  jv_free(ex);
  if (!mcp_url()) {
    o.content = tfmt("这个聊天交给了 MCP 客户端 %s，但网关的 MCP 服务没有开启（QQ_MCP_PORT=0），它收不到消息。发 /model default 可以解除接管。", client);
    qq_say(&o);
  } else if (!online) {
    static const Button back[] = {{"解除接管", "/model default"}};
    o.content = tfmt("这个聊天交给了 MCP 客户端 %s，它现在没有连接。消息已排队，它连上后会处理；也可以发 /model default 解除接管。", client);
    o.buttons = back;
    o.nButtons = 1;
    qq_say(&o);
  } else if (str_eq(type, "c2c")) {
    typing_async(c->chatKey, c->msgId);
  }
}

static const char *const EFFORT_WORDS[] = {"/effort", "/推理等级", "/推理", "/等级", NULL};
static const char *const MODEL_WORDS[] = {"/model", "/模型", NULL};
static const char *const NICK_WORDS[] = {"/nick", "/昵称", NULL};

static void handle_incoming(void *arg) {
  Incoming *in = arg;
  size_t cfgStart = tmp_mark();
  const Config *cfg = config_load();
  size_t cfgEnd = tmp_mark();
  const char *type = in->type, *targetId = in->targetId, *senderId = in->senderId, *msgId = in->msgId;
  char *chatKey = tfmt("%s:%s", type, targetId);
  SceneExt sx = parse_scene_ext(in->messageScene);
  // Chinese command spellings from the command panel (/新对话, /帮助...) map onto the built-in ones.
  char *trimmed = expand_command_alias(ttrim(render_mentions(in->rawContent, jv_get(in->raw, "mentions"))));
  bool isGroup = str_eq(type, "group");

  bool provisionalOwner = false;
  if (isGroup) {
    if (!cfg->allowGroups) {
      log_info(tfmt("Blocked group message (ALLOW_GROUPS=false): group=%s sender=%s", targetId, senderId), NULL);
      goto done;
    }
    if (cfg->allowedGroups.len > 0 && !strlist_has(&cfg->allowedGroups, targetId)) {
      log_info(tfmt("Blocked unauthorized group %s", targetId), NULL);
      goto done;
    }
  } else if (!strlist_has(&cfg->allowedUsers, senderId)) {
    // First-run convenience: when no ownerOpenid or ALLOWED_USERS is configured yet, provisionally
    // allow ONE private message from the first unrejected sender so their message works immediately,
    // and prompt in the desktop UI to confirm whether to save this OpenID as the permanent owner.
    // Further messages wait until the user confirms; if rejected, a subsequent other sender can try once.
    bool noAllowlist = str_eq(type, "c2c") && !*cfg->ownerOpenid && cfg->allowedUsers.len == 0 &&
                       senderId && *senderId && !str_eq(senderId, "unknown");
    bool canProvision = noAllowlist && !g_pendingOwner.senderId && !owner_was_rejected(senderId);
    if (canProvision) {
      provisionalOwner = true;
      g_pendingOwner.senderId = xstrdup(senderId);
      g_pendingOwner.msgId = msgId ? xstrdup(msgId) : NULL;
      g_pendingOwner.preview = xstrdup(tslice(*trimmed ? trimmed : jv_len(in->attachments) ? "[附件]" : "[消息]", 80));
      g_pendingOwner.at = now_ms();
      log_info(tfmt("Provisionally allowing 1 private message from %s (未设置主人 OpenID，临时主人仅限回复一次，等待桌面端确认)", senderId), NULL);
      notify_blocked_change();
    } else if (noAllowlist && g_pendingOwner.senderId) {
      const char *why = str_eq(g_pendingOwner.senderId, senderId)
                            ? " (临时主人仅限回复一次，请在桌面端确认是否设为后续主人)"
                            : " (当前已有待确认的临时主人，请在桌面端处理后再试)";
      log_info(tfmt("Blocked unauthorized %s sender %s%s", type, senderId, why), NULL);
      goto done;
    } else {
      // Private chats are allowlisted: the configured owner plus guests from ALLOWED_USERS.
      const char *hint = !*cfg->ownerOpenid
                             ? " (该账号已被拒绝设为主人，已拦截)"
                             : " (不在允许私聊名单内；如这是你本人，可在桌面端更新主人 OpenID)";
      log_info(tfmt("Blocked unauthorized %s sender %s%s", type, senderId, hint), NULL);
      if (str_eq(type, "c2c") && senderId && *senderId && !str_eq(senderId, "unknown") && *cfg->ownerOpenid) {
        free(g_blockedC2c.senderId);
        free(g_blockedC2c.preview);
        incoming_free(g_blockedC2c.pending);
        g_blockedC2c.senderId = xstrdup(senderId);
        g_blockedC2c.preview = xstrdup(tslice(*trimmed ? trimmed : jv_len(in->attachments) ? "[附件]" : "[消息]", 80));
        g_blockedC2c.at = now_ms();
        g_blockedC2c.pending = incoming_clone(in);
        notify_blocked_change();
      }
      goto done;
    }
  }
  note_incoming_msg(msgId, type, cfg);

  // Replies QQ refused earlier (reply window/count used up) go out first, on this fresh msg_id.
  {
    QErr e = {0};
    int flushed = flush_outbox(chatKey, msgId, cfg, &e);
    if (flushed > 0) log_info(tfmt("Delivered %d deferred reply(ies) to %s", flushed, chatKey), NULL);
    if (flushed < 0) log_error(tfmt("Failed to deliver deferred replies to %s", chatKey), e.message);
  }

  // Parts of the event beyond plain text: who sent it, what they quoted, cards and forwarded chat records.
  Author author = describe_author(type, jv_get(in->raw, "author"));
  Quoted quoted = {0};
  bool hasQuoted = extract_quoted(in->raw, sx.refMsgIdx, &quoted);
  Extras extras = render_extras(in->raw);
  Jv *allAtt = jv_clone(in->attachments);
  for (size_t i = 0; i < jv_len(extras.attachments); i++) jv_push(allAtt, jv_clone(extras.attachments->items[i]));
  jv_free(extras.attachments);
  Jv *localMedia = download_attachments(allAtt, msgId);
  jv_free(allAtt);
  size_t nMedia = localMedia->len;
  if (nMedia) log_info(tfmt("Downloaded %zu QQ attachment(s) for %s", nMedia, msgId ? msgId : "-"), NULL);
  Jv *quotedMedia = hasQuoted && jv_len(quoted.attachments) ? download_attachments(quoted.attachments, tfmt("%s_quoted", msgId ? msgId : "")) : jv_arr();
  if (hasQuoted) jv_free(quoted.attachments);

  // Voice messages: QQ's own transcript is the message text (commands still match the typed text).
  char *voiceText = extract_voice_text(in->attachments);
  char *parts[3];
  size_t np = 0;
  if (*trimmed) parts[np++] = trimmed;
  if (*voiceText) parts[np++] = tfmt("[语音转文字] %s", voiceText);
  if (*extras.text) parts[np++] = extras.text;
  char *bodyText = tjoin(parts, np, "\n");
  bool owner = provisionalOwner || strlist_has(&cfg->adminUsers, senderId);
  const char *senderRole = author.roleLabel;
  char *senderLabel = NULL;
  Jv *quotedMessage = NULL;

  {
    Jv *s = state_begin();
    if (!s) goto cleanup;
    Jv *chat = jv_child(jv_child(s, "chats"), chatKey);
    jv_sets(chat, "type", type);
    jv_sets(chat, "targetId", targetId);
    if (msgId) {
      jv_sets(chat, "lastMsgId", msgId);
      jv_setn(chat, "lastMsgAt", (double)now_ms());
    }
    jv_sets(chat, "lastSender", senderId);
    jv_sets(chat, "lastPreview", tslice(*bodyText ? bodyText : nMedia ? tfmt("[%zu个附件]", nMedia) : "", 120));
    const char *union_ = jv_gets(in->raw, "union_group_openid", NULL);
    if (union_ && *union_) jv_sets(chat, "unionGroupOpenid", union_);
    if (str_eq(type, "group")) {
      const char *gn = jv_gets(chat, "groupName", NULL);
      int64_t gAt = (int64_t)jv_getn(chat, "groupInfoAt", 0);
      if (!gn || !*gn || now_ms() - gAt > GROUP_INFO_TTL_MS) group_info_refresh_async(targetId);
    }
    jv_setn(chat, "updatedAt", (double)now_ms());
    senderLabel = ensure_member_label(s, chatKey, senderId, author.nickname);
    // Quoted message: QQ now sends its content (message_type 103); our own index knows who wrote it.
    Jv *known = sx.refMsgIdx ? jv_get(jv_get(s, "msgIdxMap"), sx.refMsgIdx) : NULL;
    if (known || hasQuoted) {
      quotedMessage = jv_obj();
      const char *ks = jv_gets(known, "sender", NULL);
      jv_sets(quotedMessage, "sender", ks && *ks ? ks : "某人");
      const char *kt = jv_gets(known, "text", NULL);
      jv_sets(quotedMessage, "text", hasQuoted && *quoted.text ? quoted.text : kt && *kt ? kt : "");
      Jv *km = jv_get(known, "media");
      jv_set(quotedMessage, "media", jv_len(quotedMedia) ? local_paths(quotedMedia) : jv_truthy(km) ? jv_clone(km) : jv_arr());
    }
    if (sx.msgIdx) {
      Jv *e = jv_obj();
      jv_sets(e, "chatKey", chatKey);
      jv_sets(e, "sender", senderLabel);
      jv_sets(e, "text", tslice(*bodyText ? bodyText : nMedia ? tfmt("[%zu个图片/附件]", nMedia) : "", 500));
      jv_set(e, "media", local_paths(localMedia));
      jv_setn(e, "ts", (double)now_ms());
      jv_set(jv_child(s, "msgIdxMap"), sx.msgIdx, e);
    }
    if (msgId) {
      Jv *e = jv_obj();
      jv_sets(e, "msgId", msgId);
      jv_sets(e, "chatKey", chatKey);
      jv_sets(e, "type", type);
      jv_sets(e, "targetId", targetId);
      jv_sets(e, "senderId", senderId);
      jv_sets(e, "senderLabel", senderLabel);
      if (*senderRole) jv_sets(e, "senderRole", senderRole);
      jv_sets(e, "content", bodyText);
      jv_set(e, "attachments", jv_clone(in->attachments));
      jv_set(e, "localMedia", jv_clone(localMedia));
      // Keep who the message @-mentioned (openid + nickname) so owner-only tools can resolve
      // "the person I just mentioned" without trusting the model with raw ids.
      {
        Jv *rawMentions = jv_get(in->raw, "mentions");
        if (jv_len(rawMentions)) {
          Jv *seen = jv_arr();
          for (size_t i = 0; i < jv_len(rawMentions) && jv_len(seen) < 20; i++) {
            Jv *m = jv_at(rawMentions, i);
            if (jv_getb(m, "is_you")) continue;
            const char *id = jv_gets(m, "member_openid", NULL);
            if (!id || !*id) id = jv_gets(m, "id", NULL);
            if (!id || !*id) continue;
            const char *nick = jv_gets(m, "member_nickname", NULL);
            if (!nick || !*nick) nick = jv_gets(m, "username", NULL);
            Jv *row = jv_obj();
            jv_sets(row, "openid", id);
            jv_sets(row, "nickname", nick && *nick ? nick : "");
            jv_push(seen, row);
          }
          if (jv_len(seen)) jv_set(e, "mentions", seen); else jv_free(seen);
        }
      }
      jv_set(e, "msgIdx", sx.msgIdx ? jv_str(sx.msgIdx) : jv_null());
      jv_set(e, "refMsgIdx", sx.refMsgIdx ? jv_str(sx.refMsgIdx) : jv_null());
      jv_set(e, "quotedMessage", quotedMessage ? jv_clone(quotedMessage) : jv_null());
      jv_setn(e, "receivedAt", (double)now_ms());
      jv_set(jv_child(s, "inbox"), msgId, e);
    }
    jv_set(jv_child(s, "gateway"), "lastEventAt", jv_str_own(iso_time(now_ms())));
    if (!state_commit(s)) goto cleanup;
  }

  // The chat's model picks who answers: Claude (Claude Code CLI) or an MCP client.
  Jv *st = state_read();
  char *activeModel = effective_model(st, cfg, chatKey);
  jv_free(st);
  const char *activeBackend = backend_of(activeModel);
  bool deepseekActive = str_eq(activeBackend, "deepseek");
  char *clientName = client_name_of(activeModel);
  Ctx c = {.cfg = cfg, .chatKey = chatKey, .msgId = msgId,
           .voiceName = clientName ? clientName : deepseekActive ? "DeepSeek" : "Claude",
           .claudeActive = !str_eq(activeBackend, "agy")};

  // Sensitive commands (recall, reminders) stay with the owner; whitelisted members may use
  // context reset, stop, reasoning effort, model switching and task commands such as drawing.
  if (is_owner_only_command(trimmed) && !owner) {
    log_info(tfmt("Refused owner-only command from %s in %s: %s", senderId, chatKey, tslice(trimmed, 40)), NULL);
    say(&c, "这个指令仅对机器人管理员开放。", NULL, 0);
    goto cleanup;
  }
  if ((is_feature_command(trimmed) || is_task_command(trimmed)) && !owner && !is_scene_whitelisted(cfg, type, senderId)) {
    log_info(tfmt("Refused whitelist-only command from %s in %s: %s", senderId, chatKey, tslice(trimmed, 40)), NULL);
    say(&c, "这个功能仅对白名单成员开放。", NULL, 0);
    goto cleanup;
  }

  if (clientName && str_eq(trimmed, "/ping")) {
    say(&c, tfmt("网关在线。这个聊天由 MCP 客户端 %s 接管，它%s。", clientName, client_is_online(clientName) ? "已连接" : "目前没有连接"), NULL, 0);
    goto cleanup;
  }
  if (clientName && (str_eq(trimmed, "/new") || str_eq(trimmed, "/reset"))) {
    if (!reset_gemini_context(chatKey, NULL)) { say(&c, STATE_SAVE_ERROR, NULL, 0); goto cleanup; }
    ledger_cancel_chat(chatKey, "client", msgId);
    client_drop_chat(chatKey);
    if (str_eq(clientName, cfg->agyMcpClient) || mcp_bridge_online(clientName)) {
      say(&c, "已归档 QQ 聊天记录。需要重新开始时，请在对应的 MCP 会话中开启新会话。", NULL, 0);
      goto cleanup;
    }
    // The client keeps its own context; tell it to start over.
    Jv *item = jv_obj();
    jv_sets(item, "type", "reset");
    jv_sets(item, "chat_key", chatKey);
    bool online;
    int queued;
    client_enqueue(clientName, item, &online, &queued);
    say(&c, tfmt("已通知 %s 清空这个聊天的上下文。", clientName), NULL, 0);
    goto cleanup;
  }
  if (clientName && str_eq(trimmed, "/status")) {
    Jv *s = state_read();
    const char *url = mcp_url();
    say(&c,
        tfmt("网关运行中 (%s)\nGateway: %s\n你的称呼: %s\n当前模型: %s\n客户端: %s，排队 %d 条\nMCP 地址: %s", GATEWAY_VERSION, jv_gets(jv_get(s, "gateway"), "state", ""),
             senderLabel, effective_model_label(s, cfg, chatKey), client_is_online(clientName) ? "已连接" : "未连接", client_queued_for(clientName, chatKey),
             url ? url : "未开启"),
        NULL, 0);
    jv_free(s);
    goto cleanup;
  }
  if (deepseekActive && str_eq(trimmed, "/ping")) {
    say(&c, "DeepSeek 在线。", NULL, 0);
    goto cleanup;
  }
  if (deepseekActive && (str_eq(trimmed, "/new") || str_eq(trimmed, "/reset"))) {
    if (!deepseek_store_reset(chatKey)) { say(&c, STATE_SAVE_ERROR, NULL, 0); goto cleanup; }
    queue_cancel(slot_of(&g_deepseekQ, chatKey));
    ledger_cancel_chat(chatKey, "deepseek", msgId);
    cli_stop_busy(chatKey, "deepseek");
    say(&c, "已归档 DeepSeek 的消息上下文，下一条消息将开启新对话。", NULL, 0);
    goto cleanup;
  }
  if (deepseekActive && str_eq(trimmed, "/status")) {
    Jv *s = state_read();
    char *model = effective_model(s, cfg, chatKey);
    Jv *ds = deepseek_store_get(chatKey);
    Slot *q = slot_of(&g_deepseekQ, chatKey);
    ClaudeModelInfo info;
    Jv *sessions = jv_get(ds, "sessions");
    Jv *sess = deepseek_model_info(model, &info) ? jv_get(sessions, info.sessionKey) : NULL;
    if (!sess) sess = jv_get(sessions, model);
    const char *conv = jv_gets(sess, "convId", NULL);
    say(&c,
        tfmt("DeepSeek 运行中 (%s)\nGateway: %s\n你的称呼: %s\n当前模型: %s\n已记录消息轮次: %zu\n当前会话: %s\n任务: %s%s\n常驻进程: %s", GATEWAY_VERSION,
             jv_gets(jv_get(s, "gateway"), "state", ""), senderLabel, format_model_label(model), jv_len(jv_get(ds, "history")), conv && *conv ? conv : "未创建",
             cli_is_busy(chatKey, "deepseek") ? "正在处理" : "空闲", q->pending > 1 ? tfmt("，另有 %d 条排队", q->pending - 1) : "",
             cli_resident_label(chatKey, "deepseek")),
        NULL, 0);
    jv_free(ds);
    jv_free(s);
    goto cleanup;
  }
  if (c.claudeActive && str_eq(trimmed, "/ping")) {
    say(&c, "Claude 在线。", NULL, 0);
    goto cleanup;
  }
  if (c.claudeActive && (str_eq(trimmed, "/new") || str_eq(trimmed, "/reset"))) {
    if (!claude_store_reset(chatKey)) { say(&c, STATE_SAVE_ERROR, NULL, 0); goto cleanup; }
    queue_cancel(slot_of(&g_claudeQ, chatKey));
    ledger_cancel_chat(chatKey, "claude", msgId);
    cli_stop_busy(chatKey, "claude");
    say(&c, "已归档 Claude 的消息上下文，下一条消息将开启新对话。", NULL, 0);
    goto cleanup;
  }
  if (c.claudeActive && str_eq(trimmed, "/status")) {
    Jv *s = state_read();
    char *model = effective_model(s, cfg, chatKey);
    Jv *cc = claude_store_get(chatKey);
    Slot *q = slot_of(&g_claudeQ, chatKey);
    ClaudeModelInfo info;
    Jv *sessions = jv_get(cc, "sessions");
    Jv *sess = claude_model_info(model, &info) ? jv_get(sessions, info.sessionKey) : NULL;
    if (!sess) sess = jv_get(sessions, model);
    const char *conv = jv_gets(sess, "convId", NULL);
    say(&c,
        tfmt("Claude 运行中 (%s)\nGateway: %s\n你的称呼: %s\n当前模型: %s\n已记录消息轮次: %zu\n当前会话: %s\n任务: %s%s\n常驻进程: %s", GATEWAY_VERSION,
             jv_gets(jv_get(s, "gateway"), "state", ""), senderLabel, format_model_label(model), jv_len(jv_get(cc, "history")), conv && *conv ? conv : "未创建",
             cli_is_busy(chatKey, "claude") ? "正在处理" : "空闲", q->pending > 1 ? tfmt("，另有 %d 条排队", q->pending - 1) : "",
             cli_resident_label(chatKey, "claude")),
        NULL, 0);
    jv_free(cc);
    jv_free(s);
    goto cleanup;
  }

  // /stop: the running Claude and Gemini turns of this chat are killed and their queues dropped.
  // Gemini's messages are also cancelled in the reply ledger, so a reply tool call racing the kill is refused.
  if (is_stop_command(trimmed)) {
    Slot *q = slot_of(&g_claudeQ, chatKey);
    int claudeQueued = q->pending - (cli_is_busy(chatKey, "claude") ? 1 : 0);
    if (claudeQueued < 0) claudeQueued = 0;
    queue_cancel(q);
    bool claudeStopped = cli_stop_busy(chatKey, "claude");
    Slot *dq = slot_of(&g_deepseekQ, chatKey);
    int deepseekQueued = dq->pending - (cli_is_busy(chatKey, "deepseek") ? 1 : 0);
    if (deepseekQueued < 0) deepseekQueued = 0;
    queue_cancel(dq);
    ledger_cancel_chat(chatKey, "deepseek", msgId);
    bool deepseekStopped = cli_stop_busy(chatKey, "deepseek");
    Slot *gq = slot_of(&g_geminiQ, chatKey);
    int geminiQueued = gq->pending - (cli_is_busy(chatKey, "agy") ? 1 : 0);
    if (geminiQueued < 0) geminiQueued = 0;
    queue_cancel(gq);
    ledger_cancel_chat(chatKey, "gemini", msgId);
    bool geminiStopped = cli_stop_busy(chatKey, "agy");
    // MCP clients: drop what they have not fetched yet; their replies to this chat's open messages are refused.
    ledger_cancel_chat(chatKey, "client", msgId);
    int clientDropped = client_drop_chat(chatKey);
    char *p[8];
    size_t n = 0;
    if (claudeStopped) p[n++] = "停掉了 Claude 正在做的任务";
    if (claudeQueued) p[n++] = tfmt("取消了 Claude 排队的 %d 条消息", claudeQueued);
    if (deepseekStopped) p[n++] = "停掉了 DeepSeek 正在做的任务";
    if (deepseekQueued) p[n++] = tfmt("取消了 DeepSeek 排队的 %d 条消息", deepseekQueued);
    if (geminiStopped) p[n++] = c.claudeActive ? "哈基米正在做的事也停了" : "手上正在做的停下了";
    if (geminiQueued) p[n++] = c.claudeActive ? tfmt("哈基米排队的 %d 条也取消了", geminiQueued) : tfmt("排队的 %d 条也不做了", geminiQueued);
    if (clientDropped) p[n++] = tfmt("取消了 MCP 客户端还没取走的 %d 条", clientDropped);
    if (clientName && !n) p[n++] = tfmt("叫停 %s 还没回复的消息", clientName);
    Jv *ex = jv_obj();
    jv_setb(ex, "claudeStopped", claudeStopped);
    jv_setn(ex, "claudeQueued", claudeQueued);
    jv_setb(ex, "deepseekStopped", deepseekStopped);
    jv_setn(ex, "deepseekQueued", deepseekQueued);
    jv_setb(ex, "geminiStopped", geminiStopped);
    jv_setn(ex, "geminiQueued", geminiQueued);
    jv_setn(ex, "clientDropped", clientDropped);
    log_info(tfmt("/stop in %s", chatKey), ex);
    jv_free(ex);
    char *joined = tjoin(p, n, "，");
    if (c.claudeActive) say(&c, n ? tfmt("已%s。", joined) : "现在没有在做的任务。", NULL, 0);
    else say(&c, n ? tfmt("收到，%s喵～", joined) : "现在手上没有在做的事喵～", NULL, 0);
    goto cleanup;
  }

  // /撤回: takes back the bot's latest message in this chat (QQ allows it within 2 minutes).
  if (is_recall_command(trimmed)) {
    Jv *recent = recent_sent(chatKey, NULL, 2 * 60 * 1000);
    Jv *latest = recent->len ? recent->items[recent->len - 1] : NULL;
    if (!latest) say(&c, "最近 2 分钟内没有能撤回的消息。", NULL, 0);
    else {
      QErr e = {0};
      const char *id = jv_gets(latest, "id", "");
      if (recall_message(chatKey, id, cfg, &e)) {
        log_info(tfmt("Recalled %s in %s", id, chatKey), NULL);
        say(&c, c.claudeActive ? "已撤回上一条。" : "撤回啦喵～", NULL, 0);
      } else {
        say(&c, tfmt("撤回失败：%s", tslice(e.message ? e.message : "", 80)), NULL, 0);
      }
    }
    jv_free(recent);
    goto cleanup;
  }

  // /帮助 (/help, /菜单, /指令): the command list, with buttons.
  if (is_help_command(trimmed)) {
    size_t nb;
    Button *b = help_buttons(isGroup, &nb);
    say(&c, help_text(isGroup), b, nb);
    goto cleanup;
  }

  if (str_eq(trimmed, "/ping")) {
    say(&c, "哈基米在线！网关独立运行中，经 agy CLI 连接 (∠・ω< )⌒★", NULL, 0);
    goto cleanup;
  }

  if (str_eq(trimmed, "/new") || str_eq(trimmed, "/reset")) {
    if (!reset_gemini_context(chatKey, NULL)) { say(&c, STATE_SAVE_ERROR, NULL, 0); goto cleanup; }
    queue_cancel(slot_of(&g_geminiQ, chatKey));
    ledger_cancel_chat(chatKey, "gemini", msgId);
    cli_stop_busy(chatKey, "agy");
    say(&c, "已归档消息上下文，下一条消息将开启新对话。", NULL, 0);
    goto cleanup;
  }

  if (starts_with_command(trimmed, NICK_WORDS)) {
    char *nick = tslice(command_rest(trimmed, NICK_WORDS), 24);
    if (!*nick) {
      say(&c, tfmt("当前你的称呼是：%s\n改名用法：/nick 你的名字", senderLabel), NULL, 0);
      goto cleanup;
    }
    Jv *s = state_begin();
    jv_sets(jv_child(s, "memberNicks"), senderId, nick);
    if (!state_commit(s)) { say(&c, STATE_SAVE_ERROR, NULL, 0); goto cleanup; }
    say(&c, c.claudeActive ? tfmt("好，以后叫你「%s」。", nick) : tfmt("记住啦，以后就叫你「%s」喵～", nick), NULL, 0);
    goto cleanup;
  }

  if (str_eq(trimmed, "/status")) {
    Jv *s = state_read();
    Jv *chat = jv_get(jv_get(s, "chats"), chatKey);
    const char *conv = jv_gets(chat, "conversationId", NULL);
    char *model = effective_model(s, cfg, chatKey);
    char *lockedBy = model_lock_client(s, chatKey);
    char *lockNote = "";
    if (lockedBy) lockNote = tfmt("（临时接管：%s，解除后恢复 %s）", lockedBy, format_model_label(effective_model_base(s, cfg, chatKey)));
    Jv *warm = jv_get(chat, "conversationsByModel");
    char **wk = talloc((jv_len(warm) + 1) * sizeof *wk);
    for (size_t i = 0; i < jv_len(warm); i++) wk[i] = warm->keys[i];
    char *warmList = tjoin(wk, jv_len(warm), ", ");
    say(&c,
        tfmt("故障极其猫运行中 (%s)\nGateway: %s\n你的称呼: %s\n当前模型: %s%s%s\n已记录消息轮次: %zu\n暖缓存模型数: %zu%s\n当前绑定会话: %s\n任务: %s\n常驻进程: %s",
             GATEWAY_VERSION, jv_gets(jv_get(s, "gateway"), "state", ""), get_member_label(s, chatKey, senderId), effective_model_label(s, cfg, chatKey),
             *model ? tfmt(" (%s)", model) : "", lockNote, jv_len(jv_get(chat, "history")), jv_len(warm), jv_len(warm) ? tfmt(" (%s)", warmList) : "",
             conv && *conv ? conv : "未创建", gemini_task_label(chatKey), cli_resident_label(chatKey, "agy")),
        NULL, 0);
    jv_free(s);
    goto cleanup;
  }

  char *effectiveText = bodyText;

  // /effort <tier> (or /推理): same model, other reasoning tier. Without a tier it shows the choices.
  if (is_effort_command(trimmed)) {
    char *argTxt = command_rest(trimmed, EFFORT_WORDS);
    Jv *s = state_read();
    char *current = effective_model(s, cfg, chatKey);
    jv_free(s);
    ParsedModel pm;
    bool parsed = parse_model_id(current, &pm);
    if (!*argTxt) {
      if (!parsed) {
        say(&c, tfmt("当前模型 %s 不支持选择推理等级。", format_model_label(current)), NULL, 0);
        goto cleanup;
      }
      size_t nt = 0;
      Button *b = talloc(6 * sizeof *b);
      for (; pm.fam->tiers[nt]; nt++) b[nt] = (Button){pm.fam->tiers[nt], tfmt("/effort %s", pm.fam->tiers[nt]), false};
      say(&c, tfmt("当前：%s\n可选推理等级：%s（默认 high）\n用法：/effort low", format_model_label(current), family_tiers_text(pm.fam, " / ")), b, nt);
      goto cleanup;
    }
    Resolved next = with_tier(current, argTxt);
    if (next.error) {
      say(&c, next.error, NULL, 0);
      goto cleanup;
    }
    s = state_begin();
    if (!s) { say(&c, STATE_SAVE_ERROR, NULL, 0); goto cleanup; }
    Jv *chat = jv_get(jv_get(s, "chats"), chatKey);
    if (!chat) {
      chat = jv_child(jv_child(s, "chats"), chatKey);
      jv_sets(chat, "type", type);
      jv_sets(chat, "targetId", targetId);
    }
    jv_sets(chat, "model", next.modelId);
    jv_setn(chat, "updatedAt", (double)now_ms());
    if (!state_commit(s)) { say(&c, STATE_SAVE_ERROR, NULL, 0); goto cleanup; }
    ParsedModel np;
    parse_model_id(next.modelId, &np);
    say(&c,
        (is_claude_model(next.modelId) || is_deepseek_model(next.modelId))
            ? tfmt("推理等级已改为 %s（%s），对话会接着上一轮继续。", np.tier, next.displayName)
            : tfmt("推理等级已切到 %s -> %s 喵～对话会接着上一轮继续。", np.tier, next.displayName),
        NULL, 0);
    goto cleanup;
  }

  // /model or /模型: hot model switching.
  if (is_model_command(trimmed)) {
    char *argTxt = command_rest(trimmed, MODEL_WORDS);
    Jv *s = state_read();
    char *currentEffective = effective_model(s, cfg, chatKey);
    static const char *const listWords[] = {"list", "help", "ls", "查看", NULL};
    if (!*argTxt || word_is(argTxt, listWords)) {
      const char *chatOverride = jv_gets(jv_get(jv_get(s, "chats"), chatKey), "model", NULL);
      const char *globalOverride = jv_gets(s, "defaultModel", NULL);
      char *globalText = globalOverride && *globalOverride ? format_model_label(globalOverride) : *cfg->agyModel ? tfmt(".env (%s)", cfg->agyModel) : "默认";
      Jv *models = model_catalog();
      Button *buttons = talloc((models->len + 3) * sizeof *buttons);
      size_t nButtons = 0;
      for (size_t i = 0; i < models->len; i++) {
        Jv *entry = models->items[i];
        buttons[nButtons++] = (Button){jv_gets(entry, "label", ""), tfmt("/model %s", jv_gets(entry, "command", ""))};
      }
      buttons[nButtons++] = (Button){"推理等级", "/effort"};
      buttons[nButtons++] = (Button){"默认模型", "/model default"};
      buttons[nButtons++] = (Button){"新对话", "/new"};
      char *help = tfmt("当前生效模型: %s%s\n会话指定: %s\n全局热设置: %s\n\n快捷热切换（自动继承上下文，切回原模型直接续接暖缓存）:\n%s\n"
                        "推理等级: 不写默认 high；/model carbon low、/model neon xhigh、/model claude-sonnet max\n"
                        "/model client 名字  (交给连到网关 MCP 的客户端，如 /model client cursor)\n"
                        "/effort <等级>      (只改当前模型的推理等级)\n"
                        "/model global neon  (切换全局默认)\n"
                        "/model default      (恢复默认)\n"
                        "/nick 你的名字       (设置称呼)\n"
                        "/stop  /撤回         (停止任务 / 撤回机器人上一条，2 分钟内)",
                        effective_model_label(s, cfg, chatKey), *currentEffective ? tfmt(" [%s]", currentEffective) : "",
                        chatOverride && *chatOverride ? format_model_label(chatOverride) : "跟随全局", globalText, model_list_lines(models));
      jv_free(s);
      SendOpts o = {.chatKey = chatKey, .msgId = msgId, .noRecordHistory = true, .content = help, .buttons = buttons, .nButtons = nButtons, .cfg = cfg};
      qq_say(&o);
      jv_free(models);
      goto cleanup;
    }
    jv_free(s);

    static const char *const globalWords[] = {"global", "全局", NULL};
    const char *rest;
    {
      const char *p = argTxt;
      size_t l;
      while (*p && !js_space_at(p, &l)) p++;
      rest = p;
    }
    if (word_is(tndup(argTxt, (size_t)(rest - argTxt)), globalWords) && *rest) {
      if (!owner) { say(&c, "全局默认模型仅对机器人管理员开放。", NULL, 0); goto cleanup; }
      char *targetStr = ttrim(rest);
      ModelArgs ma = parse_model_command_args(targetStr);
      Resolved r = ma.found && !ma.error && ma.resolved.found ? ma.resolved : resolve_model_input(targetStr);
      if (!r.found || r.error) {
        say(&c, r.error ? r.error : tfmt("没认出模型 \"%s\"，试试 /model global neon 或 /model global carbon low", targetStr), NULL, 0);
        goto cleanup;
      }
      s = state_begin();
      jv_set(s, "defaultModel", r.modelId ? jv_str(r.modelId) : jv_null());
      if (!state_commit(s)) { say(&c, STATE_SAVE_ERROR, NULL, 0); goto cleanup; }
      say(&c,
          (is_claude_model(r.modelId) || is_deepseek_model(r.modelId))
              ? tfmt("已将全局默认模型设为 %s。不同模型的聊天记录互不相通。", r.displayName)
              : tfmt("已热切换全局默认模型 -> %s%s\n下条消息会自动带上下文切换并复用暖会话 (∠・ω< )⌒★", r.displayName,
                     r.modelId ? tfmt(" [%s]", r.modelId) : ""),
          NULL, 0);
      goto cleanup;
    }

    // "/model claude-sonnet", "/model claude-sonnet low", "/model claude-sonnet max 帮我看看"...
    ModelArgs ma = parse_model_command_args(argTxt);
    if (!ma.found || ma.error) {
      say(&c,
          ma.error ? tfmt("%s 喵～", ma.error)
                   : tfmt("没认出模型 \"%s\" 喵～\n试试：/model neon、/model carbon low、/model hydrogen xhigh、/model claude-sonnet、/model default", argTxt),
          NULL, 0);
      goto cleanup;
    }
    Resolved r = ma.resolved;
    if (is_claude_model(r.modelId) && !provisionalOwner && !strlist_has(&cfg->claudeAllowedUsers, senderId)) {
      say(&c, "Claude 仅对机器人管理员开放，暂时切不过去喵～", NULL, 0);
      goto cleanup;
    }
    // A temporary MCP lock wins over the chat's model: /model default only lifts it, restoring that model.
    {
      Jv *cur = state_read();
      char *lockedBy = model_lock_client(cur, chatKey);
      jv_free(cur);
      if (lockedBy && r.isReset) {
        char *was = NULL;
        if (!clear_model_lock(chatKey, NULL, &was)) { say(&c, STATE_SAVE_ERROR, NULL, 0); goto cleanup; }
        s = state_read();
        char *restored = effective_model(s, cfg, chatKey);
        jv_free(s);
        say(&c, tfmt("已解除 MCP 客户端 %s 的临时接管，恢复 %s。", was ? was : lockedBy, format_model_label(restored)), NULL, 0);
        free(was);
        goto cleanup;
      }
    }
    s = state_begin();
    if (!s) { say(&c, STATE_SAVE_ERROR, NULL, 0); goto cleanup; }
    Jv *chat = jv_get(jv_get(s, "chats"), chatKey);
    if (!chat) {
      chat = jv_child(jv_child(s, "chats"), chatKey);
      jv_sets(chat, "type", type);
      jv_sets(chat, "targetId", targetId);
    }
    jv_del(chat, "modelLock");
    jv_set(chat, "model", r.modelId ? jv_str(r.modelId) : jv_null());
    jv_setn(chat, "updatedAt", (double)now_ms());
    if (!state_commit(s)) { say(&c, STATE_SAVE_ERROR, NULL, 0); goto cleanup; }

    if (!*ma.inlinePrompt) {
      s = state_read();
      char *nextEffective = effective_model(s, cfg, chatKey);
      Jv *byModel = jv_get(jv_get(jv_get(s, "chats"), chatKey), "conversationsByModel");
      bool hasWarm = jv_has(byModel, model_session_key(nextEffective)) || jv_has(byModel, nextEffective);
      jv_free(s);
      char *nextClient = client_name_of(nextEffective);
      if (nextClient) {
        if (str_eq(nextClient, cfg->agyMcpClient) || mcp_bridge_online(nextClient)) {
          say_as(&c, nextClient, tfmt("这个聊天已交给 MCP 客户端 %s。新消息会留在 QQ 收件箱，请在对应的 MCP 会话中手动查看或回复。", nextClient));
          goto cleanup;
        }
        const char *url = mcp_url();
        char *where = !url ? "但网关的 MCP 服务没有开启（QQ_MCP_PORT=0），它收不到消息。"
                      : client_is_online(nextClient) ? "它已连接，之后的消息由它回复。"
                                                     : tfmt("它现在没有连接；让它连上 %s?client=%s 并调用 qq_wait_messages 就能收到消息。", url, nextClient);
        say_as(&c, nextClient, tfmt("这个聊天已交给 MCP 客户端 %s，%s发 /model default 可恢复默认模型。", nextClient, where));
        goto cleanup;
      }
      if (is_claude_model(nextEffective) || is_deepseek_model(nextEffective)) {
        say_as(&c, is_deepseek_model(nextEffective) ? "DeepSeek" : c.voiceName,
               tfmt("已切换到 %s。不同模型的聊天记录互不相通，发 /model default 可恢复默认模型。", format_model_label(nextEffective)));
        goto cleanup;
      }
      say_as(&c, NULL,
             tfmt("已热切换当前模型 -> %s%s\n%s (∠・ω< )⌒★", format_model_label(nextEffective), *nextEffective ? tfmt(" [%s]", nextEffective) : "",
                  hasWarm ? "已命中该模型的暖缓存会话，下条消息直接无缝续接！" : "下条消息会自动继承最近聊天记录开启新模型会话！"));
      goto cleanup;
    }
    effectiveText = ma.inlinePrompt;
    s = state_begin();
    Jv *ib = jv_get(jv_get(s, "inbox"), msgId);
    if (ib) jv_sets(ib, "content", effectiveText);
    state_commit(s);
  }

  // /画图 needs Gemini: in Claude mode the gateway answers and Claude never receives it.
  if (c.claudeActive && is_gemini_only_command(trimmed)) {
    SendOpts o = {.chatKey = chatKey, .msgId = msgId, .noRecordHistory = true, .senderName = c.voiceName, .content = GEMINI_ONLY_NOTICE, .cfg = cfg};
    qq_say(&o);
    goto cleanup;
  }

  // Task commands (/总结 /翻译 /搜索 /画图 /表情 /提醒) become a request for the active model.
  {
    PromptCommand task = expand_prompt_command(trimmed, quotedMessage != NULL, isGroup);
    if (task.usage) {
      say(&c, c.claudeActive ? task.usage : tfmt("%s 喵～", task.usage), NULL, 0);
      goto cleanup;
    }
    if (task.prompt) {
      const char *sp = trimmed;
      size_t l;
      while (*sp && !js_space_at(sp, &l)) sp++;
      log_info(tfmt("Task command %s in %s", tndup(trimmed, (size_t)(sp - trimmed)), chatKey), NULL);
      effectiveText = task.prompt;
      Jv *s = state_begin();
      Jv *ib = jv_get(jv_get(s, "inbox"), msgId);
      if (ib) jv_sets(ib, "content", task.prompt);
      state_commit(s);
    }
  }

  {
    // The model active on arrival answers, even if the user switches while the message is queued.
    Jv *s = state_read();
    char *turnModel = effective_model(s, cfg, chatKey);
    jv_free(s);
    char *turnClient = client_name_of(turnModel);
    bool claude = is_claude_model(turnModel);
    bool deepseek = is_deepseek_model(turnModel);
    Slot *q = NULL;
    QueuedTurn *job = NULL;
    int ahead = 0;
    if (!turnClient && (claude || deepseek || msgId)) {
      q = slot_of(claude ? &g_claudeQ : deepseek ? &g_deepseekQ : &g_geminiQ, chatKey);
      ahead = q->pending;
      job = queue_reserve(q);
      if (!job) {
        if (g_running) {
          SendOpts o = {.chatKey = chatKey, .msgId = msgId, .noRecordHistory = true, .noDeferOnLimit = true,
                        .senderName = claude ? "Claude" : deepseek ? "DeepSeek" : NULL, .cfg = cfg, .buttons = STOP_BUTTON, .nButtons = 1,
                        .content = "这个聊天的待处理消息已满。请等前面的消息处理完再重发，或者发 /stop 取消。"};
          qq_say(&o);
        }
        goto cleanup;
      }
    }
    // Group chatter the bot saw without being @'d since it last answered here (needs "接收所有消息").
    Jv *groupContext = isGroup && cfg->groupContext ? take_group_context(chatKey, msgId, 20) : jv_arr();
    Turn turn = {.cfg = cfg, .chatKey = chatKey, .type = type, .targetId = targetId, .senderId = senderId, .senderLabel = senderLabel,
                 .senderRole = senderRole, .msgId = msgId, .text = effectiveText, .model = turnModel, .localMedia = localMedia,
                 .quotedMessage = quotedMessage, .groupContext = groupContext};
    if (job && job->generation != q->generation) {
      queue_finish(q, job, NULL, cfgStart, cfgEnd);
      jv_free(groupContext);
      goto cleanup;
    }
    if (turnClient) {
      route_to_client(&c, type, senderLabel, effectiveText, localMedia, groupContext, turnClient);
    } else if (claude || deepseek) {
      const char *viaName = claude ? "claude" : "deepseek";
      const char *senderTag = claude ? "Claude" : "DeepSeek";
      Jv *previous = claude ? claude_store_get(chatKey) : deepseek_store_get(chatKey), *entry = jv_obj();
      jv_sets(entry, "role", "user");
      jv_sets(entry, "sender", senderLabel);
      jv_sets(entry, "text", *effectiveText ? effectiveText : "[附件]");
      jv_set(entry, "media", jv_clone(localMedia));
      if (msgId) {
        Jv *tag = jv_obj();
        jv_sets(tag, "chatKey", chatKey);
        jv_sets(tag, "via", viaName);
        jv_setn(tag, "contextEpoch", jv_getn(previous, "epoch", 0));
        ledger_tag(msgId, tag);
      }
      history_record(chatKey, viaName, jv_geti(previous, "epoch", 0), jv_get(previous, "history"), entry);
      jv_free(entry);
      jv_free(previous);
      if (ahead > 0 && job->generation == q->generation) {
        SendOpts o = {.chatKey = chatKey, .msgId = msgId, .noRecordHistory = true, .senderName = senderTag, .notAnswer = true, .buttons = STOP_BUTTON, .nButtons = 1,
                      .cfg = cfg, .content = tfmt("前面还有 %d 条在处理，这条排上队了（发 /stop 可以全部取消）。", ahead)};
        qq_say(&o);
      }
    } else if (!msgId) {
      // Button taps / menu items carry no msg_id, and Gemini's tools need one to answer.
      SendOpts o = {.chatKey = chatKey, .noRecordHistory = true, .notAnswer = true, .content = "这个按钮只能发指令哦，想聊天直接打字给我喵～", .cfg = cfg};
      qq_say(&o);
    } else {
      // Gemini: a turn on this chat's resident agy process, queued per chat.
      if (str_eq(type, "c2c")) typing_async(chatKey, msgId);
      // Same courtesy notice Claude gives: say when earlier messages are still being worked on.
      if (ahead > 0) {
        SendOpts o = {.chatKey = chatKey, .msgId = msgId, .noRecordHistory = true, .notAnswer = true, .noDeferOnLimit = true, .buttons = STOP_BUTTON, .nButtons = 1,
                      .cfg = cfg, .content = tfmt("前面还有 %d 条我还没回完，这条排上队啦（发 /stop 可以全部叫停）喵～", ahead)};
        qq_say(&o);
      }
      if (job->generation != q->generation) {
        queue_finish(q, job, NULL, cfgStart, cfgEnd);
        jv_free(groupContext);
        goto cleanup;
      }
      Jv *s2 = state_begin();
      if (!s2) {
        queue_finish(q, job, NULL, cfgStart, cfgEnd);
        jv_free(groupContext);
        say(&c, STATE_SAVE_ERROR, NULL, 0);
        goto cleanup;
      }
      if (job->generation != q->generation) {
        state_abort(s2);
        queue_finish(q, job, NULL, cfgStart, cfgEnd);
        jv_free(groupContext);
        goto cleanup;
      }
      Jv *ib = jv_get(jv_get(s2, "inbox"), msgId);
      if (groupContext->len && ib) jv_set(ib, "groupContext", jv_clone(groupContext));
      // This user turn goes into the chat history (for carrying context across models).
      append_chat_history(s2, chatKey, "user", senderLabel, *effectiveText ? effectiveText : nMedia ? tfmt("[发送了 %zu 个图片/附件]", nMedia) : "",
                          local_paths(localMedia), localMedia);
      const Jv *historyChat = jv_get(jv_get(s2, "chats"), chatKey);
      turn.currentUserSeq = jv_getn(historyChat, "historySeq", 0);
      turn.contextEpoch = jv_geti(historyChat, "contextEpoch", 0);
      if (!state_commit(s2)) {
        queue_finish(q, job, NULL, cfgStart, cfgEnd);
        jv_free(groupContext);
        say(&c, STATE_SAVE_ERROR, NULL, 0);
        goto cleanup;
      }

      Jv *tag = jv_obj();
      jv_sets(tag, "chatKey", chatKey);
      jv_sets(tag, "via", "gemini");
      jv_setn(tag, "contextEpoch", (double)turn.contextEpoch);
      ledger_tag(msgId, tag);
    }
    if (job && queue_finish(q, job, &turn, cfgStart, cfgEnd)) {
      localMedia = NULL;
      quotedMessage = NULL;
    } else {
      jv_free(groupContext);
    }
  }

cleanup:
  jv_free(localMedia);
  jv_free(quotedMedia);
  jv_free(quotedMessage);
done:
  incoming_free(in);
}

// ---- events other than messages ----

static Incoming *incoming_new(const char *type, const char *targetId, const char *senderId, const char *msgId, const char *content, const Jv *attachments,
                              const Jv *scene, const Jv *raw) {
  Incoming *in = xcalloc(1, sizeof *in);
  in->type = xstrdup(type);
  in->targetId = xstrdup(targetId);
  in->senderId = xstrdup(senderId);
  in->msgId = msgId && *msgId ? xstrdup(msgId) : NULL;
  in->rawContent = xstrdup(content ? content : "");
  in->attachments = jv_is(attachments, JV_ARR) ? jv_clone(attachments) : jv_arr();
  in->messageScene = scene ? jv_clone(scene) : jv_null();
  in->raw = jv_is(raw, JV_OBJ) ? jv_clone(raw) : jv_obj();
  return in;
}

static const char *first_str(const Jv *o, const char *a, const char *b, const char *fallback) {
  const char *v = jv_gets(o, a, NULL);
  if (v && *v) return v;
  v = b ? jv_gets(o, b, NULL) : NULL;
  return v && *v ? v : fallback;
}

typedef struct {
  char *t;
  Jv *payload;
} Event;

static void interaction_ack_task(void *p) {
  char *id = p;
  Jv *body = jv_obj();
  jv_setn(body, "code", 0);
  QErr e = {0};
  Jv *r = qq_api(tfmt("/interactions/%s", tkeep(url_encode(id))), "PUT", body, NULL, &e);
  if (!r) log_error("Interaction ACK failed", e.message);
  jv_free(r);
  jv_free(body);
  free(id);
}

static void welcome(const char *chatKey, const char *type, const char *targetId, const char *eventId, const char *text, const char *what) {
  Jv *s = state_begin();
  if (!s) return;
  Jv *chat = jv_child(jv_child(s, "chats"), chatKey);
  jv_sets(chat, "type", type);
  jv_sets(chat, "targetId", targetId);
  jv_setb(chat, "allowProactive", true);
  jv_setn(chat, "updatedAt", (double)now_ms());
  if (!state_commit(s)) return;
  SendOpts o = {.chatKey = chatKey, .eventId = eventId, .useMarkdown = -1, .noRecordHistory = true, .content = text};
  QErr e = {0};
  Jv *r = qq_send(&o, &e);
  if (!r) log_error(tfmt("%s welcome failed", what), e.message);
  jv_free(r);
}

// Store the original event fields so a callback, menu action or authorization
// can be inspected even if its data was not a built-in slash command.
static void record_platform_event(const Event *ev) {
  const char *t = ev->t;
  static const char *const types[] = {
    "INTERACTION_CREATE", "SUBSCRIBE_MESSAGE_STATUS", "GROUP_MEMBER_ADD", "GROUP_MEMBER_REMOVE",
    "GROUP_ADD_ROBOT", "GROUP_DEL_ROBOT", "FRIEND_ADD", "FRIEND_DEL", "GROUP_JOIN_REQUEST",
    "C2C_MSG_REJECT", "C2C_MSG_RECEIVE", "GROUP_MSG_REJECT", "GROUP_MSG_RECEIVE", NULL
  };
  if (!word_is(t, types)) return;
  Jv *state = state_begin();
  if (!state) return;
  Jv *events = jv_child_arr(state, "qqEvents");
  while (events->len >= 200) jv_free(jv_remove(events, 0));
  jv_push(events, jv_clone(ev->payload));
  if (str_eq(t, "SUBSCRIBE_MESSAGE_STATUS")) {
    Jv *d = jv_get(ev->payload, "d"), *rows = jv_get(d, "result");
    const char *group = jv_gets(d, "group_openid", ""), *user = jv_gets(d, "openid", "");
    if ((*group || *user) && jv_is(rows, JV_ARR)) {
      Jv *byTemplate = jv_child(jv_child(state, "qqSubscriptions"),
                                *group ? tfmt("group:%s", group) : tfmt("c2c:%s", user));
      for (size_t i = 0; i < rows->len; i++) {
        Jv *row = rows->items[i];
        const char *custom = jv_gets(row, "custom_template_id", "");
        int64_t id = jv_geti(row, "template_id", 0);
        if (!id && !*custom) continue;
        char *key = tfmt("%lld:%s", (long long)id, custom);
        if (jv_geti(row, "update_ts", 0) >= jv_geti(jv_get(byTemplate, key), "update_ts", 0))
          jv_set(byTemplate, key, jv_clone(row));
      }
    }
  }
  state_commit(state);
}

static void event_task(void *p) {
  Event *ev = p;
  const char *t = ev->t;
  Jv *d = jv_get(ev->payload, "d");
  record_platform_event(ev);
  if (str_eq(t, "GROUP_MESSAGE_CREATE")) {
    // "接收所有消息" mode: messages not addressed to the bot are kept only as background context.
    const Config *cfg = config_load();
    const char *groupId = first_str(d, "group_openid", "group_id", NULL);
    Jv *author = jv_get(d, "author");
    if (groupId && cfg->groupContext && cfg->allowGroups && !(cfg->allowedGroups.len > 0 && !strlist_has(&cfg->allowedGroups, groupId)) &&
        !jv_getb(author, "bot")) {
      char *chatKey = tfmt("group:%s", groupId);
      Author a = describe_author("group", author);
      const char *senderId = first_str(author, "member_openid", "id", NULL);
      Jv *s = state_begin();
      char *sender = ensure_member_label(s, chatKey, senderId, a.nickname);
      if (state_commit(s)) append_group_context(chatKey, jv_gets(d, "id", NULL), sender, summarize_for_context(d));
    }
  } else if (str_eq(t, "INTERACTION_CREATE")) {
    // Button callbacks (type 11) and C2C custom-menu taps (type 12); must be acknowledged within ~3s.
    const char *id = jv_gets(d, "id", "");
    int64_t kind = jv_geti(d, "type", jv_geti(jv_get(d, "data"), "type", 0));
    if (*id && (kind == 11 || kind == 12)) rt_spawn("interaction-ack", interaction_ack_task, xstrdup(id));
    Jv *res = jv_get(jv_get(d, "data"), "resolved");
    const char *bd = jv_gets(res, "button_data", NULL);
    char *command = ttrim(bd && *bd ? bd : jv_gets(res, "feature_id", ""));
    bool isGroup = jv_getn(d, "chat_type", 0) == 1 || str_eq(jv_gets(d, "scene", NULL), "group");
    const char *senderId = jv_gets(d, isGroup ? "group_member_openid" : "user_openid", NULL);
    const char *targetId = jv_gets(d, isGroup ? "group_openid" : "user_openid", NULL);
    char num[40];
    jv_fmt_num(jv_getn(d, "type", NAN), num);
    log_info(tfmt("Interaction %s from %s: %s", jv_has(d, "type") ? num : "undefined", senderId ? senderId : "undefined", tslice(command, 40)), NULL);
    if ((kind == 11 || kind == 12) && senderId && *senderId && targetId && *targetId && *command == '/') {
      Jv *empty = jv_obj();
      handle_incoming(incoming_new(isGroup ? "group" : "c2c", targetId, senderId, NULL, command, NULL, NULL, empty));
      jv_free(empty);
    }
  } else if (str_eq(t, "GROUP_JOIN_REQUEST")) {
    // Someone asked to join a group where the bot is admin: tell the owner privately.
    const char *who = first_str(d, "username", "member_openid", "有人");
    const char *verify = jv_gets(jv_get(d, "verify_info"), "verify_message", NULL);
    char *extra = verify && *verify ? tfmt("，验证信息「%s」", tslice(verify, 60)) : "";
    Jv *ex = jv_obj();
    jv_set(ex, "member", jv_clone(jv_get(d, "member_openid")));
    jv_set(ex, "requestId", jv_clone(jv_get(d, "join_request_id")));
    jv_setb(ex, "auto", jv_getb(d, "auto_approved"));
    log_info(tfmt("Join request in %s", jv_gets(d, "group_openid", "undefined")), ex);
    jv_free(ex);
    const Config *cfg = config_load();
    if (*cfg->ownerOpenid && !jv_getb(d, "auto_approved")) {
      const char *risk = jv_gets(d, "risk_tips", NULL);
      char *text = tfmt("群 %s 有入群申请：%s%s%s\n申请 ID：%s，成员：%s\n要处理的话，在那个群里 @我 说\"同意/拒绝他的入群申请\"即可。",
                        tslice(jv_gets(d, "group_openid", ""), 8), who, extra, risk && *risk ? tfmt("，风险提示：%s", risk) : "",
                        jv_gets(d, "join_request_id", "undefined"), jv_gets(d, "member_openid", "undefined"));
      SendOpts o = {.chatKey = tfmt("c2c:%s", cfg->ownerOpenid), .cfg = cfg, .noRecordHistory = true, .notAnswer = true, .content = text};
      QErr e = {0};
      Jv *r = qq_send(&o, &e);
      if (!r) log_error("Join request notice failed", e.message);
      jv_free(r);
    }
  } else if (str_eq(t, "GROUP_ADD_ROBOT")) {
    const Config *cfg = config_load();
    const char *groupId = first_str(d, "group_openid", "group_id", NULL);
    const char *eventId = jv_gets(ev->payload, "id", NULL);
    Jv *ex = jv_obj();
    if (eventId) jv_sets(ex, "eventId", eventId);
    log_info(tfmt("Added to QQ group %s", groupId ? groupId : "undefined"), ex);
    jv_free(ex);
    if (!cfg->allowGroups || (cfg->allowedGroups.len > 0 && !strlist_has(&cfg->allowedGroups, groupId))) {
      log_info(tfmt("Skipped GROUP_ADD_ROBOT welcome for blocked group %s", groupId ? groupId : "undefined"), NULL);
    } else if (groupId && eventId && *eventId) {
      welcome(tfmt("group:%s", groupId), "group", groupId, eventId,
              "喵！故障极其猫来报道啦～在群里 @我 就能聊天，发 /model 可热切模型，/nick 可自定义称呼 (∠・ω< )⌒★", "GROUP_ADD_ROBOT");
      group_info_refresh_async(groupId);
    }
  } else if (str_eq(t, "FRIEND_ADD")) {
    const Config *cfg = config_load();
    const char *openid = jv_gets(d, "openid", NULL);
    const char *eventId = jv_gets(ev->payload, "id", NULL);
    Jv *ex = jv_obj();
    if (eventId) jv_sets(ex, "eventId", eventId);
    log_info(tfmt("Added as C2C friend by %s", openid ? openid : "undefined"), ex);
    jv_free(ex);
    if (!openid || !strlist_has(&cfg->allowedUsers, openid)) {
      log_info(tfmt("Skipped FRIEND_ADD welcome for unauthorized user %s", openid ? openid : "undefined"), NULL);
    } else if (eventId && *eventId) {
      welcome(tfmt("c2c:%s", openid), "c2c", openid, eventId,
              "哈喽，本哈基米上线啦！直接发消息或图片都能聊，/model 可热切换模型，/status 可查状态 (∠・ω< )⌒★", "FRIEND_ADD");
    }
  } else if (str_eq(t, "GROUP_DEL_ROBOT") || str_eq(t, "FRIEND_DEL")) {
    log_info(tfmt("Lifecycle event %s", t), d);
  } else if (str_eq(t, "C2C_MSG_REJECT") || str_eq(t, "C2C_MSG_RECEIVE") || str_eq(t, "GROUP_MSG_REJECT") || str_eq(t, "GROUP_MSG_RECEIVE")) {
    bool c2c = str_starts(t, "C2C_");
    const char *id = jv_gets(d, c2c ? "openid" : "group_openid", NULL);
    bool allow = str_ends(t, "_RECEIVE");
    Jv *ex = jv_obj();
    if (id) jv_sets(ex, "id", id);
    jv_setb(ex, "allow", allow);
    log_info(tfmt("Proactive push toggle %s", t), ex);
    jv_free(ex);
    if (id && *id) {
      Jv *s = state_begin();
      Jv *chat = jv_get(jv_get(s, "chats"), tfmt("%s:%s", c2c ? "c2c" : "group", id));
      if (chat) jv_setb(chat, "allowProactive", allow);
      state_commit(s);
    }
  } else {
    log_info(tfmt("Ignored unhandled QQ event %s", t), NULL);
  }
  free(ev->t);
  jv_free(ev->payload);
  free(ev);
}

static void spawn_incoming(Incoming *in) { rt_spawn("qq-message", handle_incoming, in); }

bool gateway_replay_blocked_c2c(const char *openid) {
  if (!g_running || !openid || !*openid || !g_blockedC2c.pending || !str_eq(g_blockedC2c.senderId, openid)) return false;
  bool fresh = now_ms() - g_blockedC2c.at <= 5LL * 60 * 1000;
  Incoming *pending = g_blockedC2c.pending;
  g_blockedC2c.pending = NULL;
  gateway_clear_blocked_c2c();
  if (!fresh) {
    incoming_free(pending);
    return false;
  }
  log_info(tfmt("Replaying previously blocked private message from newly configured owner %s", openid), NULL);
  spawn_incoming(pending);
  return true;
}

// Op 0 dispatches. Message events are checked for duplicates here, in arrival order, before they get
// their own task; everything else goes straight to a task.
static void dispatch(Shard *sh, const char *t, Jv *payload) {
  Jv *d = jv_get(payload, "d");
  if (str_eq(t, "READY")) {
    if (!sh) return;
    sh->online = true;
    sh->retries = 0;
    free(sh->session);
    const char *sid = jv_gets(d, "session_id", NULL);
    sh->session = sid && *sid ? xstrdup(sid) : NULL;
    Jv *user = jv_get(d, "user");
    const char *botName = jv_gets(user, "username", NULL);
    if (!botName || !*botName) botName = "QQBot";
    const char *botId = jv_gets(user, "id", NULL);
    log_info(tfmt("QQ Gateway READY as %s (%s)", botName, botId ? botId : "null"), NULL);
    Jv *p = jv_obj();
    jv_sets(p, "state", all_ready() ? "online" : "connecting");
    jv_sets(p, "botName", botName);
    jv_set(p, "botId", botId ? jv_str(botId) : jv_null());
    jv_set(p, "connectedAt", jv_str_own(iso_time(now_ms())));
    jv_setnull(p, "lastError");
    set_gateway_state(p);
    return;
  }
  if (str_eq(t, "RESUMED")) {
    if (!sh) return;
    sh->online = true;
    sh->retries = 0;
    log_info("QQ Gateway RESUMED", NULL);
    gw_state(all_ready() ? "online" : "connecting", NULL, true);
    return;
  }
  bool c2c = str_eq(t, "C2C_MESSAGE_CREATE");
  bool groupAt = str_eq(t, "GROUP_AT_MESSAGE_CREATE") || (str_eq(t, "GROUP_MESSAGE_CREATE") && mentions_bot(jv_get(d, "mentions")));
  if (c2c || groupAt) {
    const char *msgId = jv_gets(d, "id", NULL);
    SceneExt sx = parse_scene_ext(jv_get(d, "message_scene"));
    if (is_duplicate_msg(msgId, sx.msgIdx)) {
      log_info(tfmt("Skipped duplicate message %s", msgId), NULL);
      return;
    }
    Jv *author = jv_get(d, "author");
    const char *senderId = c2c ? first_str(author, "user_openid", "id", "unknown") : first_str(author, "member_openid", "id", "unknown");
    const char *targetId = c2c ? senderId : first_str(d, "group_openid", "group_id", "unknown");
    spawn_incoming(incoming_new(c2c ? "c2c" : "group", targetId, senderId, msgId, jv_gets(d, "content", ""), jv_get(d, "attachments"),
                                jv_get(d, "message_scene"), d));
    return;
  }
  if (str_eq(t, "INTERACTION_CREATE") &&
      (str_eq(jv_gets(d, "scene", ""), "guild") || jv_geti(d, "chat_type", -1) == 0)) return;
  Event *ev = xmalloc(sizeof *ev);
  ev->t = xstrdup(t);
  ev->payload = jv_clone(payload);
  rt_spawn("qq-event", event_task, ev);
}

void gateway_webhook_dispatch(const char *type, Jv *payload) {
  if (!gateway_webhook_enabled()) return;
  if (!g_webhookAuthenticated) {
    g_webhookAuthenticated = true;
    gw_state("online", NULL, true);
  }
  const char *id = jv_gets(payload, "id", "");
  if (*id && is_duplicate_msg(tfmt("event:%s",id), NULL)) return;
  dispatch(NULL, type, payload);
}

static void update_limits(const Jv *info) {
  const Jv *limit = jv_get(info,"session_start_limit");
  g_remaining = (int)jv_geti(limit,"remaining",-1);
  int64_t reset = jv_geti(limit,"reset_after",5000);
  g_resetAt = mono_ms() + (reset > 0 ? reset : 5000);
}

static bool reserve_identify(Shard *sh, uint64_t generation) {
  if (!sh->url) return true; // standard single-shard /gateway
  while (active(sh->epoch) && sh->connection == generation) {
    uint64_t now = mono_ms();
    if (g_remaining == 0 && now >= g_resetAt && !g_refreshing) {
      size_t mark = tmp_mark();
      g_refreshing = true;
      QErr e = {0};
      Jv *info = qq_api("/gateway/bot","GET",NULL,config_load(),&e);
      if (!active(sh->epoch)) { jv_free(info); tmp_release(mark); return false; }
      g_refreshing = false;
      if (info) update_limits(info);
      else { g_resetAt = now + 5000; log_error("Shard limit refresh failed", e.message); }
      jv_free(info);
      tmp_release(mark);
      continue;
    }
    uint64_t *bucket = &g_buckets[sh->id % g_concurrency];
    if (g_remaining != 0 && now >= *bucket) {
      *bucket = now + 5000;
      if (g_remaining > 0) g_remaining--;
      return true;
    }
    rt_sleep(100);
  }
  return false;
}

// ---- heartbeat ----

typedef struct {
  Shard *sh;
  uint64_t gen;
  uint32_t intervalMs;
} Heartbeat;

static void heartbeat_task(void *p) {
  Heartbeat *hb = p;
  Shard *sh = hb->sh;
  for (;;) {
    if (rt_wait(&g_change, g_change.gen, hb->intervalMs)) break;
    if (!active(sh->epoch) || hb->gen != sh->connection || !sh->ws) break; // a replaced or closed connection
    if (sh->missed >= MISSED_ACKS_BEFORE_RECONNECT) {
      // QQ stopped answering heartbeats: the link is dead even if the socket looks open.
      log_error(tfmt("No heartbeat ACK for %d intervals, reconnecting", sh->missed), NULL);
      sh->abandon = "heartbeat timeout";
      ws_close(sh->ws, 4000);
      break;
    }
    sh->missed++;
    char num[40];
    if (isnan(sh->seq)) strcpy(num, "null");
    else jv_fmt_num(sh->seq, num);
    ws_send_text(sh->ws, tfmt("{\"op\":1,\"d\":%s}", num));
    tmp_reset();
  }
  release_shard(sh);
  free(hb);
}

// ---- one connection: Hello -> Identify/Resume -> events, until it closes ----

typedef struct { Shard *sh; uint64_t generation; } Handshake;

static void authenticate(Shard *sh, uint64_t generation) {
  if (!active(sh->epoch) || generation != sh->connection) return;
  QErr e = {0};
  char *token = qq_access_token(config_load(), false, &e);
  if (!active(sh->epoch) || generation != sh->connection) return;
  WsConn *ws = sh->ws;
  if (!token) {
    log_error("Auth handshake failed", e.message);
    gw_state("error", e.message, true);
    ws_close(ws, 1000);
    return;
  }
  bool resume = sh->session && !isnan(sh->seq);
  if (!resume && !reserve_identify(sh, generation)) return;
  Jv *msg = jv_obj(), *dd = jv_obj();
  if (resume) {
    char num[40];
    jv_fmt_num(sh->seq, num);
    log_info(tfmt("Sending Resume (session=%s, seq=%s)", sh->session, num), NULL);
    jv_setn(msg, "op", 6);
    jv_set(dd, "token", jv_str_own(xasprintf("QQBot %s", token)));
    jv_sets(dd, "session_id", sh->session);
    jv_setn(dd, "seq", sh->seq);
  } else {
    int intents = current_intents(config_load());
    sh->intents = intents;
    log_info(tfmt("Sending Identify (intents=%d)", intents), NULL);
    jv_setn(msg, "op", 2);
    jv_set(dd, "token", jv_str_own(xasprintf("QQBot %s", token)));
    jv_setn(dd, "intents", intents);
    Jv *shard = jv_arr();
    jv_push(shard, jv_num(sh->id));
    jv_push(shard, jv_num(sh->count));
    jv_set(dd, "shard", shard);
    Jv *props = jv_obj();
    jv_sets(props, "$os", "win32");
    jv_sets(props, "$browser", "antigravity-qq-bot");
    jv_sets(props, "$device", "antigravity-qq-bot");
    jv_set(dd, "properties", props);
  }
  jv_set(msg, "d", dd);
  ws_send_text(ws, tkeep(jv_stringify(msg, 0)));
  jv_free(msg);
}

static void handshake_task(void *arg) {
  Handshake *task = arg;
  authenticate(task->sh, task->generation);
  release_shard(task->sh);
  free(task);
}

static void handle_hello(Shard *sh, const Jv *d) {
  double interval = jv_getn(d, "heartbeat_interval", 0);
  Heartbeat *hb = xmalloc(sizeof *hb);
  hb->sh = sh;
  sh->refs++;
  hb->gen = sh->connection;
  hb->intervalMs = interval > 0 ? (uint32_t)interval : 30000;
  sh->missed = 0;
  rt_spawn("qq-heartbeat", heartbeat_task, hb);

  Handshake *task = xmalloc(sizeof *task);
  sh->refs++;
  task->sh = sh;
  task->generation = sh->connection;
  rt_spawn("qq-authenticate", handshake_task, task);
}

// Returns the close code. localCode: set when we closed it ourselves (op 7 / op 9 / auth failure).
static int run_connection(Shard *sh, WsConn *ws) {
  for (;;) {
    int code = 0;
    char *reason = NULL;
    char *text = ws_recv(ws, &code, &reason);
    if (!active(sh->epoch)) { free(text); free(reason); return 1000; }
    if (!text) {
      if (code == 1006 && !sh->abandon && active(sh->epoch)) {
        log_error("WebSocket error", "WebSocket error");
        gw_state("error", "WebSocket error", true);
      }
      log_info(tfmt("WebSocket closed (code=%d, reason=%s)", code, reason && *reason ? reason : "none"), NULL);
      free(reason);
      return code;
    }
    Jv *payload = jv_parse(tkeep(text));
    if (!payload) { tmp_reset(); continue; }
    Jv *s = jv_get(payload, "s");
    if (jv_is(s, JV_NUM)) sh->seq = s->n;
    int op = (int)jv_getn(payload, "op", -1);
    Jv *d = jv_get(payload, "d");
    if (op == 10) handle_hello(sh, d);
    else if (op == 1) {
      char seq[40] = "null";
      if (!isnan(sh->seq)) jv_fmt_num(sh->seq, seq);
      ws_send_text(ws, tfmt("{\"op\":1,\"d\":%s}",seq));
    } else if (op == 11) sh->missed = 0;
    else if (op == 7) {
      log_info("Received Op 7 Reconnect from QQ", NULL);
      ws_close(ws, 1000);
    } else if (op == 9) {
      log_error("Received Op 9 Invalid Session, clearing session state", NULL);
      free(sh->session);
      sh->session = NULL;
      sh->seq = NAN;
      qq_access_token(config_load(), true, NULL);
      ws_close(ws, 1000);
    } else if (op == 0) {
      const char *t = jv_gets(payload, "t", NULL);
      if (t) dispatch(sh, t, payload);
    }
    jv_free(payload);
    tmp_reset();
  }
}

static void connection_loop(void *arg) {
  Shard *sh = arg;
  while (active(sh->epoch)) {
    tmp_reset();
    QErr e = {0};
    char *url = sh->url ? sh->url : qq_gateway_url(config_load(), &e);
    if (!active(sh->epoch)) break;
    char *why = NULL;
    if (url) log_info(tfmt("Connecting to QQ Gateway: %s",url),NULL);
    WsConn *ws = url ? ws_connect(url,&why) : NULL;
    if (!active(sh->epoch)) { free(why); ws_free(ws); break; }
    if (ws) {
      sh->ws = ws;
      sh->connection++;
      sh->abandon = NULL;
      log_info("WebSocket transport opened",NULL);
      int code = run_connection(sh,ws);
      sh->online = false;
      sh->connection++;
      sh->ws = NULL;
      ws_free(ws);
      if (!active(sh->epoch)) break;
      if (code == 4004 || code == 4914 || code == 4915 || code == 4013 || code == 4014) {
        free(sh->session); sh->session = NULL; sh->seq = NAN;
        if (code == 4013 || code == 4014) g_refusedIntents |= sh->intents & (INTENT_INTERACTION | INTENT_GROUP_MEMBER);
      }
      gw_state("reconnecting",tfmt("Shard %u disconnected (%d)",sh->id,code),true);
    } else {
      const char *reason = why ? why : e.message;
      log_error("Gateway connect failed",reason);
      gw_state("error",reason,true);
    }
    free(why);
    unsigned shift = sh->retries < 4 ? sh->retries++ : 4;
    if (active(sh->epoch)) rt_wait(&g_change,g_change.gen,2500U << shift);
  }
  release_shard(sh);
}

static void start_connections(void *arg) {
  uint64_t epoch = (uintptr_t)arg;
  const Config *cfg = config_load();
  if (!active(epoch)) return;
  if (!*cfg->appId || !*cfg->appSecret) {
    gw_state("waiting_for_secret", "Waiting for QQ_APP_ID / QQ_APP_SECRET", true);
    return;
  }
  if (g_webhookMode) {
    // Report readiness after the callback listener is configured; no WSS session is opened.
    gw_state(g_webhookAuthenticated ? "online" : "listening",NULL,true);
    return;
  }
  gw_state("connecting",NULL,true);
  char *count = config_get("QQ_WS_SHARDS","1");
  int n = 1;
  const char *url = NULL;
  if (!str_eq(count,"1")) {
    Jv *info = NULL;
    while (active(epoch)) {
      size_t mark = tmp_mark();
      QErr e = {0};
      info = qq_api("/gateway/bot","GET",NULL,config_load(),&e);
      if (!active(epoch)) { jv_free(info); tmp_release(mark); return; }
      if (info && *jv_gets(info,"url","")) { tmp_release(mark); break; }
      gw_state("error",e.message ? e.message : "Missing gateway URL",true);
      jv_free(info); info = NULL;
      tmp_release(mark);
      rt_wait(&g_change,g_change.gen,5000);
    }
    if (!active(epoch)) return;
    int64_t requested = str_eq(count,"auto") ? jv_geti(info,"shards",0) : _strtoi64(count,NULL,10);
    if (requested < 1 || requested > 4096) {
      gw_state("error","Invalid shard count (1..4096)",true); jv_free(info); return;
    }
    n = (int)requested;
    url = tdup(jv_gets(info,"url",""));
    int64_t c = jv_geti(jv_get(info,"session_start_limit"),"max_concurrency",1);
    g_concurrency = c < 1 ? 1 : c > n ? n : (int)c;
    g_buckets = xcalloc(g_concurrency,sizeof *g_buckets);
    update_limits(info);
    jv_free(info);
  }
  for (int i = 0; i < n; i++) {
    Shard *sh = xcalloc(1,sizeof *sh);
    sh->refs = 2; // worker and active list
    sh->epoch = epoch; sh->id = i; sh->count = n; sh->seq = NAN;
    sh->url = url ? xstrdup(url) : NULL;
    sh->next = g_shards; g_shards = sh;
    rt_spawn("qq-connection",connection_loop,sh);
  }
}

static void end_connections(void) {
  g_epoch++;
  rt_signal(&g_change);
  Shard *list = g_shards;
  g_shards = NULL;
  free(g_buckets); g_buckets = NULL;
  g_refreshing = false;
  g_refusedIntents = 0;
  while (list) {
    Shard *next = list->next;
    if (list->ws) ws_close(list->ws,1000);
    release_shard(list);
    list = next;
  }
}

static char *connection_key(const Config *cfg) {
  return tfmt("%s:%s:%s:%s", cfg->appId, cfg->appSecret, cfg->apiBase, cfg->credentialVersion ? cfg->credentialVersion : "");
}

static void begin_connections(void) {
  free(g_activeConfigKey);
  g_activeConfigKey = xstrdup(connection_key(config_load()));
  rt_spawn("qq-connect",start_connections,(void *)(uintptr_t)g_epoch);
}

// A scheduled worker or an ingress with a reservation may outlive the queue contents.
static void free_idle_slots(Slot **list) {
  while (*list) {
    Slot *slot = *list;
    if (slot->pending || slot->preparing || slot->worker) list = &slot->next;
    else {
      *list = slot->next;
      free(slot->key);
      free(slot);
    }
  }
}

void gateway_credentials_changed(void) {
  if (!g_running || g_reconnecting || !g_activeConfigKey || str_eq(connection_key(config_load()), g_activeConfigKey)) return;
  g_reconnecting = true;
  gateway_clear_blocked_c2c();
  gateway_clear_pending_owner();
  jv_free(g_rejectedOwners);
  g_rejectedOwners = NULL;
  uint64_t next = g_epoch + 1;
  g_webhookAuthenticated = false;
  end_connections();
  if (active(next)) begin_connections();
  g_reconnecting = false;
}

static void config_watch(void *unused) {
  free_idle_slots(&g_geminiQ);
  free_idle_slots(&g_claudeQ);
  free_idle_slots(&g_deepseekQ);
  gateway_credentials_changed();
}

static void schedule_tick(void *unused) {
  (void)unused;
  if (!g_running) return;
  int n = 0;
  uint64_t epoch = g_epoch;
  while (active(epoch)) {
    int result = run_due_schedules();
    if (!result) break;
    if (result > 0) n++;
    tmp_reset();
  }
  if (n) log_info(tfmt("Sent %d scheduled message(s)", n), NULL);
}

// ---- one gateway per data dir (gateway.lock, held while running) ----

// The writer keeps the handle for the whole run. Windows arbitrates simultaneous
// starts and removes the record on process exit, including after a crash.
static HANDLE g_lockFile, g_stopEvent;
static bool g_headless, g_stopping;
static RtSignal g_stopped;

static void stop_requested(void *arg) {
  HANDLE event = arg;
  rt_yield_begin();
  WaitForSingleObject(event, INFINITE);
  rt_yield_end();
  if (event == g_stopEvent) gateway_bot_stop();
  CloseHandle(event); // this task owns the event until it observes the signal
}

static void handle_http(HttpIn *req, void *ctx);

static bool g_booted, g_httpUp;

// The HTTP endpoint (/mcp, /api, /health). Retried when the bot starts, in case another gateway had the
// port when this one booted.
static void start_http(void) {
  const Config *cfg = config_load();
  if (g_httpUp || !cfg->mcpPort) return;
  char *err = NULL;
  if (http_serve("127.0.0.1", cfg->mcpPort, handle_http, NULL, &err)) {
    g_httpUp = true;
    mcp_hub_started(cfg->mcpPort);
    log_info(tfmt("MCP endpoint for clients: %s", mcp_url()), NULL);
  } else {
    log_error(tfmt("MCP endpoint could not start on 127.0.0.1:%d", cfg->mcpPort), err);
    free(err);
  }
}

bool gateway_webhook_enabled(void) { return g_running && g_webhookMode; }

bool gateway_bot_running(void) { return g_running; }

// Turns the bot on: takes gateway.lock (one gateway per data dir) and lets the connection loop run.
bool gateway_bot_start(char **whyNot) {
  if (g_stopping) {
    if (whyNot) *whyNot = "机器人正在停止";
    return false;
  }
  if (g_running) return true;
  const char *transport = config_get("QQ_EVENT_TRANSPORT","websocket");
  if (!str_eq(transport,"websocket") && !str_eq(transport,"webhook")) {
    if (whyNot) *whyNot = "QQ_EVENT_TRANSPORT must be websocket or webhook";
    return false;
  }
  int callbackPort = 0;
  if (str_eq(transport,"webhook")) {
    const char *raw = config_get("QQ_WEBHOOK_PORT","18791");
    int64_t port = _strtoi64(raw,NULL,10);
    if (!*raw || strspn(raw,"0123456789") != strlen(raw) || port < 1 || port > 65535 || port == config_load()->mcpPort || (g_hookPort && g_hookPort != port)) {
      if (whyNot) *whyNot = "Invalid webhook port or port conflict; restart the process after a port change";
      return false;
    }
    callbackPort = (int)port;
  } else {
    const char *n = config_get("QQ_WS_SHARDS","1");
    if (!str_eq(n,"auto") && (!*n || strspn(n,"0123456789") != strlen(n) || _strtoi64(n,NULL,10)<1 || _strtoi64(n,NULL,10)>4096)) {
      if (whyNot) *whyNot = "QQ_WS_SHARDS must be auto or 1..4096";
      return false;
    }
  }
  if (!instance_acquire("gateway.lock", g_headless, &g_lockFile, &g_stopEvent, whyNot)) return false;
  if (callbackPort && !g_hookPort) {
    char *err = NULL;
    if (!http_serve("127.0.0.1", callbackPort, webhook_http, NULL, &err)) {
      if (whyNot) *whyNot = tkeep(err);
      else free(err);
      CloseHandle(g_stopEvent);
      CloseHandle(g_lockFile);
      g_stopEvent = NULL;
      g_lockFile = NULL;
      return false;
    }
    g_hookPort = callbackPort;
  }
  rt_spawn("stop-request", stop_requested, g_stopEvent);
  g_webhookMode = str_eq(transport,"webhook");
  g_webhookAuthenticated = false;
  g_running = true;
  if (g_booted) { start_http(); begin_connections(); }
  return true;
}

// Turns it off without ending the program: leaves QQ, stops the resident CLIs, frees gateway.lock.
void gateway_bot_stop(void) {
  if (!g_running) return;
  g_running = false;
  g_stopping = true;
  gateway_clear_blocked_c2c();
  gateway_clear_pending_owner();
  jv_free(g_rejectedOwners);
  g_rejectedOwners = NULL;
  for (Slot *s = g_claudeQ; s; s = s->next) queue_cancel(s);
  for (Slot *s = g_deepseekQ; s; s = s->next) queue_cancel(s);
  for (Slot *s = g_geminiQ; s; s = s->next) queue_cancel(s);
  end_connections();
  cli_stop_all();
  log_info("Bot stopped", NULL);
  gw_state("stopped", NULL, true);
  SetEvent(g_stopEvent);
  g_stopEvent = NULL;
  CloseHandle(g_lockFile);
  g_lockFile = NULL;
  g_stopping = false;
  rt_signal(&g_stopped);
}

// Everything but the QQ connection itself: the HTTP endpoint, timers, CLI policy, the connection task
// (which waits until the bot is started).
void gateway_boot(void) {
  wchar_t host[256];
  DWORD hn = 256;
  GetComputerNameW(host, &hn);
  Jv *summary = jv_obj();
  jv_set(summary, "hostname", jv_str_own(w_to_u8(host)));
  jv_sets(summary, "runtime", "c");
  jv_sets(summary, "platform", "win32");
  log_info("Starting QQ Bot Gateway (standalone) " GATEWAY_VERSION, summary);
  jv_free(summary);

  const Config *cfg = config_load();
  cli_detect_boot();
  start_http();
  g_booted = true;
  turns_init(cfg);
  rt_every("config-watch", 3000, config_watch, NULL);
  int ms = atoi(config_get("QQ_SCHEDULE_INTERVAL_MS", ""));
  rt_every("schedules", ms > 0 ? (uint32_t)ms : 20000, schedule_tick, NULL); // the override is for tests
  if (g_running) begin_connections();
}

// ---- the management and MCP endpoint (phases 5 and 6 fill it in) ----

static void handle_http(HttpIn *req, void *ctx) {
  (void)ctx;
  if (strcmp(req->path, "/health") == 0) {
    Jv *o = jv_obj();
    jv_setb(o, "ok", true);
    jv_setn(o, "pid", GetCurrentProcessId());
    mcp_send_json(req, 200, o, NULL);
    return;
  }
  if (console_http(req) || mcp_http(req)) return;
  Jv *e = jv_obj();
  jv_sets(e, "error", "not found");
  mcp_send_json(req, 404, e, NULL);
}

static BOOL WINAPI console_interrupt(DWORD type) {
  if (type != CTRL_C_EVENT && type != CTRL_BREAK_EVENT && type != CTRL_CLOSE_EVENT) return FALSE;
  rt_lock();
  gateway_bot_stop();
  rt_unlock();
  return TRUE;
}

int gateway_main(void) {
  g_headless = true;
  rt_lock();
  console_init();
  char *why = NULL;
  if (!gateway_bot_start(&why)) {
    fprintf(stderr, "[qq-gateway] Another gateway is already running: %s\n", why);
    fflush(stderr);
    return 3; // EXIT_ALREADY_RUNNING: the launcher does not restart it
  }
  gateway_boot();
  SetConsoleCtrlHandler(console_interrupt, TRUE);
  while (g_running || g_stopping) rt_wait(&g_stopped, g_stopped.gen, INFINITE);
  rt_unlock();
  return 0;
}
