// The qq_bot_* tools (port of app\qq-tools.mjs and the tool part of app\qq-actions.mjs), offered by
// Gemini's stdio MCP server (QQBot.exe mcp-stdio) and the gateway's HTTP endpoint (mcp.c).
// The tool definitions, the endpoint's instructions and the model presets live in mcp-tools.json,
// compiled into the exe.
#pragma once
#include "base.h"
#include "jv.h"

const Jv *tools_gemini(void);       // tool definitions (borrowed)
const Jv *tools_client(void);       // the client-only tools of the HTTP endpoint (borrowed)
const char *tools_instructions(void);

// MCP tool result: {content:[{type:"text",text}], isError?}. A string is sent as is, anything else
// as pretty JSON. Consumes data.
Jv *tool_result(Jv *data, bool isError);
Jv *tool_error(const char *name, const char *message);   // Tool "<name>" failed: <message>

// One tool call. persona: who the bot speaks as when the tool sends (哈基米 for Gemini). Yields.
Jv *handle_tool_call(const char *name, const Jv *args, const char *persona);
