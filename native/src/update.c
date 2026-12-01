#include "update.h"
#include "fsx.h"
#include "net.h"
#include "rt.h"
#include "version.h"
#include <bcrypt.h>
#include <stdlib.h>
#include <string.h>

#define REPOSITORY "Alnale/QQ-BOT-BRIDGE"
#define RELEASE_API "https://api.github.com/repos/" REPOSITORY "/releases/latest"
#define DOWNLOAD_BASE "https://github.com/" REPOSITORY "/releases/download/"
#define ASSET_NAME "QQBot.exe"
#define UPDATE_DIR ".qqbot-update"
#define UPDATE_LIMIT (32u * 1024 * 1024)
#define CHECK_INTERVAL (6u * 60 * 60 * 1000)

static bool g_enabled = true, g_busy;
static const char *g_status = "idle";
static int64_t g_checkedAt;

static char *join(const char *parent, const char *name) { return tkeep(path_join(parent, name)); }

static char *module_file(void) {
  wchar_t path[1024];
  DWORD n = GetModuleFileNameW(NULL, path, ARRAYSIZE(path));
  return n && n < ARRAYSIZE(path) ? tkeep(w_to_u8(path)) : NULL;
}

static const char *install_dir(void) {
  const char *exe = module_file();
  if (!exe || _stricmp(tkeep(path_basename(exe)), "QQBot.exe")) return NULL;
  const char *dir = tkeep(path_dirname(exe));
  return str_ends(dir, "\\native\\out") ? NULL : dir;
}

static bool version_parts(const char *tag, unsigned parts[3]) {
  for (size_t i = 0; i < 3; i++) {
    size_t n = strspn(tag, "0123456789");
    if (!n || n > 8 || (n > 1 && *tag == '0')) return false;
    parts[i] = strtoul(tag, NULL, 10);
    tag += n;
    if (*tag != (i == 2 ? '\0' : '.')) return false;
    if (i < 2) tag++;
  }
  return true;
}

static bool newer(const char *tag, bool *valid) {
  unsigned installed[3], available[3];
  *valid = *tag == 'v' && version_parts(tag + 1, available) && version_parts(QQBOT_RELEASE_VERSION, installed);
  if (!*valid) return false;
  for (size_t i = 0; i < 3; i++) if (installed[i] != available[i]) return available[i] > installed[i];
  return false;
}

static bool valid_hash(const char *hash) {
  return strlen(hash) == 64 && strspn(hash, "0123456789abcdefABCDEF") == 64;
}

static char *download_url(const char *tag) { return tfmt(DOWNLOAD_BASE "%s/" ASSET_NAME, tag); }

const char *update_select(const Jv *release, Jv **manifest) {
  *manifest = NULL;
  if (!jv_is(release, JV_OBJ)) return "unavailable";
  if (jv_getb(release, "draft") || jv_getb(release, "prerelease")) return "unpublished";
  const char *tag = jv_gets(release, "tag_name", "");
  bool valid;
  if (!newer(tag, &valid)) return valid ? "current" : "unsupported";
  const Jv *assets = jv_get(release, "assets");
  for (size_t i = 0; i < jv_len(assets); i++) {
    const Jv *asset = jv_at(assets, i);
    if (!str_eq(jv_gets(asset, "name", ""), ASSET_NAME) || !str_eq(jv_gets(asset, "state", ""), "uploaded")) continue;
    const char *digest = jv_gets(asset, "digest", "");
    double size = jv_getn(asset, "size", 0);
    if (!str_starts(digest, "sha256:") || !valid_hash(digest + 7) || !(size >= 1 && size <= UPDATE_LIMIT) || size != (size_t)size ||
        !str_eq(jv_gets(asset, "browser_download_url", ""), download_url(tag))) continue;
    *manifest = jv_obj();
    jv_sets(*manifest, "version", tag);
    jv_sets(*manifest, "sha256", digest + 7);
    jv_setn(*manifest, "size", size);
    return "available";
  }
  return "missing-asset";
}

static bool matches_asset(const void *data, size_t n, const Jv *manifest) {
  if (!data || n < sizeof(IMAGE_DOS_HEADER) || n > UPDATE_LIMIT || (double)n != jv_getn(manifest, "size", 0)) return false;
  IMAGE_DOS_HEADER dos;
  memcpy(&dos, data, sizeof dos);
  if (dos.e_magic != IMAGE_DOS_SIGNATURE || dos.e_lfanew < (LONG)sizeof dos ||
      (size_t)dos.e_lfanew > n - sizeof(DWORD) - sizeof(IMAGE_FILE_HEADER)) return false;
  const unsigned char *pe = (const unsigned char *)data + dos.e_lfanew;
  DWORD magic;
  IMAGE_FILE_HEADER header;
  memcpy(&magic, pe, sizeof magic);
  memcpy(&header, pe + sizeof magic, sizeof header);
  if (magic != IMAGE_NT_SIGNATURE || header.Machine != IMAGE_FILE_MACHINE_AMD64 ||
      !(header.Characteristics & IMAGE_FILE_EXECUTABLE_IMAGE) || (header.Characteristics & IMAGE_FILE_DLL)) return false;
  char *hash = hash_hex(BCRYPT_SHA256_ALGORITHM, data, n);
  bool same = hash && _stricmp(hash, jv_gets(manifest, "sha256", "")) == 0;
  free(hash);
  return same;
}

static Jv *pending(const char *dir) {
  Jv *manifest = json_read_file(join(dir, "pending.json"));
  bool valid;
  int64_t size = jv_geti(manifest, "size", 0);
  if (size >= 1 && size <= UPDATE_LIMIT && newer(jv_gets(manifest, "version", ""), &valid) &&
      valid_hash(jv_gets(manifest, "sha256", "")) && file_size(join(dir, "release.exe")) == size) return manifest;
  jv_free(manifest);
  return NULL;
}

static bool verify_file(const char *path, const Jv *manifest) {
  size_t len = 0;
  char *binary = file_read(path, &len);
  bool ok = matches_asset(binary, len, manifest);
  free(binary);
  return ok;
}

static void check_task(void *arg) {
  bool manual = arg != NULL;
  if (g_busy || (!g_enabled && !manual)) return;
  const char *install = install_dir();
  if (!install) { g_status = "unsupported-location"; return; }
  const char *dir = join(install, UPDATE_DIR);
  g_busy = true;
  g_status = "checking";
  HttpReq req = {.url = RELEASE_API, .headers = "Accept: application/vnd.github+json\r\n", .timeout_ms = 15000, .maxResponseBytes = 1024u * 1024};
  HttpResp *response = http_request(&req);
  Jv *manifest = NULL;
  if (response->status == 200) {
    Jv *release = jv_parsen(response->body, response->len);
    g_status = update_select(release, &manifest);
    jv_free(release);
  } else {
    char *remaining = http_resp_header(response, "X-RateLimit-Remaining");
    bool throttled = response->status == 429 || (response->status == 403 && str_eq(remaining, "0"));
    free(remaining);
    g_status = response->status == 404 ? "unpublished" : throttled ? "rate-limited" : "unavailable";
  }
  http_resp_free(response);
  if (manifest && (g_enabled || manual)) {
    const char *tag = jv_gets(manifest, "version", "");
    Jv *old = pending(dir);
    bool reuse = str_eq(tag, jv_gets(old, "version", NULL)) && str_eq(jv_gets(manifest, "sha256", ""), jv_gets(old, "sha256", NULL)) &&
                 verify_file(join(dir, "release.exe"), manifest);
    jv_setb(manifest, "manual", manual || (reuse && jv_getb(old, "manual")));
    jv_free(old);
    g_status = "downloading";
    bool saved = reuse;
    if (!reuse) {
      size_t size = (size_t)jv_getn(manifest, "size", 0);
      HttpReq asset = {.url = download_url(tag), .maxResponseBytes = size, .timeout_ms = 60000};
      HttpResp *body = http_request(&asset);
      saved = (g_enabled || manual) && body->status == 200 && matches_asset(body->body, body->len, manifest) &&
              file_write_atomic(join(dir, "release.exe"), body->body, body->len);
      http_resp_free(body);
    }
    if (saved) saved = json_write_atomic(join(dir, "pending.json"), manifest);
    if (saved) file_remove(join(dir, "install-failed.txt"));
    g_status = saved ? "ready" : "download-failed";
  } else if (str_eq(g_status, "unpublished") || str_eq(g_status, "current") || str_eq(g_status, "unsupported") || str_eq(g_status, "missing-asset")) {
    file_remove(join(dir, "pending.json"));
  }
  jv_free(manifest);
  g_busy = false;
  g_checkedAt = now_ms();
}

static void cleanup_old_backups(const char *dir) {
  wchar_t *pattern = u8_to_w(join(dir, "QQBot.previous-*.exe"));
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(pattern, &fd);
  free(pattern);
  if (h == INVALID_HANDLE_VALUE) return;
  do {
    if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
    char *name = tkeep(w_to_u8(fd.cFileName));
    wchar_t *path = u8_to_w(join(dir, name));
    DeleteFileW(path); // best-effort: still-running companion binaries stay until a later boot
    free(path);
  } while (FindNextFileW(h, &fd));
  FindClose(h);
}

void update_boot(void) {
  Jv *settings = json_read_file(tkeep(data_path("update-settings.json")));
  g_enabled = !jv_has(settings, "automatic") || jv_getb(settings, "automatic");
  jv_free(settings);
  const char *install = install_dir();
  if (!install) { g_status = "unsupported-location"; return; }
  cleanup_old_backups(join(install, UPDATE_DIR));
  rt_after("update-startup", 15000, check_task, NULL);
  rt_every("update-periodic", CHECK_INTERVAL, check_task, NULL);
}

int update_request(const Jv *args, Jv **out) {
  *out = jv_obj();
  const char *action = jv_gets(args, "action", "status");
  if (str_eq(action, "settings")) {
    Jv *settings = jv_obj();
    bool enabled = jv_getb(args, "automatic");
    jv_setb(settings, "automatic", enabled);
    bool saved = jv_is(jv_get(args, "automatic"), JV_BOOL) && json_write_atomic(tkeep(data_path("update-settings.json")), settings);
    jv_free(settings);
    if (!saved) { jv_sets(*out, "error", "无法保存更新设置"); return 500; }
    bool start = enabled && !g_enabled;
    g_enabled = enabled;
    if (start && !g_busy) {
      g_status = "checking";
      rt_spawn("update-enabled", check_task, NULL);
    }
  } else if (str_eq(action, "check")) {
    if (!g_busy) {
      g_status = "checking";
      rt_spawn("update-manual", check_task, (void *)1);
    }
  } else if (!str_eq(action, "status")) {
    jv_sets(*out, "error", "更新操作无效");
    return 400;
  }
  const char *install = install_dir();
  const char *dir = install ? join(install, UPDATE_DIR) : NULL;
  Jv *manifest = dir ? pending(dir) : NULL;
  bool ready = manifest && (g_enabled || jv_getb(manifest, "manual"));
  bool failed = ready && file_exists(join(dir, "install-failed.txt"));
  jv_sets(*out, "version", "v" QQBOT_RELEASE_VERSION);
  const char *state = g_status;
  if (!install) state = "unsupported-location";
  else if (!g_busy && !str_eq(g_status, "checking") && ready) state = failed ? "install-failed" : "ready";
  else if (!ready && str_eq(state, "ready")) state = "idle";
  jv_sets(*out, "state", state);
  jv_setb(*out, "automatic", g_enabled);
  jv_setn(*out, "checkedAt", (double)g_checkedAt);
  if (ready) jv_sets(*out, "pendingVersion", jv_gets(manifest, "version", ""));
  jv_free(manifest);
  return 200;
}

static bool launch_helper(wchar_t *helper) {
  HANDLE parent;
  if (!DuplicateHandle(GetCurrentProcess(), GetCurrentProcess(), GetCurrentProcess(), &parent, SYNCHRONIZE, TRUE, 0)) return false;
  wchar_t *command = u8_to_w(tfmt("update-helper --apply-update %llu", (unsigned long long)(uintptr_t)parent));
  SIZE_T n = 0;
  InitializeProcThreadAttributeList(NULL, 1, 0, &n);
  STARTUPINFOEXW start = {.StartupInfo.cb = sizeof start, .lpAttributeList = n ? xmalloc(n) : NULL};
  bool initialized = n && InitializeProcThreadAttributeList(start.lpAttributeList, 1, 0, &n);
  PROCESS_INFORMATION info;
  bool ok = initialized && UpdateProcThreadAttribute(start.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &parent, sizeof parent, NULL, NULL) &&
            CreateProcessW(helper, command, NULL, NULL, TRUE, EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, NULL, NULL, &start.StartupInfo, &info);
  if (ok) { CloseHandle(info.hThread); CloseHandle(info.hProcess); }
  if (initialized) DeleteProcThreadAttributeList(start.lpAttributeList);
  free(start.lpAttributeList);
  free(command);
  CloseHandle(parent);
  return ok;
}

void update_prepare_exit(void) {
  const char *install = install_dir();
  if (!install || g_busy) return;
  const char *dir = join(install, UPDATE_DIR);
  Jv *manifest = pending(dir);
  if (manifest && (g_enabled || jv_getb(manifest, "manual"))) {
    wchar_t *installed = u8_to_w(module_file()), *helper = u8_to_w(join(dir, "helper.exe"));
    bool ok = CopyFileW(installed, helper, FALSE) && launch_helper(helper);
    if (!ok) {
      static const char message[] = "Could not launch updater";
      file_write(join(dir, "install-failed.txt"), message, sizeof message - 1);
    }
    free(helper);
    free(installed);
  }
  jv_free(manifest);
}

// Windows rejects overwriting a running executable in place (e.g. when a background `QQBot.exe mcp-stdio`
// process is still alive), but allows renaming it on the same volume. Move the old binary aside first,
// then move the verified release into place, rolling back if the second move fails.
static bool replace_executable(const char *dir, const char *release, DWORD *errOut) {
  wchar_t *installed = u8_to_w(join(tkeep(path_dirname(dir)), "QQBot.exe"));
  wchar_t *previous = u8_to_w(join(dir, "QQBot.previous.exe"));
  wchar_t *next = u8_to_w(release);
  wchar_t *backup = NULL;
  DWORD lastErr = 0;
  bool ok = false;

  for (int attempt = 0; attempt < 6; attempt++) {
    if (attempt > 0) Sleep(80);
    if (MoveFileExW(installed, previous, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
      backup = previous;
      break;
    }
    lastErr = GetLastError();
    // If QQBot.previous.exe is itself still running from an earlier update, park this one under a unique name.
    wchar_t *unique = u8_to_w(join(dir, tfmt("QQBot.previous-%lld-%d.exe", (long long)now_ms(), attempt)));
    if (MoveFileExW(installed, unique, MOVEFILE_WRITE_THROUGH)) {
      backup = unique;
      break;
    }
    lastErr = GetLastError();
    free(unique);
    if (lastErr != ERROR_SHARING_VIOLATION && lastErr != ERROR_ACCESS_DENIED) break;
  }

  if (backup) {
    if (MoveFileExW(next, installed, MOVEFILE_WRITE_THROUGH)) {
      ok = true;
    } else {
      lastErr = GetLastError();
      MoveFileExW(backup, installed, MOVEFILE_WRITE_THROUGH);
    }
    if (backup != previous) free(backup);
  }
  if (errOut) *errOut = lastErr;
  free(next);
  free(previous);
  free(installed);
  return ok;
}

int update_apply(const char *parentHandle) {
  const char *exe = module_file();
  if (!exe || _stricmp(tkeep(path_basename(exe)), "helper.exe")) return 2;
  const char *dir = tkeep(path_dirname(exe));
  if (_stricmp(tkeep(path_basename(dir)), UPDATE_DIR) || !*parentHandle || strspn(parentHandle, "0123456789") != strlen(parentHandle)) return 2;
  HANDLE parent = (HANDLE)(uintptr_t)strtoull(parentHandle, NULL, 10);
  DWORD waited = WaitForSingleObject(parent, 60000);
  CloseHandle(parent);
  if (waited != WAIT_OBJECT_0) return 2;
  Jv *manifest = pending(dir);
  if (!manifest) return 1;
  const char *release = join(dir, "release.exe");
  bool ok = verify_file(release, manifest);
  jv_free(manifest);
  DWORD err = 0;
  if (ok) ok = replace_executable(dir, release, &err);
  const char *failure = join(dir, "install-failed.txt");
  if (ok) {
    file_remove(failure);
    file_remove(join(dir, "pending.json"));
    cleanup_old_backups(dir);
  } else {
    char *message = err ? tfmt("Update replacement failed (error %lu)", (unsigned long)err)
                        : tdup("Update verification or replacement failed");
    file_write(failure, message, strlen(message));
  }
  return ok ? 0 : 1;
}
