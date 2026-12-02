// QQ core (port of app\qq-core.mjs): config, owner rules, model table, the state file, the reply
// ledger and outbox, the access token, OpenAPI requests and sending messages.
// Strings returned as char* are per-task temporaries unless noted; Jv* results are the caller's to free.
#pragma once
#define MEDIA_HARD_LIMIT (200LL * 1024 * 1024)
#include "base.h"
#include "jv.h"
#include "version.h"

#define GATEWAY_VERSION "v" QQBOT_RELEASE_VERSION
#define PASSIVE_REPLY_LIMIT 4
#define PASSIVE_WINDOW_MS (60LL * 60 * 1000)
#define MEDIA_UPLOAD_LIMIT (5 * 1024 * 1024)

// ---- commands the owner alone may use ----
bool is_owner(const char *openid);
bool is_stop_command(const char *text);
bool is_recall_command(const char *text);
bool is_effort_command(const char *text);
bool is_model_command(const char *text);        // /model or /模型 followed by space or end
bool is_owner_only_command(const char *text);   // sensitive: recall, reminders
bool is_feature_command(const char *text);      // whitelisted: new/reset/stop/effort/model
// text starts with one of the words (each with a leading '/') followed by JS space or the end; case-insensitive ASCII.
bool starts_with_command(const char *text, const char *const *words);
char *command_rest(const char *text, const char *const *words);  // what follows the command, trimmed

// ---- config (.env + environment, re-read on every call like loadConfig) ----
typedef struct {
  char **items;
  size_t len;
} StrList;
bool strlist_has(const StrList *l, const char *s);

typedef struct {
  char *appId, *appSecret, *ownerOpenid, *apiBase, *useMarkdownMode, *agyModel, *agyProfile, *claudeBin, *agyBin, *dshBin, *dshProvider, *mcpToken, *activeEnvPath;
  char *agyMcpClient, *credentialVersion;
  bool credentialsUnreadable;
  bool sandbox, typingNotify, streamC2c, enableInteraction, enableGroupMemberEvent, groupContext, allowGroups;
  int groupReplyLimit; // 0: none
  int claudeTimeoutSec, agyTimeoutSec, dshTimeoutSec, cliIdleMinutes, cliMaxResident, mcpPort;
  StrList allowedUsers, guestUsers, claudeAllowedUsers, adminUsers, allowedGroups, groupAllowedUsers;
} Config;
const Config *config_load(void);                 // temporary
// Owner, or a member of this scene's whitelist: ALLOWED_USERS for c2c, GROUP_ALLOWED_USERS for groups.
bool is_scene_whitelisted(const Config *cfg, const char *type, const char *openid);
bool config_save_credentials(const char *appId, const char *appSecret, const char *ownerOpenid);
// Replaces one comma-separated list in the active .env. Fails when the key is supplied by the
// process environment (which takes precedence) or the file cannot be written.
bool config_save_list(const char *key, const StrList *values, char **error);
char *config_get(const char *key, const char *fallback);   // one setting: environment first, then .env

// ---- models ----
typedef struct {
  const char *key, *prefix, *label, *claude, *deepseek; // API model id for direct Claude / DeepSeek families, else NULL
  const char *tiers[6];
  const char *aliases[8];
  const char *menuLabel; // NULL for legacy families outside the model catalog

} Family;
extern const Family FAMILIES[];
extern const size_t N_FAMILIES;

typedef struct {
  const Family *fam;
  const char *tier;
} ParsedModel;

bool parse_model_id(const char *id, ParsedModel *out);
char *model_id_for(const Family *f, const char *tier);
bool family_has_tier(const Family *f, const char *tier);
char *family_tiers_text(const Family *f, const char *sep);   // "low / medium / high"
bool is_claude_model(const char *id);
bool is_deepseek_model(const char *id);
const char *normalize_tier(const char *word);    // static string or NULL
char *format_model_label(const char *id);        // NULL -> 默认模型
char *normalize_client_name(const char *name);   // NULL when not a valid name
char *client_name_of(const char *modelId);       // the name in client:<name>, or NULL
Jv *model_catalog(void); // caller owns the array of selectable models
const char *backend_of(const char *modelId);     // "client", "claude", "deepseek" or "agy"

typedef struct {
  bool found;          // false: not a model at all (JS null)
  char *error;         // a known family with an impossible tier, or a bad client name
  char *modelId;       // NULL with isReset
  char *displayName;
  bool isReset, known;
} Resolved;
Resolved resolve_model_input(const char *raw);
Resolved with_tier(const char *modelId, const char *tierWord);    // found=true; error set on failure

typedef struct {
  bool found;          // false: JS null
  char *error;
  Resolved resolved;
  char *inlinePrompt;
} ModelArgs;
ModelArgs parse_model_command_args(const char *argText);

typedef struct {
  const char *apiModel, *effort, *sessionKey;
} ClaudeModelInfo;
bool claude_model_info(const char *modelId, ClaudeModelInfo *out);
bool deepseek_model_info(const char *modelId, ClaudeModelInfo *out); // DeepSeek families: apiModel = dsh model id
bool agy_model_info(const char *modelId, ClaudeModelInfo *out);      // Gemini families: apiModel = family id for agy --model
// The key of a chat's conversation for this model: one per family, so a tier change continues it.
const char *model_session_key(const char *modelId);

// ---- state.json ----
Jv *state_read(void);                            // with defaults filled in; caller frees
Jv *state_gateway_read(void);                    // only the gateway status; caller frees
Jv *state_begin(void);                           // NULL on storage error; no yielding after opening until commit/abort
#define STATE_SAVE_ERROR "本地状态保存失败，请稍后重试。"
bool state_commit(Jv *state);                    // prunes, writes, unlocks and consumes the state
void state_abort(Jv *state);                     // unlocks and frees without writing
char *effective_model(const Jv *state, const Config *cfg, const char *chatKey);   // getEffectiveModel
char *effective_model_base(const Jv *state, const Config *cfg, const char *chatKey); // same, ignoring a temporary MCP client lock
char *effective_model_label(const Jv *state, const Config *cfg, const char *chatKey); // label that shows the third-party model while locked
char *model_lock_client(const Jv *state, const char *chatKey);                     // the client holding the temporary lock, or NULL
char *model_lock_label(const Jv *state, const char *chatKey);                      // the model name the locking client reported, or its client label
bool set_model_lock(const char *chatKey, const char *client, const char *modelName); // false on storage error
bool clear_model_lock(const char *chatKey, const char *onlyClient, char **wasClient); // *wasClient: heap name or NULL
void set_gateway_state(Jv *patch);               // consumes patch; merges into state.gateway with pid/updatedAt

char *get_member_label(const Jv *state, const char *chatKey, const char *senderId);
char *ensure_member_label(Jv *state, const char *chatKey, const char *senderId, const char *platformNickname);
void append_chat_history(Jv *state, const char *chatKey, const char *role, const char *sender, const char *text, Jv *media /*consumed, may be NULL*/, const Jv *attachments);
bool reset_gemini_context(const char *chatKey, bool *existed);

// ---- reply ledger (reply-ledger.json) ----
void ledger_tag(const char *ref, Jv *patch);     // consumes patch
int ledger_next_seq(const char *ref);
void ledger_mark_sent(const char *ref, bool answered);
int ledger_cancel_chat(const char *chatKey, const char *via, const char *extraRef);
int ledger_pending(const char *chatKey, const char *via, int64_t horizonMs);
Jv *ledger_get(const char *ref);                 // copy or NULL; caller frees
bool ledger_flag(const char *ref, const char *key);   // truthiness of one field of the entry
int ledger_remaining(const char *ref);
int passive_usable(const char *ref, const char *type);
void note_incoming_msg(const char *msgId, const char *type, const Config *cfg);
bool is_cancelled_msg(const char *ref);

// ---- QQ OpenAPI ----
typedef struct {
  char *message;   // like err.message in the Node version
  int status;
  char *detail;    // message + " " + JSON of the response, for matching QQ error codes
  const char *code; // "passive_limit" etc., or NULL
  bool deliveryUncertain;  // QQ may have accepted all or part of the message
} QErr;
bool qerr_has(const QErr *e, const char *needle);

char *qq_access_token(const Config *cfg, bool force, QErr *err);      // yields
char *qq_verify_token(const char *appId, const char *appSecret, QErr *err); // yields; does not write token-cache.json
Jv *qq_api(const char *path, const char *method, const Jv *body, const Config *cfg, QErr *err);   // yields; NULL on error
char *qq_gateway_url(const Config *cfg, QErr *err);

// ---- sending ----
typedef struct {
  const char *label, *command;
  bool noEnter;                 // a command that needs text after it: only fill the input box
} Button;

typedef struct {
  const char *chatKey, *content, *msgId, *eventId;
  bool isWakeup;
  int useMarkdown;              // 0: by QQ_USE_MARKDOWN, 1: yes, -1: no
  bool noRecordHistory, noDeferOnLimit, notAnswer, noProactive, atEveryone;
  const char *senderName;       // NULL: 哈基米
  const Button *buttons;
  const Jv *markdownTemplate;      // template ID and parameters, without inline content
  const Jv *keyboard;             // native QQ keyboard (template id or content.rows)
  const char *mentionUser;
  const char *referenceId;        // QQ msg_idx / ref_idx
  bool verifyImage;
  bool trackDelivery;     // scheduled send: avoid resending on an ambiguous result
  size_t nButtons;              // three per row
  const char *privateTo;
  const Config *cfg;            // NULL: load
} SendOpts;

// sendQqMessage. Returns the result object (caller frees) or NULL with *err. Yields.
Jv *qq_send(const SendOpts *o, QErr *err);
// Fire-and-forget variant for notices: logs failures, returns whether it was sent.
bool qq_say(const SendOpts *o);
int flush_outbox(const char *chatKey, const char *msgId, const Config *cfg, QErr *err);
bool send_typing_notify(const char *chatKey, const char *msgId, int seconds, const Config *cfg);
bool proactive_allowed(const char *chatKey);
Jv *recent_sent(const char *chatKey, const char *sender, int64_t withinMs);   // array; caller frees
bool recall_message(const char *chatKey, const char *messageId, const Config *cfg, QErr *err);
Jv *download_attachments(const Jv *attachments, const char *msgId);           // array of saved files; caller frees
char *extract_voice_text(const Jv *attachments);

// Streams one answer into a single C2C message (stream_messages, append mode); port of createC2cStreamer.
// push() as text is generated (any task); finish() closes it and frees the streamer. Once started,
// the stream is always closed (input_state 10), also after an error.
typedef struct Streamer Streamer;
Streamer *c2c_streamer_new(const char *chatKey, const char *msgId, const char *senderName); // NULL unless c2c with a msg_id
void c2c_streamer_push(Streamer *s, const char *delta);
typedef struct {
  bool started, ok, closed;
  char *shownText, *error;   // temporaries of the caller
} StreamResult;
StreamResult c2c_streamer_finish(Streamer *s);   // yields
// What still has to be sent after streaming (remainingAfterStream).
char *remaining_after_stream(const char *answer, const StreamResult *shown);
char *tslice_units(const char *s, size_t units);   // JS .slice(0, units) on UTF-16 units

// ---- media, cards, the Markdown image library (all yield; results are the caller's to free) ----
typedef struct {
  const char *chatKey, *filePath, *url, *content, *msgId, *privateTo, *senderName;
  int fileType;                 // 1 image (default), 2 video, 3 voice, 4 file
  bool noRecordHistory;
  const Config *cfg;
} MediaOpts;
Jv *qq_send_media(const MediaOpts *o, QErr *err);

typedef struct {
  const char *chatKey, *msgId, *title, *description, *url, *picUrl, *privateTo, *senderName;
  const Config *cfg;
} CardOpts;
Jv *qq_send_card(const CardOpts *o, QErr *err);
Jv *upload_markdown_image(const char *filePath, const char *alt, double width, double height, const Config *cfg, QErr *err);

char *reply_target_msg_id(const char *chatKey, const char *msgId);   // explicit, or the chat's latest; NULL
char *client_model_id(const char *name);                             // client:<name>, or NULL

typedef struct {
  char *msgIdx, *refMsgIdx;
} SceneExt;
SceneExt parse_scene_ext(const Jv *messageScene);
