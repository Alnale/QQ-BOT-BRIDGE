// Basics shared by every module: memory (aborts on exhaustion), growable buffers, string helpers,
// UTF-8 <-> UTF-16, clocks, randomness, hashes and base64. Strings are UTF-8 unless a name says W.
#pragma once
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

void *xmalloc(size_t n);
void *xcalloc(size_t count, size_t size);
void *xrealloc(void *p, size_t n);
char *xstrdup(const char *s);            // NULL -> NULL
char *xstrndup(const char *s, size_t n);
char *xasprintf(const char *fmt, ...);
char *xvasprintf(const char *fmt, va_list ap);

// Growable byte buffer, always NUL-terminated once anything was written.
typedef struct {
  char *p;
  size_t len, cap;
} Buf;

void buf_reserve(Buf *b, size_t extra);
void buf_put(Buf *b, const void *data, size_t n);
void buf_puts(Buf *b, const char *s);
void buf_putc(Buf *b, char c);
void buf_printf(Buf *b, const char *fmt, ...);
char *buf_take(Buf *b);                  // hands over the string ("" when empty) and resets b
void buf_free(Buf *b);

bool str_eq(const char *a, const char *b);   // NULL-safe
bool str_starts(const char *s, const char *prefix);
bool str_ends(const char *s, const char *suffix);
bool str_contains(const char *s, const char *needle);
char *str_trim(const char *s);               // new string without leading/trailing ASCII whitespace
char *str_lower(const char *s);              // ASCII lowercase copy
char *str_replace(const char *s, const char *from, const char *to);
size_t utf8_count(const char *s);            // code points (what JS [...s].length counts)
char *utf8_prefix(const char *s, size_t codepoints);   // first n code points, copied
size_t js_length(const char *s);             // UTF-16 code units (what JS s.length counts)

wchar_t *u8_to_w(const char *s);             // caller frees; NULL -> NULL
char *w_to_u8(const wchar_t *w);

int64_t now_ms(void);                        // Unix epoch milliseconds (Date.now())
uint64_t mono_ms(void);                      // monotonic milliseconds
char *iso_time(int64_t ms);                  // "2026-11-30T12:34:56.789Z" (Date.toISOString)
char *local_time_text(int64_t ms);           // "2026/11/30 20:34:56" (zh-CN toLocaleString, 24h)

void random_bytes(void *out, size_t n);
char *random_hex(size_t nbytes);
char *uuid_v4(void);

char *hex_of(const void *data, size_t n);
char *hash_hex(const wchar_t *alg, const void *data, size_t n);   // BCRYPT_SHA1_ALGORITHM, BCRYPT_MD5_ALGORITHM, ...
char *base64_encode(const void *data, size_t n, bool url);         // url: base64url without padding
void *base64_decode(const char *s, size_t *outLen);

// Aborts with a message in the log and on stderr; for states the program cannot continue from.
_Noreturn void die(const char *fmt, ...);

// ---- per-task temporary memory ----
// t* functions allocate from the calling thread's arena. It is freed when the task ends (rt_spawn)
// or at tmp_reset (long-running loops call it once per round). Never keep a t* pointer in data that
// outlives the task: copy it (jv_str copies, xstrdup copies).
void *talloc(size_t n);
char *tdup(const char *s);                   // NULL -> ""
char *tndup(const char *s, size_t n);
char *tfmt(const char *fmt, ...);
char *tvfmt(const char *fmt, va_list ap);
char *tkeep(char *heap);                     // hands a malloc'ed string to the arena (frees it later)
void tmp_reset(void);
size_t tmp_mark(void);                       // a point to roll back to with tmp_release
void tmp_release(size_t mark);
typedef struct TmpOwned TmpOwned;
TmpOwned *tmp_detach(size_t first, size_t last); // transfer allocations between two marks
void tmp_owned_free(TmpOwned *owned);

// JavaScript-flavoured string helpers on temporaries.
bool js_space_at(const char *s, size_t *len);   // s starts with a char matched by JS /\s/ (len = its bytes)
char *ttrim(const char *s);                     // String.prototype.trim (Unicode spaces too)
char *ttrim_start(const char *s);
char *ttrim_end(const char *s);
char *tslice(const char *s, size_t codepoints); // s.slice(0, n), counting code points
char *tlower(const char *s);
char *treplace(const char *s, const char *from, const char *to);   // every occurrence
char *tcollapse_space(const char *s);           // .replace(/\s+/g, ' ')
// Splits on runs of JS whitespace, dropping empty parts (s.trim().split(/\s+/)). Returns a NULL-terminated temp array.
char **tsplit_ws(const char *s, size_t *count);
char *tjoin(char **parts, size_t n, const char *sep);
const char *skip_js_space(const char *s);
