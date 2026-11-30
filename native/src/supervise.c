// The foreground/background "start" commands supervise one headless gateway. The desktop
// owns an in-process gateway and never needs this helper.
#include "cli.h"
#include "fsx.h"
#include "instance.h"
#include <stdio.h>
#include <stdlib.h>

static HANDLE stopEvent;

static BOOL WINAPI interrupt(DWORD type) {
  if (type != CTRL_C_EVENT && type != CTRL_BREAK_EVENT && type != CTRL_CLOSE_EVENT) return FALSE;
  SetEvent(stopEvent);
  return TRUE;
}

static void launcher_log(const char *message) {
  char *line = tfmt("[%s] %s\n", tkeep(iso_time(now_ms())), message);
  fputs(line, stdout);
  fflush(stdout);
  file_append(tkeep(data_path("launcher.log")), line);
}

static bool spawn_gateway(HANDLE job, PROCESS_INFORMATION *pi) {
  wchar_t exe[32768];
  if (!GetModuleFileNameW(NULL, exe, ARRAYSIZE(exe))) return false;
  wchar_t *cmd = u8_to_w(tfmt("\"%s\" gateway", tkeep(w_to_u8(exe))));
  BOOL ok = start_in_job(job, exe, cmd, 0, NULL, NULL, NULL, pi);
  free(cmd);
  if (!ok) return false;
  CloseHandle(pi->hThread);
  return true;
}

static void stop_child(PROCESS_INFORMATION *pi) {
  for (int i = 0; i < 100; i++) {
    if (WaitForSingleObject(pi->hProcess, 100) == WAIT_OBJECT_0) return;
    Jv *owner = instance_running("gateway.lock");
    if ((DWORD)jv_geti(owner, "pid", 0) == pi->dwProcessId) instance_signal(owner);
    jv_free(owner);
  }
  // Only the process handle returned by our own CreateProcessW can be terminated here.
  TerminateProcess(pi->hProcess, 1);
  WaitForSingleObject(pi->hProcess, 5000);
}

int supervise_gateway(void) {
  HANDLE lock;
  char *why = NULL;
  if (!instance_acquire("launcher.json", true, &lock, &stopEvent, &why)) {
    fprintf(stderr, "%s\n", why);
    return 3;
  }
  HANDLE job = CreateJobObjectW(NULL, NULL);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!job || !SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits)) {
    if (job) CloseHandle(job);
    CloseHandle(lock);
    CloseHandle(stopEvent);
    fputs("无法创建网关进程组。\n", stderr);
    return 1;
  }
  SetConsoleCtrlHandler(interrupt, TRUE);
  DWORD delay = 2000;
  int result = 0;
  while (WaitForSingleObject(stopEvent, 0) == WAIT_TIMEOUT) {
    tmp_reset();
    uint64_t start = mono_ms();
    PROCESS_INFORMATION pi = {0};
    if (!spawn_gateway(job, &pi)) {
      launcher_log(tfmt("网关进程启动失败（Windows %lu）。", GetLastError()));
      result = 1;
      break;
    }
    launcher_log(tfmt("网关进程已启动（pid %lu）。", pi.dwProcessId));
    HANDLE waits[] = {stopEvent, pi.hProcess};
    if (WaitForMultipleObjects(2, waits, FALSE, INFINITE) == WAIT_OBJECT_0) stop_child(&pi);
    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hProcess);
    if (code == 3) { result = 3; break; }
    if (!code || WaitForSingleObject(stopEvent, 0) == WAIT_OBJECT_0) break;
    if (mono_ms() - start > 60000) delay = 2000;
    launcher_log(tfmt("网关退出（code %lu），%lu 秒后重启。", code, delay / 1000));
    if (WaitForSingleObject(stopEvent, delay) == WAIT_OBJECT_0) break;
    delay = delay < 30000 ? delay * 2 : 60000;
  }
  SetConsoleCtrlHandler(interrupt, FALSE);
  CloseHandle(job);
  CloseHandle(lock);
  CloseHandle(stopEvent);
  return result;
}
