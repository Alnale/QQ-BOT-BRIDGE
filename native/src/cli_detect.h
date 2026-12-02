// Silent local CLI discovery for Claude Code (claude), DeepSeek Harness (dsh),
// Antigravity (agy) and Node.js. Runs read-only Win32 file/registry checks with
// zero child processes and zero console windows.
#pragma once
#include "core.h"
#include "jv.h"

void cli_detect_boot(void);
void cli_detect_rescan(void);

char *cli_detect_resolve(const char *backend, const Config *cfg);
char *cli_detect_node(const char *scriptPath);
const char *cli_detect_default_model(const Config *cfg);
Jv *cli_detect_status_json(const Config *cfg);
