// Silent local CLI scanner (claude, dsh, agy, node).
// Inspects the process PATH, the latest Windows user/machine registry Path
// (so freshly installed tools work without restarting Explorer), and common
// Windows install locations (npm, nvm4w, fnm, Volta, pnpm, Scoop, Bun, official
// installers). Uses only Win32 filesystem and registry APIs: no subprocesses.
#include "cli_detect.h"
#include "fsx.h"
#include "rt.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

typedef struct {
  bool found;
  char *path;   // heap
  char *source; // static literal: "config" | "path" | "registry-path" | "detected"
} Probe;

typedef struct {
  Probe claude, deepseek, agy, node;
  int64_t scannedAt;
} ScanResult;

static ScanResult g_cache;
static bool g_scanned;
static bool g_scanning;
static RtSignal g_scanSig;
static bool g_sigInit;

static void probe_free(Probe *p) {
  free(p->path);
  p->path = NULL;
  p->source = NULL;
  p->found = false;
}

static void scan_result_free(ScanResult *r) {
  probe_free(&r->claude);
  probe_free(&r->deepseek);
  probe_free(&r->agy);
  probe_free(&r->node);
}

static bool probe_set(Probe *p, char *heapPath, const char *source) {
  if (!heapPath || !*heapPath) {
    free(heapPath);
    return false;
  }
  free(p->path);
  p->path = heapPath;
  p->source = (char *)source;
  p->found = true;
  return true;
}

static char *env_heap(const char *key) {
  wchar_t *wk = u8_to_w(key);
  DWORD n = GetEnvironmentVariableW(wk, NULL, 0);
  char *out = NULL;
  if (n > 1) {
    wchar_t *w = xmalloc(n * sizeof(wchar_t));
    if (GetEnvironmentVariableW(wk, w, n) > 0) out = w_to_u8(w);
    free(w);
  }
  free(wk);
  return out;
}

static char *search_path_heap(const wchar_t *name) {
  wchar_t found[MAX_PATH * 2];
  DWORD n = SearchPathW(NULL, name, NULL, (DWORD)(sizeof found / sizeof *found), found, NULL);
  if (!n || n >= sizeof found / sizeof *found) return NULL;
  return w_to_u8(found);
}

static char *reg_path_heap(HKEY root, const wchar_t *subkey) {
  DWORD bytes = 0;
  if (RegGetValueW(root, subkey, L"Path", RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ, NULL, NULL, &bytes) != ERROR_SUCCESS || bytes <= sizeof(wchar_t))
    return NULL;
  wchar_t *raw = xcalloc(bytes / sizeof(wchar_t) + 2, sizeof(wchar_t));
  if (RegGetValueW(root, subkey, L"Path", RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ, NULL, raw, &bytes) != ERROR_SUCCESS) {
    free(raw);
    return NULL;
  }
  DWORD expLen = ExpandEnvironmentStringsW(raw, NULL, 0);
  wchar_t *expanded = NULL;
  if (expLen > 1 && expLen < 65536) {
    expanded = xcalloc(expLen + 2, sizeof(wchar_t));
    if (!ExpandEnvironmentStringsW(raw, expanded, expLen)) {
      free(expanded);
      expanded = NULL;
    }
  }
  char *out = w_to_u8(expanded ? expanded : raw);
  free(expanded);
  free(raw);
  return out;
}

typedef struct {
  char **dirs;
  size_t len, cap;
} DirList;

static void dirlist_free(DirList *l) {
  for (size_t i = 0; i < l->len; i++) free(l->dirs[i]);
  free(l->dirs);
  *l = (DirList){0};
}

static void dirlist_add(DirList *l, const char *raw) {
  if (!raw || !*raw) return;
  char *d = str_trim(raw);
  size_t n = strlen(d);
  if (n >= 2 && d[0] == '"' && d[n - 1] == '"') {
    memmove(d, d + 1, n - 2);
    d[n - 2] = 0;
    n -= 2;
  }
  while (n > 3 && (d[n - 1] == '\\' || d[n - 1] == '/')) d[--n] = 0;
  if (!*d || !dir_exists(d)) {
    free(d);
    return;
  }
  for (size_t i = 0; i < l->len; i++) {
    if (_stricmp(l->dirs[i], d) == 0) {
      free(d);
      return;
    }
  }
  if (l->len == l->cap) l->dirs = xrealloc(l->dirs, (l->cap = l->cap ? l->cap * 2 : 32) * sizeof *l->dirs);
  l->dirs[l->len++] = d;
}

static void dirlist_add_path_str(DirList *l, const char *pathEnv) {
  if (!pathEnv || !*pathEnv) return;
  const char *p = pathEnv;
  while (*p) {
    const char *semi = strchr(p, ';');
    char *seg = semi ? xstrndup(p, (size_t)(semi - p)) : xstrdup(p);
    dirlist_add(l, seg);
    free(seg);
    p = semi ? semi + 1 : p + strlen(p);
  }
}

// Resolve a .cmd shim to its underlying JS entry if present next to it.
static char *resolve_dsh_from_dir(const char *dir) {
  char *js = path_join(dir, "node_modules\\@deepseek-ai\\dsh\\lib\\bin.js");
  if (file_exists(js)) return js;
  free(js);
  char *exe = path_join(dir, "dsh.exe");
  if (file_exists(exe)) return exe;
  free(exe);
  char *cmd = path_join(dir, "dsh.cmd");
  if (file_exists(cmd)) return cmd;
  free(cmd);
  return NULL;
}

static char *resolve_claude_from_dir(const char *dir) {
  char *exe = path_join(dir, "claude.exe");
  if (file_exists(exe)) return exe;
  free(exe);
  char *cmd = path_join(dir, "claude.cmd");
  if (file_exists(cmd)) return cmd;
  free(cmd);
  char *js = path_join(dir, "node_modules\\@anthropic-ai\\claude-code\\cli.js");
  if (file_exists(js)) return js;
  free(js);
  return NULL;
}

static char *resolve_agy_from_dir(const char *dir) {
  char *exe = path_join(dir, "agy.exe");
  if (file_exists(exe)) return exe;
  free(exe);
  char *cmd = path_join(dir, "agy.cmd");
  if (file_exists(cmd)) return cmd;
  free(cmd);
  return NULL;
}

static char *resolve_node_from_dir(const char *dir) {
  char *exe = path_join(dir, "node.exe");
  if (file_exists(exe)) return exe;
  free(exe);
  return NULL;
}

static int cmp_str_desc(const void *a, const void *b) {
  return _stricmp(*(const char *const *)b, *(const char *const *)a);
}

// Lists immediate subdirectories of `parent` whose names start with 'v' or a digit, newest-looking first.
static void add_version_subdirs(DirList *out, const char *parent, const char *suffix) {
  if (!parent || !*parent || !dir_exists(parent)) return;
  char *pattern = path_join(parent, "*");
  wchar_t *wpat = u8_to_w(pattern);
  free(pattern);
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(wpat, &fd);
  free(wpat);
  if (h == INVALID_HANDLE_VALUE) return;
  char **names = NULL;
  size_t n = 0, cap = 0;
  do {
    if (!(fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) continue;
    if (fd.cFileName[0] == L'.') continue;
    wchar_t c = fd.cFileName[0];
    if (!(c == L'v' || c == L'V' || (c >= L'0' && c <= L'9'))) continue;
    if (n == cap) names = xrealloc(names, (cap = cap ? cap * 2 : 16) * sizeof *names);
    names[n++] = w_to_u8(fd.cFileName);
  } while (FindNextFileW(h, &fd));
  FindClose(h);
  if (n > 1) qsort(names, n, sizeof *names, cmp_str_desc);
  for (size_t i = 0; i < n; i++) {
    char *sub = path_join(parent, names[i]);
    if (suffix && *suffix) {
      char *full = path_join(sub, suffix);
      dirlist_add(out, full);
      free(full);
    } else {
      dirlist_add(out, sub);
    }
    free(sub);
    free(names[i]);
  }
  free(names);
}

static bool try_path_dsh(Probe *out) {
  char *exe = search_path_heap(L"dsh.exe");
  if (exe) return probe_set(out, exe, "path");
  char *cmd = search_path_heap(L"dsh.cmd");
  if (!cmd) return false;
  char *dir = path_dirname(cmd);
  char *js = path_join(dir, "node_modules\\@deepseek-ai\\dsh\\lib\\bin.js");
  free(dir);
  if (file_exists(js)) {
    free(cmd);
    return probe_set(out, js, "path");
  }
  free(js);
  return probe_set(out, cmd, "path");
}

static bool try_path_claude(Probe *out) {
  char *exe = search_path_heap(L"claude.exe");
  if (exe) return probe_set(out, exe, "path");
  char *cmd = search_path_heap(L"claude.cmd");
  if (cmd) return probe_set(out, cmd, "path");
  return false;
}

static bool try_path_agy(Probe *out) {
  char *exe = search_path_heap(L"agy.exe");
  if (exe) return probe_set(out, exe, "path");
  char *cmd = search_path_heap(L"agy.cmd");
  if (cmd) return probe_set(out, cmd, "path");
  return false;
}

static bool try_dirs(const DirList *dirs, char *(*resolver)(const char *), const char *source, Probe *out) {
  for (size_t i = 0; i < dirs->len; i++) {
    char *hit = resolver(dirs->dirs[i]);
    if (hit) return probe_set(out, hit, source);
  }
  return false;
}

static void add_joined(DirList *l, const char *base, const char *rel) {
  if (!base || !*base) return;
  char *p = path_join(base, rel);
  dirlist_add(l, p);
  free(p);
}

// Pure read-only filesystem/registry scan; runs outside the GIL so it never stalls UI or gateway I/O.
static ScanResult scan_unlocked(void) {
  ScanResult res = {0};

  // 1. Current process PATH (fastest path when user's shell/system PATH is already up to date).
  try_path_claude(&res.claude);
  try_path_dsh(&res.deepseek);
  try_path_agy(&res.agy);
  char *pathNode = search_path_heap(L"node.exe");
  if (pathNode) probe_set(&res.node, pathNode, "path");

  // 2. Latest Windows registry Path (catches tools installed after Explorer started).
  DirList regDirs = {0};
  char *userPath = reg_path_heap(HKEY_CURRENT_USER, L"Environment");
  char *sysPath = reg_path_heap(HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment");
  dirlist_add_path_str(&regDirs, userPath);
  dirlist_add_path_str(&regDirs, sysPath);
  free(userPath);
  free(sysPath);

  if (!res.claude.found) try_dirs(&regDirs, resolve_claude_from_dir, "registry-path", &res.claude);
  if (!res.deepseek.found) try_dirs(&regDirs, resolve_dsh_from_dir, "registry-path", &res.deepseek);
  if (!res.agy.found) try_dirs(&regDirs, resolve_agy_from_dir, "registry-path", &res.agy);
  if (!res.node.found) try_dirs(&regDirs, resolve_node_from_dir, "registry-path", &res.node);
  dirlist_free(&regDirs);

  // 3. Common Windows install directories (official installers, npm, nvm4w, fnm, Volta, pnpm, Scoop, Bun).
  char *home = env_heap("USERPROFILE");
  char *appdata = env_heap("APPDATA");
  char *local = env_heap("LOCALAPPDATA");
  char *pf = env_heap("ProgramFiles");
  char *nvmHome = env_heap("NVM_HOME");
  char *nvmSymlink = env_heap("NVM_SYMLINK");
  char *fnmDir = env_heap("FNM_DIR");

  if (!res.claude.found) {
    DirList d = {0};
    add_joined(&d, home, ".local\\bin");
    add_joined(&d, home, ".claude\\local");
    add_joined(&d, home, ".claude\\local\\node_modules\\.bin");
    add_joined(&d, local, "Programs\\claude");
    add_joined(&d, local, "Programs\\claude-code");
    add_joined(&d, appdata, "npm");
    add_joined(&d, local, "Volta\\bin");
    add_joined(&d, local, "pnpm");
    add_joined(&d, home, "scoop\\shims");
    add_joined(&d, home, ".bun\\bin");
    dirlist_add(&d, nvmSymlink);
    dirlist_add(&d, "C:\\nvm4w\\nodejs");
    add_joined(&d, pf, "nodejs");
    add_version_subdirs(&d, nvmHome, NULL);
    if (local) {
      char *p = path_join(local, "nvm");
      add_version_subdirs(&d, p, NULL);
      free(p);
    }
    if (appdata) {
      char *p = path_join(appdata, "nvm");
      add_version_subdirs(&d, p, NULL);
      free(p);
      char *fnm = path_join(appdata, "fnm\\node-versions");
      add_version_subdirs(&d, fnm, "installation");
      free(fnm);
    }
    if (fnmDir) {
      char *fnm = path_join(fnmDir, "node-versions");
      add_version_subdirs(&d, fnm, "installation");
      free(fnm);
    }
    try_dirs(&d, resolve_claude_from_dir, "detected", &res.claude);
    dirlist_free(&d);
  }

  if (!res.deepseek.found) {
    DirList d = {0};
    add_joined(&d, appdata, "npm");
    add_joined(&d, local, "pnpm\\global\\5");
    add_joined(&d, local, "pnpm");
    add_joined(&d, local, "Volta\\bin");
    add_joined(&d, home, "scoop\\shims");
    add_joined(&d, home, ".bun\\bin");
    add_joined(&d, home, ".local\\bin");
    dirlist_add(&d, nvmSymlink);
    dirlist_add(&d, "C:\\nvm4w\\nodejs");
    add_joined(&d, pf, "nodejs");
    add_version_subdirs(&d, nvmHome, NULL);
    if (local) {
      char *p = path_join(local, "nvm");
      add_version_subdirs(&d, p, NULL);
      free(p);
    }
    if (appdata) {
      char *p = path_join(appdata, "nvm");
      add_version_subdirs(&d, p, NULL);
      free(p);
      char *fnm = path_join(appdata, "fnm\\node-versions");
      add_version_subdirs(&d, fnm, "installation");
      free(fnm);
    }
    if (fnmDir) {
      char *fnm = path_join(fnmDir, "node-versions");
      add_version_subdirs(&d, fnm, "installation");
      free(fnm);
    }
    try_dirs(&d, resolve_dsh_from_dir, "detected", &res.deepseek);
    dirlist_free(&d);
  }

  if (!res.agy.found) {
    DirList d = {0};
    add_joined(&d, local, "agy\\bin");
    add_joined(&d, local, "Programs\\Antigravity\\bin");
    add_joined(&d, local, "Programs\\Antigravity\\resources\\app\\bin");
    add_joined(&d, local, "Programs\\agy");
    add_joined(&d, home, ".local\\bin");
    add_joined(&d, home, ".gemini\\antigravity\\bin");
    add_joined(&d, appdata, "npm");
    add_joined(&d, home, "scoop\\shims");
    try_dirs(&d, resolve_agy_from_dir, "detected", &res.agy);
    dirlist_free(&d);
  }

  if (!res.node.found) {
    DirList d = {0};
    dirlist_add(&d, nvmSymlink);
    dirlist_add(&d, "C:\\nvm4w\\nodejs");
    add_joined(&d, pf, "nodejs");
    add_joined(&d, local, "Volta\\bin");
    add_joined(&d, home, "scoop\\shims");
    add_version_subdirs(&d, nvmHome, NULL);
    if (local) {
      char *p = path_join(local, "nvm");
      add_version_subdirs(&d, p, NULL);
      free(p);
    }
    if (appdata) {
      char *p = path_join(appdata, "nvm");
      add_version_subdirs(&d, p, NULL);
      free(p);
      char *fnm = path_join(appdata, "fnm\\node-versions");
      add_version_subdirs(&d, fnm, "installation");
      free(fnm);
    }
    if (fnmDir) {
      char *fnm = path_join(fnmDir, "node-versions");
      add_version_subdirs(&d, fnm, "installation");
      free(fnm);
    }
    try_dirs(&d, resolve_node_from_dir, "detected", &res.node);
    dirlist_free(&d);
  }

  free(home);
  free(appdata);
  free(local);
  free(pf);
  free(nvmHome);
  free(nvmSymlink);
  free(fnmDir);

  res.scannedAt = now_ms();
  return res;
}

static void ensure_sig(void) {
  if (!g_sigInit) {
    rt_signal_init(&g_scanSig);
    g_sigInit = true;
  }
}

extern int rt_file_locks_held;

static void run_scan(bool logSummary) {
  ensure_sig();
  bool canYield = rt_file_locks_held == 0;
  if (canYield) {
    while (g_scanning) {
      uint64_t seen = g_scanSig.gen;
      rt_wait(&g_scanSig, seen, 5000);
      if (g_scanned && !logSummary) return;
    }
  } else if (g_scanned) {
    return;
  }
  g_scanning = true;
  if (canYield) rt_yield_begin();
  ScanResult fresh = scan_unlocked();
  if (canYield) rt_yield_end();
  scan_result_free(&g_cache);
  g_cache = fresh;
  g_scanned = true;
  g_scanning = false;
  rt_signal(&g_scanSig);
  if (logSummary) {
    Jv *ex = jv_obj();
    jv_setb(ex, "claude", g_cache.claude.found);
    jv_setb(ex, "deepseek", g_cache.deepseek.found);
    jv_setb(ex, "agy", g_cache.agy.found);
    char *s = tkeep(jv_stringify(ex, 0));
    jv_free(ex);
    log_line("INFO", "Scanned local AI CLIs", s);
  }
}

static bool g_bootedScan;

static void boot_scan_task(void *unused) {
  (void)unused;
  run_scan(true);
}

void cli_detect_boot(void) {
  if (g_bootedScan) return;
  g_bootedScan = true;
  ensure_sig();
  rt_spawn("cli-scan", boot_scan_task, NULL);
}

void cli_detect_rescan(void) {
  run_scan(false);
}

static void ensure_scanned(void) {
  if (!g_scanned) run_scan(false);
}

static bool explicit_exists(const char *spec) {
  if (!spec || !*spec) return false;
  if (file_exists(spec)) return true;
  wchar_t *w = u8_to_w(spec);
  wchar_t found[MAX_PATH * 2];
  DWORD n = SearchPathW(NULL, w, NULL, (DWORD)(sizeof found / sizeof *found), found, NULL);
  free(w);
  return n > 0 && n < sizeof found / sizeof *found;
}

char *cli_detect_resolve(const char *backend, const Config *cfg) {
  if (str_eq(backend, "claude")) {
    if (cfg && *cfg->claudeBin) return tdup(cfg->claudeBin);
    ensure_scanned();
    return tdup(g_cache.claude.found ? g_cache.claude.path : "claude");
  }
  if (str_eq(backend, "deepseek")) {
    if (cfg && *cfg->dshBin) return tdup(cfg->dshBin);
    ensure_scanned();
    return tdup(g_cache.deepseek.found ? g_cache.deepseek.path : "dsh");
  }
  if (str_eq(backend, "agy")) {
    if (cfg && *cfg->agyBin) return tdup(cfg->agyBin);
    ensure_scanned();
    return tdup(g_cache.agy.found ? g_cache.agy.path : "agy");
  }
  return tdup(backend ? backend : "");
}

char *cli_detect_node(const char *scriptPath) {
  if (scriptPath && *scriptPath) {
    const char *nm = strstr(scriptPath, "\\node_modules\\");
    if (!nm) nm = strstr(scriptPath, "/node_modules/");
    if (nm && nm > scriptPath) {
      char *prefix = tndup(scriptPath, (size_t)(nm - scriptPath));
      char *sibling = tkeep(path_join(prefix, "node.exe"));
      if (file_exists(sibling)) return sibling;
    }
  }
  ensure_scanned();
  return tdup(g_cache.node.found ? g_cache.node.path : "node");
}

const char *cli_detect_default_model(const Config *cfg) {
  // Explicit *_BIN overrides keep test harnesses and custom setups deterministic.
  if (cfg && *cfg->claudeBin) return "claude-code-sonnet-high";
  if (cfg && *cfg->dshBin) return "deepseek-flash-high";
  if (cfg && *cfg->agyBin) return "gemini-4-neon-high";
  ensure_scanned();
  if (g_cache.claude.found) return "claude-code-sonnet-high";
  if (g_cache.deepseek.found) return "deepseek-flash-high";
  if (g_cache.agy.found) return "gemini-4-neon-high";
  return "claude-code-sonnet-high";
}

static Jv *probe_json(const char *explicitBin, const Probe *detected) {
  Jv *o = jv_obj();
  if (explicitBin && *explicitBin) {
    jv_setb(o, "available", explicit_exists(explicitBin));
    jv_sets(o, "path", explicitBin);
    jv_sets(o, "source", "config");
  } else {
    jv_setb(o, "available", detected->found);
    jv_sets(o, "path", detected->found && detected->path ? detected->path : "");
    jv_sets(o, "source", detected->found && detected->source ? detected->source : "");
  }
  return o;
}

Jv *cli_detect_status_json(const Config *cfg) {
  ensure_scanned();
  const Config *c = cfg ? cfg : config_load();
  Jv *st = state_read();
  const char *custom = jv_gets(st, "defaultModel", "");
  const char *autoDef = cli_detect_default_model(c);
  char *eff = effective_model(st, c, NULL);
  Jv *o = jv_obj();
  jv_set(o, "claude", probe_json(c->claudeBin, &g_cache.claude));
  jv_set(o, "deepseek", probe_json(c->dshBin, &g_cache.deepseek));
  jv_set(o, "agy", probe_json(c->agyBin, &g_cache.agy));
  jv_sets(o, "defaultModel", eff);
  jv_sets(o, "defaultModelLabel", format_model_label(eff));
  jv_sets(o, "defaultModelBackend", backend_of(eff));
  jv_setb(o, "defaultModelCustom", *custom != 0);
  jv_sets(o, "autoDefaultModel", autoDef);
  jv_sets(o, "autoDefaultModelLabel", format_model_label(autoDef));
  jv_setn(o, "scannedAt", (double)g_cache.scannedAt);
  jv_free(st);
  return o;
}
