// Single-writer process records and their per-run stop events.
#pragma once
#include "base.h"
#include "jv.h"

bool instance_acquire(const char *record, bool headless, HANDLE *lockFile, HANDLE *stopEvent, char **why);
Jv *instance_running(const char *record);
bool instance_signal(const Jv *instance);

// Assign the new process to its job atomically, before any child code can run.
bool start_in_job(HANDLE job, wchar_t *application, wchar_t *cmd, DWORD flags, void *env,
                  wchar_t *cwd, HANDLE *pipes, PROCESS_INFORMATION *process);
