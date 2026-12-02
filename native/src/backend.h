// What the gateway needs from the backends that answer a chat: the resident CLI processes
// (phase 4: sessions.c, agy and claude) and the MCP clients (phase 5: mcp.c). Until those phases
// land, backend_stub.c provides placeholders that report "not running" / "not connected".
#pragma once
#include "base.h"
#include "core.h"
#include "jv.h"

// One QQ message handed to a backend.
typedef struct {
  const Config *cfg;
  const char *chatKey, *type, *targetId, *senderId, *senderLabel, *senderRole, *msgId, *text, *model;
  const Jv *localMedia, *quotedMessage, *groupContext;   // quotedMessage may be NULL
  int64_t contextEpoch;
  double currentUserSeq;                                 // Gemini: the history seq of this message
} Turn;

// Resident CLI processes ("agy" / "claude" / "deepseek").
bool cli_is_busy(const char *chatKey, const char *backend);
bool cli_stop_busy(const char *chatKey, const char *backend);     // kills the running turn; true if there was one
char *cli_resident_label(const char *chatKey, const char *backend);  // for /status

// Runs one turn on the chat's resident process and delivers the answer. Yields.
void gemini_run_turn(const Turn *t);
void claude_dispatch(const Turn *t);
void deepseek_dispatch(const Turn *t);
void turns_init(const Config *cfg);   // process policy from console-settings.json, Claude nudge timer

// From the gateway: a short name for a chat (console), and the Claude queue of a chat.
char *chat_label(const char *chatKey);
void group_info_refresh_async(const char *groupId);
int *claude_queue_pending(const char *chatKey);

// The bot's on/off switch (gateway.c). Stopping keeps the program (and the desktop window) running.
bool gateway_bot_running(void);
bool gateway_bot_start(char **whyNot);   // false (and why) when another gateway holds gateway.lock
void gateway_bot_stop(void);
void gateway_credentials_changed(void);  // reconnects a running gateway when its credentials changed
void gateway_boot(void);                 // HTTP endpoint, timers, the connection task; once per process
Jv *gateway_blocked_c2c(void);           // recent unauthorized C2C sender (caller frees), or NULL
void gateway_clear_blocked_c2c(void);
bool gateway_replay_blocked_c2c(const char *openid); // replays the last blocked message from openid if fresh
Jv *gateway_pending_owner(void);         // provisionally allowed first-run C2C sender awaiting confirmation (caller frees), or NULL
bool gateway_is_provisional_owner(const char *openid, const char *msgId);
void gateway_clear_pending_owner(void);
void gateway_reject_pending_owner(const char *openid);
extern void (*gateway_on_blocked_change)(void);

// MCP clients that took a chat over.
bool client_is_online(const char *name);
int client_queued_for(const char *name, const char *chatKey);
int client_drop_chat(const char *chatKey);                       // drops what clients have not fetched yet
void client_enqueue(const char *name, Jv *item /*consumed*/, bool *online, int *queued);
const char *mcp_url(void);                                       // NULL when the MCP endpoint is off
