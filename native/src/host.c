// QQBot.exe without a subcommand: the desktop program.
//   - The bot runs in this process (gateway.c); closing the window keeps it in the tray, and exiting
//     the program stops the bot.
//   - The window is a WebView2 showing the TypeScript UI (ui\src, bundled into out\ui.html and
//     embedded here). The page talks to the management API in-process: window.chrome.webview
//     messages in, PostWebMessageAsJson out. No HTTP and no token on that path.
//   - Tray icon whose dot shows the QQ connection; one instance per data folder; optional start at login.
//
// Threads: this file's window procedure and WebView2 callbacks run on the UI thread, which never takes
// the GIL. Everything that touches the bot runs as a task (rt_spawn) and sends its answer back with
// PostMessage. Page messages carry the page generation, so answers for a page that has since reloaded
// are dropped.
#define COBJMACROS
#include "accounts.h"
#include "backend.h"
#include "cli.h"
#include "base.h"
#include "console.h"
#include "core.h"
#include "credentials_backup.h"
#include "fsx.h"
#include "history.h"
#include "jv.h"
#include "library.h"
#include "mcp.h"
#include "rt.h"
#include "update.h"
#include <ole2.h>
#include <dwmapi.h>
#include <math.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <stdio.h>
#include <string.h>
#include <windowsx.h>
#include "WebView2.h"

static const char UI_HTML[] = {
#embed "../out/ui.html"
    , 0};

static const char HISTORY_HTML[] = {
#embed "../out/history.html"
    , 0};

#define CONTEXT_CLASS L"QQBotContextWnd"
#define APP_TITLE L"QQ Bot"
#define WND_CLASS L"QQBotAppWnd"
#define MUTEX_NAME L"Local\\QQBotApp"
#define RUN_KEY L"Software\\Microsoft\\Windows\\CurrentVersion\\Run"
#define RUN_VALUE L"QQ Bot"
#define IDI_APP 1

enum { WM_TRAY = WM_APP + 1, WM_SHOW_MAIN, WM_HOST_POST, WM_HOST_STATE, WM_HOST_NOTIFY, WM_HOST_COPY, WM_HOST_QUIT, WM_HOST_PICK, WM_CONTEXT_POST,
       WM_HOST_RELOAD };
enum { ID_SHOW = 100, ID_START, ID_RESTART, ID_STOP, ID_AUTOSTART, ID_DATA, ID_LOGFILE, ID_EXIT, ID_STATUSLINE };
enum { TIMER_QUIT = 1 };

typedef enum { ST_STOPPED, ST_BUSY, ST_CONNECTING, ST_LISTENING, ST_ONLINE, ST_ERROR, ST_COUNT } BotState;

// ---- UI thread ----
static HINSTANCE g_inst;
static HWND g_main;
static NOTIFYICONDATAW g_nid;
static HICON g_trayIcons[ST_COUNT];
static UINT g_taskbarCreated;
static BotState g_state = ST_BUSY;
static wchar_t g_botName[64], g_lastError[200];
static char *g_stateJson;   // the last host state from the watcher
static ICoreWebView2Controller *g_controller;
static ICoreWebView2 *g_webview;
static ICoreWebView2Environment *g_environment;
static HWND g_contextWindow;
static ICoreWebView2Controller *g_contextController;
static ICoreWebView2 *g_contextWebview;
static int g_contextGen;
static bool g_contextLoading, g_contextClosing, g_contextReady;
static Jv *g_contextTarget;
static void open_context(const Jv *request);
static void close_context(void);
static bool g_webviewStarted, g_quitting, g_hintShown;
static int g_pageGen;       // bumped whenever the page (re)loads

// ---- tasks (under the GIL) ----
static bool g_booted;
static int g_eventsGen;           // the page generation the event stream serves
static const char *g_busy;        // "start" / "stop" / "restart" while one runs
static char *g_startError;        // why the last start failed
static volatile LONG g_exiting;
static RtSignal g_hostSig;        // wakes the state watcher

static void wait_booted(void) {
  while (!g_booted) rt_sleep(50);
}

// ---------- messages to the UI thread ----------

static void post_ui(UINT msg, WPARAM w, char *heap) {
  if (!PostMessageW(g_main, msg, w, (LPARAM)heap)) free(heap);
}

static void page_reply(UINT message, int gen, Jv *id /*consumed*/, int status, Jv *body /*consumed*/) {
  Jv *o = jv_obj();
  jv_sets(o, "type", "reply");
  jv_set(o, "id", id ? id : jv_null());
  jv_setn(o, "status", status);
  jv_set(o, "body", body ? body : jv_null());
  post_ui(message, (WPARAM)gen, jv_stringify(o, 0));
  jv_free(o);
}

static void reply(int gen, Jv *id, int status, Jv *body) {
  page_reply(WM_HOST_POST, gen, id, status, body);
}

static void notify_ui(const char *title, const char *text) {
  Jv *o = jv_obj();
  jv_sets(o, "title", title);
  jv_sets(o, "text", text);
  post_ui(WM_HOST_NOTIFY, 0, jv_stringify(o, 0));
  jv_free(o);
}

// ---------- the bot's state, for the tray and the page header ----------

// Signed in on the login screen this run (or automatically at start-up): the window shows the app
// itself only then. Signing out stops the bot and brings the login screen back.
static volatile bool g_signedIn;

static bool needs_credentials(void) {
  const Config *cfg = config_load();
  return !*cfg->appId || !*cfg->appSecret;
}

static void on_blocked_c2c_change(void) {
  rt_signal(&g_hostSig);
}

static char *host_state_json(void) {
  Jv *st = state_read(), *gw = jv_get(st, "gateway"), *o = jv_obj();
  const Config *cfg = config_load();
  const char *s = jv_gets(gw, "state", ""), *state;
  bool running = gateway_bot_running();
  bool needsCreds = !*cfg->appId || !*cfg->appSecret;
  if (g_busy) state = "busy";
  else if (!running) state = "stopped";
  else if (str_eq(s, "listening")) state = "listening";
  else if (str_eq(s, "online")) state = "online";
  else if (str_eq(s, "error") || str_eq(s, "waiting_for_secret")) state = "error";
  else state = "connecting";
  jv_sets(o, "type", "host");
  jv_sets(o, "state", state);
  jv_sets(o, "busy", g_busy ? g_busy : "");
  jv_sets(o, "botName", running ? jv_gets(gw, "botName", "") : "");
  jv_sets(o, "lastError", running ? jv_gets(gw, "lastError", "") : "");
  jv_sets(o, "startError", g_startError ? g_startError : "");
  jv_sets(o, "version", GATEWAY_VERSION);
  jv_sets(o, "dataDir", DATA_DIR);
  jv_setb(o, "needsCredentials", needsCreds);
  jv_setb(o, "ownerOpenidMissing", !needsCreds && !*cfg->ownerOpenid);
  Jv *blocked = running ? gateway_blocked_c2c() : NULL;
  jv_set(o, "blockedSender", blocked ? blocked : jv_null());
  Jv *pendingOwner = running ? gateway_pending_owner() : NULL;
  jv_set(o, "pendingOwner", pendingOwner ? pendingOwner : jv_null());
  jv_setb(o, "signedIn", g_signedIn);
  char *out = jv_stringify(o, 0);
  jv_free(o);
  jv_free(st);
  return out;
}

static int64_t state_mtime(void) {
  char *f = data_path("state.json");
  int64_t t = file_mtime_ms(f);
  free(f);
  return t;
}

static void watch_task(void *unused) {
  (void)unused;
  char *last = NULL;
  int64_t lastMtime = -1;
  uint64_t lastSeen = (uint64_t)-1;
  while (!g_exiting) {
    uint64_t seen = g_hostSig.gen;
    int64_t mtime = state_mtime();
    if (seen != lastSeen || mtime != lastMtime) { // nothing changed: skip the read and the post
      lastSeen = seen;
      lastMtime = mtime;
      char *j = host_state_json();
      if (!last || strcmp(last, j)) {
        free(last);
        last = xstrdup(j);
        post_ui(WM_HOST_STATE, 0, j);
      } else {
        free(j);
      }
    }
    tmp_reset();
    rt_wait(&g_hostSig, seen, 1200);
  }
  free(last);
}

static void boot_task(void *unused) {
  (void)unused;
  console_init();
  gateway_on_blocked_change = on_blocked_c2c_change;
  char *why = NULL;
  // automatic sign-in (accounts.c): the bot starts as it always did; without it, the login screen
  // waits for the owner and the bot with it
  bool autoLogin = accounts_boot();
  if (autoLogin && !needs_credentials() && !gateway_bot_start(&why)) {
    g_startError = xstrdup(why);
    notify_ui("机器人没有启动", why);
  }
  g_signedIn = autoLogin && !needs_credentials();
  gateway_boot();
  update_boot();
  g_booted = true;
  watch_task(NULL);
}

// ---------- page requests ----------

typedef struct {
  int gen;
  Jv *msg;
} PageReq;

typedef struct {
  PageReq page;
  char *path;
  bool exporting;
} CredentialTransfer;

static int save_credentials(const Jv *body, Jv **out) {
  if (g_busy || g_exiting) {
    *out = jv_obj();
    jv_sets(*out, "error", "机器人正在执行其他操作，请稍后再保存。");
    return 409;
  }
  bool running = gateway_bot_running();
  g_busy = running ? "restart" : "start";
  int status = console_save_credentials(body, out);
  if (status == 200 && !g_exiting) {
    g_signedIn = true;
    const Config *saved = config_load();
    accounts_sync_owner(saved->appId, saved->ownerOpenid);
    char *why = NULL;
    bool started = running || gateway_bot_start(&why);
    free(g_startError);
    g_startError = started ? NULL : xstrdup(why);
    if (!started) jv_sets(*out, "connectError", why);
    if (running) gateway_credentials_changed();
  }
  g_busy = NULL;
  rt_signal(&g_hostSig);
  return status;
}

static bool valid_owner_text(const char *s) {
  if (!s || !*s || strlen(s) > 256) return false;
  for (const unsigned char *p = (const unsigned char *)s; *p; p++)
    if (*p < 33 || *p > 126) return false;
  return true;
}

static int set_owner_openid(const Jv *body, Jv **out) {
  if (g_busy || g_exiting) {
    *out = jv_obj();
    jv_sets(*out, "error", "机器人正在执行其他操作，请稍后再试。");
    return 409;
  }
  const Config *cfg = config_load();
  if (!*cfg->appId || !*cfg->appSecret) {
    *out = jv_obj();
    jv_sets(*out, "error", "请先配置 QQ 机器人的 AppID 和 AppSecret。");
    return 400;
  }
  const char *owner = ttrim(jv_gets(body, "ownerOpenid", ""));
  if (!valid_owner_text(owner)) {
    *out = jv_obj();
    jv_sets(*out, "error", "主人 OpenID 格式不正确。");
    return 400;
  }
  if (!config_save_credentials(cfg->appId, cfg->appSecret, owner)) {
    *out = jv_obj();
    jv_sets(*out, "error", "无法写入凭证，请检查数据文件夹的写入权限。");
    return 500;
  }
  accounts_sync_owner(cfg->appId, owner);
  gateway_clear_pending_owner();
  bool wantReplay = !jv_has(body, "replay") || jv_getb(body, "replay");
  bool replayed = wantReplay && gateway_replay_blocked_c2c(owner);
  if (!replayed) gateway_clear_blocked_c2c();
  rt_signal(&g_hostSig);
  *out = jv_obj();
  jv_setb(*out, "ok", true);
  jv_sets(*out, "ownerOpenid", owner);
  jv_setb(*out, "replayed", replayed);
  return 200;
}

// An account signed in on the login screen: saved as the credentials in use, and the bot restarted.
static int sign_in(const Jv *draft, Jv **out) {
  int status = save_credentials(draft, out);
  if (status == 200) {
    g_signedIn = true;
    rt_signal(&g_hostSig);
  }
  return status;
}

// Signing out: the bot stops and the window goes back to the login screen.
static int sign_out(Jv **out) {
  *out = jv_obj();
  if (g_busy || g_exiting) {
    jv_sets(*out, "error", "机器人正在执行其他操作，请稍后再试。");
    return 409;
  }
  g_busy = "stop";
  rt_signal(&g_hostSig);
  gateway_bot_stop();
  g_busy = NULL;
  g_signedIn = false;
  rt_signal(&g_hostSig);
  jv_setb(*out, "ok", true);
  return 200;
}

static void wipe_string(Jv *obj, const char *key) {
  Jv *v = jv_get(obj, key);
  if (jv_is(v, JV_STR)) SecureZeroMemory(v->s, strlen(v->s));
}

static void credential_transfer_task(void *arg) {
  static bool active;
  CredentialTransfer *transfer = arg;
  Jv *msg = transfer->page.msg, *out = NULL;
  int status = 200;
  const char *error = NULL;
  wait_booted();
  if (active || g_exiting) {
    status = 409;
    error = "请等待当前操作完成。";
  } else {
    active = true;
    const char *password = jv_gets(msg, "password", NULL);
    if (transfer->exporting) {
      error = credentials_backup_export(transfer->path, password);
    } else {
      Jv *draft;
      error = credentials_backup_import(transfer->path, password, &draft);
      if (!error && jv_getb(msg, "signIn")) {
        // from the login screen: the backup's account is checked with QQ, kept with the others and
        // signed in, as one typed in would be
        for (const char *const *k = (const char *const[]){"remember", "autoLogin", NULL}; *k; k++)
          if (jv_has(msg, *k)) jv_setb(draft, *k, jv_getb(msg, *k));
        status = accounts_request("POST", "/api/accounts/login", draft, &out, sign_in);
      } else if (!error) {
        status = save_credentials(draft, &out);
      }
      wipe_string(draft, "appSecret");
      jv_free(draft);
    }
    active = false;
  }
  wipe_string(msg, "password");
  if (!out) {
    out = jv_obj();
    jv_setb(out, "ok", !error);
    if (error) jv_sets(out, "error", error);
  }
  reply(transfer->page.gen, jv_take(msg, "id"), error && status == 200 ? 400 : status, out);
  jv_free(msg);
  free(transfer->path);
  free(transfer);
}

static void api_task(void *p) {
  PageReq *r = p;
  wait_booted();
  Jv *out;
  const char *path = jv_gets(r->msg, "path", "");
  const Jv *body = jv_get(r->msg, "body");
  const char *method = jv_gets(r->msg, "method", "GET");
  int status;
  if (str_eq(path, "/api/update")) {
    status = update_request(body, &out);
  } else if (str_eq(method, "POST") && str_eq(path, "/api/credentials/save")) {
    status = save_credentials(body, &out);
  } else if (str_eq(method, "POST") && str_eq(path, "/api/credentials/set-owner")) {
    status = set_owner_openid(body, &out);
  } else if (str_eq(method, "POST") && str_eq(path, "/api/credentials/dismiss-blocked")) {
    gateway_clear_blocked_c2c();
    rt_signal(&g_hostSig);
    out = jv_obj();
    jv_setb(out, "ok", true);
    status = 200;
  } else if (str_eq(method, "POST") && str_eq(path, "/api/credentials/reject-owner")) {
    gateway_reject_pending_owner(ttrim(jv_gets(body, "ownerOpenid", "")));
    rt_signal(&g_hostSig);
    out = jv_obj();
    jv_setb(out, "ok", true);
    status = 200;
  } else if (str_eq(method, "POST") && str_eq(path, "/api/credentials/verify")) {
    status = 200;
    out = console_verify_credentials(body);
  } else if (str_eq(method, "POST") && str_eq(path, "/api/accounts/logout")) {
    status = sign_out(&out);
  } else if ((status = accounts_request(method, path, body, &out, sign_in))) {
    // the login screen (accounts.c); signing in goes through save_credentials, which restarts the bot
    if (str_eq(path, "/api/accounts")) jv_setb(out, "signedIn", g_signedIn);
  } else {
    status = console_call(method, path, body, &out);
  }
  reply(r->gen, jv_take(r->msg, "id"), status, out);
  jv_free(r->msg);
  free(r);
}

static void open_library_task(void *p) {
  PageReq *r = p;
  wait_booted();
  // "id" in the page message is the request sequence number; the entry comes in "entryId".
  Jv *args = jv_obj();
  jv_sets(args, "id", jv_gets(r->msg, "entryId", ""));
  Jv *out;
  int status = library_request("get", args, &out);
  jv_free(args);
  if (status == 200) {
    const char *path = jv_gets(out, "file_path", NULL);
    wchar_t *file = path ? u8_to_w(path) : NULL;
    bool opened = false;
    if (file) {
      rt_yield_begin();
      HRESULT co = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
      opened = (INT_PTR)ShellExecuteW(g_main, L"open", file, NULL, NULL, SW_SHOWNORMAL) > 32;
      if (SUCCEEDED(co)) CoUninitialize();
      rt_yield_end();
      free(file);
    }
    jv_free(out);
    out = jv_obj();
    if (!opened) {
      status = 400;
      jv_sets(out, "error", "无法用系统应用打开此文件");
    }
  }
  reply(r->gen, jv_take(r->msg, "id"), status, out);
  jv_free(r->msg);
  free(r);
}

static void bot_task(void *p) {
  PageReq *r = p;
  wait_booted();
  const char *action = jv_gets(r->msg, "action", "");
  bool ok = true;
  char *why = NULL;
  if (g_busy) {
    ok = false;
    why = "上一个操作还没有完成";
  } else if (str_eq(action, "start") || str_eq(action, "stop") || str_eq(action, "restart")) {
    g_busy = str_eq(action, "start") ? "start" : str_eq(action, "stop") ? "stop" : "restart";
    rt_signal(&g_hostSig);
    if (!str_eq(action, "start")) gateway_bot_stop();
    if (!str_eq(action, "stop")) {
      if (needs_credentials()) {
        ok = false;
        why = "请在设置中填写 AppID 和 AppSecret。";
      } else {
        ok = gateway_bot_start(&why);
      }
      free(g_startError);
      g_startError = ok ? NULL : xstrdup(why);
      if (!ok) notify_ui(str_eq(action, "start") ? "启动没有成功" : "重启没有成功", why);
    }
    g_busy = NULL;
    rt_signal(&g_hostSig);
  } else {
    ok = false;
    why = "unknown action";
  }
  Jv *body = jv_obj();
  jv_setb(body, "ok", ok);
  if (why) jv_sets(body, "error", why);
  if (r->gen >= 0) reply(r->gen, jv_take(r->msg, "id"), 200, body);
  else jv_free(body);
  jv_free(r->msg);
  free(r);
}

static bool page_send(void *ctx, const char *event, const char *json) {
  int gen = (int)(intptr_t)ctx;
  if (gen != g_eventsGen || g_exiting) return false;
  post_ui(WM_HOST_POST, (WPARAM)gen, xasprintf("{\"type\":\"event\",\"event\":\"%s\",\"data\":%s}", event, json));
  return true;
}

static bool page_gone(void *ctx) { return (int)(intptr_t)ctx != g_eventsGen || g_exiting; }

static void events_task(void *p) {
  int gen = (int)(intptr_t)p;
  wait_booted();
  if (gen < g_eventsGen) return; // an older page
  g_eventsGen = gen;             // the previous page's stream ends at its next check
  EventSink sink = {page_send, NULL, page_gone, p};
  console_events(&sink);
}

static void token_task(void *unused) {
  (void)unused;
  wait_booted();
  post_ui(WM_HOST_COPY, 0, xstrdup(mcp_token()));
}

static void exit_task(void *unused) {
  (void)unused;
  InterlockedExchange(&g_exiting, 1);
  wait_booted();
  gateway_bot_stop();
  update_prepare_exit();
  PostMessageW(g_main, WM_HOST_QUIT, 0, 0);
}

static void start_bot_action(int gen, Jv *msg /*consumed*/) {
  PageReq *r = xcalloc(1, sizeof *r);
  r->gen = gen;
  r->msg = msg;
  rt_spawn("bot-action", bot_task, r);
}

// ---------- UI thread helpers ----------

static int dpi(void) { return g_main ? (int)GetDpiForWindow(g_main) : 96; }
static int S(int v) { return MulDiv(v, dpi(), 96); }

bool host_autostart_on(void) {
  wchar_t v[MAX_PATH * 2];
  DWORD size = sizeof v;
  return RegGetValueW(HKEY_CURRENT_USER, RUN_KEY, RUN_VALUE, RRF_RT_REG_SZ, NULL, v, &size) == ERROR_SUCCESS;
}

bool host_set_autostart(bool on) {
  HKEY k;
  if (RegCreateKeyExW(HKEY_CURRENT_USER, RUN_KEY, 0, NULL, 0, KEY_SET_VALUE, NULL, &k, NULL) != ERROR_SUCCESS) return false;
  LSTATUS status;
  if (on) {
    wchar_t exe[MAX_PATH], v[MAX_PATH + 32];
    GetModuleFileNameW(NULL, exe, MAX_PATH);
    swprintf(v, ARRAYSIZE(v), L"\"%s\" --autostart", exe);
    status = RegSetValueExW(k, RUN_VALUE, 0, REG_SZ, (const BYTE *)v, (DWORD)((wcslen(v) + 1) * sizeof(wchar_t)));
  } else {
    status = RegDeleteValueW(k, RUN_VALUE);
    if (status == ERROR_FILE_NOT_FOUND) status = ERROR_SUCCESS;
  }
  RegCloseKey(k);
  if (status != ERROR_SUCCESS) return false;
  wchar_t startup[MAX_PATH], legacy[MAX_PATH + 16];
  if (SUCCEEDED(SHGetFolderPathW(NULL, CSIDL_STARTUP, NULL, 0, startup))) {
    swprintf(legacy, ARRAYSIZE(legacy), L"%ls\\QQ Bot.vbs", startup);
    if (!DeleteFileW(legacy) && GetLastError() != ERROR_FILE_NOT_FOUND) return false;
  }
  return true;
}

// ---- the window's theme & UI prefs ----
// The UI preferences kept in data\ui.json: theme ("system" follows Windows, or "light", "dark" and
// "molten"), whether the first-run intro has been completed, and the last version whose update notes
// the page has shown (seenVersion: after an update the page shows what changed since then). The page
// gets them in its <html> tag before it paints and in every host state; the native frame and the
// WebView's backdrop follow theme.
static char g_themePref[16] = "system";
static bool g_introDone = false;
static char g_seenVersion[24] = "";

// "v" and up to three dotted numbers, as GATEWAY_VERSION reads
static bool version_valid(const char *v) {
  size_t n = strlen(v);
  return n >= 2 && n < sizeof g_seenVersion && v[0] == 'v' && strspn(v + 1, "0123456789.") == n - 1;
}

static bool theme_valid(const char *t) {
  return str_eq(t, "system") || str_eq(t, "light") || str_eq(t, "dark") || str_eq(t, "molten");
}

static void theme_load(void) {
  char *f = data_path("ui.json");
  Jv *ui = json_read_file(f);
  free(f);
  const char *t = jv_gets(ui, "theme", "system");
  if (theme_valid(t)) snprintf(g_themePref, sizeof g_themePref, "%s", t);
  g_introDone = jv_getb(ui, "introDone");
  const char *seen = jv_gets(ui, "seenVersion", "");
  if (version_valid(seen)) snprintf(g_seenVersion, sizeof g_seenVersion, "%s", seen);
  jv_free(ui);
}

static void theme_save(void) {
  char *f = data_path("ui.json");
  Jv *ui = json_read_file(f);
  if (!ui) ui = jv_obj();
  jv_sets(ui, "theme", g_themePref);
  jv_setb(ui, "introDone", g_introDone);
  if (*g_seenVersion) jv_sets(ui, "seenVersion", g_seenVersion);
  json_write_atomic(f, ui);
  jv_free(ui);
  free(f);
}

// The page HTML with the chosen theme and intro state in its <html> tag, so the first paint is already ready.
static wchar_t *themed_html(const char *html) {
  const char *at = strstr(html, "<html");
  if (!at) return u8_to_w(html);
  size_t head = (size_t)(at - html) + 5, n = strlen(html);
  char attr[160];
  int a = snprintf(attr, sizeof attr, " data-theme-pref=\"%s\"%s%s", g_themePref, g_introDone ? " data-intro-done=\"1\"" : "",
                   g_signedIn ? " data-signed-in=\"1\"" : "");
  char *out = xmalloc(n + (size_t)a + 1);
  memcpy(out, html, head);
  memcpy(out + head, attr, (size_t)a);
  memcpy(out + head + a, html + head, n - head + 1);
  wchar_t *w = u8_to_w(out);
  free(out);
  return w;
}

static bool dark_mode(void) {
  DWORD v = 1, size = sizeof v;
  RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", L"AppsUseLightTheme", RRF_RT_REG_DWORD, NULL, &v,
               &size);
  return v == 0;
}

static void apply_theme(void) {
  bool molten = str_eq(g_themePref, "molten");
  BOOL dark = str_eq(g_themePref, "system") ? dark_mode() : !str_eq(g_themePref, "light");
  DwmSetWindowAttribute(g_main, 20 /*DWMWA_USE_IMMERSIVE_DARK_MODE*/, &dark, sizeof dark);
  if (g_controller) {
    ICoreWebView2Controller2 *c2 = NULL;
    if (SUCCEEDED(ICoreWebView2Controller_QueryInterface(g_controller, &IID_ICoreWebView2Controller2, (void **)&c2)) && c2) {
      COREWEBVIEW2_COLOR bg = molten ? (COREWEBVIEW2_COLOR){255, 0x06, 0x01, 0x04}
                              : dark ? (COREWEBVIEW2_COLOR){255, 0x1b, 0x1c, 0x1f}
                                     : (COREWEBVIEW2_COLOR){255, 0xf6, 0xf7, 0xf9};
      ICoreWebView2Controller2_put_DefaultBackgroundColor(c2, bg);
      ICoreWebView2Controller2_Release(c2);
    }
  }
}

static void page_post(const char *json) {
  if (!g_webview) return;
  wchar_t *w = u8_to_w(json);
  ICoreWebView2_PostWebMessageAsJson(g_webview, w);
  free(w);
}

// The host state with what only the UI thread knows (the autostart setting).
static void send_host_state(void) {
  if (!g_stateJson) return;
  Jv *o = jv_parse(g_stateJson);
  if (!o) return;
  jv_setb(o, "autostart", host_autostart_on());
  jv_sets(o, "theme", g_themePref);
  jv_setb(o, "introDone", g_introDone);
  jv_sets(o, "seenVersion", g_seenVersion);
  char *s = jv_stringify(o, 0);
  page_post(s);
  free(s);
  jv_free(o);
}

static void copy_text(const char *text) {
  wchar_t *w = u8_to_w(text);
  if (OpenClipboard(g_main)) {
    EmptyClipboard();
    size_t bytes = (wcslen(w) + 1) * sizeof(wchar_t);
    HGLOBAL g = GlobalAlloc(GMEM_MOVEABLE, bytes);
    if (g) {
      memcpy(GlobalLock(g), w, bytes);
      GlobalUnlock(g);
      if (!SetClipboardData(CF_UNICODETEXT, g)) GlobalFree(g);
    }
    CloseClipboard();
  }
  free(w);
}

static void open_data_dir(void) {
  wchar_t *w = u8_to_w(DATA_DIR);
  ShellExecuteW(NULL, L"open", w, NULL, NULL, SW_SHOWNORMAL);
  free(w);
}

static void open_log_file(void) {
  char *path = data_path("gateway.log");
  wchar_t *w = u8_to_w(path);
  ShellExecuteW(NULL, L"open", L"notepad.exe", w, NULL, SW_SHOWNORMAL);
  free(w);
  free(path);
}

static HRESULT pick_file(const COMDLG_FILTERSPEC *type, const wchar_t *title, bool save, char **file) {
  IFileDialog *picker = NULL;
  HRESULT hr = CoCreateInstance(save ? &CLSID_FileSaveDialog : &CLSID_FileOpenDialog, NULL, CLSCTX_INPROC_SERVER,
                                &IID_IFileDialog, (void **)&picker);
  if (SUCCEEDED(hr)) {
    IFileDialog_SetOptions(picker, FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR |
                                   (save ? FOS_OVERWRITEPROMPT : FOS_FILEMUSTEXIST));
    IFileDialog_SetFileTypes(picker, 1, type);
    if (title) {
      IFileDialog_SetTitle(picker, title);
      IFileDialog_SetDefaultExtension(picker, CREDENTIALS_BACKUP_EXT);
    }
    if (save) IFileDialog_SetFileName(picker, L"QQBot");
    hr = IFileDialog_Show(picker, g_main);
    if (SUCCEEDED(hr)) {
      IShellItem *selected = NULL;
      hr = IFileDialog_GetResult(picker, &selected);
      if (SUCCEEDED(hr)) {
        LPWSTR path = NULL;
        hr = IShellItem_GetDisplayName(selected, SIGDN_FILESYSPATH, &path);
        if (SUCCEEDED(hr)) *file = w_to_u8(path);
        CoTaskMemFree(path);
        IShellItem_Release(selected);
      }
    }
    IFileDialog_Release(picker);
  }
  return hr;
}

static void pick_page_file(int gen, Jv *msg) {
  static bool pickerOpen;
  bool credentials = str_eq(jv_gets(msg, "kind", ""), "credentials-transfer");
  bool exporting = credentials && str_eq(jv_gets(msg, "action", ""), "export");
  bool video = str_eq(jv_gets(msg, "mediaKind", ""), "video");
  const COMDLG_FILTERSPEC types[] = {
    {L"图片", L"*.png;*.jpg;*.jpeg;*.gif;*.webp;*.bmp;*.avif"},
    {L"视频", L"*.mp4;*.m4v;*.mov;*.avi;*.mkv;*.webm"},
    {L"QQ Bot 凭证备份", L"*." CREDENTIALS_BACKUP_EXT},
  };
  char *file = NULL;
  HRESULT hr = E_FAIL;
  if (!pickerOpen) {
    pickerOpen = true;
    const wchar_t *title = credentials ? (exporting ? L"导出 QQ Bot 凭证" : L"导入 QQ Bot 凭证") : NULL;
    hr = pick_file(&types[credentials ? 2 : video ? 1 : 0], title, exporting, &file);
    pickerOpen = false;
  }
  if (credentials && file && gen == g_pageGen && !g_quitting) {
    CredentialTransfer *transfer = xmalloc(sizeof *transfer);
    *transfer = (CredentialTransfer){{gen, msg}, file, exporting};
    rt_spawn("credentials-transfer", credential_transfer_task, transfer);
    return;
  }
  Jv *out = jv_obj();
  bool cancelled = hr == HRESULT_FROM_WIN32(ERROR_CANCELLED);
  bool ok = SUCCEEDED(hr) || cancelled;
  if (file && !credentials) jv_set(out, "file_path", jv_str_own(file));
  else free(file);
  if (cancelled && credentials) jv_setb(out, "cancelled", true);
  if (!ok) jv_sets(out, "error", "无法打开文件选择窗口。");
  wipe_string(msg, "password");
  reply(gen, jv_take(msg, "id"), ok ? 200 : 500, out);
  jv_free(msg);
}

// ---------- tray ----------

// 32-bit icon with a status dot and a white ring, drawn into the icon's own pixels so its transparency
// is kept.
static HICON make_dot_icon(HICON base, int size, COLORREF color) {
  int w = size, h = size;
  BITMAPINFO bi = {0};
  bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bi.bmiHeader.biWidth = w;
  bi.bmiHeader.biHeight = -h;
  bi.bmiHeader.biPlanes = 1;
  bi.bmiHeader.biBitCount = 32;
  bi.bmiHeader.biCompression = BI_RGB;
  void *bits = NULL;
  HDC dc = GetDC(NULL);
  HBITMAP color32 = CreateDIBSection(dc, &bi, DIB_RGB_COLORS, &bits, NULL, 0);
  memset(bits, 0, (size_t)w * h * 4);
  ICONINFO ii;
  if (base && GetIconInfo(base, &ii)) {
    BITMAP bm;
    GetObject(ii.hbmColor, sizeof bm, &bm);
    if (bm.bmWidth == w && bm.bmHeight == h) GetDIBits(dc, ii.hbmColor, 0, h, bits, &bi, DIB_RGB_COLORS);
    DeleteObject(ii.hbmColor);
    DeleteObject(ii.hbmMask);
  }
  ReleaseDC(NULL, dc);
  BYTE *px = bits;
  double r = w * 0.25, ring = w >= 32 ? 2.0 : 1.2, cx = w - r - ring, cy = h - r - ring;
  BYTE cr = GetRValue(color), cg = GetGValue(color), cb = GetBValue(color);
  for (int y = 0; y < h; y++) {
    for (int x = 0; x < w; x++) {
      double d = hypot(x + 0.5 - cx, y + 0.5 - cy);
      double outer = fmin(fmax(r + ring + 0.5 - d, 0), 1);
      double inner = fmin(fmax(r + 0.5 - d, 0), 1);
      if (outer <= 0) continue;
      BYTE *p = px + ((size_t)y * w + x) * 4; // B G R A
      double a = p[3] / 255.0;
      for (int k = 0; k < 3; k++) p[k] = (BYTE)(p[k] * a * (1 - outer) + 255 * outer);
      p[0] = (BYTE)(p[0] * (1 - inner) + cb * inner);
      p[1] = (BYTE)(p[1] * (1 - inner) + cg * inner);
      p[2] = (BYTE)(p[2] * (1 - inner) + cr * inner);
      p[3] = (BYTE)fmax(fmax(p[3], outer * 255), inner * 255);
    }
  }
  int maskBytes = ((w + 15) / 16) * 2 * h;
  void *zeros = xcalloc(1, (size_t)maskBytes);
  HBITMAP mask = CreateBitmap(w, h, 1, 1, zeros);
  free(zeros);
  ICONINFO ni = {TRUE, 0, 0, mask, color32};
  HICON icon = CreateIconIndirect(&ni);
  DeleteObject(mask);
  DeleteObject(color32);
  return icon;
}

static void build_icons(void) {
  static const COLORREF dot[ST_COUNT] = {
      [ST_STOPPED] = RGB(150, 152, 160), [ST_BUSY] = RGB(64, 140, 255), [ST_CONNECTING] = RGB(240, 168, 30),
      [ST_LISTENING] = RGB(240, 168, 30), [ST_ONLINE] = RGB(36, 190, 104),   [ST_ERROR] = RGB(228, 72, 72),
  };
  int size = GetSystemMetricsForDpi(SM_CXSMICON, (UINT)dpi());
  HICON base = NULL;
  if (FAILED(LoadIconWithScaleDown(g_inst, MAKEINTRESOURCEW(IDI_APP), size, size, &base)) || !base) base = LoadIconW(NULL, (LPCWSTR)IDI_APPLICATION);
  for (int i = 0; i < ST_COUNT; i++) {
    if (g_trayIcons[i]) DestroyIcon(g_trayIcons[i]);
    g_trayIcons[i] = make_dot_icon(base, size, dot[i]);
  }
  DestroyIcon(base);
}

static const wchar_t *state_text(void) {
  switch (g_state) {
    case ST_ONLINE: return L"已连接 QQ";
    case ST_LISTENING: return L"Webhook 已监听，等待 QQ 事件";
    case ST_CONNECTING: return L"正在连接 QQ";
    case ST_BUSY: return L"正在处理";
    case ST_ERROR: return L"出错了";
    default: return L"机器人没有运行";
  }
}

static void update_tray(bool add) {
  g_nid.hIcon = g_trayIcons[g_state];
  if (g_botName[0] && g_state == ST_ONLINE) swprintf(g_nid.szTip, ARRAYSIZE(g_nid.szTip), L"%s：%s（%s）", APP_TITLE, state_text(), g_botName);
  else swprintf(g_nid.szTip, ARRAYSIZE(g_nid.szTip), L"%s：%s", APP_TITLE, state_text());
  g_nid.uFlags = NIF_ICON | NIF_TIP | NIF_MESSAGE | NIF_SHOWTIP;
  if (add) {
    Shell_NotifyIconW(NIM_ADD, &g_nid);
    g_nid.uVersion = NOTIFYICON_VERSION_4;
    Shell_NotifyIconW(NIM_SETVERSION, &g_nid);
  } else {
    Shell_NotifyIconW(NIM_MODIFY, &g_nid);
  }
}

static void balloon(const wchar_t *title, const wchar_t *text, bool error) {
  NOTIFYICONDATAW n = g_nid;
  n.uFlags = NIF_INFO;
  n.dwInfoFlags = error ? NIIF_ERROR : NIIF_INFO;
  wcsncpy(n.szInfoTitle, title, ARRAYSIZE(n.szInfoTitle) - 1);
  wcsncpy(n.szInfo, text, ARRAYSIZE(n.szInfo) - 1);
  Shell_NotifyIconW(NIM_MODIFY, &n);
}

static void apply_state(const char *json) {
  Jv *o = jv_parse(json);
  const char *s = jv_gets(o, "state", "");
  g_state = str_eq(s, "online") ? ST_ONLINE : str_eq(s, "listening") ? ST_LISTENING : str_eq(s, "connecting") ? ST_CONNECTING : str_eq(s, "error") ? ST_ERROR : str_eq(s, "busy") ? ST_BUSY : ST_STOPPED;
  wchar_t *w = u8_to_w(jv_gets(o, "botName", ""));
  wcsncpy(g_botName, w, ARRAYSIZE(g_botName) - 1);
  free(w);
  w = u8_to_w(jv_gets(o, "lastError", ""));
  wcsncpy(g_lastError, w, ARRAYSIZE(g_lastError) - 1);
  free(w);
  jv_free(o);
  update_tray(false);
}

static void bot_command(const char *action) {
  Jv *msg = jv_obj();
  jv_sets(msg, "action", action);
  start_bot_action(-1, msg);
}

static bool confirm_stop(void) {
  return MessageBoxW(g_main, L"停止后机器人不再回复 QQ 消息，常驻的 CLI 进程也会一起关闭。确定停止吗？", APP_TITLE,
                     MB_OKCANCEL | MB_ICONQUESTION | MB_DEFBUTTON2) == IDOK;
}

static void begin_exit(void) {
  if (g_quitting) return;
  g_quitting = true;
  Shell_NotifyIconW(NIM_DELETE, &g_nid);
  ShowWindow(g_main, SW_HIDE);
  SetTimer(g_main, TIMER_QUIT, 8000, NULL); // in case stopping hangs
  rt_spawn("exit", exit_task, NULL);
}

static void tray_menu(int x, int y) {
  HMENU m = CreatePopupMenu();
  wchar_t line[160];
  if (g_botName[0] && g_state == ST_ONLINE) swprintf(line, ARRAYSIZE(line), L"%s（%s）", state_text(), g_botName);
  else wcsncpy(line, state_text(), ARRAYSIZE(line) - 1), line[ARRAYSIZE(line) - 1] = 0;
  AppendMenuW(m, MF_STRING | MF_GRAYED, ID_STATUSLINE, line);
  AppendMenuW(m, MF_SEPARATOR, 0, NULL);
  AppendMenuW(m, MF_STRING, ID_SHOW, L"打开 QQ Bot");
  SetMenuDefaultItem(m, ID_SHOW, FALSE);
  AppendMenuW(m, MF_SEPARATOR, 0, NULL);
  bool running = g_state != ST_STOPPED, busy = g_state == ST_BUSY;
  AppendMenuW(m, MF_STRING | (!running && !busy ? 0 : MF_GRAYED), ID_START, L"启动机器人");
  AppendMenuW(m, MF_STRING | (running && !busy ? 0 : MF_GRAYED), ID_RESTART, L"重启机器人");
  AppendMenuW(m, MF_STRING | (running && !busy ? 0 : MF_GRAYED), ID_STOP, L"停止机器人");
  AppendMenuW(m, MF_SEPARATOR, 0, NULL);
  AppendMenuW(m, MF_STRING | (host_autostart_on() ? MF_CHECKED : 0), ID_AUTOSTART, L"登录 Windows 时自动启动");
  AppendMenuW(m, MF_STRING, ID_DATA, L"打开数据文件夹");
  AppendMenuW(m, MF_STRING, ID_LOGFILE, L"用记事本查看网关日志");
  AppendMenuW(m, MF_SEPARATOR, 0, NULL);
  AppendMenuW(m, MF_STRING, ID_EXIT, L"退出（机器人也会停止）");
  SetForegroundWindow(g_main);
  TrackPopupMenu(m, TPM_RIGHTBUTTON | (GetSystemMetrics(SM_MENUDROPALIGNMENT) ? TPM_RIGHTALIGN : TPM_LEFTALIGN), x, y, 0, g_main, NULL);
  PostMessageW(g_main, WM_NULL, 0, 0);
  DestroyMenu(m);
}

// ---------- WebView2 ----------

// COM callback objects: static, so AddRef / Release do nothing.
#define HANDLER(Iface, invoke)                                                                                   \
  static HRESULT STDMETHODCALLTYPE Iface##_qi(Iface *self, REFIID riid, void **out) {                           \
    if (IsEqualIID(riid, &IID_IUnknown) || IsEqualIID(riid, &IID_##Iface)) return *out = self, S_OK;            \
    return *out = NULL, E_NOINTERFACE;                                                                           \
  }                                                                                                              \
  static ULONG STDMETHODCALLTYPE Iface##_ref(Iface *self) { return (void)self, 1; }                             \
  static Iface##Vtbl Iface##_vtbl = {Iface##_qi, Iface##_ref, Iface##_ref, invoke};                             \
  static Iface Iface##_obj = {&Iface##_vtbl};

// Keep the transition image in memory and reply only to the page that requested it.
typedef struct {
  ICoreWebView2CapturePreviewCompletedHandler handler;
  ULONG refs;
  IStream *stream;
  int gen;
  Jv *id;
} HelpCapture;

static ULONG STDMETHODCALLTYPE help_capture_addref(ICoreWebView2CapturePreviewCompletedHandler *handler) {
  return ++((HelpCapture *)handler)->refs;
}

static ULONG STDMETHODCALLTYPE help_capture_release(ICoreWebView2CapturePreviewCompletedHandler *handler) {
  HelpCapture *capture = (HelpCapture *)handler;
  ULONG refs = --capture->refs;
  if (!refs) {
    if (capture->stream) IStream_Release(capture->stream);
    jv_free(capture->id);
    free(capture);
  }
  return refs;
}

static HRESULT STDMETHODCALLTYPE help_capture_query(ICoreWebView2CapturePreviewCompletedHandler *handler, REFIID iid, void **out) {
  *out = NULL;
  if (!IsEqualIID(iid, &IID_IUnknown) && !IsEqualIID(iid, &IID_ICoreWebView2CapturePreviewCompletedHandler)) return E_NOINTERFACE;
  help_capture_addref(handler);
  *out = handler;
  return S_OK;
}

static HRESULT STDMETHODCALLTYPE help_capture_done(ICoreWebView2CapturePreviewCompletedHandler *handler, HRESULT result) {
  HelpCapture *capture = (HelpCapture *)handler;
  if (capture->gen != g_pageGen || g_quitting) return S_OK;
  Jv *image = NULL;
  STATSTG stat;
  HGLOBAL memory;
  if (SUCCEEDED(result) && SUCCEEDED(IStream_Stat(capture->stream, &stat, STATFLAG_NONAME)) && stat.cbSize.QuadPart > 0 &&
      stat.cbSize.QuadPart <= 8 * 1024 * 1024 && SUCCEEDED(GetHGlobalFromStream(capture->stream, &memory))) {
    const void *data = GlobalLock(memory);
    if (data) {
      image = jv_str_own(base64_encode(data, (size_t)stat.cbSize.QuadPart, false));
      GlobalUnlock(memory);
    }
  }
  reply(capture->gen, capture->id, image ? 200 : 503, image);
  capture->id = NULL;
  return S_OK;
}

static ICoreWebView2CapturePreviewCompletedHandlerVtbl helpCaptureVtbl = {
    help_capture_query, help_capture_addref, help_capture_release, help_capture_done};

static void capture_help_frame(Jv *id) {
  HelpCapture *capture = xcalloc(1, sizeof *capture);
  capture->handler.lpVtbl = &helpCaptureVtbl;
  capture->refs = 1;
  capture->gen = g_pageGen;
  capture->id = id;
  HRESULT hr = g_webview && !g_quitting ? CreateStreamOnHGlobal(NULL, TRUE, &capture->stream) : E_FAIL;
  if (SUCCEEDED(hr))
    hr = ICoreWebView2_CapturePreview(g_webview, COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG, capture->stream, &capture->handler);
  if (FAILED(hr)) help_capture_done(&capture->handler, hr);
  help_capture_release(&capture->handler);
}

static void on_page_message(const char *json) {
  Jv *msg = jv_parse(json);
  if (!msg) return;
  const char *kind = jv_gets(msg, "kind", "");
  if (str_eq(kind, "ready")) {
    int gen = ++g_pageGen;
    send_host_state();
    rt_spawn("page-events", events_task, (void *)(intptr_t)gen);
  } else if (str_eq(kind, "help-capture")) {
    capture_help_frame(jv_take(msg, "id"));
  } else if (str_eq(kind, "library-pick") || str_eq(kind, "credentials-transfer")) {
    // The modal Windows picker must run after the WebView callback has returned.
    if (PostMessageW(g_main, WM_HOST_PICK, (WPARAM)g_pageGen, (LPARAM)msg)) msg = NULL;
    else {
      Jv *out = jv_obj();
      jv_sets(out, "error", "无法打开文件选择窗口。");
      wipe_string(msg, "password");
      reply(g_pageGen, jv_take(msg, "id"), 500, out);
    }
  } else if (str_eq(kind, "api") || str_eq(kind, "library-open")) {
    PageReq *r = xcalloc(1, sizeof *r);
    r->gen = g_pageGen;
    r->msg = msg;
    msg = NULL;
    rt_spawn("page-api", str_eq(kind, "api") ? api_task : open_library_task, r);
  } else if (str_eq(kind, "bot")) {
    start_bot_action(g_pageGen, msg);
    msg = NULL;
  } else if (str_eq(kind, "copy")) {
    copy_text(jv_gets(msg, "text", ""));
  } else if (str_eq(kind, "copy-token")) {
    rt_spawn("copy-token", token_task, NULL);
  } else if (str_eq(kind, "autostart")) {
    host_set_autostart(jv_getb(msg, "on"));
    send_host_state();
  } else if (str_eq(kind, "theme")) {
    const char *t = jv_gets(msg, "theme", "");
    if (theme_valid(t) && !str_eq(t, g_themePref)) {
      snprintf(g_themePref, sizeof g_themePref, "%s", t);
      theme_save();
      apply_theme();
    }
    send_host_state();
  } else if (str_eq(kind, "intro-done")) {
    if (!g_introDone) {
      g_introDone = true;
      theme_save();
    }
  } else if (str_eq(kind, "seen-version")) {
    const char *v = jv_gets(msg, "version", "");
    if (version_valid(v) && !str_eq(v, g_seenVersion)) {
      snprintf(g_seenVersion, sizeof g_seenVersion, "%s", v);
      theme_save();
    }
  } else if (str_eq(kind, "open-context")) {
    open_context(msg);
  } else if (str_eq(kind, "open")) {
    if (str_eq(jv_gets(msg, "what", ""), "log")) open_log_file();
    else open_data_dir();
  } else if (str_eq(kind, "exit")) {
    begin_exit();
  }
  jv_free(msg);
}

static HRESULT STDMETHODCALLTYPE on_web_message(ICoreWebView2WebMessageReceivedEventHandler *self, ICoreWebView2 *sender,
                                                ICoreWebView2WebMessageReceivedEventArgs *args) {
  (void)self, (void)sender;
  LPWSTR source = NULL;
  if (FAILED(ICoreWebView2WebMessageReceivedEventArgs_get_Source(args, &source)) || !source) return S_OK;
  bool local = !wcscmp(source, L"about:blank");
  CoTaskMemFree(source);
  if (!local) return S_OK;
  LPWSTR w = NULL;
  if (SUCCEEDED(ICoreWebView2WebMessageReceivedEventArgs_get_WebMessageAsJson(args, &w)) && w) {
    char *u = w_to_u8(w);
    CoTaskMemFree(w);
    on_page_message(u);
    free(u);
  }
  return S_OK;
}
HANDLER(ICoreWebView2WebMessageReceivedEventHandler, on_web_message)

static void resize_webview(void) {
  if (!g_controller) return;
  RECT rc;
  GetClientRect(g_main, &rc);
  ICoreWebView2Controller_put_Bounds(g_controller, rc);
}

static void configure_webview(ICoreWebView2 *webview) {
  ICoreWebView2Settings *s = NULL;
  if (SUCCEEDED(ICoreWebView2_get_Settings(webview, &s)) && s) {
    bool dev = getenv("QQBOT_DEVTOOLS") != NULL;
    ICoreWebView2Settings_put_AreDefaultContextMenusEnabled(s, dev);
    ICoreWebView2Settings_put_AreDevToolsEnabled(s, dev);
    ICoreWebView2Settings_put_IsStatusBarEnabled(s, FALSE);
    ICoreWebView2Settings_put_IsZoomControlEnabled(s, FALSE);
    ICoreWebView2Settings_Release(s);
  }
}
 
static void map_asset_folder(ICoreWebView2 *view, const char *host, const char *folder) {
  ICoreWebView2_3 *assets = NULL;
  if (FAILED(ICoreWebView2_QueryInterface(view, &IID_ICoreWebView2_3, (void **)&assets))) return;
  wchar_t *wideHost = u8_to_w(host), *wideFolder = u8_to_w(folder);
  ICoreWebView2_3_SetVirtualHostNameToFolderMapping(assets, wideHost, wideFolder, COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_DENY_CORS);
  free(wideFolder);
  free(wideHost);
  ICoreWebView2_3_Release(assets);
}

static void map_library_assets(ICoreWebView2 *view) {
  char *folder = data_path("library");
  mkdirs(folder);
  map_asset_folder(view, LIBRARY_ASSET_HOST, folder);
  free(folder);
}

static void send_context_target(void) {
  if (!g_contextReady || !g_contextTarget || !g_contextWebview) return;
  char *json = jv_stringify(g_contextTarget, 0);
  wchar_t *wide = u8_to_w(json);
  ICoreWebView2_PostWebMessageAsJson(g_contextWebview, wide);
  free(wide);
  free(json);
}

static void context_query(void *p) {
  PageReq *request = p;
  wait_booted();
  Jv *out;
  int status = history_view(jv_get(request->msg, "body"), &out);
  page_reply(WM_CONTEXT_POST, request->gen, jv_take(request->msg, "id"), status, out);
  jv_free(request->msg);
  free(request);
}

static HRESULT STDMETHODCALLTYPE on_context_message(ICoreWebView2WebMessageReceivedEventHandler *self, ICoreWebView2 *sender,
                                                    ICoreWebView2WebMessageReceivedEventArgs *args) {
  (void)self;
  if (sender != g_contextWebview || !g_contextTarget) return S_OK;
  LPWSTR w = NULL;
  if (FAILED(ICoreWebView2WebMessageReceivedEventArgs_get_WebMessageAsJson(args, &w)) || !w) return S_OK;
  char *json = w_to_u8(w);
  CoTaskMemFree(w);
  Jv *msg = jv_parse(json);
  free(json);
  const char *kind = jv_gets(msg, "kind", "");
  if (str_eq(kind, "context-ready")) {
    g_contextReady = true;
    send_context_target();
  } else if (str_eq(kind, "context-backend")) {
    const char *backend = jv_gets(msg, "backend", "");
    if (str_eq(backend, "agy") || str_eq(backend, "claude") || str_eq(backend, "deepseek")) {
      jv_sets(g_contextTarget, "backend", backend);
      send_context_target();
    }
  } else if (str_eq(kind, "api") && str_eq(jv_gets(msg, "path", ""), "/api/context")) {
    Jv *body = jv_child(msg, "body");
    jv_sets(body, "chatKey", jv_gets(g_contextTarget, "chatKey", ""));
    jv_sets(body, "backend", jv_gets(g_contextTarget, "backend", ""));
    PageReq *request = xcalloc(1, sizeof *request);
    request->gen = g_contextGen;
    request->msg = msg;
    msg = NULL;
    rt_spawn("session-context", context_query, request);
  }
  jv_free(msg);
  return S_OK;
}

static ICoreWebView2WebMessageReceivedEventHandlerVtbl contextMessageVtbl = {
    ICoreWebView2WebMessageReceivedEventHandler_qi,
    ICoreWebView2WebMessageReceivedEventHandler_ref,
    ICoreWebView2WebMessageReceivedEventHandler_ref,
    on_context_message,
};
static ICoreWebView2WebMessageReceivedEventHandler contextMessageHandler = {&contextMessageVtbl};

static void resize_context(void) {
  if (!g_contextController) return;
  RECT bounds;
  GetClientRect(g_contextWindow, &bounds);
  ICoreWebView2Controller_put_Bounds(g_contextController, bounds);
}

static void close_context(void) {
  if (!g_contextWindow) return;
  if (g_contextLoading) {
    g_contextClosing = true;
    ShowWindow(g_contextWindow, SW_HIDE);
  } else {
    DestroyWindow(g_contextWindow);
  }
}

static LRESULT CALLBACK context_proc(HWND window, UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_SIZE: resize_context(); return 0;
    case WM_CLOSE: close_context(); return 0;
    case WM_GETMINMAXINFO: {
      MINMAXINFO *info = (MINMAXINFO *)lp;
      info->ptMinTrackSize.x = 450;
      info->ptMinTrackSize.y = 330;
      return 0;
    }
    case WM_DESTROY:
      if (g_contextController) {
        ICoreWebView2Controller_Close(g_contextController);
        ICoreWebView2Controller_Release(g_contextController);
        g_contextController = NULL;
      }
      if (g_contextWebview) {
        ICoreWebView2_Release(g_contextWebview);
        g_contextWebview = NULL;
      }
      jv_free(g_contextTarget);
      g_contextTarget = NULL;
      g_contextWindow = NULL;
      g_contextReady = false;
      ++g_contextGen;
      return 0;
  }
  return DefWindowProcW(window, msg, wp, lp);
}

static HRESULT STDMETHODCALLTYPE on_context_controller(ICoreWebView2CreateCoreWebView2ControllerCompletedHandler *self, HRESULT hr,
                                                       ICoreWebView2Controller *controller) {
  (void)self;
  g_contextLoading = false;
  if (g_contextClosing || FAILED(hr) || !controller) {
    if (controller) ICoreWebView2Controller_Close(controller);
    close_context();
    if (!g_contextClosing) MessageBoxW(g_main, L"无法打开会话上下文窗口。", APP_TITLE, MB_ICONERROR);
    return S_OK;
  }
  g_contextController = controller;
  ICoreWebView2Controller_AddRef(controller);
  ICoreWebView2Controller_get_CoreWebView2(controller, &g_contextWebview);
  if (!g_contextWebview) { close_context(); return S_OK; }
  configure_webview(g_contextWebview);
  map_asset_folder(g_contextWebview, HISTORY_ATTACHMENT_HOST, MEDIA_DIR);
  map_library_assets(g_contextWebview);
  EventRegistrationToken tok;
  ICoreWebView2_add_WebMessageReceived(g_contextWebview, &contextMessageHandler, &tok);
  resize_context();
  ICoreWebView2Controller_put_IsVisible(controller, TRUE);
  wchar_t *html = themed_html(HISTORY_HTML);
  ICoreWebView2_NavigateToString(g_contextWebview, html);
  free(html);
  return S_OK;
}

static void navigate_main(void) {
  wchar_t *html = themed_html(UI_HTML);
  ICoreWebView2_NavigateToString(g_webview, html);
  free(html);
}

static HRESULT STDMETHODCALLTYPE on_process_failed(ICoreWebView2ProcessFailedEventHandler *self, ICoreWebView2 *sender,
                                                   ICoreWebView2ProcessFailedEventArgs *args) {
  COREWEBVIEW2_PROCESS_FAILED_KIND kind;
  if (g_quitting || sender != g_webview || FAILED(ICoreWebView2ProcessFailedEventArgs_get_ProcessFailedKind(args, &kind)) ||
      kind != COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED)
    return S_OK;
  // Recover on the next window message, outside the WebView2 callback. Cap retries if the
  // renderer crashes during startup so the tray and the gateway stay available.
  static ULONGLONG lastReload;
  ULONGLONG now = GetTickCount64();
  if (!lastReload || now - lastReload >= 10000) {
    lastReload = now;
    ++g_pageGen;
    PostMessageW(g_main, WM_HOST_RELOAD, 0, 0);
  }
  return S_OK;
}
HANDLER(ICoreWebView2ProcessFailedEventHandler, on_process_failed)

static HRESULT STDMETHODCALLTYPE on_controller(ICoreWebView2CreateCoreWebView2ControllerCompletedHandler *self, HRESULT err,
                                               ICoreWebView2Controller *controller) {
  (void)self;
  if (FAILED(err) || !controller) {
    wchar_t t[160];
    swprintf(t, ARRAYSIZE(t), L"界面没有打开（WebView2 错误 0x%08lx）。机器人仍在托盘里运行。", (unsigned long)err);
    MessageBoxW(g_main, t, APP_TITLE, MB_ICONERROR);
    return S_OK;
  }
  g_controller = controller;
  ICoreWebView2Controller_AddRef(controller);
  ICoreWebView2Controller_get_CoreWebView2(controller, &g_webview);
  configure_webview(g_webview);
  EventRegistrationToken tok;
  ICoreWebView2_add_WebMessageReceived(g_webview, &ICoreWebView2WebMessageReceivedEventHandler_obj, &tok);
  ICoreWebView2_add_ProcessFailed(g_webview, &ICoreWebView2ProcessFailedEventHandler_obj, &tok);
  map_library_assets(g_webview);
  apply_theme();
  resize_webview();
  ICoreWebView2Controller_put_IsVisible(controller, IsWindowVisible(g_main));
  navigate_main();
  return S_OK;
}
HANDLER(ICoreWebView2CreateCoreWebView2ControllerCompletedHandler, on_controller)

static ICoreWebView2CreateCoreWebView2ControllerCompletedHandlerVtbl contextControllerVtbl = {
    ICoreWebView2CreateCoreWebView2ControllerCompletedHandler_qi,
    ICoreWebView2CreateCoreWebView2ControllerCompletedHandler_ref,
    ICoreWebView2CreateCoreWebView2ControllerCompletedHandler_ref,
    on_context_controller,
};
static ICoreWebView2CreateCoreWebView2ControllerCompletedHandler contextControllerHandler = {&contextControllerVtbl};

static void open_context(const Jv *request) {
  if (!g_environment || g_quitting) return;
  const char *chat = jv_gets(request, "chatKey", ""), *backend = jv_gets(request, "backend", "");
  if ((!str_starts(chat, "c2c:") && !str_starts(chat, "group:")) ||
      (!str_eq(backend, "agy") && !str_eq(backend, "claude") && !str_eq(backend, "deepseek"))) return;
  if (g_contextWindow && str_eq(chat, jv_gets(g_contextTarget, "chatKey", "")) &&
      str_eq(backend, jv_gets(g_contextTarget, "backend", ""))) {
    g_contextClosing = false;
    ShowWindow(g_contextWindow, SW_RESTORE);
    SetForegroundWindow(g_contextWindow);
    return;
  }
  if (!g_contextWindow) {
    UINT d = g_main ? GetDpiForWindow(g_main) : GetDpiForSystem();
    if (!d) d = 96;
    // At least 3x the previous 840x620 area, DPI-scaled and clamped to the monitor's work area.
    int w = MulDiv(1620, (int)d, 96), h = MulDiv(1060, (int)d, 96);
    int x = CW_USEDEFAULT, y = CW_USEDEFAULT;
    HMONITOR mon = MonitorFromWindow(g_main ? g_main : GetDesktopWindow(), MONITOR_DEFAULTTONEAREST);
    MONITORINFO mi = {.cbSize = sizeof mi};
    if (mon && GetMonitorInfoW(mon, &mi)) {
      int workW = mi.rcWork.right - mi.rcWork.left;
      int workH = mi.rcWork.bottom - mi.rcWork.top;
      int maxW = workW * 92 / 100, maxH = workH * 92 / 100;
      if (w > maxW) w = maxW;
      if (h > maxH) h = maxH;
      if (w < 960 && maxW >= 960) w = 960;
      if (h < 700 && maxH >= 700) h = 700;
      x = mi.rcWork.left + (workW - w) / 2;
      y = mi.rcWork.top + (workH - h) / 2;
    }
    g_contextWindow = CreateWindowExW(0, CONTEXT_CLASS, L"会话上下文 - QQ Bot", WS_OVERLAPPEDWINDOW,
                                      x, y, w, h, NULL, NULL, g_inst, NULL);
    if (!g_contextWindow) return;
  }
  jv_free(g_contextTarget);
  g_contextTarget = jv_obj();
  jv_sets(g_contextTarget, "type", "session-context");
  jv_sets(g_contextTarget, "title", jv_gets(request, "title", ""));
  jv_sets(g_contextTarget, "chatKey", chat);
  jv_sets(g_contextTarget, "backend", backend);
  g_contextClosing = false;
  ShowWindow(g_contextWindow, SW_RESTORE);
  SetForegroundWindow(g_contextWindow);
  if (g_contextController) {
    send_context_target();
    return;
  }
  if (g_contextLoading) return;
  g_contextLoading = true;
  HRESULT hr = ICoreWebView2Environment_CreateCoreWebView2Controller(g_environment, g_contextWindow,
      &contextControllerHandler);
  if (FAILED(hr)) on_context_controller(NULL, hr, NULL);
}

static HRESULT STDMETHODCALLTYPE on_environment(ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler *self, HRESULT err,
                                                ICoreWebView2Environment *env) {
  (void)self;
  if (FAILED(err) || !env) return on_controller(NULL, FAILED(err) ? err : E_FAIL, NULL);
  g_environment = env;
  ICoreWebView2Environment_AddRef(g_environment);
  ICoreWebView2Environment_CreateCoreWebView2Controller(env, g_main, &ICoreWebView2CreateCoreWebView2ControllerCompletedHandler_obj);
  return S_OK;
}
HANDLER(ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler, on_environment)

static void work_around_clip_animation_crash(void) {
  wchar_t *version = NULL;
  HRESULT hr = GetAvailableCoreWebView2BrowserVersionString(NULL, &version);
  const bool affected = SUCCEEDED(hr) && version && wcsncmp(version, L"156.", 4) == 0;
  CoTaskMemFree(version);
  if (!affected) return;

  // Blink 156 can break in pre-paint when a composited clip outlives its page.
  // Keep CSS clipping on the main thread in this app's WebView profile.
  static const wchar_t name[] = L"WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";
  static const wchar_t option[] = L" --disable-features=CompositeClipPathAnimation";
  DWORD existing = GetEnvironmentVariableW(name, NULL, 0);
  wchar_t *args = xcalloc((size_t)existing + ARRAYSIZE(option), sizeof(*args));
  if (existing) GetEnvironmentVariableW(name, args, existing);
  wcscat(args, option);
  SetEnvironmentVariableW(name, args);
  free(args);
}

static void start_webview(void) {
  // The browser profile lives under %LOCALAPPDATA%\QQBot, not next to the exe.
  wchar_t *local = NULL, folder[MAX_PATH];
  folder[0] = 0;
  if (SUCCEEDED(SHGetKnownFolderPath(&FOLDERID_LocalAppData, 0, NULL, &local))) swprintf(folder, MAX_PATH, L"%s\\QQBot\\WebView2", local);
  CoTaskMemFree(local);
  work_around_clip_animation_crash();
  HRESULT hr = CreateCoreWebView2EnvironmentWithOptions(NULL, folder[0] ? folder : NULL, NULL, &ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler_obj);
  if (FAILED(hr)) on_environment(NULL, hr, NULL);
}

static void show_main(void) {
  ShowWindow(g_main, IsIconic(g_main) ? SW_RESTORE : SW_SHOW);
  SetForegroundWindow(g_main);
  if (!g_webviewStarted) {
    g_webviewStarted = true;
    start_webview();
  } else if (g_controller) {
    ICoreWebView2Controller_put_IsVisible(g_controller, TRUE);
  }
}

// ---------- window ----------

static LRESULT CALLBACK wnd_proc(HWND h, UINT msg, WPARAM wp, LPARAM lp) {
  if (msg == g_taskbarCreated && g_taskbarCreated) { // Explorer restarted
    update_tray(true);
    return 0;
  }
  switch (msg) {
    case WM_SIZE:
      resize_webview();
      return 0;
    case WM_GETMINMAXINFO: {
      MINMAXINFO *mm = (MINMAXINFO *)lp;
      mm->ptMinTrackSize.x = S(980);
      mm->ptMinTrackSize.y = S(660);
      return 0;
    }
    case WM_DPICHANGED: {
      RECT *r = (RECT *)lp;
      SetWindowPos(h, NULL, r->left, r->top, r->right - r->left, r->bottom - r->top, SWP_NOZORDER | SWP_NOACTIVATE);
      build_icons();
      update_tray(false);
      return 0;
    }
    case WM_SETTINGCHANGE:
      if (lp && !wcscmp((const wchar_t *)lp, L"ImmersiveColorSet")) apply_theme();
      break;
    case WM_CLOSE: // keeps running in the tray
      ShowWindow(h, SW_HIDE);
      if (g_controller) ICoreWebView2Controller_put_IsVisible(g_controller, FALSE);
      if (!g_hintShown) {
        g_hintShown = true;
        balloon(APP_TITLE, L"QQ Bot 还在托盘里运行。要退出，右键托盘图标。", false);
      }
      return 0;
    case WM_SHOW_MAIN:
      show_main();
      return 0;
    case WM_HOST_RELOAD:
      if (g_webview && !g_quitting) navigate_main();
      return 0;
    case WM_HOST_PICK:
      if ((int)wp == g_pageGen && !g_quitting) pick_page_file((int)wp, (Jv *)lp);
      else {
        wipe_string((Jv *)lp, "password");
        jv_free((Jv *)lp);
      }
      return 0;
    case WM_TRAY:
      switch (LOWORD(lp)) {
        case WM_LBUTTONUP:
        case NIN_SELECT:
        case NIN_KEYSELECT: show_main(); break;
        case WM_CONTEXTMENU: tray_menu(GET_X_LPARAM(wp), GET_Y_LPARAM(wp)); break;
      }
      return 0;
    case WM_COMMAND:
      switch (LOWORD(wp)) {
        case ID_SHOW: show_main(); break;
        case ID_START: bot_command("start"); break;
        case ID_RESTART: bot_command("restart"); break;
        case ID_STOP:
          if (confirm_stop()) bot_command("stop");
          break;
        case ID_AUTOSTART:
          host_set_autostart(!host_autostart_on());
          send_host_state();
          break;
        case ID_DATA: open_data_dir(); break;
        case ID_LOGFILE: open_log_file(); break;
        case ID_EXIT: begin_exit(); break;
      }
      return 0;
    case WM_CONTEXT_POST:
      if ((int)wp == g_contextGen && g_contextWebview && g_contextReady) {
        wchar_t *payload = u8_to_w((const char *)lp);
        ICoreWebView2_PostWebMessageAsJson(g_contextWebview, payload);
        free(payload);
      }
      free((void *)lp);
      return 0;
    case WM_HOST_POST:
      if ((int)wp == g_pageGen) page_post((const char *)lp);
      free((void *)lp);
      return 0;
    case WM_HOST_STATE:
      free(g_stateJson);
      g_stateJson = (char *)lp;
      apply_state(g_stateJson);
      send_host_state();
      return 0;
    case WM_HOST_NOTIFY: {
      Jv *o = jv_parse((const char *)lp);
      wchar_t *title = u8_to_w(jv_gets(o, "title", "")), *text = u8_to_w(jv_gets(o, "text", ""));
      balloon(title, text, true);
      free(title);
      free(text);
      jv_free(o);
      free((void *)lp);
      return 0;
    }
    case WM_HOST_COPY:
      copy_text((const char *)lp);
      free((void *)lp);
      return 0;
    case WM_HOST_QUIT:
      DestroyWindow(h);
      return 0;
    case WM_TIMER:
      if (wp == TIMER_QUIT) ExitProcess(0);
      return 0;
    case WM_DESTROY:
      close_context();
      if (g_controller) {
        ICoreWebView2Controller_Close(g_controller);
        ICoreWebView2Controller_Release(g_controller);
        g_controller = NULL;
      }
      if (g_webview) {
        ICoreWebView2_Release(g_webview);
        g_webview = NULL;
      }
      if (g_environment) {
        ICoreWebView2Environment_Release(g_environment);
        g_environment = NULL;
      }
      for (int i = 0; i < ST_COUNT; i++) {
        if (g_trayIcons[i]) { DestroyIcon(g_trayIcons[i]); g_trayIcons[i] = NULL; }
      }
      free(g_stateJson);
      g_stateJson = NULL;
      Shell_NotifyIconW(NIM_DELETE, &g_nid);
      PostQuitMessage(0);
      return 0;
  }
  return DefWindowProcW(h, msg, wp, lp);
}

// A stopped desktop can resume its own data directory for a CLI background start.
static wchar_t *data_property(void) {
  wchar_t *dir = u8_to_w(DATA_DIR);
  wchar_t full[32768];
  DWORD n = GetFullPathNameW(dir, ARRAYSIZE(full), full, NULL);
  free(dir);
  if (!n || n >= ARRAYSIZE(full)) return NULL;
  CharLowerBuffW(full, n);
  char *hash = tkeep(hash_hex(L"SHA256", full, n * sizeof(wchar_t)));
  return hash ? u8_to_w(tfmt("QQBot.Data.%s", hash)) : NULL;
}

static HWND find_desktop(const wchar_t *prop) {
  HWND h = NULL;
  while ((h = FindWindowExW(NULL, h, WND_CLASS, NULL)))
    if (!prop || GetPropW(h, prop)) return h;
  return NULL;
}

bool host_request_start(void) {
  wchar_t *prop = data_property();
  HWND h = prop ? find_desktop(prop) : NULL;
  free(prop);
  return h && PostMessageW(h, WM_COMMAND, ID_START, 0);
}

int host_main(bool autostart) {
  g_inst = GetModuleHandleW(NULL);
  wchar_t *prop = data_property();
  // Find an older build using the same folder as well as windows using the current mutex.
  HWND other = find_desktop(prop);
  wchar_t mutexName[128];
  if (prop) swprintf(mutexName, ARRAYSIZE(mutexName), L"Local\\%ls", prop);
  HANDLE mutex = CreateMutexW(NULL, TRUE, prop ? mutexName : MUTEX_NAME);
  if (other || GetLastError() == ERROR_ALREADY_EXISTS) {
    if (!other) other = find_desktop(prop);
    if (other && !autostart) PostMessageW(other, WM_SHOW_MAIN, 0, 0);
    if (mutex) CloseHandle(mutex);
    free(prop);
    return 0;
  }
  (void)mutex;
  log_echo = false;
  CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);

  WNDCLASSEXW wc = {sizeof wc};
  wc.lpfnWndProc = wnd_proc;
  wc.hInstance = g_inst;
  wc.hIcon = LoadIconW(g_inst, MAKEINTRESOURCEW(IDI_APP));
  wc.hIconSm = wc.hIcon;
  wc.hCursor = LoadCursorW(NULL, (LPCWSTR)IDC_ARROW);
  wc.hbrBackground = NULL; // the WebView2 paints everything
  wc.lpszClassName = WND_CLASS;
  RegisterClassExW(&wc);
  wc.lpfnWndProc = context_proc;
  wc.lpszClassName = CONTEXT_CLASS;
  RegisterClassExW(&wc);
  UINT sys = GetDpiForSystem();
  g_main = CreateWindowExW(0, WND_CLASS, APP_TITLE, WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT, MulDiv(1200, (int)sys, 96),
                           MulDiv(800, (int)sys, 96), NULL, NULL, g_inst, NULL);
  if (prop) SetPropW(g_main, prop, (HANDLE)1);
  free(prop);
  theme_load();
  apply_theme();
  g_taskbarCreated = RegisterWindowMessageW(L"TaskbarCreated");

  build_icons();
  g_nid.cbSize = sizeof g_nid;
  g_nid.hWnd = g_main;
  g_nid.uID = 1;
  g_nid.uCallbackMessage = WM_TRAY;
  update_tray(true);

  rt_spawn("boot", boot_task, NULL);
  if (!autostart) show_main();
  tmp_reset();

  MSG m;
  while (GetMessageW(&m, NULL, 0, 0) > 0) {
    size_t mark = tmp_mark();
    TranslateMessage(&m);
    DispatchMessageW(&m);
    tmp_release(mark);
  }
  ExitProcess(0); // the CLI processes go with their Job objects
}
