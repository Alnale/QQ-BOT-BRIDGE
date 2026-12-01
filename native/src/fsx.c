#include "fsx.h"
#include "rt.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

char *PROJECT_DIR, *DATA_DIR, *MEDIA_DIR, *ENV_PATH;
void (*log_listener)(const char *level, const char *message, const char *extra, int64_t at);
bool log_echo = true;

static char *env_or_null(const char *key) {
  wchar_t *wk = u8_to_w(key);
  DWORD n = GetEnvironmentVariableW(wk, NULL, 0);
  char *out = NULL;
  if (n > 1) {
    wchar_t *w = xmalloc(n * sizeof(wchar_t));
    GetEnvironmentVariableW(wk, w, n);
    out = w_to_u8(w);
    free(w);
  }
  free(wk);
  return out;
}

void fsx_init(void) {
  wchar_t exe[MAX_PATH * 2];
  GetModuleFileNameW(NULL, exe, (DWORD)(sizeof exe / sizeof *exe));
  char *exePath = w_to_u8(exe);
  char *dir = path_dirname(exePath);
  free(exePath);
  // A developer build under native\out uses the same project layout as the installed exe.
  if (str_ends(dir, "\\native\\out")) dir[strlen(dir) - strlen("\\native\\out")] = 0;
  PROJECT_DIR = dir;
  DATA_DIR = env_or_null("QQ_BOT_DATA_DIR");
  if (!DATA_DIR) DATA_DIR = path_join(PROJECT_DIR, "data");
  MEDIA_DIR = path_join(DATA_DIR, "media");
  ENV_PATH = env_or_null("QQ_BOT_ENV_PATH");
  if (!ENV_PATH) ENV_PATH = path_join(PROJECT_DIR, ".env");
  mkdirs(DATA_DIR);
  mkdirs(MEDIA_DIR);
}

char *path_join(const char *a, const char *b) {
  if (!a || !*a) return xstrdup(b);
  size_t n = strlen(a);
  bool sep = a[n - 1] == '\\' || a[n - 1] == '/';
  return xasprintf("%s%s%s", a, sep ? "" : "\\", b);
}

char *data_path(const char *name) { return path_join(DATA_DIR, name); }

char *path_dirname(const char *p) {
  const char *a = strrchr(p, '\\'), *b = strrchr(p, '/');
  const char *cut = a > b ? a : b;
  return cut ? xstrndup(p, (size_t)(cut - p)) : xstrdup(".");
}

char *path_basename(const char *p) {
  const char *a = strrchr(p, '\\'), *b = strrchr(p, '/');
  const char *cut = a > b ? a : b;
  return xstrdup(cut ? cut + 1 : p);
}

static DWORD attrs(const char *path) {
  wchar_t *w = u8_to_w(path);
  DWORD a = GetFileAttributesW(w);
  free(w);
  return a;
}

bool file_exists(const char *path) {
  DWORD a = attrs(path);
  return a != INVALID_FILE_ATTRIBUTES && !(a & FILE_ATTRIBUTE_DIRECTORY);
}

bool dir_exists(const char *path) {
  DWORD a = attrs(path);
  return a != INVALID_FILE_ATTRIBUTES && (a & FILE_ATTRIBUTE_DIRECTORY);
}

void mkdirs(const char *path) {
  if (!path || !*path || dir_exists(path)) return;
  char *parent = path_dirname(path);
  if (strcmp(parent, path) != 0 && strlen(parent) > 2) mkdirs(parent);
  free(parent);
  wchar_t *w = u8_to_w(path);
  CreateDirectoryW(w, NULL);
  free(w);
}

static HANDLE open_w(const char *path, DWORD access, DWORD share, DWORD disp) {
  wchar_t *w = u8_to_w(path);
  HANDLE h = CreateFileW(w, access, share, NULL, disp, FILE_ATTRIBUTE_NORMAL, NULL);
  DWORD error = GetLastError();
  free(w);
  SetLastError(error);
  return h;
}

char *file_read_limited(const char *path, size_t *len, size_t limit) {
  HANDLE h = open_w(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, OPEN_EXISTING);
  if (h == INVALID_HANDLE_VALUE) return NULL;
  LARGE_INTEGER size;
  if (!GetFileSizeEx(h, &size)) {
    CloseHandle(h);
    SetLastError(ERROR_READ_FAULT);
    return NULL;
  }
  if (size.QuadPart < 0 || (uint64_t)size.QuadPart > limit) {
    CloseHandle(h);
    SetLastError(ERROR_FILE_TOO_LARGE);
    return NULL;
  }
  char *buf = xmalloc((size_t)size.QuadPart + 1);
  DWORD got = 0;
  size_t total = 0;
  while (total < (size_t)size.QuadPart && ReadFile(h, buf + total, (DWORD)((size_t)size.QuadPart - total), &got, NULL) && got) total += got;
  CloseHandle(h);
  if (total != (size_t)size.QuadPart) {
    free(buf);
    SetLastError(ERROR_READ_FAULT);
    return NULL;
  }
  buf[total] = 0;
  if (len) *len = total;
  return buf;
}

char *file_read(const char *path, size_t *len) {
  return file_read_limited(path, len, 512u * 1024 * 1024);
}

static bool write_handle(HANDLE h, const void *data, size_t n) {
  const char *p = data;
  while (n) {
    DWORD put = 0;
    if (!WriteFile(h, p, (DWORD)(n > (1u << 30) ? (1u << 30) : n), &put, NULL) || !put) return false;
    p += put;
    n -= put;
  }
  return true;
}

bool file_write(const char *path, const void *data, size_t n) {
  HANDLE h = open_w(path, GENERIC_WRITE, FILE_SHARE_READ, CREATE_ALWAYS);
  if (h == INVALID_HANDLE_VALUE) return false;
  bool ok = write_handle(h, data, n);
  CloseHandle(h);
  return ok;
}

bool file_append(const char *path, const char *text) {
  HANDLE h = open_w(path, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, OPEN_ALWAYS);
  if (h == INVALID_HANDLE_VALUE) return false;
  bool ok = write_handle(h, text, strlen(text));
  CloseHandle(h);
  return ok;
}

bool file_remove(const char *path) {
  wchar_t *w = u8_to_w(path);
  bool ok = DeleteFileW(w) != 0;
  free(w);
  return ok;
}

static bool file_info(const char *path, WIN32_FILE_ATTRIBUTE_DATA *d) {
  wchar_t *w = u8_to_w(path);
  bool ok = GetFileAttributesExW(w, GetFileExInfoStandard, d) != 0;
  free(w);
  return ok;
}

int64_t file_size(const char *path) {
  WIN32_FILE_ATTRIBUTE_DATA d;
  if (!file_info(path, &d)) return -1;
  return (int64_t)d.nFileSizeHigh << 32 | d.nFileSizeLow;
}

int64_t file_mtime_ms(const char *path) {
  WIN32_FILE_ATTRIBUTE_DATA d;
  if (!file_info(path, &d)) return -1;
  ULARGE_INTEGER u = {.LowPart = d.ftLastWriteTime.dwLowDateTime, .HighPart = d.ftLastWriteTime.dwHighDateTime};
  return (int64_t)(u.QuadPart / 10000ULL) - 11644473600000LL;
}

Jv *json_read_file(const char *path) {
  size_t n = 0;
  char *text = file_read(path, &n);
  if (!text) return NULL;
  Jv *v = jv_parsen(text, n);
  free(text);
  return v;
}

Jv *json_read_for_update(const char *path, JvType type, bool *missing) {
  size_t len = 0;
  char *text = file_read(path, &len);
  bool absent = !text && GetLastError() == ERROR_FILE_NOT_FOUND;
  if (missing) *missing = absent;
  if (absent) return type == JV_ARR ? jv_arr() : jv_obj();
  Jv *value = jv_parsen(text, len);
  free(text);
  if (jv_is(value, type)) return value;
  jv_free(value);
  log_line("ERROR", "Cannot update unreadable or invalid JSON", path);
  return NULL;
}

static bool write_atomic(const char *path, const void *data, size_t n, const char *error) {
  char *dir = path_dirname(path);
  mkdirs(dir);
  free(dir);
  char *rnd = random_hex(4);
  char *tmp = xasprintf("%s.tmp.%lu.%s", path, GetCurrentProcessId(), rnd);
  HANDLE file = open_w(tmp, GENERIC_WRITE, 0, CREATE_NEW);
  bool ready = file != INVALID_HANDLE_VALUE;
  if (ready) {
    ready = write_handle(file, data, n) && FlushFileBuffers(file);
    CloseHandle(file);
  }
  wchar_t *wt = u8_to_w(tmp), *wp = u8_to_w(path);
  bool done = false;
  for (int attempt = 0; ready && attempt < 5 && !done; attempt++) {
    if (MoveFileExW(wt, wp, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) done = true;
    else if (GetLastError() != ERROR_SHARING_VIOLATION && GetLastError() != ERROR_ACCESS_DENIED) break;
    else if (attempt < 4) Sleep(25 * (attempt + 1)); // a reader has it open; Node blocked here too
  }
  if (!done) {
    DeleteFileW(wt);
    log_line("ERROR", error, path);
  }
  free(wt);
  free(wp);
  free(tmp);
  free(rnd);
  return done;
}

bool file_write_atomic(const char *path, const void *data, size_t n) {
  return write_atomic(path, data, n, "Could not replace file");
}

bool json_write_atomic(const char *path, const Jv *v) {
  char *payload = jv_stringify(v, 2);
  bool ok = write_atomic(path, payload, strlen(payload), "Could not save JSON");
  free(payload);
  return ok;
}

extern int rt_file_locks_held;

struct FileLock {
  HANDLE h;
};

FileLock *flock_acquire(const char *target) {
  char *dir = path_dirname(target);
  mkdirs(dir);
  free(dir);
  char *lock = xasprintf("%s.lock", target);
  uint64_t deadline = mono_ms() + 5000;
  HANDLE h = INVALID_HANDLE_VALUE;
  for (;;) {
    // The handle, with no sharing, is the lock. Windows releases it on exit.
    h = open_w(lock, GENERIC_WRITE, 0, OPEN_ALWAYS);
    if (h != INVALID_HANDLE_VALUE) break;
    DWORD err = GetLastError();
    if (err != ERROR_SHARING_VIOLATION || mono_ms() >= deadline) break;
    if (rt_holding() && !rt_file_locks_held) rt_sleep(20);
    else Sleep(20);
  }
  free(lock);
  if (h == INVALID_HANDLE_VALUE) {
    log_line("ERROR", "Could not acquire file lock", target);
    return NULL;
  }
  FileLock *l = xmalloc(sizeof *l);
  l->h = h;
  rt_file_locks_held++;
  return l;
}

void flock_release(FileLock *l) {
  if (!l) return;
  CloseHandle(l->h);
  rt_file_locks_held--;
  free(l);
}

// ---- log ----

static unsigned g_logWrites;

void log_line(const char *level, const char *message, const char *extra) {
  int64_t at = now_ms();
  char *ts = iso_time(at);
  char *line = xasprintf("[%s] [%s] %s%s%s\n", ts, level, message, extra ? " " : "", extra ? extra : "");
  char *file = data_path("gateway.log");
  if (g_logWrites++ % 100 == 0 && file_size(file) > 2 * 1024 * 1024) {
    char *old = xasprintf("%s.1", file);
    wchar_t *wf = u8_to_w(file), *wo = u8_to_w(old);
    MoveFileExW(wf, wo, MOVEFILE_REPLACE_EXISTING);
    free(wf);
    free(wo);
    free(old);
  }
  file_append(file, line);
  // Like console.log in the Node gateway: the launcher / tests read stdout. (Not in mcp-stdio,
  // where stdout carries the protocol.)
  if (log_echo) {
    fprintf(strcmp(level, "ERROR") == 0 ? stderr : stdout, "[qq-gateway] %s%s%s\n", message, extra ? " " : "", extra ? extra : "");
    fflush(stdout);
  }
  if (log_listener) log_listener(level, message, extra, at);
  free(file);
  free(line);
  free(ts);
}

void logf_(const char *level, const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  char *msg = xvasprintf(fmt, ap);
  va_end(ap);
  log_line(level, msg, NULL);
  free(msg);
}

// ---- .env ----

Jv *env_parse_file(const char *path) {
  Jv *out = jv_obj();
  char *raw = file_read(path, NULL);
  if (!raw) return out;
  char *p = raw;
  if ((unsigned char)p[0] == 0xEF && (unsigned char)p[1] == 0xBB && (unsigned char)p[2] == 0xBF) p += 3;
  while (*p) {
    char *eol = p + strcspn(p, "\n");
    char *rawLine = xstrndup(p, (size_t)(eol - p));
    char *line = str_trim(rawLine);
    free(rawLine);
    p = *eol ? eol + 1 : eol;
    char *eq = strchr(line, '=');
    if (line[0] && line[0] != '#' && eq && eq != line) {
      *eq = 0;
      char *key = str_trim(line), *val = str_trim(eq + 1);
      size_t n = strlen(val);
      if (n >= 2 && ((val[0] == '"' && val[n - 1] == '"') || (val[0] == '\'' && val[n - 1] == '\''))) {
        memmove(val, val + 1, n - 2);
        val[n - 2] = 0;
      }
      jv_sets(out, key, val);
      free(key);
      free(val);
    }
    free(line);
  }
  free(raw);
  return out;
}
