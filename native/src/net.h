// Networking: an HTTP(S) client and a WebSocket client on WinHTTP (no system proxy, like Node's
// fetch), and a small HTTP/1.1 server on winsock for /mcp, /api and /health on 127.0.0.1.
// Every call that waits on the network yields the GIL.
#pragma once
#include "base.h"
#include "jv.h"
#include <winsock2.h>

void net_init(void);

// ---- client ----
typedef struct {
  const char *method;            // "GET" when NULL
  const char *url;               // http:// or https://
  const char *headers;           // extra request headers, "Name: value\r\n" lines, may be NULL
  const void *body;
  size_t len;
  uint32_t timeout_ms;           // whole-request budget; 0 = 30 s
  HANDLE bodyFile;               // positioned at the first byte of a streaming upload
  size_t maxResponseBytes;        // zero selects the OpenAPI response limit
} HttpReq;

typedef struct {
  int status;                    // 0 when the request failed before any response
  char *body;                    // NUL-terminated
  size_t len;
  char *headers;                 // raw response headers
  char *error;                   // set when status == 0
} HttpResp;

HttpResp *http_request(const HttpReq *req);    // yields
char *http_resp_header(const HttpResp *r, const char *name); // copy of the value, or NULL
void http_resp_free(HttpResp *r);

// ---- WebSocket client ----
typedef struct WsConn WsConn;
WsConn *ws_connect(const char *url, char **error);   // ws:// or wss://; yields
bool ws_send_text(WsConn *c, const char *text);      // yields; sends are serialized per connection
// Next text message (malloc'ed), or NULL when the connection closed or failed (*closeCode set, 1006 for errors).
char *ws_recv(WsConn *c, int *closeCode, char **closeReason);   // yields
void ws_close(WsConn *c, int code);                  // unblocks a pending ws_recv; safe to call twice
void ws_free(WsConn *c);                             // after ws_recv returned NULL

// ---- server ----
typedef struct HttpIn {
  char *method;
  char *target;        // as received: /mcp?client=x
  char *path;          // decoded path without the query
  char *query;         // raw query (after '?'), "" when none
  Jv *headers;         // object, lowercase names
  char *body;
  size_t bodyLen;
  SOCKET sock;
  bool responded;
  bool streaming;
} HttpIn;

typedef void (*HttpHandler)(HttpIn *req, void *ctx);   // runs on its own task, holding the GIL

// Listens on host:port and serves each connection on a new task. False (and *error) when it cannot bind.
bool http_serve(const char *host, int port, HttpHandler handler, void *ctx, char **error);

const char *http_header(const HttpIn *req, const char *name);   // lowercase name
char *http_query(const HttpIn *req, const char *name);          // decoded value or NULL
// extraHeaders: "Name: value\r\n" lines or NULL. Yields while sending.
void http_respond(HttpIn *req, int status, const char *contentType, const char *extraHeaders, const void *body, size_t len);
void http_respond_json(HttpIn *req, int status, const Jv *body, const char *extraHeaders);
void http_respond_text(HttpIn *req, int status, const char *text);
// Streaming responses (text/event-stream): headers first, then chunks until the peer goes away.
bool http_stream_begin(HttpIn *req, int status, const char *contentType, const char *extraHeaders);
bool http_stream_write(HttpIn *req, const char *data, size_t len);   // false once the peer is gone; yields
bool http_peer_gone(HttpIn *req);                                    // the client closed its side (non-blocking check)

char *url_decode(const char *s, size_t n);
char *url_encode(const char *s);
