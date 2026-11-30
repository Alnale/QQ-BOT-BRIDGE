#include "instance.h"
#include "fsx.h"
#include <stdlib.h>
#include <string.h>

static bool pid_alive(DWORD pid) {
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!h) return GetLastError() == ERROR_ACCESS_DENIED;
  DWORD code = 0;
  bool alive = GetExitCodeProcess(h, &code) && code == STILL_ACTIVE;
  CloseHandle(h);
  return alive;
}

bool instance_acquire(const char *record, bool headless, HANDLE *lockFile, HANDLE *stopEvent, char **why) {
  char *file = tkeep(data_path(record));
  Jv *old = json_read_file(file);
  DWORD pid = (DWORD)jv_geti(old, "pid", 0);
  bool legacy = pid && !jv_has(old, "stopEvent") && pid_alive(pid) && (!str_eq(record, "gateway.lock") || now_ms() - file_mtime_ms(file) < 90000);
  jv_free(old);
  wchar_t *path = u8_to_w(file);
  HANDLE lock = legacy ? INVALID_HANDLE_VALUE : CreateFileW(path, GENERIC_WRITE | DELETE, FILE_SHARE_READ, NULL,
      OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_DELETE_ON_CLOSE, NULL);
  DWORD lockError = GetLastError();
  free(path);
  if (lock == INVALID_HANDLE_VALUE) {
    if (why) *why = legacy || lockError == ERROR_SHARING_VIOLATION
        ? tfmt("另一个实例正在运行（pid %lu）", pid) : tfmt("无法打开 %s（Windows %lu）", file, lockError);
    return false;
  }
  char *name = tfmt("Local\\QQBot.Stop.%s", tkeep(uuid_v4()));
  HANDLE event = CreateEventA(NULL, TRUE, FALSE, name);
  Jv *mine = jv_obj();
  jv_setn(mine, "pid", GetCurrentProcessId());
  jv_setb(mine, "headless", headless);
  jv_sets(mine, "stopEvent", name);
  jv_set(mine, "startedAt", jv_str_own(iso_time(now_ms())));
  char *text = tkeep(jv_stringify(mine, 0));
  jv_free(mine);
  DWORD written;
  if (!event || !WriteFile(lock, text, (DWORD)strlen(text), &written, NULL) || written != strlen(text) || !SetEndOfFile(lock)) {
    if (why) *why = tfmt("无法登记网关（Windows %lu）", GetLastError());
    CloseHandle(lock);
    if (event) CloseHandle(event);
    return false;
  }
  *lockFile = lock;
  *stopEvent = event;
  return true;
}

Jv *instance_running(const char *record) {
  Jv *lock = json_read_file(tkeep(data_path(record)));
  DWORD pid = (DWORD)jv_geti(lock, "pid", 0);
  HANDLE p = pid ? OpenProcess(SYNCHRONIZE, FALSE, pid) : NULL;
  bool alive = p && WaitForSingleObject(p, 0) == WAIT_TIMEOUT;
  if (p) CloseHandle(p);
  if (alive) return lock;
  jv_free(lock);
  return NULL;
}

bool instance_signal(const Jv *instance) {
  const char *name = jv_gets(instance, "stopEvent", "");
  HANDLE e = str_starts(name, "Local\\QQBot.Stop.") ? OpenEventA(EVENT_MODIFY_STATE, FALSE, name) : NULL;
  if (!e) return false;
  bool sent = SetEvent(e);
  CloseHandle(e);
  return sent;
}

bool start_in_job(HANDLE job, wchar_t *application, wchar_t *cmd, DWORD flags, void *env,
                  wchar_t *cwd, HANDLE *pipes, PROCESS_INFORMATION *process) {
  DWORD count = pipes ? 2 : 1;
  SIZE_T bytes = 0;
  InitializeProcThreadAttributeList(NULL, count, 0, &bytes);
  if (!bytes) return false;
  STARTUPINFOEXW si = {0};
  si.StartupInfo.cb = sizeof si;
  si.lpAttributeList = xmalloc(bytes);
  bool initialized = InitializeProcThreadAttributeList(si.lpAttributeList, count, 0, &bytes);
  bool ok = initialized && UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &job, sizeof job, NULL, NULL);
  if (ok && pipes) {
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = pipes[0];
    si.StartupInfo.hStdOutput = pipes[1];
    si.StartupInfo.hStdError = pipes[2];
    ok = UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, pipes, 3*sizeof(HANDLE), NULL, NULL);
  }
  if (ok) ok = CreateProcessW(application, cmd, NULL, NULL, TRUE, flags | EXTENDED_STARTUPINFO_PRESENT, env, cwd, &si.StartupInfo, process);
  DWORD error = GetLastError();
  if (initialized) DeleteProcThreadAttributeList(si.lpAttributeList);
  free(si.lpAttributeList);
  SetLastError(error);
  return ok;
}
