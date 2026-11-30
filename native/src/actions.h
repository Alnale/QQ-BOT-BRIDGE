// Group chatter buffer and scheduled messages (port of the matching parts of app\qq-actions.mjs).
// The qq_bot_* tool actions (cards, recall, group admin...) join this module in phase 5.
#pragma once
#include "base.h"
#include "core.h"
#include "jv.h"

void append_group_context(const char *chatKey, const char *msgId, const char *sender, const char *text);
Jv *take_group_context(const char *chatKey, const char *excludeMsgId, size_t limit);   // array of {sender,text,ts}; caller frees
int run_due_schedules(void);                                                            // yields; 1 sent, -1 failed, 0 no attempt or storage unavailable

// ---- for the qq_bot_* tools (port of the rest of app\qq-actions.mjs) ----
// Tool arguments read the way JS reads them: String(v || '') and Number(v).
char *arg_str(const Jv *args, const char *key);
double arg_num(const Jv *args, const char *key);

bool parse_when(const Jv *args, double *when, QErr *err);      // at (ISO time) or in_minutes
Jv *schedule_add(const char *chatKey, const char *text, double when, const char *persona, QErr *err);  // the entry; caller frees
Jv *schedule_list(const char *chatKey);                          // caller frees
int schedule_cancel(const char *chatKey, const char *id);
Jv *group_admin(const char *chatKey, const Jv *args, const Config *cfg, QErr *err);   // yields; QQ's answer, caller frees
