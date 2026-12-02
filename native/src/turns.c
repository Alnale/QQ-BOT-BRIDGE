// One QQ message answered by a resident CLI (port of runGeminiTurn in gateway.mjs, claude-dispatch.mjs
// and claude-nudge.mjs). The processes themselves are managed by sessions.c.
#include "backend.h"
#include "claude.h"
#include "fsx.h"
#include "personas.h"
#include "rt.h"
#include "sessions.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

#define GEMINI_CARRYOVER_TURNS 12
#define CLAUDE_CARRYOVER_TURNS 12
#define HOUR_MS (60.0 * 60 * 1000)

static void log_obj(const char *level, const char *msg, Jv *extra /*consumed*/) {
  char *e = extra ? tkeep(jv_stringify(extra, 0)) : NULL;
  log_line(level, msg, e);
  jv_free(extra);
}

static double js_len(const char *s) { return (double)js_length(s ? s : ""); }

// ---- the backend seam used by the gateway ----

bool cli_is_busy(const char *chatKey, const char *backend) { return cli_busy(chatKey, backend); }
bool cli_stop_busy(const char *chatKey, const char *backend) { return cli_stop_busy_count(chatKey, backend) > 0; }

char *cli_resident_label(const char *chatKey, const char *backend) {
  Jv *list = cli_list();
  char *out = NULL;
  for (size_t i = 0; i < list->len && !out; i++) {
    Jv *s = list->items[i];
    if (str_eq(jv_gets(s, "chatKey", NULL), chatKey) && str_eq(jv_gets(s, "backend", NULL), backend) && !str_eq(jv_gets(s, "state", NULL), "exited")) {
      char pid[40];
      jv_fmt_num(jv_getn(s, "pid", 0), pid);
      out = tfmt("pid %s，%s，已处理 %d 轮", pid, str_eq(jv_gets(s, "state", NULL), "busy") ? "运行中" : "空闲", (int)jv_getn(s, "turns", 0));
    }
  }
  jv_free(list);
  return out ? out : tdup("未启动（下条消息时启动）");
}

// ---- Gemini ----

// Time limit for one Gemini turn (AGY_TIMEOUT_SEC); QQ_GEMINI_TIMEOUT_MS overrides it (tests).
static double gemini_timeout_sec(const Config *cfg) {
  double ms = atof(config_get("QQ_GEMINI_TIMEOUT_MS", ""));
  return ms > 0 ? ms / 1000 : cfg->agyTimeoutSec;
}

static void gemini_notice(const Turn *t, const char *content) {
  SendOpts o = {.chatKey = t->chatKey, .msgId = t->msgId, .noRecordHistory = true, .notAnswer = true, .noDeferOnLimit = true, .content = content, .cfg = t->cfg};
  QErr e = {0};
  Jv *r = qq_send(&o, &e);
  if (!r) log_line("ERROR", tfmt("Gemini notice failed for %s", t->chatKey), e.message);
  jv_free(r);
}

typedef struct {
  const Turn *t;
  const char *modelKey;
} GeminiCtx;

// The conversation is kept as soon as agy names it, even if the turn is stopped or times out.
static void save_conversation(void *p, const char *convId) {
  GeminiCtx *g = p;
  const Turn *t = g->t;
  Jv *s = state_begin();
  if (!s) return;
  Jv *chats = jv_child(s, "chats");
  Jv *chat = jv_get(chats, t->chatKey);
  if (!chat) {
    chat = jv_child(chats, t->chatKey);
    jv_sets(chat, "type", t->type);
    jv_sets(chat, "targetId", t->targetId);
  }
  if (jv_geti(chat, "contextEpoch", 0) != t->contextEpoch) {
    state_abort(s);
    return;
  }
  Jv *byModel = jv_child(chat, "conversationsByModel");
  jv_sets(chat, "conversationId", convId);
  jv_sets(chat, "conversationModel", t->model);
  Jv *e = jv_obj();
  jv_sets(e, "convId", convId);
  jv_setn(e, "lastSyncedSeq", t->currentUserSeq);
  jv_set(byModel, g->modelKey, e);
  jv_setn(chat, "updatedAt", (double)now_ms());
  state_commit(s);
}

static CliResult gemini_attempt(const Turn *t, GeminiCtx *g, const char *convId, const Jv *priorHistory, double warmSynced) {
  // A warm conversation only misses the turns other models handled since it was last used;
  // a new one inherits the last few turns so the conversation never breaks.
  Jv *carry = jv_arr();
  if (convId) {
    for (size_t i = 0; i < priorHistory->len; i++)
      if (jv_getn(priorHistory->items[i], "seq", 0) > warmSynced) jv_push(carry, jv_clone(priorHistory->items[i]));
  } else {
    size_t from = priorHistory->len > GEMINI_CARRYOVER_TURNS ? priorHistory->len - GEMINI_CARRYOVER_TURNS : 0;
    for (size_t i = from; i < priorHistory->len; i++) jv_push(carry, jv_clone(priorHistory->items[i]));
  }
  Jv *s = state_begin();
  Jv *ib = jv_get(jv_get(s, "inbox"), t->msgId);
  if (ib) {
    if (carry->len) jv_set(ib, "carryoverHistory", jv_clone(carry));
    else jv_del(ib, "carryoverHistory");
  }
  state_commit(s);
  PromptParts pp = {.type = t->type, .senderLabel = t->senderLabel, .senderRole = t->senderRole, .text = t->text, .owner = is_owner(t->senderId), .localMedia = t->localMedia,
                    .quotedMessage = t->quotedMessage, .history = carry, .groupContext = t->groupContext};
  Jv *card = persona_active(PERSONA_GEMINI);
  const char *text = jv_gets(card, "text", "");
  const char *persona = *text ? tfmt("[Gemini 人设]\n%s\n[人设结束]\n\n", text) : "";
  char *prompt = tfmt("[QQ_BRIDGE_MESSAGE] chat_key=%s msg_id=%s\n%s%s", t->chatKey, t->msgId, persona, build_claude_prompt(&pp));
  jv_free(card);
  log_line("INFO",
           convId ? tfmt("Routing %s -> Gemini conversation %s (%s, carryover=%zu)", t->chatKey, convId, g->modelKey, carry->len)
                  : tfmt("Starting a new Gemini conversation for %s (%s, carryover=%zu)", t->chatKey, g->modelKey, carry->len),
           NULL);
  jv_free(carry);
  CliRunOpts o = {.backend = "agy", .chatKey = t->chatKey, .model = t->model, .convId = convId, .fresh = !convId, .cfg = t->cfg, .prompt = prompt,
                  .msgId = t->msgId, .timeoutSec = gemini_timeout_sec(t->cfg), .label = chat_label(t->chatKey), .onInit = save_conversation, .ctx = g};
  return cli_run(&o);
}

void gemini_run_turn(const Turn *t) {
  Jv *st = state_read();
  Jv *chat = jv_get(jv_get(st, "chats"), t->chatKey);
  if (jv_geti(chat, "contextEpoch", 0) != t->contextEpoch) { jv_free(st); return; }
  // One agy conversation per family (like Claude's sessions), so /effort carries on the same one.
  const char *modelKey = model_session_key(t->model);
  // A legacy single conversationId counts as the warm conversation of its model.
  Jv *byModel = jv_is(jv_get(chat, "conversationsByModel"), JV_OBJ) ? jv_clone(jv_get(chat, "conversationsByModel")) : jv_obj();
  const char *legacy = jv_gets(chat, "conversationId", NULL), *legacyModel = jv_gets(chat, "conversationModel", NULL);
  if (legacy && *legacy && legacyModel && *legacyModel && !jv_truthy(jv_get(byModel, model_session_key(legacyModel)))) {
    Jv *e = jv_obj();
    jv_sets(e, "convId", legacy);
    jv_setn(e, "lastSyncedSeq", fmax(0, t->currentUserSeq - 1));
    jv_set(byModel, model_session_key(legacyModel), e);
  }
  Jv *warm = jv_get(byModel, modelKey);
  // Saved before conversations were per family: keyed by the full "<family>-<tier>" id.
  if (!warm && t->model) warm = jv_get(byModel, t->model);
  const char *warmConv = jv_gets(warm, "convId", NULL);
  double warmSynced = jv_getn(warm, "lastSyncedSeq", 0);
  Jv *prior = jv_arr();
  Jv *history = jv_get(chat, "history");
  for (size_t i = 0; jv_is(history, JV_ARR) && i < history->len; i++)
    if (jv_getn(history->items[i], "seq", 0) < t->currentUserSeq) jv_push(prior, jv_clone(history->items[i]));
  jv_free(st);

  if (t->msgId && *t->msgId) {
    Jv *active = jv_obj();
    jv_setb(active, "geminiActive", true);
    ledger_tag(t->msgId, active);
  }
  GeminiCtx g = {t, modelKey};
  CliResult r = {0};
  bool have = false;
  if (warmConv && *warmConv) {
    char *conv = tdup(warmConv);
    r = gemini_attempt(t, &g, conv, prior, warmSynced);
    have = r.ok || !str_eq(r.kind, "no_session");
    // e.g. a conversation the Antigravity app created, which the CLI does not have
    if (!have) log_line("INFO", tfmt("Gemini conversation %s not found in agy, starting a new one", conv), NULL);
  }
  if (!have && !is_cancelled_msg(t->msgId)) r = gemini_attempt(t, &g, NULL, prior, 0);
  if (t->msgId && *t->msgId) {
    Jv *done = jv_obj();
    jv_setb(done, "geminiActive", false);
    ledger_tag(t->msgId, done);
  }
  jv_free(prior);
  jv_free(byModel);

  if (!r.ok) {
    // (Stopping the whole bot also ends the turn: nothing more is said in QQ.)
    if (str_eq(r.kind, "stopped") || is_cancelled_msg(t->msgId) || !gateway_bot_running()) {
      log_line("INFO", tfmt("Gemini turn %s for %s stopped by user", t->msgId, t->chatKey), NULL);
      return;
    }
    log_line("ERROR", tfmt("Gemini (agy) failed for %s", t->chatKey), r.error);
    gemini_notice(t, str_eq(r.kind, "timeout") ? tfmt("这条想了太久（超过 %d 秒），只好先停下了喵…可以换个说法再问一次。", (int)llround(gemini_timeout_sec(t->cfg)))
                                               : tfmt("呜，调用 Gemini 时出错了：%s", tslice(r.error ? r.error : "", 180)));
    return;
  }

  Jv *ex = jv_obj();
  jv_set(ex, "convId", r.convId ? jv_str(r.convId) : jv_null());
  jv_setn(ex, "durationMs", r.durationMs);
  jv_setn(ex, "chars", js_len(r.text));
  log_obj("INFO", tfmt("Gemini finished for %s", t->chatKey), ex);
  // Her final text is the answer, unless she already answered in text with her own qq_bot_reply tool.
  if (ledger_flag(t->msgId, "cancelled") || ledger_flag(t->msgId, "textReplied")) return;
  if (!*r.text) {
    if (ledger_flag(t->msgId, "replied")) return; // she sent only media (e.g. a sticker)
    log_line("ERROR", tfmt("Gemini ended %s in %s without replying", t->msgId, t->chatKey), NULL);
    gemini_notice(t, "这条我没想好要怎么回喵…换个说法再问一次？");
    return;
  }
  SendOpts o = {.chatKey = t->chatKey, .msgId = t->msgId, .content = r.text, .cfg = t->cfg};
  QErr e = {0};
  Jv *sent = qq_send(&o, &e);
  if (!sent) log_line("ERROR", tfmt("Failed to deliver Gemini reply for %s", t->chatKey), e.message);
  else if (jv_getb(sent, "deferred"))
    log_line("INFO", tfmt("Gemini reply for %s deferred (%d chunk(s)) until next message", t->chatKey, (int)jv_getn(sent, "deferredChunks", 0)), NULL);
  jv_free(sent);
}

// ---- Claude ----

// How a Claude answer reaches the chat: normal turns reply in the chat, nudges decide for themselves.
typedef bool (*ClaudeReply)(const Turn *t, const char *content, bool isErrorNotice);

static bool reply_in_chat(const Turn *t, const char *content, bool isErrorNotice);

static void stream_push(void *p, const char *text) { c2c_streamer_push(p, text); }

static CliResult claude_attempt(const Turn *t, const char *convId, bool resume, const Jv *history, Streamer *streamer) {
  log_line("INFO", tfmt("Routing %s -> Claude %s (%s, resume=%s, carryover=%zu, stream=%s)", t->chatKey, convId, t->model, resume ? "true" : "false",
                        jv_len(history), streamer ? "true" : "false"),
           NULL);
  PromptParts pp = {.type = t->type, .senderLabel = t->senderLabel, .senderRole = t->senderRole, .text = t->text, .owner = is_owner(t->senderId), .localMedia = t->localMedia,
                    .quotedMessage = t->quotedMessage, .history = history, .groupContext = t->groupContext};
  // The first line names the chat and message, for QQ tools Claude Code may have registered itself.
  char *prompt = tfmt("[QQ] chat_key=%s msg_id=%s\n%s", t->chatKey, t->msgId ? t->msgId : "", build_claude_prompt(&pp));
  CliRunOpts o = {.backend = "claude", .chatKey = t->chatKey, .model = t->model, .convId = convId, .resume = resume, .cfg = t->cfg, .prompt = prompt,
                  .msgId = t->msgId, .timeoutSec = t->cfg->claudeTimeoutSec, .label = chat_label(t->chatKey)};
  if (streamer) o.onText = stream_push, o.ctx = streamer;
  return cli_run(&o);
}

static void claude_dispatch_with(const Turn *t, ClaudeReply reply) {
  // In allowed groups the group's active model (chosen by the owner) answers all group members.
  // In private chats, Claude remains limited to the owner allowlist.
  if (!str_eq(t->type, "group") && (!t->senderId || !*t->senderId || (!strlist_has(&t->cfg->claudeAllowedUsers, t->senderId) && !gateway_is_provisional_owner(t->senderId, t->msgId)))) {
    log_line("ERROR", tfmt("Claude backend refused for %s: not the owner", t->senderId ? t->senderId : "undefined"), NULL);
    reply(t, "Claude 仅对机器人管理员开放，发 /model default 可以换回 Gemini。", true);
    return;
  }
  Jv *chat = claude_store_get(t->chatKey);
  double epoch = jv_getn(chat, "epoch", 0);
  // One Claude session per model family, so switching the reasoning tier keeps the conversation.
  ClaudeModelInfo info;
  const char *sessionKey = claude_model_info(t->model, &info) ? info.sessionKey : t->model;
  Jv *sessions = jv_get(chat, "sessions");
  Jv *session = jv_get(sessions, sessionKey);
  if (!session) session = jv_get(sessions, t->model);
  Jv *history = jv_get(chat, "history");
  // Private chat: show the answer while Claude writes it (one stream message), when enabled.
  // (Nudges have no message to stream under.)
  Streamer *streamer = str_eq(t->type, "c2c") && t->cfg->streamC2c && reply == reply_in_chat ? c2c_streamer_new(t->chatKey, t->msgId, "Claude") : NULL;

  const char *sc = jv_gets(session, "convId", NULL);
  char *convId = sc && *sc ? tdup(sc) : tkeep(uuid_v4());
  CliResult r = {0};
  bool have = false;
  if (session) {
    Jv *since = jv_arr();
    double synced = jv_getn(session, "syncedSeq", 0);
    for (size_t i = 0; i < jv_len(history); i++)
      if (jv_getn(history->items[i], "seq", 0) > synced) jv_push(since, jv_clone(history->items[i]));
    // Only the turns that other Claude models handled since this session was last used.
    r = claude_attempt(t, convId, true, since, streamer);
    jv_free(since);
    have = r.ok || !str_eq(r.kind, "no_session");
    if (!have) {
      log_line("INFO", tfmt("Claude session %s is gone, starting a new one", convId), NULL);
      convId = tkeep(uuid_v4());
    }
  }
  if (!have) {
    Jv *last = jv_arr();
    size_t n = jv_len(history), from = n > CLAUDE_CARRYOVER_TURNS ? n - CLAUDE_CARRYOVER_TURNS : 0;
    for (size_t i = from; i < n; i++) jv_push(last, jv_clone(history->items[i]));
    r = claude_attempt(t, convId, false, last, streamer);
    jv_free(last);
  }
  jv_free(chat);

  if (!r.ok) {
    StreamResult shown = {0};
    if (streamer) shown = c2c_streamer_finish(streamer);
    if (str_eq(r.kind, "stopped") || !gateway_bot_running()) {
      log_line("INFO", tfmt("Claude turn for %s stopped by user", t->chatKey), NULL);
      return;
    }
    if (shown.started) log_line("INFO", tfmt("Partial streamed answer left in %s after failure", t->chatKey), NULL);
    log_line("ERROR", tfmt("Claude failed for %s", t->chatKey), r.error);
    reply(t, tfmt("Claude 调用出错：%s", tslice(r.error ? r.error : "", 180)), true);
    return;
  }

  Jv *ex = jv_obj();
  jv_sets(ex, "convId", convId);
  jv_setn(ex, "durationMs", r.durationMs);
  jv_setn(ex, "chars", js_len(r.text));
  log_obj("INFO", tfmt("Claude finished for %s", t->chatKey), ex);
  const char *answer = *r.text ? r.text : "(没有文字内容)";
  Jv *turns = jv_arr(), *u = jv_obj(), *a = jv_obj();
  jv_sets(u, "role", "user");
  jv_sets(u, "sender", t->senderLabel);
  jv_sets(u, "text", t->text && *t->text ? t->text : "[附件]");
  Jv *media = jv_arr();
  for (size_t i = 0; i < jv_len(t->localMedia); i++) jv_pushs(media, jv_gets(t->localMedia->items[i], "localPath", ""));
  jv_set(u, "media", media);
  jv_sets(a, "role", "assistant");
  jv_sets(a, "sender", "Claude");
  jv_sets(a, "text", answer);
  jv_push(turns, u);
  jv_push(turns, a);
  if (!claude_store_commit(t->chatKey, epoch, sessionKey, convId, turns, t->msgId && !ledger_flag(t->msgId, "textReplied"))) {
    if (streamer) c2c_streamer_finish(streamer);
    return;
  }

  const char *rest = answer;
  if (streamer) {
    StreamResult shown = c2c_streamer_finish(streamer);
    rest = remaining_after_stream(answer, &shown);
    Jv *sx = jv_obj();
    jv_setb(sx, "started", shown.started);
    jv_setb(sx, "ok", shown.ok);
    jv_setb(sx, "closed", shown.closed);
    jv_setn(sx, "shownChars", js_len(shown.shownText));
    jv_setn(sx, "restChars", js_len(rest));
    jv_set(sx, "error", shown.error ? jv_str(shown.error) : jv_null());
    jv_setnull(sx, "remainMsgLen");
    log_obj("INFO", tfmt("Claude stream for %s", t->chatKey), sx);
    if (shown.started && !shown.closed) log_line("ERROR", tfmt("Claude stream in %s could not be closed; QQ may keep showing \"回复中\"", t->chatKey), NULL);
    if (!*rest) return;
  }
  reply(t, rest, false);
}

// A normal turn: the answer goes to the chat, unless Claude already sent one with a registered QQ tool.
static bool reply_in_chat(const Turn *t, const char *content, bool isErrorNotice) {
  if (t->msgId && ledger_flag(t->msgId, "textReplied")) return true;
  SendOpts o = {.chatKey = t->chatKey, .msgId = t->msgId, .noRecordHistory = true, .senderName = "Claude", .content = content, .cfg = t->cfg};
  QErr e = {0};
  Jv *sent = qq_send(&o, &e);
  if (!sent) {
    if (isErrorNotice) log_line("ERROR", "Failed to send error notice back to QQ", e.message);
    else log_line("ERROR", tfmt("Failed to deliver Claude reply for %s", t->chatKey), e.message);
    return false;
  }
  if (!isErrorNotice && jv_getb(sent, "deferred"))
    log_line("INFO", tfmt("Claude reply for %s deferred (%d chunk(s)) until next message", t->chatKey, (int)jv_getn(sent, "deferredChunks", 0)), NULL);
  jv_free(sent);
  return true;
}

void claude_dispatch(const Turn *t) { claude_dispatch_with(t, reply_in_chat); }

// ---- DeepSeek (DeepSeek Harness via ACP) ----

static bool deepseek_reply_in_chat(const Turn *t, const char *content, bool isErrorNotice) {
  if (t->msgId && ledger_flag(t->msgId, "textReplied")) return true;
  SendOpts o = {.chatKey = t->chatKey, .msgId = t->msgId, .noRecordHistory = true, .senderName = "DeepSeek", .content = content, .cfg = t->cfg};
  QErr e = {0};
  Jv *sent = qq_send(&o, &e);
  if (!sent) {
    if (isErrorNotice) log_line("ERROR", "Failed to send DeepSeek error notice back to QQ", e.message);
    else log_line("ERROR", tfmt("Failed to deliver DeepSeek reply for %s", t->chatKey), e.message);
    return false;
  }
  if (!isErrorNotice && jv_getb(sent, "deferred"))
    log_line("INFO", tfmt("DeepSeek reply for %s deferred (%d chunk(s)) until next message", t->chatKey, (int)jv_getn(sent, "deferredChunks", 0)), NULL);
  jv_free(sent);
  return true;
}

static CliResult deepseek_attempt(const Turn *t, const char *convId, bool resume, const Jv *history, Streamer *streamer) {
  log_line("INFO", tfmt("Routing %s -> DeepSeek %s (%s, resume=%s, carryover=%zu, stream=%s)", t->chatKey, convId ? convId : "new", t->model,
                        resume ? "true" : "false", jv_len(history), streamer ? "true" : "false"),
           NULL);
  PromptParts pp = {.type = t->type, .senderLabel = t->senderLabel, .senderRole = t->senderRole, .text = t->text, .owner = is_owner(t->senderId), .localMedia = t->localMedia,
                    .quotedMessage = t->quotedMessage, .history = history, .groupContext = t->groupContext};
  Jv *card = persona_active(PERSONA_DEEPSEEK);
  const char *ptext = jv_gets(card, "text", "");
  const char *persona = *ptext ? tfmt("[DeepSeek 人设]\n%s\n[人设结束]\n\n", ptext) : "";
  char *prompt = tfmt("[QQ] chat_key=%s msg_id=%s\n%s%s", t->chatKey, t->msgId ? t->msgId : "", persona, build_claude_prompt(&pp));
  jv_free(card);
  CliRunOpts o = {.backend = "deepseek", .chatKey = t->chatKey, .model = t->model, .convId = convId, .resume = resume, .fresh = !resume,
                  .cfg = t->cfg, .prompt = prompt, .msgId = t->msgId, .timeoutSec = t->cfg->dshTimeoutSec, .label = chat_label(t->chatKey)};
  if (streamer) o.onText = stream_push, o.ctx = streamer;
  return cli_run(&o);
}

void deepseek_dispatch(const Turn *t) {
  Jv *chat = deepseek_store_get(t->chatKey);
  double epoch = jv_getn(chat, "epoch", 0);
  ClaudeModelInfo info;
  const char *sessionKey = deepseek_model_info(t->model, &info) ? info.sessionKey : t->model;
  Jv *sessions = jv_get(chat, "sessions");
  Jv *session = jv_get(sessions, sessionKey);
  if (!session) session = jv_get(sessions, t->model);
  Jv *history = jv_get(chat, "history");
  Streamer *streamer = str_eq(t->type, "c2c") && t->cfg->streamC2c ? c2c_streamer_new(t->chatKey, t->msgId, "DeepSeek") : NULL;

  if (t->msgId && *t->msgId) {
    Jv *active = jv_obj();
    jv_setb(active, "deepseekActive", true);
    ledger_tag(t->msgId, active);
  }
  const char *sc = jv_gets(session, "convId", NULL);
  char *convId = sc && *sc ? tdup(sc) : NULL;
  CliResult r = {0};
  bool have = false;
  if (convId && *convId) {
    Jv *since = jv_arr();
    double synced = jv_getn(session, "syncedSeq", 0);
    for (size_t i = 0; i < jv_len(history); i++)
      if (jv_getn(history->items[i], "seq", 0) > synced) jv_push(since, jv_clone(history->items[i]));
    r = deepseek_attempt(t, convId, true, since, streamer);
    jv_free(since);
    have = r.ok || !str_eq(r.kind, "no_session");
    if (!have) {
      log_line("INFO", tfmt("DeepSeek session %s is gone, starting a new one", convId), NULL);
      convId = NULL;
    }
  }
  if (!have) {
    Jv *last = jv_arr();
    size_t n = jv_len(history), from = n > CLAUDE_CARRYOVER_TURNS ? n - CLAUDE_CARRYOVER_TURNS : 0;
    for (size_t i = from; i < n; i++) jv_push(last, jv_clone(history->items[i]));
    r = deepseek_attempt(t, NULL, false, last, streamer);
    jv_free(last);
  }
  if (t->msgId && *t->msgId) {
    Jv *done = jv_obj();
    jv_setb(done, "deepseekActive", false);
    ledger_tag(t->msgId, done);
  }
  jv_free(chat);

  if (!r.ok) {
    StreamResult shown = {0};
    if (streamer) shown = c2c_streamer_finish(streamer);
    if (str_eq(r.kind, "stopped") || !gateway_bot_running()) {
      log_line("INFO", tfmt("DeepSeek turn for %s stopped by user", t->chatKey), NULL);
      return;
    }
    if (shown.started) log_line("INFO", tfmt("Partial streamed answer left in %s after failure", t->chatKey), NULL);
    log_line("ERROR", tfmt("DeepSeek failed for %s", t->chatKey), r.error);
    deepseek_reply_in_chat(t, tfmt("DeepSeek 调用出错：%s", tslice(r.error ? r.error : "", 180)), true);
    return;
  }

  const char *finalConv = r.convId && *r.convId ? r.convId : (convId ? convId : "");
  Jv *ex = jv_obj();
  jv_sets(ex, "convId", finalConv);
  jv_setn(ex, "durationMs", r.durationMs);
  jv_setn(ex, "chars", js_len(r.text));
  log_obj("INFO", tfmt("DeepSeek finished for %s", t->chatKey), ex);
  const char *answer = *r.text ? r.text : "(没有文字内容)";
  Jv *turns = jv_arr(), *u = jv_obj(), *a = jv_obj();
  jv_sets(u, "role", "user");
  jv_sets(u, "sender", t->senderLabel);
  jv_sets(u, "text", t->text && *t->text ? t->text : "[附件]");
  Jv *media = jv_arr();
  for (size_t i = 0; i < jv_len(t->localMedia); i++) jv_pushs(media, jv_gets(t->localMedia->items[i], "localPath", ""));
  jv_set(u, "media", media);
  jv_sets(a, "role", "assistant");
  jv_sets(a, "sender", "DeepSeek");
  jv_sets(a, "text", answer);
  jv_push(turns, u);
  jv_push(turns, a);
  if (!deepseek_store_commit(t->chatKey, epoch, sessionKey, finalConv, turns, t->msgId && !ledger_flag(t->msgId, "textReplied"))) {
    if (streamer) c2c_streamer_finish(streamer);
    return;
  }

  const char *rest = answer;
  if (streamer) {
    StreamResult shown = c2c_streamer_finish(streamer);
    rest = remaining_after_stream(answer, &shown);
    if (shown.started && !shown.closed) log_line("ERROR", tfmt("DeepSeek stream in %s could not be closed", t->chatKey), NULL);
    if (!*rest) return;
  }
  if (!*r.text && t->msgId && ledger_flag(t->msgId, "replied")) return;
  deepseek_reply_in_chat(t, rest, false);
}

// ---- Claude nudges: she reaches out when the owner has been quiet for a while ----

#define NUDGE_SKIP "[SKIP]"
#define NUDGE_FROM_MIN (9 * 60)
#define NUDGE_UNTIL_MIN (23 * 60 + 30)

static double env_ms(const char *key, double fallback) {
  double v = atof(config_get(key, ""));
  return v > 0 ? v : fallback;
}

// Beijing time of a UTC ms timestamp.
static void beijing(int64_t now, SYSTEMTIME *out) {
  int64_t t = now + 8 * 3600000LL;
  ULARGE_INTEGER u;
  u.QuadPart = (uint64_t)t * 10000ULL + 116444736000000000ULL;
  FILETIME ft = {u.LowPart, u.HighPart};
  FileTimeToSystemTime(&ft, out);
}

static char *nudge_prompt(double idleMs, bool nudgedBefore, int64_t now) {
  SYSTEMTIME b;
  beijing(now, &b);
  static const char *const week[] = {"日", "一", "二", "三", "四", "五", "六"};
  int hours = (int)floor(idleMs / HOUR_MS);
  char *idle = hours >= 48 ? tfmt("%d 天", hours / 24) : tfmt("%d 个小时", hours);
  return tfmt("（这不是他发来的消息，是网关的定时检查，他看不到这段话。）\n"
              "现在是北京时间 %d月%d日 周%s %02d:%02d，他上一次给你发消息是 %s前，之后一直没说话。%s\n"
              "你可以主动找他说一句：结合你们最近聊的内容和现在的时间，像想起他了随手发的一条，简短自然，一两句就好。\n"
              "只发文字，不发表情包和图片（QQ 的主动消息有额度）。不要提“定时检查”“网关”这些。\n"
              "如果觉得现在不适合打扰（比如他说过在忙、在考试、在睡觉），就只回复 %s，不要写别的。",
              b.wMonth, b.wDay, week[b.wDayOfWeek], b.wHour, b.wMinute, idle, nudgedBefore ? "你上次主动找过他，他还没回。" : "", NUDGE_SKIP);
}

static bool is_nudge_skip(const char *text) {
  Buf b = {0};
  for (const char *p = ttrim(text ? text : ""); *p;) {
    size_t l;
    if (js_space_at(p, &l)) p += l;
    else if (str_starts(p, "。")) p += strlen("。");
    else if (*p == '.') p++;
    else buf_putc(&b, *p++);
  }
  bool skip = b.p && _stricmp(b.p, NUDGE_SKIP) == 0;
  buf_free(&b);
  return skip;
}

static bool reply_nudge(const Turn *t, const char *content, bool isErrorNotice) {
  if (is_nudge_skip(content)) {
    log_line("INFO", tfmt("Claude chose not to nudge %s", t->chatKey), NULL);
    return true;
  }
  if (isErrorNotice || str_starts(content, "Claude 调用出错") || str_starts(content, "Claude 仅对")) {
    log_line("ERROR", tfmt("Claude nudge failed for %s", t->chatKey), content);
    return false;
  }
  SendOpts o = {.chatKey = t->chatKey, .noRecordHistory = true, .senderName = "Claude", .noDeferOnLimit = true, .content = content, .cfg = t->cfg};
  QErr e = {0};
  Jv *sent = qq_send(&o, &e);
  if (!sent) {
    log_line("ERROR", tfmt("Failed to deliver Claude reply for %s", t->chatKey), e.message);
    return false;
  }
  log_line("INFO", tfmt("Claude nudged %s", t->chatKey), NULL);
  jv_free(sent);
  return true;
}

static bool g_nudgeBusy;

static void nudge_tick(void *unused) {
  (void)unused;
  if (g_nudgeBusy || !gateway_bot_running()) return;
  const Config *cfg = config_load();
  if (!*cfg->ownerOpenid) return;
  g_nudgeBusy = true;
  int64_t now = now_ms();
  SYSTEMTIME b;
  beijing(now, &b);
  int mins = b.wHour * 60 + b.wMinute;
  double idleLimit = env_ms("QQ_NUDGE_IDLE_MS", 6 * HOUR_MS), repeat = env_ms("QQ_NUDGE_REPEAT_MS", 24 * HOUR_MS);
  if (mins >= NUDGE_FROM_MIN && mins < NUDGE_UNTIL_MIN) {
    const char *chatKey = tfmt("c2c:%s", cfg->ownerOpenid);
    Jv *st = state_read();
    Jv *chat = jv_get(jv_get(st, "chats"), chatKey);
    double lastUserAt = jv_getn(chat, "lastMsgAt", 0), lastNudgeAt = jv_getn(chat, "claudeNudgeAt", 0);
    double idleMs = (double)now - lastUserAt;
    bool nudgedBefore = lastNudgeAt > lastUserAt;
    char *model = effective_model(st, cfg, chatKey);
    jv_free(st);
    // One nudge per silence; if he still hasn't answered, wait a full day before the next one.
    bool due = lastUserAt && idleMs >= idleLimit && !(nudgedBefore && (double)now - lastNudgeAt < repeat) && is_claude_model(model) &&
               proactive_allowed(chatKey) && !cli_busy(chatKey, "claude") && *claude_queue_pending(chatKey) == 0;
    if (due) {
      // Mark first, so a failed or skipped nudge is not retried every few minutes.
      Jv *s = state_begin();
      Jv *c = jv_get(jv_get(s, "chats"), chatKey);
      if (c) jv_setn(c, "claudeNudgeAt", (double)now_ms());
      if (!state_commit(s)) { g_nudgeBusy = false; return; }
      log_line("INFO", tfmt("Claude nudge check for %s (idle %d min)", chatKey, (int)llround(idleMs / 60000)), NULL);
      int *pending = claude_queue_pending(chatKey);
      (*pending)++;
      RtChain *chain = rt_chain_enter(tfmt("%s#claude", chatKey));
      Jv *empty = jv_arr();
      Turn t = {.cfg = cfg, .chatKey = chatKey, .type = "c2c", .targetId = cfg->ownerOpenid, .senderId = cfg->ownerOpenid, .senderLabel = "网关定时检查",
                .senderRole = "", .text = nudge_prompt(idleMs, nudgedBefore, now), .model = model, .localMedia = empty, .groupContext = empty};
      claude_dispatch_with(&t, reply_nudge);
      jv_free(empty);
      (*claude_queue_pending(chatKey))--;
      rt_chain_leave(chain);
    }
  }
  g_nudgeBusy = false;
}

// ---- startup / shutdown ----

void turns_init(const Config *cfg) {
  char *file = data_path("console-settings.json");
  Jv *cs = json_read_file(file);
  free(file);
  Jv *idle = jv_get(cs, "idleMinutes"), *max = jv_get(cs, "maxResident");
  sessions_init(jv_is(idle, JV_NUM) ? idle->n : cfg->cliIdleMinutes, jv_is(max, JV_NUM) ? (int)max->n : cfg->cliMaxResident);
  jv_free(cs);
  rt_every("claude-nudges", (uint32_t)env_ms("QQ_NUDGE_INTERVAL_MS", 10 * 60000), nudge_tick, NULL);
}
