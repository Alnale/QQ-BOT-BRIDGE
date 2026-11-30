#include "rt.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static SRWLOCK g_gil = SRWLOCK_INIT;
int rt_file_locks_held; // fsx: cross-process locks held right now (never across a yield)

static void check_no_file_lock(void) {
  if (rt_file_locks_held) die("yield while holding a file lock: another task would deadlock on it");
}
static DWORD g_owner; // thread id holding the GIL (0 = nobody); read only for assertions

void rt_init(void) {}

void rt_lock(void) {
  AcquireSRWLockExclusive(&g_gil);
  g_owner = GetCurrentThreadId();
}

void rt_unlock(void) {
  if (g_owner != GetCurrentThreadId()) die("rt_unlock by a thread that does not hold the GIL");
  g_owner = 0;
  ReleaseSRWLockExclusive(&g_gil);
}

bool rt_holding(void) { return g_owner == GetCurrentThreadId(); }

void rt_yield_begin(void) {
  check_no_file_lock();
  rt_unlock();
}
void rt_yield_end(void) { rt_lock(); }

void rt_sleep(uint32_t ms) {
  check_no_file_lock();
  rt_unlock();
  Sleep(ms);
  rt_lock();
}

typedef struct {
  void (*fn)(void *);
  void *arg;
} Start;

static DWORD WINAPI task_main(LPVOID p) {
  Start s = *(Start *)p;
  free(p);
  rt_lock();
  s.fn(s.arg);
  tmp_reset();
  rt_unlock();
  return 0;
}

void rt_spawn(const char *name, void (*fn)(void *), void *arg) {
  Start *s = xmalloc(sizeof *s);
  s->fn = fn;
  s->arg = arg;
  HANDLE t = CreateThread(NULL, 256 * 1024, task_main, s, STACK_SIZE_PARAM_IS_A_RESERVATION, NULL);
  if (!t) die("CreateThread failed for task %s (%lu)", name, GetLastError());
  if (name) {
    wchar_t *w = u8_to_w(name);
    SetThreadDescription(t, w);
    free(w);
  }
  CloseHandle(t);
}

void rt_signal_init(RtSignal *s) {
  InitializeConditionVariable(&s->cv);
  s->gen = 0;
}

void rt_signal(RtSignal *s) {
  s->gen++;
  WakeAllConditionVariable(&s->cv);
}

bool rt_wait(RtSignal *s, uint64_t seen, uint32_t timeout_ms) {
  check_no_file_lock();
  uint64_t deadline = timeout_ms == INFINITE ? 0 : GetTickCount64() + timeout_ms;
  while (s->gen == seen) {
    DWORD left = INFINITE;
    if (deadline) {
      uint64_t now = GetTickCount64();
      if (now >= deadline) return false;
      left = (DWORD)(deadline - now);
    }
    g_owner = 0;
    SleepConditionVariableSRW(&s->cv, &g_gil, left, 0); // releases and retakes the GIL atomically
    g_owner = GetCurrentThreadId();
  }
  return true;
}

struct RtChain {
  char *key;
  uint64_t nextTicket, serving;
  int users; // tasks inside or waiting; the entry is dropped when none are left
  RtSignal sig;
  struct RtChain *next;
};

static RtChain *g_chains;

RtChain *rt_chain_enter(const char *key) {
  RtChain *c = g_chains;
  while (c && strcmp(c->key, key) != 0) c = c->next;
  if (!c) {
    c = xcalloc(1, sizeof *c);
    c->key = xstrdup(key);
    rt_signal_init(&c->sig);
    c->next = g_chains;
    g_chains = c;
  }
  c->users++;
  uint64_t ticket = c->nextTicket++;
  for (;;) {
    uint64_t seen = c->sig.gen;
    if (c->serving == ticket) break;
    rt_wait(&c->sig, seen, INFINITE);
  }
  return c;
}

void rt_chain_leave(RtChain *c) {
  c->serving++;
  c->users--;
  if (c->users) {
    rt_signal(&c->sig);
    return;
  }
  for (RtChain **p = &g_chains; *p; p = &(*p)->next)
    if (*p == c) {
      *p = c->next;
      break;
    }
  free(c->key);
  free(c);
}

typedef struct {
  uint32_t ms;
  void (*fn)(void *);
  void *arg;
  bool repeat;
} Timer;

static void timer_task(void *p) {
  Timer *t = p;
  do {
    rt_sleep(t->ms);
    t->fn(t->arg);
    tmp_reset();
  } while (t->repeat);
  free(t);
}

void rt_every(const char *name, uint32_t ms, void (*fn)(void *), void *arg) {
  Timer *t = xmalloc(sizeof *t);
  *t = (Timer){ms, fn, arg, true};
  rt_spawn(name, timer_task, t);
}

void rt_after(const char *name, uint32_t ms, void (*fn)(void *), void *arg) {
  Timer *t = xmalloc(sizeof *t);
  *t = (Timer){ms, fn, arg, false};
  rt_spawn(name, timer_task, t);
}
