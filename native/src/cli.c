#include "cli.h"
#include "library.h"
#include "platform.h"
#include "core.h"
#include "fsx.h"
#include "instance.h"
#include "net.h"
#include "rt.h"
#include "sessions.h"
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static bool healthy(int port) {
  if (!port) return false;
  HttpResp *r = http_request(&(HttpReq){.url = tfmt("http://127.0.0.1:%d/health", port), .timeout_ms = 1500});
  Jv *body = r->status == 200 ? jv_parse(r->body) : NULL;
  bool ok = jv_getb(body, "ok") && jv_geti(body, "pid", 0) > 0;
  jv_free(body);
  http_resp_free(r);
  return ok;
}

static char *agy_info(const Config *cfg) {
  const char *bin = agy_bin(cfg);
  wchar_t path[32768], *name = u8_to_w(bin);
  DWORD n = SearchPathW(NULL, name, L".exe", ARRAYSIZE(path), path, NULL);
  free(name);
  if (!n || n >= ARRAYSIZE(path)) return tfmt("找不到 %s", bin);
  char *result = tkeep(w_to_u8(path));
  DWORD unused, bytes = GetFileVersionInfoSizeW(path, &unused);
  if (bytes) {
    void *data = talloc(bytes);
    VS_FIXEDFILEINFO *v;
    UINT len;
    if (GetFileVersionInfoW(path, 0, bytes, data) && VerQueryValueW(data, L"\\", (void **)&v, &len) && len >= sizeof *v)
      return tfmt("%s (%u.%u.%u.%u)", result, HIWORD(v->dwFileVersionMS), LOWORD(v->dwFileVersionMS),
                  HIWORD(v->dwFileVersionLS), LOWORD(v->dwFileVersionLS));
  }
  return result;
}

static int status(void) {
  const Config *cfg = config_load();
  Jv *lock = instance_running("gateway.lock"), *state = json_read_file(tkeep(data_path("state.json")));
  Jv *gw = jv_get(state, "gateway");
  Jv *launcher = instance_running("launcher.json");
  printf("启动器：%s\n", launcher ? tfmt("运行中（pid %lld）", jv_geti(launcher, "pid", 0)) : "未运行");
  jv_free(launcher);
  printf("网关进程：%s\nQQ 连接：%s\n", lock ? tfmt("运行中（pid %lld）", jv_geti(lock, "pid", 0)) : "未运行",
         lock ? tfmt("%s %s", jv_gets(gw, "state", "启动中"), jv_gets(gw, "botName", "")) : "—");
  if (lock && *jv_gets(gw, "lastError", "")) printf("最近错误：%s\n", jv_gets(gw, "lastError", ""));
  printf("agy CLI：%s\n", agy_info(cfg));
  printf("MCP 服务：%s\n", cfg->mcpPort ? tfmt("http://127.0.0.1:%d/mcp（%s）", cfg->mcpPort, healthy(cfg->mcpPort) ? "在线" : "未在线") : "已关闭");
  printf("开机自启：%s\n日志：%s\n", host_autostart_on() ? "已开启" : "未开启", tkeep(data_path("gateway.log")));
  jv_free(state);
  jv_free(lock);
  return 0;
}

static int stop_bot(void) {
  Jv *lock = instance_running("launcher.json");
  if (!lock) lock = instance_running("gateway.lock");
  if (!lock) { puts("QQ Bot 没有在运行。"); return 0; }
  const char *name = jv_gets(lock, "stopEvent", "");
  DWORD pid = (DWORD)jv_geti(lock, "pid", 0);
  HANDLE proc = jv_getb(lock, "headless") ? OpenProcess(SYNCHRONIZE, FALSE, pid) : NULL;
  bool sent = instance_signal(lock);
  bool stopped = false;
  if (sent) {
    if (proc) stopped = WaitForSingleObject(proc, 15000) == WAIT_OBJECT_0;
    else for (int i = 0; i < 150; i++) {
      Jv *next = instance_running("gateway.lock");
      stopped = !str_eq(name, jv_gets(next, "stopEvent", ""));
      jv_free(next);
      if (stopped) break;
      rt_sleep(100);
    }
  }
  if (proc) CloseHandle(proc);
  jv_free(lock);
  if (!stopped) {
    fputs(sent ? "等待网关停止超时。\n" : "无法请求停止。旧版网关请从原启动器退出。\n", stderr);
    return 1;
  }
  puts("QQ Bot 已停止。");
  return 0;
}

static int start_background(void) {
  Jv *lock = instance_running("gateway.lock");
  if (lock) { jv_free(lock); puts("QQ Bot 已经在运行。"); return 0; }
  PROCESS_INFORMATION pi = {0};
  Jv *launcher = instance_running("launcher.json");
  bool launching = launcher != NULL;
  jv_free(launcher);
  if (!launching && !host_request_start()) {
    wchar_t exe[32768];
    if (!GetModuleFileNameW(NULL, exe, ARRAYSIZE(exe))) return 1;
    wchar_t *args = u8_to_w(tfmt("\"%s\" start", tkeep(w_to_u8(exe))));
    STARTUPINFOW si = {.cb = sizeof si};
    BOOL ok = CreateProcessW(exe, args, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi);
    free(args);
    if (!ok) { fprintf(stderr, "无法启动网关（Windows %lu）\n", GetLastError()); return 1; }
    CloseHandle(pi.hThread);
  }
  for (int i = 0; i < 100; i++) {
    lock = instance_running("gateway.lock");
    if (lock) break;
    if (pi.hProcess && WaitForSingleObject(pi.hProcess, 0) == WAIT_OBJECT_0) {
      DWORD exitCode;
      if (!GetExitCodeProcess(pi.hProcess, &exitCode) || exitCode != 3) break;
      // A simultaneous background start won. Wait for its gateway to publish the lock.
    }
    rt_sleep(50);
  }
  if (pi.hProcess) CloseHandle(pi.hProcess);
  if (!lock) {
    launcher = instance_running("launcher.json");
    if (launcher) {
      jv_free(launcher);
      puts("启动器正在等待网关重启，查看进度请运行 QQBot.exe status。");
      return 0;
    }
    fputs("启动失败，请查看 gateway.log。\n", stderr);
    return 1;
  }
  printf("QQ Bot 已在后台启动（pid %lld）。\n", jv_geti(lock, "pid", 0));
  jv_free(lock);
  return 0;
}

static int logs(const char *count) {
  char *end = NULL;
  errno = 0;
  long n = count ? strtol(count, &end, 10) : 40;
  if (count && (errno || end == count || *end || n < 0)) { fputs("用法：QQBot.exe logs [非负行数]\n", stderr); return 2; }
  if (!n) return 0;
  char *path = tkeep(data_path("gateway.log"));
  size_t len;
  char *s = file_read(path, &len);
  if (!s) { printf("还没有日志：%s\n", path); return 0; }
  size_t pos = len;
  if (pos && s[pos - 1] == '\n') pos--;
  while (pos && !(s[pos - 1] == '\n' && --n == 0)) pos--;
  fwrite(s + pos, 1, len - pos, stdout);
  if (len && s[len - 1] != '\n') putchar('\n');
  free(s);
  return 0;
}

static int show_mcp(void) {
  const Config *cfg = config_load();
  if (!cfg->mcpPort) { puts("MCP 服务已关闭（QQ_MCP_PORT=0）。"); return 0; }
  const char *token = cfg->mcpToken;
  if (!*token) token = ttrim(tkeep(file_read(tkeep(data_path("mcp-token.txt")), NULL)));
  if (!*token) { fputs("还没有 token，请先启动一次网关。\n", stderr); return 1; }
  const char *url = tfmt("http://127.0.0.1:%d/mcp", cfg->mcpPort);
  printf("MCP 地址：%s（%s）\nToken：%s\n", url, healthy(cfg->mcpPort) ? "在线" : "网关未在线", token);
  printf("Claude Code：\n  claude mcp add --transport http qq-bot \"%s?client=claude-code\" --header \"Authorization: Bearer %s\"\n", url, token);
  const char *auth = tkeep(jv_quote(tfmt("Bearer %s", token)));
  printf("Cursor：\n{\"mcpServers\":{\"qq-bot\":{\"url\":\"%s?client=cursor\",\"headers\":{\"Authorization\":%s}}}}\n", url, auth);
  printf("Antigravity：\n{\"mcpServers\":{\"qq-gateway\":{\"serverUrl\":\"%s?client=antigravity\",\"headers\":{\"Authorization\":%s}}}}\n", url, auth);
  printf("Codex（在环境变量 QQ_MCP_TOKEN 设置上面的 token）：\n[mcp_servers.qq-bot]\nurl = \"%s?client=codex\"\nbearer_token_env_var = \"QQ_MCP_TOKEN\"\n", url);
  printf("仅支持 URL 的客户端：%s?client=<名字>&token=%s\n", url, tkeep(url_encode(token)));
  return 0;
}

static int test_connection(void) {
  const Config *cfg = config_load();
  printf("配置文件：%s\nAppID：%s\nAppSecret：%s\nAPI：%s\n", cfg->activeEnvPath, cfg->appId, *cfg->appSecret ? "已填写" : "未填写", cfg->apiBase);
  if (str_eq(cfg->apiBase, "https://api.bot.qq.com") || str_eq(cfg->apiBase, "https://sandbox.api.sgroup.qq.com")) {
    HttpResp *r = http_request(&(HttpReq){.url = "https://api.ipify.org?format=json", .timeout_ms = 2500});
    Jv *ip = r->status == 200 ? jv_parse(r->body) : NULL;
    if (jv_gets(ip, "ip", NULL)) printf("本机公网 IP（用于 QQ 白名单）：%s\n", jv_gets(ip, "ip", ""));
    jv_free(ip);
    http_resp_free(r);
  }
  QErr e = {0};
  if (qq_access_token(cfg, true, &e)) {
    puts("[OK] Access Token 获取成功");
    char *url = qq_gateway_url(cfg, &e);
    if (url) {
      printf("[OK] Gateway URL: %s\n", url);
      char *reason = NULL;
      WsConn *ws = ws_connect(url, &reason);
      if (!ws) {
        fprintf(stderr, "[失败] %s\n", reason);
        free(reason);
        return 1;
      }
      ws_close(ws, 1000);
      ws_free(ws);
      puts("[OK] WebSocket 握手成功");
      return 0;
    }
  }
  fprintf(stderr, "[失败] %s\n", e.message);
  return 1;
}

int cli_main(int argc, char **argv) {
  const char *cmd = argv[0], *arg = argc == 2 ? argv[1] : NULL;
  if (argc == 1 && str_eq(cmd, "start")) return supervise_gateway();
  rt_lock();
  if (str_eq(cmd, "media")) return library_cli(argc - 1, argv + 1);
  if (str_eq(cmd, "platform")) return platform_cli(argc - 1, argv + 1);
  if (argc == 1) {
    if (str_eq(cmd, "status")) return status();
    if (str_eq(cmd, "stop")) return stop_bot();
    if (str_eq(cmd, "restart")) return stop_bot() || start_background();
    if (str_eq(cmd, "mcp")) return show_mcp();
    if (str_eq(cmd, "test-connection")) return test_connection();
  }
  if (argc <= 2) {
    if (str_eq(cmd, "logs")) return logs(arg);
    if (str_eq(cmd, "setup-menu") && (!arg || str_eq(arg, "--apply") || str_eq(arg, "--remove"))) return setup_menu(arg);
    if (str_eq(cmd, "start") && (str_eq(arg, "-b") || str_eq(arg, "--background"))) return start_background();
    if (str_eq(cmd, "autostart") && (!arg || str_eq(arg, "on") || str_eq(arg, "off"))) {
      if (arg && !host_set_autostart(str_eq(arg, "on"))) { fputs("更新开机自启失败。\n", stderr); return 1; }
      printf("开机自启：%s\n", host_autostart_on() ? "已开启" : "未开启");
      return 0;
    }
  }
  bool help = argc == 1 && (str_eq(cmd, "--help") || str_eq(cmd, "help") || str_eq(cmd, "-h"));
  fputs("QQBot.exe [--autostart] | gateway | start [--background] | stop | restart | status | logs [n] | mcp | mcp-stdio | autostart [on|off] | setup-menu [--apply|--remove] | test-connection | platform --help | media --help\n", help ? stdout : stderr);
  return help ? 0 : 2;
}
