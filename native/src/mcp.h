// MCP (port of app\mcp-rpc.mjs, mcp-clients.mjs, mcp-hub.mjs and mcp-server.mjs):
//   - the gateway's endpoint for clients (Claude Desktop, Cursor, Codex...): Streamable HTTP at
//     http://127.0.0.1:<QQ_MCP_PORT>/mcp, plain JSON answers, token required;
//   - chats taken over by those clients (model client:<name>): their messages queue here and the
//     client fetches them with qq_wait_messages (a long poll);
//   - QQBot.exe mcp-stdio: Gemini's QQ tools over stdin/stdout (the agy plugin's qq-bot_bridge).
#pragma once
#include "base.h"
#include "core.h"
#include "net.h"

char *mcp_load_token(const Config *cfg);   // QQ_MCP_TOKEN, else data\mcp-token.txt (created on first use); heap
const char *mcp_token(void);              // the token /mcp and /api require
void mcp_hub_started(int port);            // the endpoint listens; mcp_url() answers from now on
void mcp_send_json(HttpIn *req, int status, Jv *body /*consumed, may be NULL*/, const char *headers);
bool mcp_http(HttpIn *req);                // handles /mcp; false for other paths
Jv *client_summary(void);                  // [{name, online, waiting, queued, lastSeenAt}] for the console; caller frees
bool mcp_bridge_online(const char *name);  // a stdio bridge process (inbox mode, no qq_wait_messages) is running for that client
int mcp_stdio_main(void);
