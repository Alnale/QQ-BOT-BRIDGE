#include "base.h"
#include <bcrypt.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

_Noreturn void die(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  fputs("fatal: ", stderr);
  vfprintf(stderr, fmt, ap);
  fputc('\n', stderr);
  va_end(ap);
  fflush(stderr);
  ExitProcess(70);
}

void *xmalloc(size_t n) {
  void *p = malloc(n ? n : 1);
  if (!p) die("out of memory (%zu bytes)", n);
  return p;
}

void *xcalloc(size_t count, size_t size) {
  void *p = calloc(count ? count : 1, size ? size : 1);
  if (!p) die("out of memory (%zu x %zu bytes)", count, size);
  return p;
}

void *xrealloc(void *p, size_t n) {
  void *q = realloc(p, n ? n : 1);
  if (!q) die("out of memory (%zu bytes)", n);
  return q;
}

char *xstrdup(const char *s) {
  return s ? xstrndup(s, strlen(s)) : NULL;
}

char *xstrndup(const char *s, size_t n) {
  char *o = xmalloc(n + 1);
  memcpy(o, s, n);
  o[n] = 0;
  return o;
}

char *xvasprintf(const char *fmt, va_list ap) {
  va_list cp;
  va_copy(cp, ap);
  int n = vsnprintf(NULL, 0, fmt, cp);
  va_end(cp);
  if (n < 0) n = 0;
  char *o = xmalloc((size_t)n + 1);
  vsnprintf(o, (size_t)n + 1, fmt, ap);
  return o;
}

char *xasprintf(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  char *o = xvasprintf(fmt, ap);
  va_end(ap);
  return o;
}

// ---- Buf ----

void buf_reserve(Buf *b, size_t extra) {
  if (b->len + extra + 1 <= b->cap) return;
  size_t cap = b->cap ? b->cap : 64;
  while (cap < b->len + extra + 1) cap *= 2;
  b->p = xrealloc(b->p, cap);
  b->cap = cap;
  b->p[b->len] = 0; // a reserved but still empty buffer is the string ""
}

void buf_put(Buf *b, const void *data, size_t n) {
  buf_reserve(b, n);
  if (n) memcpy(b->p + b->len, data, n);
  b->len += n;
  b->p[b->len] = 0;
}

void buf_puts(Buf *b, const char *s) {
  if (s) buf_put(b, s, strlen(s));
}

void buf_putc(Buf *b, char c) {
  buf_put(b, &c, 1);
}

void buf_printf(Buf *b, const char *fmt, ...) {
  va_list ap, cp;
  va_start(ap, fmt);
  va_copy(cp, ap);
  int n = vsnprintf(NULL, 0, fmt, cp);
  va_end(cp);
  if (n > 0) {
    buf_reserve(b, (size_t)n);
    vsnprintf(b->p + b->len, (size_t)n + 1, fmt, ap);
    b->len += (size_t)n;
  }
  va_end(ap);
}

char *buf_take(Buf *b) {
  char *p = b->p ? b->p : xstrdup("");
  b->p = NULL;
  b->len = b->cap = 0;
  return p;
}

void buf_free(Buf *b) {
  free(b->p);
  b->p = NULL;
  b->len = b->cap = 0;
}

// ---- strings ----

bool str_eq(const char *a, const char *b) {
  if (!a || !b) return a == b;
  return strcmp(a, b) == 0;
}

bool str_starts(const char *s, const char *prefix) {
  return s && prefix && strncmp(s, prefix, strlen(prefix)) == 0;
}

bool str_ends(const char *s, const char *suffix) {
  if (!s || !suffix) return false;
  size_t a = strlen(s), b = strlen(suffix);
  return a >= b && memcmp(s + a - b, suffix, b) == 0;
}

bool str_contains(const char *s, const char *needle) {
  return s && needle && strstr(s, needle) != NULL;
}

static bool is_ws(unsigned char c) {
  return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\f' || c == '\v';
}

char *str_trim(const char *s) {
  if (!s) return xstrdup("");
  while (is_ws((unsigned char)*s)) s++;
  size_t n = strlen(s);
  while (n && is_ws((unsigned char)s[n - 1])) n--;
  return xstrndup(s, n);
}

char *str_lower(const char *s) {
  char *o = xstrdup(s ? s : "");
  for (char *p = o; *p; p++)
    if (*p >= 'A' && *p <= 'Z') *p = (char)(*p - 'A' + 'a');
  return o;
}

char *str_replace(const char *s, const char *from, const char *to) {
  Buf b = {0};
  size_t fl = strlen(from);
  if (!fl) return xstrdup(s);
  for (const char *p = s, *hit; (hit = strstr(p, from)); p = hit + fl) {
    buf_put(&b, p, (size_t)(hit - p));
    buf_puts(&b, to);
    s = hit + fl;
  }
  buf_puts(&b, s);
  return buf_take(&b);
}

static size_t utf8_seq_len(unsigned char c) {
  if (c < 0x80) return 1;
  if ((c & 0xE0) == 0xC0) return 2;
  if ((c & 0xF0) == 0xE0) return 3;
  if ((c & 0xF8) == 0xF0) return 4;
  return 1; // stray continuation byte: count it on its own
}

static size_t utf8_step(const char *s) {
  size_t width = utf8_seq_len((unsigned char)*s);
  size_t i = 1;
  while (i < width && ((unsigned char)s[i] & 0xC0) == 0x80) i++;
  return i == width ? width : 1;
}

size_t utf8_count(const char *s) {
  size_t n = 0;
  for (const unsigned char *p = (const unsigned char *)s; p && *p;) {
    size_t l = utf8_seq_len(*p);
    for (size_t i = 0; i < l && *p; i++) p++;
    n++;
  }
  return n;
}

char *utf8_prefix(const char *s, size_t codepoints) {
  const unsigned char *p = (const unsigned char *)(s ? s : "");
  while (*p && codepoints) {
    size_t l = utf8_seq_len(*p);
    for (size_t i = 0; i < l && *p; i++) p++;
    codepoints--;
  }
  return xstrndup(s ? s : "", (size_t)((const char *)p - (s ? s : "")));
}

size_t js_length(const char *s) {
  size_t n = 0;
  for (const unsigned char *p = (const unsigned char *)s; p && *p;) {
    size_t l = utf8_seq_len(*p);
    for (size_t i = 0; i < l && *p; i++) p++;
    n += l == 4 ? 2 : 1; // astral characters are a surrogate pair in JS
  }
  return n;
}

wchar_t *u8_to_w(const char *s) {
  if (!s) return NULL;
  int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
  wchar_t *w = xmalloc(sizeof(wchar_t) * (size_t)(n > 0 ? n : 1));
  if (n > 0) MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
  else w[0] = 0;
  return w;
}

char *w_to_u8(const wchar_t *w) {
  if (!w) return NULL;
  int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
  char *s = xmalloc((size_t)(n > 0 ? n : 1));
  if (n > 0) WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL);
  else s[0] = 0;
  return s;
}

// ---- time ----

int64_t now_ms(void) {
  FILETIME ft;
  GetSystemTimePreciseAsFileTime(&ft);
  ULARGE_INTEGER u = {.LowPart = ft.dwLowDateTime, .HighPart = ft.dwHighDateTime};
  return (int64_t)(u.QuadPart / 10000ULL) - 11644473600000LL;
}

uint64_t mono_ms(void) {
  return GetTickCount64();
}

static void ms_to_systemtime(int64_t ms, SYSTEMTIME *st) {
  ULARGE_INTEGER u;
  u.QuadPart = (uint64_t)(ms + 11644473600000LL) * 10000ULL;
  FILETIME ft = {.dwLowDateTime = u.LowPart, .dwHighDateTime = u.HighPart};
  FileTimeToSystemTime(&ft, st);
}

char *iso_time(int64_t ms) {
  SYSTEMTIME st;
  ms_to_systemtime(ms, &st);
  return xasprintf("%04u-%02u-%02uT%02u:%02u:%02u.%03uZ", st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond, st.wMilliseconds);
}

char *local_time_text(int64_t ms) {
  SYSTEMTIME utc, loc;
  ms_to_systemtime(ms, &utc);
  SystemTimeToTzSpecificLocalTime(NULL, &utc, &loc);
  return xasprintf("%04u/%u/%u %02u:%02u:%02u", loc.wYear, loc.wMonth, loc.wDay, loc.wHour, loc.wMinute, loc.wSecond);
}

// ---- randomness, hashes, base64 ----

void random_bytes(void *out, size_t n) {
  if (BCryptGenRandom(NULL, out, (ULONG)n, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) die("BCryptGenRandom failed");
}

char *hex_of(const void *data, size_t n) {
  static const char digits[] = "0123456789abcdef";
  const unsigned char *p = data;
  char *o = xmalloc(n * 2 + 1);
  for (size_t i = 0; i < n; i++) {
    o[i * 2] = digits[p[i] >> 4];
    o[i * 2 + 1] = digits[p[i] & 15];
  }
  o[n * 2] = 0;
  return o;
}

char *random_hex(size_t nbytes) {
  unsigned char tmp[64];
  if (nbytes > sizeof tmp) nbytes = sizeof tmp;
  random_bytes(tmp, nbytes);
  return hex_of(tmp, nbytes);
}

char *uuid_v4(void) {
  unsigned char b[16];
  random_bytes(b, sizeof b);
  b[6] = (unsigned char)((b[6] & 0x0F) | 0x40);
  b[8] = (unsigned char)((b[8] & 0x3F) | 0x80);
  return xasprintf("%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x", b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8],
                   b[9], b[10], b[11], b[12], b[13], b[14], b[15]);
}

char *hash_hex(const wchar_t *alg, const void *data, size_t n) {
  BCRYPT_ALG_HANDLE h = NULL;
  unsigned char digest[64];
  DWORD len = 0, got = 0;
  char *out = NULL;
  if (BCryptOpenAlgorithmProvider(&h, alg, NULL, 0) != 0) return NULL;
  if (BCryptGetProperty(h, BCRYPT_HASH_LENGTH, (PUCHAR)&len, sizeof len, &got, 0) == 0 && len <= sizeof digest &&
      BCryptHash(h, NULL, 0, (PUCHAR)data, (ULONG)n, digest, len) == 0)
    out = hex_of(digest, len);
  BCryptCloseAlgorithmProvider(h, 0);
  return out;
}

static const char B64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
static const char B64URL[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

char *base64_encode(const void *data, size_t n, bool url) {
  const unsigned char *p = data;
  const char *tab = url ? B64URL : B64;
  Buf b = {0};
  buf_reserve(&b, (n + 2) / 3 * 4);
  size_t i = 0;
  for (; i + 2 < n; i += 3) {
    unsigned v = (unsigned)p[i] << 16 | (unsigned)p[i + 1] << 8 | p[i + 2];
    char q[4] = {tab[v >> 18], tab[(v >> 12) & 63], tab[(v >> 6) & 63], tab[v & 63]};
    buf_put(&b, q, 4);
  }
  if (i < n) {
    unsigned v = (unsigned)p[i] << 16 | (i + 1 < n ? (unsigned)p[i + 1] << 8 : 0);
    buf_putc(&b, tab[v >> 18]);
    buf_putc(&b, tab[(v >> 12) & 63]);
    if (i + 1 < n) buf_putc(&b, tab[(v >> 6) & 63]);
    else if (!url) buf_putc(&b, '=');
    if (!url) buf_putc(&b, '=');
  }
  return buf_take(&b);
}

static int b64_val(char c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+' || c == '-') return 62;
  if (c == '/' || c == '_') return 63;
  return -1;
}

// ---- per-task temporary memory ----

typedef struct {
  void **items;
  size_t len, cap;
} Arena;

static _Thread_local Arena t_arena;

static void *arena_add(void *p) {
  Arena *a = &t_arena;
  if (a->len == a->cap) {
    a->cap = a->cap ? a->cap * 2 : 64;
    a->items = xrealloc(a->items, a->cap * sizeof *a->items);
  }
  a->items[a->len++] = p;
  return p;
}

void *talloc(size_t n) { return arena_add(xmalloc(n)); }
char *tkeep(char *heap) { return heap ? arena_add(heap) : NULL; }
char *tdup(const char *s) { return arena_add(xstrdup(s ? s : "")); }
char *tndup(const char *s, size_t n) { return arena_add(xstrndup(s, n)); }
char *tvfmt(const char *fmt, va_list ap) { return arena_add(xvasprintf(fmt, ap)); }

char *tfmt(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  char *s = tvfmt(fmt, ap);
  va_end(ap);
  return s;
}

size_t tmp_mark(void) { return t_arena.len; }

struct TmpOwned {
  size_t len;
  void *items[];
};

TmpOwned *tmp_detach(size_t first, size_t last) {
  size_t count = last - first;
  size_t bytes = count * sizeof(void *);
  TmpOwned *owned = xmalloc(sizeof *owned + bytes);
  owned->len = count;
  if (count) {
    memcpy(owned->items, t_arena.items + first, bytes);
    memset(t_arena.items + first, 0, bytes);
  }
  return owned;
}

void tmp_owned_free(TmpOwned *owned) {
  for (size_t i = 0; i < owned->len; i++) free(owned->items[i]);
  free(owned);
}

void tmp_release(size_t mark) {
  while (t_arena.len > mark) free(t_arena.items[--t_arena.len]);
}

void tmp_reset(void) {
  tmp_release(0);
  free(t_arena.items);
  t_arena = (Arena){0};
}

// JS /\s/: ASCII whitespace plus U+00A0, U+1680, U+2000-200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF.
bool js_space_at(const char *s, size_t *len) {
  const unsigned char *p = (const unsigned char *)s;
  if (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r' || *p == '\v' || *p == '\f') {
    *len = 1;
    return true;
  }
  if (p[0] == 0xC2 && p[1] == 0xA0) {
    *len = 2;
    return true;
  }
  if (p[0] == 0xE1 && p[1] == 0x9A && p[2] == 0x80) {
    *len = 3;
    return true;
  }
  if (p[0] == 0xE2 && p[1] == 0x80 && ((p[2] >= 0x80 && p[2] <= 0x8A) || p[2] == 0xA8 || p[2] == 0xA9 || p[2] == 0xAF)) {
    *len = 3;
    return true;
  }
  if (p[0] == 0xE2 && p[1] == 0x81 && p[2] == 0x9F) {
    *len = 3;
    return true;
  }
  if (p[0] == 0xE3 && p[1] == 0x80 && p[2] == 0x80) {
    *len = 3;
    return true;
  }
  if (p[0] == 0xEF && p[1] == 0xBB && p[2] == 0xBF) {
    *len = 3;
    return true;
  }
  return false;
}

const char *skip_js_space(const char *s) {
  size_t l;
  while (s && *s && js_space_at(s, &l)) s += l;
  return s;
}

char *ttrim_start(const char *s) { return tdup(skip_js_space(s ? s : "")); }

char *ttrim_end(const char *s) {
  if (!s) return tdup("");
  // Remember where the last run of spaces began.
  const char *end = s + strlen(s), *runStart = NULL;
  for (const char *p = s; *p;) {
    size_t l;
    if (js_space_at(p, &l)) {
      if (!runStart) runStart = p;
      p += l;
    } else {
      runStart = NULL;
      p += utf8_step(p);
    }
  }
  return tndup(s, (size_t)((runStart ? runStart : end) - s));
}

char *ttrim(const char *s) { return ttrim_end(skip_js_space(s ? s : "")); }

char *tslice(const char *s, size_t codepoints) { return tkeep(utf8_prefix(s ? s : "", codepoints)); }
char *tlower(const char *s) { return tkeep(str_lower(s)); }
char *treplace(const char *s, const char *from, const char *to) { return tkeep(str_replace(s ? s : "", from, to)); }

char *tcollapse_space(const char *s) {
  Buf b = {0};
  for (const char *p = s ? s : ""; *p;) {
    size_t l;
    if (js_space_at(p, &l)) {
      while (js_space_at(p, &l)) p += l;
      buf_putc(&b, ' ');
    } else {
      size_t n = utf8_step(p);
      buf_put(&b, p, n);
      p += n;
    }
  }
  return tkeep(buf_take(&b));
}

char **tsplit_ws(const char *s, size_t *count) {
  size_t n = 0, cap = 8;
  char **out = talloc(cap * sizeof *out);
  const char *p = skip_js_space(s ? s : "");
  while (*p) {
    const char *start = p;
    size_t l;
    while (*p && !js_space_at(p, &l)) p += utf8_step(p);
    if (n + 1 >= cap) {
      char **bigger = talloc(cap * 2 * sizeof *out);
      memcpy(bigger, out, n * sizeof *out);
      out = bigger;
      cap *= 2;
    }
    out[n++] = tndup(start, (size_t)(p - start));
    p = skip_js_space(p);
  }
  out[n] = NULL;
  if (count) *count = n;
  return out;
}

char *tjoin(char **parts, size_t n, const char *sep) {
  Buf b = {0};
  for (size_t i = 0; i < n; i++) {
    if (i) buf_puts(&b, sep);
    buf_puts(&b, parts[i]);
  }
  return tkeep(buf_take(&b));
}

void *base64_decode(const char *s, size_t *outLen) {
  Buf b = {0};
  unsigned v = 0;
  int bits = 0;
  for (; s && *s; s++) {
    int d = b64_val(*s);
    if (d < 0) continue; // padding, whitespace
    v = v << 6 | (unsigned)d;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      buf_putc(&b, (char)((v >> bits) & 0xFF));
    }
  }
  if (outLen) *outLen = b.len;
  return buf_take(&b);
}
