// Runtime: how the C gateway reproduces Node's single-threaded async model.
//
// Every task (one QQ event, one HTTP connection, one timer, one child-process reader...) is a thread,
// and a task only runs while it holds the global lock (the GIL). It lets go only inside "yielding"
// calls: rt_sleep, rt_wait, rt_yield_begin/end around blocking I/O, and every function documented
// as "yields" (HTTP requests, waiting for a child, WebSocket receive...). So other tasks can only
// step in where the JavaScript version had an `await`, and code ported from it needs no extra locks.
#pragma once
#include "base.h"

void rt_init(void);
void rt_lock(void);
void rt_unlock(void);
bool rt_holding(void);                         // the current thread holds the GIL

// Starts fn(arg) as a new task. The new thread takes the GIL before calling fn.
void rt_spawn(const char *name, void (*fn)(void *), void *arg);

// Around a blocking call: releases the GIL, then takes it back.
void rt_yield_begin(void);
void rt_yield_end(void);

void rt_sleep(uint32_t ms);                    // yields

// A one-shot or repeatable wake-up for tasks waiting on each other (a Promise's resolve, in effect).
typedef struct {
  CONDITION_VARIABLE cv;
  uint64_t gen;   // bumped by rt_signal
} RtSignal;

void rt_signal_init(RtSignal *s);
void rt_signal(RtSignal *s);                   // wakes every task waiting on s; caller holds the GIL
// Waits until s is signalled after `seen` (pass s->gen read earlier) or timeout_ms passes (INFINITE ok).
// Returns true when signalled. Yields.
bool rt_wait(RtSignal *s, uint64_t seen, uint32_t timeout_ms);

// A promise chain per key: tasks that enter the same key run their section one after another, in
// the order they entered (enqueueChatTask). rt_chain_enter yields until it is this task's turn.
typedef struct RtChain RtChain;
RtChain *rt_chain_enter(const char *key);
void rt_chain_leave(RtChain *c);

// setInterval: calls fn(arg) every ms milliseconds, on its own task, until the program ends.
void rt_every(const char *name, uint32_t ms, void (*fn)(void *), void *arg);
// setTimeout: calls fn(arg) once after ms milliseconds, on a new task.
void rt_after(const char *name, uint32_t ms, void (*fn)(void *), void *arg);
