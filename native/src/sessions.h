// Resident CLI processes, one per chat and backend (port of app\cli-sessions.mjs with the agy and
// claude adapters): started on the first message, reused for every later turn, closed when idle,
// restartable and observable from the console. Each process lives in its own Job object, so
// stopping it also stops whatever it started (its own MCP servers), and they all end with the gateway.
#pragma once
#include "base.h"
#include "core.h"
#include "jv.h"

char *agy_bin(const Config *cfg);

typedef struct {
  const char *backend;             // "agy" or "claude"
  const char *chatKey, *model, *convId, *label, *msgId, *prompt;
  bool resume, fresh;              // fresh: a new conversation is wanted, replace a process holding another
  const Config *cfg;
  double timeoutSec;
  void (*onText)(void *ctx, const char *text);     // streamed answer text (any task)
  void (*onInit)(void *ctx, const char *convId);   // the conversation id, as soon as it is known
  void *ctx;
} CliRunOpts;

typedef struct {
  bool ok;
  const char *kind;                // on failure: "failed", "timeout", "no_session", "stopped", "exited"
  char *error, *text, *convId;     // temporaries
  double durationMs;
} CliResult;

void sessions_init(double idleMinutes, int maxResident);
CliResult cli_run(const CliRunOpts *o);         // yields until the turn ends
Jv *cli_warm(const CliRunOpts *o);              // starts the process ahead of the first message; its info
int cli_stop_busy_count(const char *chatKey, const char *backend);
bool cli_busy(const char *chatKey, const char *backend);
bool cli_stop(const char *idOrKey, const char *reason);
Jv *cli_restart(const char *idOrKey);           // info of the new process, or NULL
Jv *cli_list(void);                             // infos, live ones first
Jv *cli_log_of(const char *id);                 // copy of the session's log, or NULL
Jv *cli_info(const char *idOrKey);              // or NULL
int cli_live_count(void);
void cli_stop_all(void);
void cli_set_policy(double idleMinutes, int maxResident);
void cli_get_policy(int64_t *idleMs, int *maxResident);
void cli_sweep(void);                           // closes sessions idle past the limit now

// For the console's live view (phase 6); any may stay NULL.
extern void (*cli_on_change)(void);
extern void (*cli_on_log)(const char *sessionId, const Jv *entry);
extern void (*cli_on_delta)(const char *sessionId, const char *text);
