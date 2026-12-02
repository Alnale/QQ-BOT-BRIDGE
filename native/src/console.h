// The management API (/api/...) behind the desktop window; see console.c.
#pragma once
#include "net.h"

void console_init(void);        // starts collecting the gateway log and session events
bool console_http(HttpIn *req); // handles /api/...; false for other paths
void console_library_changed(const char *kind);
void console_personas_changed(void);
void console_chats_changed(void);

// The same API without HTTP, for the desktop window: status, *out = the answer (caller frees).
int console_call(const char *method, const char *path, const Jv *body, Jv **out);
Jv *console_verify_credentials(const Jv *draft);
int console_save_credentials(const Jv *draft, Jv **out); // desktop only

// Live events (/api/events) to any listener. Runs on the caller's task until the sink goes away.
typedef struct {
  bool (*send)(void *ctx, const char *event, const char *json);   // false: the listener went away; may yield
  bool (*ping)(void *ctx);                                        // keep-alive every 20 s; NULL: none
  bool (*gone)(void *ctx);                                        // checked while idle; NULL: never
  void *ctx;
} EventSink;
void console_events(const EventSink *sink);
