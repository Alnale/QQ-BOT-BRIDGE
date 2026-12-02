#include "net.h"
#include "rt.h"
#include <winhttp.h>
#include <ws2tcpip.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static HINTERNET g_session;

void net_init(void) {
  WSADATA wsa;
  WSAStartup(MAKEWORD(2, 2), &wsa);
  // No proxy: QQ checks the caller's IP against the bot's whitelist, and Node's fetch went direct too.
  g_session = WinHttpOpen(L"qq-bot-gateway/2.0", WINHTTP_ACCESS_TYPE_NO_PROXY, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
  if (!g_session) die("WinHttpOpen failed (%lu)", GetLastError());
  DWORD protocols = WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_2 | WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_3;
  WinHttpSetOption(g_session, WINHTTP_OPTION_SECURE_PROTOCOLS, &protocols, sizeof protocols);
}

// ---- client ----

typedef struct {
  wchar_t host[256];
  wchar_t *pathAndQuery;
  INTERNET_PORT port;
  bool secure;
} Target;

static bool crack(const char *url, Target *t) {
  // WinHttpCrackUrl knows only http(s); WebSocket URLs map onto them.
  char *u = str_starts(url, "ws://") ? xasprintf("http://%s", url + 5) : str_starts(url, "wss://") ? xasprintf("https://%s", url + 6) : xstrdup(url);
  wchar_t *w = u8_to_w(u);
  free(u);
  URL_COMPONENTS c = {sizeof c};
  wchar_t path[4096];
  c.lpszHostName = t->host;
  c.dwHostNameLength = sizeof t->host / sizeof *t->host;
  c.lpszUrlPath = path;
  c.dwUrlPathLength = sizeof path / sizeof *path;
  wchar_t extra[4096];
  c.lpszExtraInfo = extra;
  c.dwExtraInfoLength = sizeof extra / sizeof *extra;
  bool ok = WinHttpCrackUrl(w, 0, 0, &c) != 0;
  free(w);
  if (!ok) return false;
  t->port = c.nPort;
  t->secure = c.nScheme == INTERNET_SCHEME_HTTPS;
  size_t n = wcslen(path) + wcslen(extra) + 2;
  t->pathAndQuery = xmalloc(n * sizeof(wchar_t));
  swprintf(t->pathAndQuery, n, L"%ls%ls", path[0] ? path : L"/", extra);
  return true;
}

static char *win_error(const char *what, DWORD code) {
  return xasprintf("%s failed (WinHTTP %lu)", what, code);
}

static void set_timeouts(HINTERNET h, uint32_t ms) {
  int t = (int)ms;
  WinHttpSetTimeouts(h, t, t, t, t);
}

static bool write_file_body(HINTERNET request, HANDLE file, size_t remaining) {
  const DWORD capacity = 65536;
  unsigned char *buffer = xmalloc(capacity);
  bool ok = true;
  while (remaining && ok) {
    DWORD wanted = remaining < capacity ? (DWORD)remaining : capacity, got = 0, written = 0;
    ok = ReadFile(file, buffer, wanted, &got, NULL) && got == wanted &&
         WinHttpWriteData(request, buffer, got, &written) && written == got;
    if (ok) remaining -= written;
  }
  free(buffer);
  return ok;
}

HttpResp *http_request(const HttpReq *req) {
  HttpResp *r = xcalloc(1, sizeof *r);
  Target t = {0};
  if (!crack(req->url, &t)) {
    r->error = xasprintf("bad URL: %s", req->url);
    r->body = xstrdup("");
    return r;
  }
  uint32_t timeout = req->timeout_ms ? req->timeout_ms : 30000;
  wchar_t *method = u8_to_w(req->method ? req->method : "GET");
  wchar_t *headers = req->headers ? u8_to_w(req->headers) : NULL;
  Buf body = {0};
  HINTERNET conn = NULL, h = NULL;

  rt_yield_begin();
  conn = WinHttpConnect(g_session, t.host, t.port, 0);
  if (!conn) {
    r->error = win_error("connect", GetLastError());
    goto done;
  }
  h = WinHttpOpenRequest(conn, method, t.pathAndQuery, NULL, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, t.secure ? WINHTTP_FLAG_SECURE : 0);
  if (!h) {
    r->error = win_error("open request", GetLastError());
    goto done;
  }
  set_timeouts(h, timeout); // fetch follows redirects; so does WinHTTP by default
  if (!WinHttpSendRequest(h, headers ? headers : WINHTTP_NO_ADDITIONAL_HEADERS, headers ? (DWORD)-1L : 0, (LPVOID)req->body, req->bodyFile ? 0 : (DWORD)req->len,
                          (DWORD)req->len, 0) ||
      (req->bodyFile && !write_file_body(h, req->bodyFile, req->len)) || !WinHttpReceiveResponse(h, NULL)) {
    DWORD e = GetLastError();
    r->error = e == ERROR_WINHTTP_TIMEOUT ? xstrdup("The operation was aborted due to timeout") : win_error("request", e);
    goto done;
  }
  DWORD status = 0, sz = sizeof status;
  WinHttpQueryHeaders(h, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &status, &sz, WINHTTP_NO_HEADER_INDEX);
  DWORD hlen = 0;
  WinHttpQueryHeaders(h, WINHTTP_QUERY_RAW_HEADERS_CRLF, WINHTTP_HEADER_NAME_BY_INDEX, NULL, &hlen, WINHTTP_NO_HEADER_INDEX);
  if (hlen) {
    wchar_t *hw = xmalloc(hlen + sizeof(wchar_t));
    if (WinHttpQueryHeaders(h, WINHTTP_QUERY_RAW_HEADERS_CRLF, WINHTTP_HEADER_NAME_BY_INDEX, hw, &hlen, WINHTTP_NO_HEADER_INDEX)) r->headers = w_to_u8(hw);
    free(hw);
  }
  for (;;) {
    DWORD avail = 0, got = 0;
    if (!WinHttpQueryDataAvailable(h, &avail)) {
      r->error = win_error("read", GetLastError());
      goto done;
    }
    if (!avail) break;
    size_t limit = req->maxResponseBytes ? req->maxResponseBytes : 64u*1024*1024;
    if (avail > limit - body.len) {
      r->error = xstrdup("HTTP response exceeds size limit");
      goto done;
    }
    buf_reserve(&body, avail);
    if (!WinHttpReadData(h, body.p + body.len, avail, &got)) {
      r->error = win_error("read", GetLastError());
      goto done;
    }
    body.len += got;
    body.p[body.len] = 0;
  }
  r->status = (int)status;
done:
  if (h) WinHttpCloseHandle(h);
  if (conn) WinHttpCloseHandle(conn);
  rt_yield_end();
  if (r->error) r->status = 0;
  r->len = body.len;
  r->body = buf_take(&body);
  if (!r->headers) r->headers = xstrdup("");
  free(method);
  free(headers);
  free(t.pathAndQuery);
  return r;
}

char *http_resp_header(const HttpResp *r, const char *name) {
  size_t n = strlen(name);
  for (const char *p = r->headers; p && *p;) {
    const char *eol = strstr(p, "\r\n");
    size_t len = eol ? (size_t)(eol - p) : strlen(p);
    if (len > n && p[n] == ':' && _strnicmp(p, name, n) == 0) {
      const char *v = p + n + 1;
      while (*v == ' ') v++;
      return xstrndup(v, (size_t)(p + len - v));
    }
    p += len + (eol ? 2 : 0);
  }
  return NULL;
}

void http_resp_free(HttpResp *r) {
  if (!r) return;
  free(r->body);
  free(r->headers);
  free(r->error);
  free(r);
}

// ---- WebSocket client ----

struct WsConn {
  HINTERNET conn, ws;
  SRWLOCK sendLock;
  volatile LONG closed;
  unsigned refs; // owner plus operations that release the GIL
};

WsConn *ws_connect(const char *url, char **error) {
  Target t = {0};
  if (!crack(url, &t)) {
    *error = xasprintf("bad URL: %s", url);
    return NULL;
  }
  WsConn *c = xcalloc(1, sizeof *c);
  c->refs = 1;
  InitializeSRWLock(&c->sendLock);
  HINTERNET h = NULL;
  DWORD err = 0;
  rt_yield_begin();
  c->conn = WinHttpConnect(g_session, t.host, t.port, 0);
  if (c->conn) h = WinHttpOpenRequest(c->conn, L"GET", t.pathAndQuery, NULL, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, t.secure ? WINHTTP_FLAG_SECURE : 0);
  if (h) {
    set_timeouts(h, 30000);
    WinHttpSetOption(h, WINHTTP_OPTION_UPGRADE_TO_WEB_SOCKET, NULL, 0);
    if (WinHttpSendRequest(h, WINHTTP_NO_ADDITIONAL_HEADERS, 0, NULL, 0, 0, 0) && WinHttpReceiveResponse(h, NULL)) c->ws = WinHttpWebSocketCompleteUpgrade(h, 0);
  }
  err = GetLastError();
  if (h) WinHttpCloseHandle(h);
  rt_yield_end();
  free(t.pathAndQuery);
  if (!c->ws) {
    *error = win_error("WebSocket connect", err);
    if (c->conn) WinHttpCloseHandle(c->conn);
    free(c);
    return NULL;
  }
  // Receives wait for QQ's events indefinitely; heartbeats keep the link alive.
  set_timeouts(c->ws, 0);
  return c;
}

bool ws_send_text(WsConn *c, const char *text) {
  if (c->closed) return false;
  c->refs++;
  rt_yield_begin();
  AcquireSRWLockExclusive(&c->sendLock);
  DWORD e = c->closed ? ERROR_WINHTTP_OPERATION_CANCELLED : WinHttpWebSocketSend(c->ws, WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE, (PVOID)text, (DWORD)strlen(text));
  ReleaseSRWLockExclusive(&c->sendLock);
  rt_yield_end();
  ws_free(c);
  return e == NO_ERROR;
}

char *ws_recv(WsConn *c, int *closeCode, char **closeReason) {
  Buf msg = {0};
  char chunk[16384];
  *closeCode = 0;
  if (closeReason) *closeReason = NULL;
  rt_yield_begin();
  for (;;) {
    DWORD got = 0;
    WINHTTP_WEB_SOCKET_BUFFER_TYPE type;
    DWORD e = c->closed ? ERROR_WINHTTP_OPERATION_CANCELLED : WinHttpWebSocketReceive(c->ws, chunk, sizeof chunk, &got, &type);
    if (e != NO_ERROR) {
      *closeCode = 1006;
      break;
    }
    if (type == WINHTTP_WEB_SOCKET_CLOSE_BUFFER_TYPE) {
      USHORT status = 0;
      char reason[123];
      DWORD rlen = 0;
      WinHttpWebSocketQueryCloseStatus(c->ws, &status, reason, sizeof reason, &rlen);
      *closeCode = status ? status : 1005;
      if (closeReason) *closeReason = xstrndup(reason, rlen);
      break;
    }
    if (msg.len + got > 16u*1024*1024) { *closeCode = 1009; break; }
    buf_put(&msg, chunk, got);
    if (type == WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE || type == WINHTTP_WEB_SOCKET_BINARY_MESSAGE_BUFFER_TYPE) {
      rt_yield_end();
      return buf_take(&msg);
    }
  }
  rt_yield_end();
  buf_free(&msg);
  return NULL;
}

void ws_close(WsConn *c, int code) {
  if (InterlockedExchange(&c->closed, 1)) return;
  c->refs++;
  rt_yield_begin();
  AcquireSRWLockExclusive(&c->sendLock);
  WinHttpWebSocketShutdown(c->ws, (USHORT)code, NULL, 0);
  WinHttpCloseHandle(c->ws); // aborts a receive that is still waiting
  ReleaseSRWLockExclusive(&c->sendLock);
  rt_yield_end();
  ws_free(c);
}

void ws_free(WsConn *c) {
  if (!c || --c->refs) return;
  if (!c->closed) {
    c->closed = 1;
    WinHttpCloseHandle(c->ws);
  }
  if (c->conn) WinHttpCloseHandle(c->conn);
  free(c);
}

// ---- server ----

typedef struct {
  SOCKET listener;
  HttpHandler handler;
  void *ctx;
} Server;

typedef struct {
  SOCKET sock;
  Server *srv;
} Conn;

static int hexd(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

char *url_decode(const char *s, size_t n) {
  Buf b = {0};
  buf_reserve(&b, n);
  for (size_t i = 0; i < n; i++) {
    if (s[i] == '%' && i + 2 < n && hexd(s[i + 1]) >= 0 && hexd(s[i + 2]) >= 0) {
      buf_putc(&b, (char)(hexd(s[i + 1]) << 4 | hexd(s[i + 2])));
      i += 2;
    } else if (s[i] == '+') {
      buf_putc(&b, ' ');
    } else {
      buf_putc(&b, s[i]);
    }
  }
  return buf_take(&b);
}

char *url_encode(const char *s) {
  static const char hex[] = "0123456789ABCDEF";
  Buf b = {0};
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    if ((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') || (*p >= '0' && *p <= '9') || strchr("-_.!~*'()", *p)) buf_putc(&b, (char)*p);
    else {
      char e[3] = {'%', hex[*p >> 4], hex[*p & 15]};
      buf_put(&b, e, 3);
    }
  }
  return buf_take(&b);
}

// Appends up to `remaining` bytes and yields while waiting for the socket.
static bool recv_more(SOCKET s, Buf *b, size_t remaining) {
  char tmp[8192];
  rt_yield_begin();
  int n = recv(s, tmp, (int)(remaining < sizeof tmp ? remaining : sizeof tmp), 0);
  rt_yield_end();
  if (n <= 0) return false;
  buf_put(b, tmp, (size_t)n);
  return true;
}

static bool send_all(SOCKET s, const char *p, size_t n) {
  rt_yield_begin();
  bool ok = true;
  while (n) {
    int put = send(s, p, (int)(n > 1 << 20 ? 1 << 20 : n), 0);
    if (put <= 0) {
      ok = false;
      break;
    }
    p += put;
    n -= (size_t)put;
  }
  rt_yield_end();
  return ok;
}

// Parses one request from the socket into req. False when the peer closed or sent garbage.
static bool read_request(SOCKET s, HttpIn *req) {
  Buf b = {0};
  char *end = NULL;
  while (!(end = b.p ? strstr(b.p, "\r\n\r\n") : NULL)) {
    if (b.len > 64 * 1024 || !recv_more(s, &b, 8192)) {
      buf_free(&b);
      return false;
    }
  }
  size_t headLen = (size_t)(end - b.p) + 4;
  if (headLen > 64 * 1024) { buf_free(&b); return false; }
  char *head = xstrndup(b.p, headLen - 4);
  char *line = head, *eol = strstr(line, "\r\n");
  if (eol) *eol = 0;
  char method[16] = {0}, target[4096] = {0};
  if (sscanf(line, "%15s %4095s", method, target) != 2) {
    free(head);
    buf_free(&b);
    return false;
  }
  req->method = xstrdup(method);
  req->target = xstrdup(target);
  char *q = strchr(target, '?');
  req->path = url_decode(target, q ? (size_t)(q - target) : strlen(target));
  req->query = xstrdup(q ? q + 1 : "");
  req->headers = jv_obj();
  for (char *p = eol ? eol + 2 : NULL; p && *p;) {
    char *next = strstr(p, "\r\n");
    if (next) *next = 0;
    char *colon = strchr(p, ':');
    if (colon) {
      *colon = 0;
      char *name = str_lower(p), *val = str_trim(colon + 1);
      if ((str_eq(name, "content-length") || str_eq(name, "transfer-encoding")) && jv_has(req->headers, name)) {
        free(name); free(val); free(head); buf_free(&b);
        return false;
      }
      jv_sets(req->headers, name, val);
      free(name);
      free(val);
    }
    p = next ? next + 2 : NULL;
  }
  free(head);
  // Body: Content-Length, or chunked.
  const char *cl = jv_gets(req->headers, "content-length", NULL);
  const char *te = jv_gets(req->headers, "transfer-encoding", NULL);
  Buf body = {0};
  size_t have = b.len - headLen;
  size_t limit = str_eq(req->path, "/qq/webhook") ? 2 * 1024 * 1024 : 64 * 1024 * 1024;
  if (te && (cl || _stricmp(te, "chunked"))) { buf_free(&b); return false; }
  if (te) {
    Buf raw = {0};
    buf_put(&raw, b.p + headLen, have);
    buf_free(&b);
    size_t pos = 0;
    for (;;) {
      char *crlf;
      while (!(crlf = raw.p ? strstr(raw.p + pos, "\r\n") : NULL))
        if (raw.len - pos > 8192 || !recv_more(s, &raw, 8192)) goto bad_chunk;
      size_t digits = strspn(raw.p + pos, "0123456789abcdefABCDEF");
      size_t lineLen = (size_t)(crlf - (raw.p + pos));
      if (!digits || digits > lineLen || lineLen > 8192 ||
          (digits != lineLen && raw.p[pos + digits] != ';')) goto bad_chunk;
      unsigned long long chunk = _strtoui64(raw.p + pos, NULL, 16);
      if (chunk > limit - body.len) goto bad_chunk;
      pos = (size_t)(crlf - raw.p) + 2;
      // Consume each chunk as it arrives so raw never holds the full chunk payload.
      for (size_t left = (size_t)chunk; left;) {
        if (pos == raw.len) {
          raw.len = pos = 0;
          if (!recv_more(s, &raw, 8192)) goto bad_chunk;
        }
        size_t n = raw.len - pos < left ? raw.len - pos : left;
        buf_put(&body, raw.p + pos, n);
        pos += n;
        left -= n;
      }
      while (raw.len - pos < 2)
        if (!recv_more(s, &raw, 2 - (raw.len - pos))) goto bad_chunk;
      if (memcmp(raw.p + pos, "\r\n", 2)) goto bad_chunk;
      if (!chunk) break;
      pos += 2;
      if (pos > 65536) {
        memmove(raw.p, raw.p + pos, raw.len - pos);
        raw.len -= pos;
        raw.p[raw.len] = 0;
        pos = 0;
      }
    }
    buf_free(&raw);
    goto have_body;
  bad_chunk:
    buf_free(&raw);
    buf_free(&body);
    return false;
  }
  unsigned long long declared = cl ? _strtoui64(cl, NULL, 10) : 0;
  size_t want = (size_t)declared;
  if ((cl && (!*cl || strspn(cl, "0123456789") != strlen(cl))) || declared > limit) {
    buf_free(&b);
    return false;
  }
  buf_put(&body, b.p + headLen, have < want ? have : want);
  buf_free(&b);
  while (body.len < want) {
    if (!recv_more(s, &body, want - body.len)) {
      buf_free(&body);
      return false;
    }
  }
have_body:
  req->bodyLen = body.len;
  req->body = buf_take(&body);
  return true;
}

static const char *reason(int status) {
  switch (status) {
    case 200: return "OK";
    case 202: return "Accepted";
    case 204: return "No Content";
    case 400: return "Bad Request";
    case 401: return "Unauthorized";
    case 403: return "Forbidden";
    case 404: return "Not Found";
    case 405: return "Method Not Allowed";
    case 409: return "Conflict";
    case 413: return "Payload Too Large";
    case 500: return "Internal Server Error";
    case 503: return "Service Unavailable";
    default: return "Status";
  }
}

void http_respond(HttpIn *req, int status, const char *contentType, const char *extraHeaders, const void *body, size_t len) {
  if (req->responded) return;
  req->responded = true;
  Buf b = {0};
  buf_printf(&b, "HTTP/1.1 %d %s\r\n", status, reason(status));
  if (contentType) buf_printf(&b, "Content-Type: %s\r\n", contentType);
  buf_printf(&b, "Content-Length: %zu\r\nConnection: close\r\n", len);
  buf_puts(&b, extraHeaders);
  buf_puts(&b, "\r\n");
  if (len <= 4096) {
    buf_put(&b, body, len);
    send_all(req->sock, b.p, b.len);
  } else if (send_all(req->sock, b.p, b.len)) {
    send_all(req->sock, body, len);
  }
  buf_free(&b);
}

void http_respond_json(HttpIn *req, int status, const Jv *body, const char *extraHeaders) {
  char *s = jv_stringify(body, 0);
  http_respond(req, status, "application/json; charset=utf-8", extraHeaders, s, strlen(s));
  free(s);
}

void http_respond_text(HttpIn *req, int status, const char *text) {
  http_respond(req, status, "text/plain; charset=utf-8", NULL, text, strlen(text));
}

bool http_stream_begin(HttpIn *req, int status, const char *contentType, const char *extraHeaders) {
  if (req->responded) return false;
  req->responded = req->streaming = true;
  Buf b = {0};
  buf_printf(&b, "HTTP/1.1 %d %s\r\nContent-Type: %s\r\nCache-Control: no-cache\r\nConnection: close\r\n", status, reason(status), contentType);
  buf_puts(&b, extraHeaders);
  buf_puts(&b, "\r\n");
  bool ok = send_all(req->sock, b.p, b.len);
  buf_free(&b);
  return ok;
}

bool http_stream_write(HttpIn *req, const char *data, size_t len) { return send_all(req->sock, data, len); }

bool http_peer_gone(HttpIn *req) {
  fd_set rd;
  FD_ZERO(&rd);
  FD_SET(req->sock, &rd);
  struct timeval tv = {0, 0};
  if (select(0, &rd, NULL, NULL, &tv) <= 0) return false;
  char c;
  int n = recv(req->sock, &c, 1, MSG_PEEK);
  return n <= 0; // readable with nothing to read: the client hung up
}

const char *http_header(const HttpIn *req, const char *name) { return jv_gets(req->headers, name, NULL); }

char *http_query(const HttpIn *req, const char *name) {
  size_t n = strlen(name);
  for (const char *p = req->query; p && *p;) {
    const char *amp = strchr(p, '&');
    size_t len = amp ? (size_t)(amp - p) : strlen(p);
    if (len >= n && strncmp(p, name, n) == 0 && (len == n || p[n] == '=')) return url_decode(p + n + (len > n ? 1 : 0), len - n - (len > n ? 1 : 0));
    p = amp ? amp + 1 : NULL;
  }
  return NULL;
}

static void conn_task(void *p) {
  Conn *c = p;
  DWORD ioTimeout = 30000;
  setsockopt(c->sock, SOL_SOCKET, SO_RCVTIMEO, (const char *)&ioTimeout, sizeof ioTimeout);
  setsockopt(c->sock, SOL_SOCKET, SO_SNDTIMEO, (const char *)&ioTimeout, sizeof ioTimeout);
  HttpIn req = {0};
  req.sock = c->sock;
  if (read_request(c->sock, &req)) {
    c->srv->handler(&req, c->srv->ctx);
    if (!req.responded) http_respond_text(&req, 500, "no response");
  }
  rt_yield_begin();
  shutdown(c->sock, SD_SEND);
  closesocket(c->sock);
  rt_yield_end();
  free(req.method);
  free(req.target);
  free(req.path);
  free(req.query);
  free(req.body);
  jv_free(req.headers);
  free(c);
}

static void accept_task(void *p) {
  Server *srv = p;
  for (;;) {
    rt_yield_begin();
    SOCKET s = accept(srv->listener, NULL, NULL);
    rt_yield_end();
    if (s == INVALID_SOCKET) {
      rt_sleep(100);
      continue;
    }
    Conn *c = xmalloc(sizeof *c);
    c->sock = s;
    c->srv = srv;
    rt_spawn("http-conn", conn_task, c);
  }
}

bool http_serve(const char *host, int port, HttpHandler handler, void *ctx, char **error) {
  SOCKET l = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  struct sockaddr_in a = {0};
  a.sin_family = AF_INET;
  a.sin_port = htons((u_short)port);
  inet_pton(AF_INET, host, &a.sin_addr);
  BOOL excl = TRUE;
  setsockopt(l, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (const char *)&excl, sizeof excl);
  if (l == INVALID_SOCKET || bind(l, (struct sockaddr *)&a, sizeof a) != 0 || listen(l, SOMAXCONN) != 0) {
    int e = WSAGetLastError();
    *error = e == WSAEADDRINUSE ? xasprintf("listen EADDRINUSE: address already in use %s:%d", host, port) : xasprintf("listen failed (%d)", e);
    if (l != INVALID_SOCKET) closesocket(l);
    return false;
  }
  Server *srv = xmalloc(sizeof *srv);
  *srv = (Server){l, handler, ctx};
  rt_spawn("http-accept", accept_task, srv);
  return true;
}
