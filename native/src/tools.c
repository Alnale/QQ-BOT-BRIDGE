#include "tools.h"
#include "library.h"
#include "platform.h"
#include "actions.h"
#include "core.h"
#include "mcp.h"
#include "fsx.h"
#include "net.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

// ---- the definitions (mcp-tools.json, embedded) ----

static const char TOOLS_JSON[] = {
#embed "mcp-tools.json"
    , 0};

static Jv *g_defs;

static const Jv *defs(void) {
  if (!g_defs) {
    g_defs = jv_parse(TOOLS_JSON);
    if (!g_defs) die("mcp-tools.json is not valid JSON");
  }
  return g_defs;
}

const Jv *tools_gemini(void) { return jv_get(defs(), "gemini"); }
const Jv *tools_client(void) { return jv_get(defs(), "client"); }
const char *tools_instructions(void) { return jv_gets(defs(), "instructions", ""); }
static Jv *model_presets(void) {
  Jv *models = model_catalog(), *presets = jv_obj();
  for (size_t i = 0; i < models->len; i++) {
    Jv *entry = models->items[i];
    jv_sets(presets, jv_gets(entry, "id", ""), tfmt("%s %s", jv_gets(entry, "family", ""), jv_gets(entry, "label", "")));
  }
  jv_free(models);
  return presets;
}

// ---- results ----

Jv *tool_result(Jv *data, bool isError) {
  Jv *out = jv_obj(), *content = jv_arr(), *item = jv_obj();
  jv_sets(item, "type", "text");
  if (jv_is(data, JV_STR)) jv_sets(item, "text", data->s);
  else jv_set(item, "text", jv_str_own(data ? jv_stringify(data, 2) : xstrdup("undefined")));
  jv_push(content, item);
  jv_set(out, "content", content);
  if (isError) jv_setb(out, "isError", true);
  jv_free(data);
  return out;
}

Jv *tool_error(const char *name, const char *message) {
  return tool_result(jv_str(tfmt("Tool \"%s\" failed: %s", name ? name : "undefined", message ? message : "")), true);
}

static Jv *text_error(const char *text) { return tool_result(jv_str(text), true); }

// ---- helpers ----

// Who sent the message a tool call refers to (from the gateway's inbox). Only the message the call
// names counts; a guessed fallback could borrow the owner's rights.
static char *sender_of_msg(const char *chatKey, const char *msgId) {
  if (!msgId || !*msgId) return NULL;
  Jv *s = state_read();
  Jv *m = jv_get(jv_get(s, "inbox"), msgId);
  char *out = m && str_eq(jv_gets(m, "chatKey", NULL), chatKey) ? tdup(jv_gets(m, "senderId", "")) : NULL;
  jv_free(s);
  return out && *out ? out : NULL;
}

// Admin-only tools: enforce the owner whenever the call can be traced to a QQ message. A call
// without msg_id comes from a local MCP client (trusted with the gateway token) and passes.
static bool caller_is_admin(const char *chatKey, const char *msgId) {
  char *sender = sender_of_msg(chatKey, msgId);
  return !sender || is_owner(sender);
}

// Non-sensitive features (model switching, context reset): the owner or a member of the scene's
// whitelist (ALLOWED_USERS for c2c, GROUP_ALLOWED_USERS for groups). Local clients pass.
static bool caller_can_use_features(const char *chatKey, const char *msgId) {
  char *sender = sender_of_msg(chatKey, msgId);
  if (!sender) return true;
  const Config *cfg = config_load();
  return is_scene_whitelisted(cfg, chatKey && str_starts(chatKey, "group:") ? "group" : "c2c", sender);
}

// A tool call may only send to the chat its triggering message came from; without a known
// message (local MCP clients, console actions) there is nothing to bind and the call passes.
static bool chat_is_msg_chat(const char *chatKey, const char *msgId) {
  if (!msgId || !*msgId) return true;
  Jv *s = state_read();
  Jv *m = jv_get(jv_get(s, "inbox"), msgId);
  const char *k = m ? jv_gets(m, "chatKey", NULL) : NULL;
  bool ok = !k || !*k || (chatKey && str_eq(chatKey, k));
  jv_free(s);
  return ok;
}

// True when `file` resolves to a path inside `dir` (both made absolute first).
static bool path_within_dir(const char *dir, const char *file) {
  if (!dir || !*dir || !file || !*file) return false;
  wchar_t *wd = u8_to_w(dir), *wf = u8_to_w(file);
  wchar_t fullDir[MAX_PATH * 2], fullFile[MAX_PATH * 2];
  DWORD dn = GetFullPathNameW(wd, MAX_PATH * 2, fullDir, NULL);
  DWORD fn = GetFullPathNameW(wf, MAX_PATH * 2, fullFile, NULL);
  free(wd);
  free(wf);
  if (!dn || dn >= MAX_PATH * 2 || !fn || fn >= MAX_PATH * 2) return false;
  size_t dl = wcslen(fullDir);
  if (dl && fullDir[dl - 1] != L'\\' && dl + 1 < MAX_PATH * 2) fullDir[dl++] = L'\\', fullDir[dl] = 0;
  return wcslen(fullFile) > dl && _wcsnicmp(fullFile, fullDir, dl) == 0;
}

// The owner may send any local file; anyone else (a QQ group member driving the model) only
// files that already live in the gateway's own media or library folders, never e.g. .env.
static bool sender_may_send_path(const char *chatKey, const char *msgId, const char *filePath) {
  if (!filePath || !*filePath) return true;
  char *sender = sender_of_msg(chatKey, msgId);
  if (!sender) return true; // local MCP client or no originating QQ message
  if (is_owner(sender)) return true;
  char *lib = data_path("library");
  bool ok = path_within_dir(MEDIA_DIR, filePath) || path_within_dir(lib, filePath);
  free(lib);
  return ok;
}

static const char *sarg(const Jv *args, const char *key) {
  Jv *v = jv_get(args, key);
  return jv_is(v, JV_STR) ? v->s : NULL;
}

#define OWNER_ONLY                                                                                                                                       \
  "Only the bot administrator can use this (a permission, not a form of address). Tell the user it is limited to the 机器人管理员; do not call anyone " \
  "主人, and do not try to work around it."

// ---- group feature whitelist (GROUP_ALLOWED_USERS) ----

#define WHITELIST_KEY "GROUP_ALLOWED_USERS"
#define WHITELIST_MAX 200

static bool valid_openid(const char *id) {
  if (!id || !*id || strlen(id) > 128) return false;
  for (const unsigned char *p = (const unsigned char *)id; *p; p++)
    if (*p <= ' ' || *p == ',' || *p == 0x7f) return false;
  return true;
}

// A comma-separated config list, trimmed and deduplicated; items are temporaries.
static StrList csv_list(const char *value) {
  StrList l = {0};
  const char *p = value ? value : "";
  while (*p) {
    const char *comma = strchr(p, ',');
    size_t n = comma ? (size_t)(comma - p) : strlen(p);
    char *item = ttrim(tndup(p, n));
    if (*item) {
      bool dup = false;
      for (size_t i = 0; i < l.len && !dup; i++) dup = str_eq(l.items[i], item);
      if (!dup) {
        char **items = talloc((l.len + 1) * sizeof *items);
        if (l.len) memcpy(items, l.items, l.len * sizeof *items);
        items[l.len++] = item;
        l.items = items;
      }
    }
    p = comma ? comma + 1 : p + n;
  }
  return l;
}

static bool list_has(const StrList *l, const char *id) {
  for (size_t i = 0; i < l->len; i++)
    if (str_eq(l->items[i], id)) return true;
  return false;
}

static void list_push(StrList *l, const char *id) {
  char **items = talloc((l->len + 1) * sizeof *items);
  if (l->len) memcpy(items, l->items, l->len * sizeof *items);
  items[l->len++] = tdup(id);
  l->items = items;
}

static bool list_drop(StrList *l, const char *id) {
  char **items = talloc((l->len + 1) * sizeof *items);
  size_t n = 0;
  bool removed = false;
  for (size_t i = 0; i < l->len; i++) {
    if (str_eq(l->items[i], id)) removed = true;
    else items[n++] = l->items[i];
  }
  l->items = items;
  l->len = n;
  return removed;
}

static void targets_push(Jv *arr, const char *openid, const char *nickname) {
  if (!valid_openid(openid)) return;
  for (size_t i = 0; i < jv_len(arr); i++)
    if (str_eq(jv_gets(jv_at(arr, i), "openid", ""), openid)) return;
  Jv *row = jv_obj();
  jv_sets(row, "openid", openid);
  jv_sets(row, "nickname", nickname && *nickname ? nickname : "");
  jv_push(arr, row);
}

static Jv *whitelist_tool(const Jv *args, const char *chatKey, const char *msgId) {
  const Config *cfg = config_load();
  if (!chatKey || !str_starts(chatKey, "group:")) return text_error("群聊功能白名单只能在群聊里管理。");
  if (!msgId || !*msgId || !is_owner(sender_of_msg(chatKey, msgId))) return text_error(OWNER_ONLY);
  const char *action = sarg(args, "action");
  if (!action || !(str_eq(action, "add") || str_eq(action, "remove") || str_eq(action, "list")))
    return text_error("action 必须是 add、remove 或 list。");
  const char *scope = sarg(args, "scope");
  if (scope && *scope && !str_eq(scope, "group")) return text_error("目前只支持群聊功能白名单（scope=group）。");

  char *raw = config_get(WHITELIST_KEY, ""); // temporary, like every config_get result
  StrList list = csv_list(raw);

  if (str_eq(action, "list")) {
    Jv *members = jv_arr(), *state = state_read(), *nicks = jv_get(state, "memberNicks");
    for (size_t i = 0; i < list.len; i++) {
      Jv *row = jv_obj();
      jv_sets(row, "openid", list.items[i]);
      jv_sets(row, "nickname", jv_gets(nicks, list.items[i], ""));
      jv_push(members, row);
    }
    jv_free(state);
    Jv *o = jv_obj();
    jv_setb(o, "ok", true);
    jv_sets(o, "action", action);
    jv_sets(o, "scope", "group");
    jv_set(o, "members", members);
    jv_setn(o, "count", (double)list.len);
    jv_sets(o, "note", "openid 仅供内部识别，不要在群里复述。");
    return tool_result(o, false);
  }

  Jv *targets = jv_arr();
  const char *one = sarg(args, "user_openid");
  if (one) targets_push(targets, one, "");
  Jv *many = (Jv *)jv_get(args, "user_openids");
  for (size_t i = 0; i < jv_len(many); i++) targets_push(targets, jv_gets(jv_at(many, i), NULL, ""), "");

  // Resolve "@someone in this message" from the inbox, never from what the model claims.
  Jv *state = state_read();
  Jv *mentions = jv_get(jv_get(jv_get(state, "inbox"), msgId), "mentions");
  const char *mention = sarg(args, "mention");
  char *wanted = mention ? ttrim(tdup(mention)) : NULL;
  double index = arg_num(args, "mention_index");
  bool all = jv_truthy(jv_get(args, "all_mentions"));
  for (size_t i = 0; i < jv_len(mentions); i++) {
    Jv *m = jv_at(mentions, i);
    const char *nick = jv_gets(m, "nickname", "");
    bool picked = all || (wanted && *wanted && str_eq(nick, wanted)) || (!isnan(index) && index >= 1 && (size_t)index == i + 1);
    if (picked) targets_push(targets, jv_gets(m, "openid", ""), nick);
  }
  jv_free(state);

  if (!jv_len(targets)) {
    jv_free(targets);
    return text_error("请 @ 要操作的人，或提供 user_openid / user_openids。");
  }

  Jv *added = jv_arr(), *already = jv_arr(), *removed = jv_arr(), *missing = jv_arr();
  for (size_t i = 0; i < jv_len(targets); i++) {
    Jv *t = jv_at(targets, i);
    const char *id = jv_gets(t, "openid", "");
    const char *nick = jv_gets(t, "nickname", "");
    if (*cfg->ownerOpenid && str_eq(id, cfg->ownerOpenid)) {
      if (str_eq(action, "remove")) {
        jv_free(targets), jv_free(added), jv_free(already), jv_free(removed), jv_free(missing);
        return text_error("机器人管理员始终拥有权限，不能从白名单移除。");
      }
      Jv *row = jv_obj();
      jv_sets(row, "openid", id);
      jv_sets(row, "nickname", nick);
      jv_push(already, row);
      continue;
    }
    if (str_eq(action, "add")) {
      if (list_has(&list, id)) {
        Jv *row = jv_obj();
        jv_sets(row, "openid", id);
        jv_sets(row, "nickname", nick);
        jv_push(already, row);
        continue;
      }
      if (list.len >= WHITELIST_MAX) {
        jv_free(targets), jv_free(added), jv_free(already), jv_free(removed), jv_free(missing);
        return text_error("白名单最多 200 人，请先移除一些成员。");
      }
      list_push(&list, id);
      Jv *row = jv_obj();
      jv_sets(row, "openid", id);
      jv_sets(row, "nickname", nick);
      jv_push(added, row);
    } else {
      bool had = list_drop(&list, id);
      Jv *row = jv_obj();
      jv_sets(row, "openid", id);
      jv_sets(row, "nickname", nick);
      jv_push(had ? removed : missing, row);
    }
  }
  jv_free(targets);

  bool changed = jv_len(added) > 0 || jv_len(removed) > 0;
  if (changed) {
    char *err = NULL;
    if (!config_save_list(WHITELIST_KEY, &list, &err)) {
      jv_free(added), jv_free(already), jv_free(removed), jv_free(missing);
      return text_error(err ? err : "保存群聊功能白名单失败");
    }
  }

  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  jv_sets(o, "action", action);
  jv_sets(o, "scope", "group");
  jv_set(o, "added", added);
  jv_set(o, "already", already);
  jv_set(o, "removed", removed);
  jv_set(o, "missing", missing);
  jv_setn(o, "count", (double)list.len);
  jv_sets(o, "note", changed ? "已写入 GROUP_ALLOWED_USERS，下一条消息起生效；openid 仅供内部识别，不要在群里复述。"
                             : "白名单没有变化。");
  return tool_result(o, false);
}

// The built-in stickers (agy-meme) and their copies imported into data/library all show 哈基米 herself.
// Gemini/哈基米 sends them as her own without any disclaimer; other personas say they are borrowed.
static bool is_gemini_persona(const char *persona, const Config *cfg) {
  if (!persona || !*persona || str_eq(persona, "哈基米") || str_eq(persona, "agy") ||
      str_eq(persona, "antigravity") || str_eq(persona, "antigravity-client")) return true;
  return cfg && cfg->agyMcpClient && *cfg->agyMcpClient && str_eq(persona, cfg->agyMcpClient);
}

static bool is_library_hakimi_sticker(const wchar_t *full) {
  char *libDir = data_path("library");
  wchar_t *wlib = u8_to_w(libDir), libFull[MAX_PATH * 2];
  free(libDir);
  DWORD ln = GetFullPathNameW(wlib, MAX_PATH * 2, libFull, NULL);
  free(wlib);
  if (!ln || ln >= MAX_PATH * 2) return false;
  if (libFull[ln - 1] != L'\\' && ln + 1 < MAX_PATH * 2) libFull[ln++] = L'\\', libFull[ln] = 0;
  if (wcslen(full) <= ln || _wcsnicmp(full, libFull, ln) != 0) return false;
  const wchar_t *base = full + ln;
  if (wcschr(base, L'\\') || wcschr(base, L'/')) return false;
  const wchar_t *dot = wcsrchr(base, L'.');
  if (!dot || dot == base) return false;
  wchar_t metaW[MAX_PATH * 2];
  size_t stemLen = (size_t)(dot - full);
  if (stemLen + 6 >= MAX_PATH * 2) return false;
  memcpy(metaW, full, stemLen * sizeof(wchar_t));
  wcscpy(metaW + stemLen, L".json");
  char *metaPath = w_to_u8(metaW);
  Jv *meta = json_read_file(metaPath);
  free(metaPath);
  if (!meta) return false;
  bool isSticker = jv_getb(meta, "hakimi_sticker") || str_starts(jv_gets(meta, "name", ""), "哈基米表情");
  jv_free(meta);
  return isSticker;
}

static bool is_hakimi_sticker(const char *filePath) {
  if (!filePath || !*filePath) return false;
  wchar_t *w = u8_to_w(filePath), full[MAX_PATH * 2];
  DWORD n = GetFullPathNameW(w, MAX_PATH * 2, full, NULL);
  free(w);
  if (!n || n >= MAX_PATH * 2) return false;
  if (is_library_hakimi_sticker(full)) return true;
  wchar_t home[MAX_PATH];
  DWORD hn = GetEnvironmentVariableW(L"USERPROFILE", home, MAX_PATH);
  if (!hn || hn >= MAX_PATH) return false;
  wchar_t dir[MAX_PATH * 2];
  _snwprintf(dir, MAX_PATH * 2, L"%ls\\.gemini\\config\\plugins\\agy-meme\\assets\\sticker\\", home);
  dir[MAX_PATH * 2 - 1] = 0;
  size_t dl = wcslen(dir);
  return wcslen(full) > dl && _wcsnicmp(full, dir, dl) == 0;
}

static char *borrowed_sticker_caption(const char *filePath, const char *content, bool knownSticker) {
  char *text = ttrim(content ? content : "");
  if (!knownSticker && !is_hakimi_sticker(filePath)) return text;
  // already says it in the sender's own words: /借.{0,6}哈基米/
  wchar_t *w = u8_to_w(text);
  bool says = false;
  for (wchar_t *p = w; *p && !says; p++) {
    if (*p != L'借') continue;
    for (int k = 0; k <= 6 && !says; k++) {
      if (wcsncmp(p + 1 + k, L"哈基米", 3) == 0) says = true;
      if (!p[1 + k] || p[1 + k] == L'\n' || p[1 + k] == L'\r' || p[1 + k] == 0x2028 || p[1 + k] == 0x2029) break;
    }
  }
  free(w);
  if (says) return text;
  return *text ? tfmt("%s（借哈基米的表情）", text) : tdup("（借哈基米的表情）");
}

static const char *STOPPED_NOTICE =
    "The QQ user sent /stop for this message. Do not reply or send anything more for it: end the current task now and wait for the next [QQ_BRIDGE_MESSAGE].";

// After /stop the gateway marks the chat's unanswered messages as cancelled; refuse to answer them.
static Jv *refuse_if_stopped(const char *name, const Jv *args) {
  if (!str_eq(name, "qq_bot_reply") && !str_eq(name, "qq_bot_send_media") && !str_eq(name, "qq_bot_send_card")) return NULL;
  char *target = reply_target_msg_id(sarg(args, "chat_key"), sarg(args, "msg_id"));
  if (!target || !is_cancelled_msg(target)) return NULL;
  Jv *o = jv_obj();
  jv_setb(o, "ok", false);
  jv_setb(o, "stopped", true);
  jv_sets(o, "msg_id", target);
  jv_sets(o, "error", STOPPED_NOTICE);
  return tool_result(o, true);
}

static Jv *with_replies_left(Jv *res, const char *chatKey, const char *msgId) {
  const char *used = jv_gets(res, "usedMsgId", NULL);
  char *target = used && *used ? tdup(used) : reply_target_msg_id(chatKey, msgId);
  if (target) jv_setn(res, "repliesLeft", ledger_remaining(target));
  return res;
}

// A stdio bridge (agy and other third-party clients that read the QQ inbox) takes a chat over as
// soon as it sends something there: the owner's next messages wait in its inbox instead of going
// to the chat's own model. The chat's model is untouched, so releasing restores it.
// Gateway-owned resident Gemini turns (persona "哈基米" or an active Gemini turn on msg_id) never
// lock the chat, even if agy stripped custom env vars when spawning mcp-stdio.
static bool is_active_gemini_turn(const char *chatKey, const char *msgId) {
  char *target = reply_target_msg_id(chatKey, msgId);
  return target && *target && ledger_flag(target, "geminiActive");
}

static bool is_active_deepseek_turn(const char *chatKey, const char *msgId) {
  char *target = reply_target_msg_id(chatKey, msgId);
  return target && *target && ledger_flag(target, "deepseekActive");
}

static void take_over_after_send(const char *persona, const char *chatKey, const char *msgId, const Jv *args) {
  if (!persona || !*persona || !chatKey || !*chatKey) return;
  if (str_eq(persona, "哈基米") || str_eq(persona, "DeepSeek") ||
      is_active_gemini_turn(chatKey, msgId) || is_active_deepseek_turn(chatKey, msgId)) return;
  const Config *cfg = config_load();
  if (!str_eq(persona, cfg->agyMcpClient) && !mcp_bridge_online(persona)) return;
  Jv *state = state_read();
  bool locked = model_lock_client(state, chatKey) != NULL;
  jv_free(state);
  if (locked) return;
  const char *model = jv_gets(args, "model", "");
  if (set_model_lock(chatKey, persona, *model ? model : NULL))
    log_line("INFO", tfmt("MCP client %s took over %s after sending", persona, chatKey), NULL);
}

// private_to_sender: the group message's sender, looked up from the inbox by msg_id.
static bool private_target(const Jv *args, const char **out, char **error) {
  *out = NULL;
  if (!jv_truthy(jv_get(args, "private_to_sender"))) return true;
  if (!str_starts(arg_str(args, "chat_key"), "group:")) {
    *error = "private_to_sender only applies in group chats.";
    return false;
  }
  const char *msgId = sarg(args, "msg_id");
  char *sender = sender_of_msg(sarg(args, "chat_key"), msgId);
  if (!sender || !msgId || !*msgId) {
    *error = "private_to_sender needs the msg_id of the group message.";
    return false;
  }
  *out = sender;
  return true;
}

static Jv *strlist_json(const StrList *l) {
  Jv *a = jv_arr();
  for (size_t i = 0; i < l->len; i++) jv_pushs(a, l->items[i]);
  return a;
}

static Button *buttons_of(const Jv *v, size_t *n) {
  *n = 0;
  if (!jv_is(v, JV_ARR) || !v->len) return NULL;
  Button *b = talloc(v->len * sizeof *b);
  for (size_t i = 0; i < v->len; i++) {
    const char *label = jv_gets(v->items[i], "label", NULL), *command = jv_gets(v->items[i], "command", NULL);
    if (!label || !command) continue;
    b[(*n)++] = (Button){tdup(label), tdup(command), false};
  }
  return b;
}

static int cmp_updated_desc(const void *a, const void *b) {
  double x = jv_getn(*(Jv *const *)a, "updatedAt", 0), y = jv_getn(*(Jv *const *)b, "updatedAt", 0);
  return x < y ? 1 : x > y ? -1 : 0;
}

// ---- the shared tools (cards, recall, image library, schedules, user info, group admin) ----

static const char *strip(const char *name) {
  if (str_starts(name, "qq_bot_")) return name + 7;
  if (str_starts(name, "qq_")) return name + 3;
  return name;
}

static bool is_shared_tool(const char *name) {
  static const char *const shared[] = {"send_card", "recall", "upload_markdown_image", "schedule", "user_info", "group_admin", NULL};
  const char *s = strip(name);
  for (size_t i = 0; shared[i]; i++)
    if (str_eq(s, shared[i])) return true;
  return false;
}

static Jv *call_shared_tool(const char *name, const Jv *args, const char *chatKey, const char *msgId, const char *senderId, const char *persona,
                            char **error) {
  const Config *cfg = config_load();
  bool owner = is_owner(senderId);
  const char *colon = strchr(chatKey, ':');
  char *type = colon ? tndup(chatKey, (size_t)(colon - chatKey)) : NULL;
  if (!colon || colon == chatKey || !colon[1] || !(str_eq(type, "c2c") || str_eq(type, "group"))) {
    *error = tfmt("Invalid chat_key \"%s\". Expected \"c2c:<openid>\" or \"group:<group_openid>\".", chatKey);
    return NULL;
  }
  const char *targetId = colon + 1;
  const char *tool = strip(name);
  QErr e = {0};
  Jv *r = NULL;
  if (str_eq(tool, "send_card")) {
    if (!chat_is_msg_chat(chatKey, msgId)) return *error = "chat_key 必须是当前消息所在的会话。", NULL;
    const char *privateTo = NULL;
    if (jv_truthy(jv_get(args, "private"))) {
      if (!str_eq(type, "group")) return *error = "private only applies in group chats.", NULL;
      if (!senderId) return *error = "Unknown sender for this message.", NULL;
      privateTo = senderId;
    }
    CardOpts o = {.chatKey = chatKey, .msgId = msgId, .title = sarg(args, "title"), .description = sarg(args, "description"), .url = sarg(args, "url"),
                  .picUrl = sarg(args, "pic_url"), .privateTo = privateTo, .senderName = persona, .cfg = cfg};
    r = qq_send_card(&o, &e);
    if (r) take_over_after_send(persona, chatKey, msgId, args);
  } else if (str_eq(tool, "recall")) {
    const char *messageId = sarg(args, "message_id");
    if (!messageId || !*messageId) {
      Jv *mine = recent_sent(chatKey, persona, 2 * 60 * 1000);
      if (!mine->len) {
        jv_free(mine);
        return *error = "No message of yours from the last 2 minutes to recall.", NULL;
      }
      messageId = tdup(jv_gets(mine->items[mine->len - 1], "id", ""));
      jv_free(mine);
    } else {
      Jv *day = recent_sent(chatKey, NULL, 24 * 60 * 60 * 1000);
      bool ours = false;
      for (size_t i = 0; i < day->len && !ours; i++) ours = str_eq(jv_gets(day->items[i], "id", NULL), messageId);
      jv_free(day);
      if (!ours && !owner) return *error = OWNER_ONLY, NULL; // someone else's message
    }
    if (recall_message(chatKey, messageId, cfg, &e)) {
      r = jv_obj();
      jv_setb(r, "ok", true);
      jv_sets(r, "chatKey", chatKey);
      jv_sets(r, "messageId", messageId);
    }
  } else if (str_eq(tool, "upload_markdown_image")) {
    double w = arg_num(args, "width"), h = arg_num(args, "height");
    r = upload_markdown_image(sarg(args, "file_path"), sarg(args, "alt"), isnan(w) ? 0 : w, isnan(h) ? 0 : h, cfg, &e);
  } else if (str_eq(tool, "schedule")) {
    if (!owner) return *error = OWNER_ONLY, NULL;
    const char *action = sarg(args, "action");
    if (str_eq(action, "add")) {
      double when;
      Jv *entry = parse_when(args, &when, &e) ? schedule_add(chatKey, sarg(args, "text"), when, persona, &e) : NULL;
      if (entry) {
        r = jv_obj();
        jv_setb(r, "ok", true);
        jv_set(r, "id", jv_clone(jv_get(entry, "id")));
        jv_set(r, "at", jv_str_own(iso_time((int64_t)jv_getn(entry, "at", 0))));
        jv_free(entry);
      }
    } else if (str_eq(action, "list")) {
      Jv *scheduled = schedule_list(chatKey);
      if (!scheduled) return *error = STATE_SAVE_ERROR, NULL;
      r = jv_obj();
      jv_set(r, "scheduled", scheduled);
    } else if (str_eq(action, "cancel")) {
      int count = schedule_cancel(chatKey, arg_str(args, "id"));
      if (count < 0) return *error = STATE_SAVE_ERROR, NULL;
      r = jv_obj();
      jv_setn(r, "cancelled", count);
    } else {
      return *error = "action must be add, list or cancel.", NULL;
    }
  } else if (str_eq(tool, "user_info")) {
    const char *id = sarg(args, "user_openid");
    if (!id || !*id) id = str_eq(type, "c2c") ? targetId : senderId;
    if (!id || !*id) return *error = "user_openid is required.", NULL;
    r = qq_api(tfmt("/v2/users/%s/info", tkeep(url_encode(id))), "GET", NULL, cfg, &e);
  } else if (str_eq(tool, "group_admin")) {
    if (!owner) return *error = OWNER_ONLY, NULL;
    r = group_admin(chatKey, args, cfg, &e);
  } else {
    return *error = tfmt("Unknown tool: %s", name), NULL;
  }
  if (!r) *error = e.message ? e.message : "failed";
  return r;
}

// ---- one call ----

static Jv *status_result(void) {
  const Config *cfg = config_load();
  Jv *state = state_read();
  char *eff = effective_model(state, cfg, NULL);
  Jv *o = jv_obj();
  jv_setb(o, "configured", *cfg->appId && *cfg->appSecret);
  jv_set(o, "appId", *cfg->appId ? jv_str(cfg->appId) : jv_null());
  jv_setb(o, "hasAppSecret", *cfg->appSecret);
  jv_setb(o, "sandbox", cfg->sandbox);
  jv_sets(o, "apiBase", cfg->apiBase);
  jv_sets(o, "envPath", cfg->activeEnvPath);
  jv_set(o, "stateFile", jv_str_own(data_path("state.json")));
  jv_set(o, "logFile", jv_str_own(data_path("gateway.log")));
  const char *dm = jv_gets(state, "defaultModel", NULL);
  jv_set(o, "defaultModel", dm && *dm ? jv_str(dm) : jv_null());
  jv_set(o, "envModel", *cfg->agyModel ? jv_str(cfg->agyModel) : jv_null());
  jv_sets(o, "effectiveGlobalModel", eff);
  jv_sets(o, "effectiveGlobalModelLabel", format_model_label(eff));
  jv_set(o, "allowedUsers", strlist_json(&cfg->allowedUsers));
  jv_set(o, "groupAllowedUsers", strlist_json(&cfg->groupAllowedUsers));
  jv_setb(o, "allowGroups", cfg->allowGroups);
  jv_set(o, "allowedGroups", strlist_json(&cfg->allowedGroups));
  jv_set(o, "availablePresets", model_presets());
  Jv *gw = jv_get(state, "gateway");
  jv_set(o, "gateway", gw ? jv_clone(gw) : jv_null());
  jv_setn(o, "chatCount", (double)jv_len(jv_get(state, "chats")));
  jv_setn(o, "inboxCount", (double)jv_len(jv_get(state, "inbox")));
  jv_free(state);
  return tool_result(o, false);
}

static Jv *list_chats_result(const Jv *args) {
  const Config *cfg = config_load();
  Jv *state = state_read();
  Jv *chats = jv_get(state, "chats");
  double lim = arg_num(args, "limit");
  size_t limit = !isnan(lim) && lim > 0 ? (size_t)lim : 20;
  Jv **rows = talloc((jv_len(chats) + 1) * sizeof *rows);
  size_t n = 0;
  for (size_t i = 0; i < jv_len(chats); i++) {
    const char *key = chats->keys[i];
    char *eff = effective_model(state, cfg, key);
    Jv *row = jv_obj();
    jv_sets(row, "chat_key", key);
    Jv *info = chats->items[i];
    for (size_t k = 0; jv_is(info, JV_OBJ) && k < info->len; k++) {
      if (str_eq(info->keys[k], "contextEpoch")) continue;
      // The chat's own model is not what answers while a client has taken it over; name it baseModel
      // so an agent does not mistake it for the current responder.
      if (str_eq(info->keys[k], "model")) jv_set(row, "baseModel", jv_clone(info->items[k]));
      else jv_set(row, info->keys[k], jv_clone(info->items[k]));
    }
    jv_sets(row, "effectiveModel", eff);
    jv_sets(row, "effectiveModelLabel", effective_model_label(state, cfg, key));
    char *lockClient = model_lock_client(state, key);
    jv_setb(row, "takenOver", lockClient != NULL);
    if (lockClient) {
      char *lockModel = model_lock_label(state, key);
      jv_sets(row, "takenOverBy", lockClient);
      jv_sets(row, "takenOverModel", lockModel ? lockModel : "");
    }
    rows[n++] = row;
  }
  // Array.prototype.sort is stable: insertion sort keeps equal updatedAt in order.
  for (size_t i = 1; i < n; i++) {
    Jv *x = rows[i];
    size_t j = i;
    while (j > 0 && cmp_updated_desc(&rows[j - 1], &x) > 0) rows[j] = rows[j - 1], j--;
    rows[j] = x;
  }
  Jv *list = jv_arr();
  for (size_t i = 0; i < n; i++) {
    if (i < limit) jv_push(list, rows[i]);
    else jv_free(rows[i]);
  }
  Jv *o = jv_obj();
  jv_setn(o, "count", (double)list->len);
  jv_set(o, "chats", list);
  jv_free(state);
  return tool_result(o, false);
}

static Jv *set_model_result(const Jv *args) {
  const char *model = sarg(args, "model");
  Resolved r = resolve_model_input(model ? model : arg_str(args, "model"));
  if (!r.found || r.error) {
    Jv *o = jv_obj();
    jv_setb(o, "ok", false);
    jv_sets(o, "error",
            r.error ? r.error
                    : tfmt("Unrecognized model \"%s\". Try \"neon\", \"carbon-low\", \"hydrogen-xhigh\", \"claude-sonnet\", \"claude-opus-max\", \"haiku\", or \"default\". "
                           "Tiers: low/medium/high/xhigh (Carbon: up to high; Claude: up to max); default high.",
                           jv_get(args, "model") ? arg_str(args, "model") : "undefined"));
    jv_set(o, "availablePresets", model_presets());
    return tool_result(o, true);
  }
  char *chatKey = jv_truthy(jv_get(args, "chat_key")) ? ttrim(arg_str(args, "chat_key")) : NULL;
  Jv *s = state_begin();
  if (!s) return tool_error("qq_bot_set_model", STATE_SAVE_ERROR);
  if (chatKey) {
    Jv *chats = jv_child(s, "chats");
    Jv *chat = jv_get(chats, chatKey);
    if (!chat) {
      chat = jv_child(chats, chatKey);
      const char *c = strchr(chatKey, ':');
      bool ok = c && c > chatKey;
      jv_set(chat, "type", jv_str(ok ? tndup(chatKey, (size_t)(c - chatKey)) : "c2c"));
      jv_sets(chat, "targetId", ok ? c + 1 : chatKey);
    }
    jv_set(chat, "model", r.modelId ? jv_str(r.modelId) : jv_null());
    jv_setn(chat, "updatedAt", (double)now_ms());
  } else {
    jv_set(s, "defaultModel", r.modelId ? jv_str(r.modelId) : jv_null());
  }
  if (!state_commit(s)) return tool_error("qq_bot_set_model", STATE_SAVE_ERROR);
  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  jv_sets(o, "scope", chatKey ? "chat" : "global");
  if (chatKey) jv_sets(o, "chat_key", chatKey);
  jv_set(o, "modelId", r.modelId ? jv_str(r.modelId) : jv_null());
  jv_sets(o, "displayName", r.displayName);
  jv_sets(o, "note", chatKey ? "Model updated live. Next QQ message will reuse the warm session for this model (if any) or carry over recent history automatically."
                             : "Global default model updated live. Chats without a per-chat model override will hot-switch on the next incoming message.");
  return tool_result(o, false);
}

Jv *handle_tool_call(const char *name, const Jv *args, const char *persona) {
  if (!persona) persona = "哈基米";
  Jv *empty = NULL;
  if (!jv_is(args, JV_OBJ)) args = empty = jv_obj();
  Jv *out = refuse_if_stopped(name, args);
  const char *chatKey = sarg(args, "chat_key"), *msgId = sarg(args, "msg_id");
  // Fallback when resident agy/dsh calls MCP tools during an active managed turn.
  if (!str_eq(persona, "哈基米") && is_active_gemini_turn(chatKey, msgId)) persona = "哈基米";
  else if (!str_eq(persona, "DeepSeek") && is_active_deepseek_turn(chatKey, msgId)) persona = "DeepSeek";
  char *error = NULL;
  if (out) goto done;

  if (str_eq(name, "qq_bot_whitelist")) { out = whitelist_tool(args, chatKey, msgId); goto done; }
  if (str_eq(name, "qq_bot_library")) {
    if (!caller_is_admin(chatKey, msgId)) { out = text_error(OWNER_ONLY); goto done; }
    out = library_tool(args, persona); goto done;
  }
  if (str_eq(name, "qq_bot_platform")) {
    if (!is_owner(sender_of_msg(chatKey, msgId))) { out = text_error(OWNER_ONLY); goto done; }
    QErr e = {0};
    Jv *r = platform_call(sarg(args, "operation"), args, false, &e);
    out = r ? tool_result(r, false) : tool_error(name, e.message);
    goto done;
  }
  if (is_shared_tool(name)) {
    if (!jv_truthy(jv_get(args, "chat_key"))) {
      out = text_error("chat_key is required.");
      goto done;
    }
    const char *ck = chatKey ? chatKey : arg_str(args, "chat_key");
    Jv *r = call_shared_tool(name, args, ck, msgId, sender_of_msg(ck, msgId), persona, &error);
    out = error ? tool_error(name, error) : tool_result(r, false);
    goto done;
  }

  if (str_eq(name, "qq_bot_reply")) {
    if (!chat_is_msg_chat(chatKey, msgId)) { out = text_error("chat_key 必须是当前消息所在的会话。"); goto done; }
    if (jv_truthy(jv_get(args, "at_everyone")) && !is_owner(sender_of_msg(chatKey, msgId))) {
      out = text_error("at_everyone only works when the owner asked for it.");
      goto done;
    }
    const char *privateTo;
    if (!private_target(args, &privateTo, &error)) {
      out = tool_error(name, error);
      goto done;
    }
    Jv *um = jv_get(args, "use_markdown");
    size_t nb;
    Button *b = buttons_of(jv_get(args, "buttons"), &nb);
    const Jv *keyboard = jv_get(args, "keyboard");
    if (keyboard && (!jv_is(keyboard, JV_OBJ) || nb || ((*jv_gets(keyboard, "id", "") != 0) == jv_is(jv_path(keyboard, "content.rows"), JV_ARR)))) {
      out = tool_error(name, "Use either buttons or a QQ keyboard with id or content.rows."); goto done;
    }
    const char *reference = sarg(args, "reference_id");
    bool verify = jv_getb(args, "force_verify_image_resource");
    const char *mention = sarg(args, "mention_user");
    const Jv *md = jv_get(args, "markdown_template");
    if (md) {
      bool builtin = jv_geti(md, "template_id", 0) > 0;
      bool custom = *jv_gets(md, "custom_template_id", "") != 0;
      if (builtin == custom || jv_has(md, "content") || (jv_has(md, "params") && !jv_is(jv_get(md, "params"), JV_ARR)) ||
          jv_getb(args, "at_everyone") || mention) {
        out = tool_error(name, "Pass one Markdown template ID, optional params, and no inline text or mention flags."); goto done;
      }
      if (str_contains(tlower(tkeep(jv_stringify(md, 0))), "qqbot-at-everyone") && !is_owner(sender_of_msg(chatKey, msgId))) {
        out = text_error("Only the owner can request an everyone mention."); goto done;
      }
    }
    SendOpts o = {.markdownTemplate = md, .mentionUser = mention, .keyboard = keyboard, .referenceId = reference, .verifyImage = verify,
                  .noDeferOnLimit = keyboard || reference || verify || mention || md, .chatKey = chatKey, .content = jv_is(jv_get(args, "content"), JV_STR) ? sarg(args, "content") : arg_str(args, "content"), .msgId = msgId,
                  .useMarkdown = jv_is(um, JV_BOOL) ? (um->b ? 1 : -1) : 0, .isWakeup = jv_truthy(jv_get(args, "is_wakeup")), .buttons = b, .nButtons = nb,
                  .atEveryone = jv_truthy(jv_get(args, "at_everyone")), .privateTo = privateTo, .senderName = persona};
    QErr e = {0};
    Jv *res = qq_send(&o, &e);
    if (!res) {
      out = tool_error(name, e.message);
      goto done;
    }
    take_over_after_send(persona, chatKey, msgId, args);
    // The CLI that sent this answered in text itself, so the gateway does not send its final text too.
    const char *used = jv_gets(res, "usedMsgId", NULL);
    char *target = used && *used ? tdup(used) : reply_target_msg_id(chatKey, msgId);
    if (target && !jv_getb(res, "deferred")) {
      Jv *tag = jv_obj();
      jv_setb(tag, "textReplied", true);
      ledger_tag(target, tag);
    }
    out = tool_result(with_replies_left(res, chatKey, msgId), false);
    goto done;
  }

  if (str_eq(name, "qq_bot_status")) {
    out = status_result();
    goto done;
  }
  if (str_eq(name, "qq_bot_list_chats")) {
    out = list_chats_result(args);
    goto done;
  }

  if (str_eq(name, "qq_bot_send_media")) {
    if (!chat_is_msg_chat(chatKey, msgId)) { out = text_error("chat_key 必须是当前消息所在的会话。"); goto done; }
    const char *privateTo;
    if (!private_target(args, &privateTo, &error)) {
      out = tool_error(name, error);
      goto done;
    }
    const char *filePath = sarg(args, "file_path"), *content = sarg(args, "content");
    if (!sender_may_send_path(chatKey, msgId, filePath)) { out = text_error("非机器人管理员只能发送媒体目录或媒体库里的文件。"); goto done; }
    double ft = arg_num(args, "file_type");
    const Config *cfg = config_load();
    MediaOpts o = {.chatKey = chatKey, .filePath = filePath, .url = sarg(args, "url"), .fileType = isnan(ft) || !ft ? 1 : (int)ft,
                   // Anyone but Gemini/哈基米 sending one of her stickers says it is borrowed.
                   .content = is_gemini_persona(persona, cfg) ? (content ? content : "") : borrowed_sticker_caption(filePath, content, jv_getb(args, "_hakimi_sticker")), .msgId = msgId,
                   .privateTo = privateTo, .senderName = persona};
    QErr e = {0};
    Jv *res = qq_send_media(&o, &e);
    if (res) take_over_after_send(persona, chatKey, msgId, args);
    out = res ? tool_result(with_replies_left(res, chatKey, msgId), false) : tool_error(name, e.message);
    goto done;
  }

  if (str_eq(name, "qq_bot_get_message")) {
    Jv *state = state_read();
    Jv *msg = msgId ? jv_get(jv_get(state, "inbox"), msgId) : NULL;
    Jv *o = jv_obj();
    jv_setb(o, "found", msg != NULL);
    if (msg) jv_set(o, "message", jv_clone(msg));
    else if (jv_get(args, "msg_id")) jv_set(o, "msg_id", jv_clone(jv_get(args, "msg_id")));
    out = tool_result(o, msg == NULL);
    jv_free(state);
    goto done;
  }

  if (str_eq(name, "qq_bot_reset_session")) {
    if (!caller_can_use_features(chatKey, msgId)) { out = text_error(OWNER_ONLY); goto done; }
    bool existed = false;
    if (!reset_gemini_context(chatKey, &existed)) { out = tool_error(name, STATE_SAVE_ERROR); goto done; }
    if (existed) ledger_cancel_chat(chatKey, "gemini", NULL);
    Jv *o = jv_obj();
    if (jv_get(args, "chat_key")) jv_set(o, "chat_key", jv_clone(jv_get(args, "chat_key")));
    jv_setb(o, "reset", true);
    jv_setb(o, "existed", existed);
    out = tool_result(o, false);
    goto done;
  }

  if (str_eq(name, "qq_bot_set_model")) {
    if (!caller_can_use_features(chatKey, msgId)) { out = text_error(OWNER_ONLY); goto done; }
    out = set_model_result(args);
    goto done;
  }

  out = text_error(tfmt("Unknown tool: %s", name ? name : "undefined"));
done:
  jv_free(empty);
  return out;
}
