#pragma once
#include "jv.h"

// Management operations shared by the desktop, CLI and MCP. The caller owns *out.
int library_request(const char *action, const Jv *args, Jv **out);
Jv *library_tool(const Jv *args, const char *persona);
int library_cli(int argc, char **argv);
