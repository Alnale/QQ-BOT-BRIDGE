// QQBot.exe entry: one program for the desktop window, the headless gateway and the command-line
// tools (see docs\REWRITE.md for the subcommands). GUI subsystem, so double-clicking shows no
// console; subcommands attach to the console or pipes of whoever started them.
#include "cli.h"
#include "base.h"
#include "fsx.h"
#include "jv.h"
#include "net.h"
#include "rt.h"
#include "update.h"
#include <fcntl.h>
#include <io.h>
#include <shellapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int mcp_stdio_main(void);
int host_main(bool autostart);

// stdout/stderr for subcommands: inherited pipes as they are, else the parent's console.
static void attach_stdio(void) {
  HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
  if (!out || out == INVALID_HANDLE_VALUE || GetFileType(out) == FILE_TYPE_UNKNOWN) {
    if (AttachConsole(ATTACH_PARENT_PROCESS)) {
      freopen("CONOUT$", "w", stdout);
      freopen("CONOUT$", "w", stderr);
      freopen("CONIN$", "r", stdin);
    }
  }
  SetConsoleOutputCP(CP_UTF8);
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
}

static char *read_stdin(size_t *len) {
  Buf b = {0};
  char tmp[65536];
  size_t n;
  while ((n = fread(tmp, 1, sizeof tmp, stdin)) > 0) buf_put(&b, tmp, n);
  *len = b.len;
  return buf_take(&b);
}

// Developer checks driven by tests\unit (not for users).
static int dev_main(int argc, char **argv) {
  if (argc == 1 && str_eq(argv[0], "update-release")) {
    size_t n;
    char *text = read_stdin(&n);
    Jv *release = jv_parsen(text, n), *manifest, *out = jv_obj();
    jv_sets(out, "status", update_select(release, &manifest));
    jv_set(out, "manifest", manifest);
    char *response = jv_stringify(out, 0);
    puts(response);
    free(response);
    free(text);
    jv_free(out);
    jv_free(release);
    return 0;
  }
  if (argc == 1 && str_eq(argv[0], "update-exit")) {
    update_prepare_exit();
    return 0;
  }
  if (argc >= 1 && strcmp(argv[0], "json") == 0) {
    // stdin: one JSON document; stdout: JSON.stringify(JSON.parse(doc), null, indent)
    size_t n;
    char *text = read_stdin(&n);
    Jv *v = jv_parsen(text, n);
    free(text);
    if (!v) {
      fputs("PARSE ERROR", stdout);
      return 1;
    }
    char *s = jv_stringify(v, argc >= 2 ? atoi(argv[1]) : 2);
    fputs(s, stdout);
    free(s);
    jv_free(v);
    return 0;
  }
  if (argc >= 1 && strcmp(argv[0], "jsnum") == 0) {
    // stdin: numbers, one per line; stdout: String(n) for each
    size_t n;
    char *text = read_stdin(&n);
    for (char *line = strtok(text, "\r\n"); line; line = strtok(NULL, "\r\n")) {
      char out[40];
      jv_fmt_num(strtod(line, NULL), out);
      printf("%s\n", out);
    }
    free(text);
    return 0;
  }
  fputs("dev: json [indent] | jsnum\n", stderr);
  return 2;
}

int WINAPI wWinMain(HINSTANCE inst, HINSTANCE prev, PWSTR cmdLine, int show) {
  (void)inst, (void)prev, (void)cmdLine, (void)show;
  int argcW = 0;
  wchar_t **argvW = CommandLineToArgvW(GetCommandLineW(), &argcW);
  char **argv = xcalloc((size_t)argcW + 1, sizeof *argv);
  for (int i = 0; i < argcW; i++) argv[i] = w_to_u8(argvW[i]);
  LocalFree(argvW);
  const char *cmd = argcW > 1 ? argv[1] : "";

  rt_init();
  if (argcW == 3 && str_eq(cmd, "--apply-update")) return update_apply(argv[2]);
  fsx_init();
  net_init();

  if (strcmp(cmd, "dev") == 0) {
    attach_stdio();
    return dev_main(argcW - 2, argv + 2);
  }
  if (argcW == 2 && strcmp(cmd, "mcp-stdio") == 0) {
    attach_stdio();
    return mcp_stdio_main();
  }
  if (argcW == 2 && strcmp(cmd, "gateway") == 0) {
    attach_stdio();
    return gateway_main();
  }
  if (argcW == 1 || (argcW == 2 && strcmp(cmd, "--autostart") == 0)) return host_main(*cmd != 0); // the desktop program
  attach_stdio();
  return cli_main(argcW - 1, argv + 1);
}
