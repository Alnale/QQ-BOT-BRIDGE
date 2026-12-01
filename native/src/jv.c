#include "jv.h"
#include "base.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// ---- construction ----

static Jv *mk(JvType t) {
  Jv *v = xcalloc(1, sizeof *v);
  v->t = t;
  return v;
}

Jv *jv_null(void) { return mk(JV_NULL); }

Jv *jv_bool(bool b) {
  Jv *v = mk(JV_BOOL);
  v->b = b;
  return v;
}

Jv *jv_num(double n) {
  Jv *v = mk(JV_NUM);
  v->n = n;
  return v;
}

Jv *jv_str(const char *s) {
  if (!s) return jv_null();
  return jv_str_own(xstrdup(s));
}

Jv *jv_strn(const char *s, size_t n) { return jv_str_own(xstrndup(s, n)); }

Jv *jv_str_own(char *s) {
  if (!s) return jv_null();
  Jv *v = mk(JV_STR);
  v->s = s;
  return v;
}

Jv *jv_arr(void) { return mk(JV_ARR); }
Jv *jv_obj(void) { return mk(JV_OBJ); }

void jv_free(Jv *v) {
  if (!v) return;
  for (size_t i = 0; i < v->len; i++) {
    jv_free(v->items[i]);
    if (v->keys) free(v->keys[i]);
  }
  free(v->items);
  free(v->keys);
  free(v->bidx);
  free(v->s);
  free(v);
}

Jv *jv_clone(const Jv *v) {
  if (!v) return NULL;
  Jv *c = mk(v->t);
  c->b = v->b;
  c->n = v->n;
  c->s = xstrdup(v->s);
  for (size_t i = 0; i < v->len; i++) {
    if (v->t == JV_OBJ) jv_set(c, v->keys[i], jv_clone(v->items[i]));
    else jv_push(c, jv_clone(v->items[i]));
  }
  return c;
}

static void grow(Jv *v) {
  if (v->len < v->cap) return;
  v->cap = v->cap ? v->cap * 2 : 4;
  v->items = xrealloc(v->items, v->cap * sizeof *v->items);
  if (v->t == JV_OBJ) v->keys = xrealloc(v->keys, v->cap * sizeof *v->keys);
}

// ---- objects ----

// ---- object key index ----
// Small objects stay linear; a large object (state.json's inbox / chats) gets an open-addressing
// index, built lazily on the first lookup. It stores item positions, so it survives reallocation;
// anything that shifts positions drops it and the next lookup rebuilds it.

static uint32_t key_hash(const char *s) {
  uint32_t h = 2166136261u;
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) h = (h ^ *p) * 16777619u;
  return h;
}

static void index_drop(Jv *o) {
  free(o->bidx);
  o->bidx = NULL;
  o->bcap = 0;
}

static void index_build(Jv *o) {
  size_t cap = 16;
  while (cap < (o->len + 1) * 4) cap <<= 1;
  uint32_t *b = xcalloc(cap, sizeof *b);
  for (size_t i = 0; i < o->len; i++) {
    size_t h = key_hash(o->keys[i]) & (cap - 1);
    while (b[h]) h = (h + 1) & (cap - 1);
    b[h] = (uint32_t)i + 1;
  }
  free(o->bidx);
  o->bidx = b;
  o->bcap = cap;
}

static void index_add(Jv *o, size_t i) {
  if (!o->bidx) return;
  if ((o->len + 1) * 4 > o->bcap) { index_drop(o); return; }
  size_t h = key_hash(o->keys[i]) & (o->bcap - 1);
  while (o->bidx[h]) h = (h + 1) & (o->bcap - 1);
  o->bidx[h] = (uint32_t)i + 1;
}

static long find_key(const Jv *o, const char *key) {
  if (!o || o->t != JV_OBJ || !key) return -1;
  if (o->len > 32) {
    Jv *m = (Jv *)o; // the index is a cache, not part of the value
    if (!m->bidx) index_build(m);
    size_t mask = m->bcap - 1;
    for (size_t h = key_hash(key) & mask; m->bidx[h]; h = (h + 1) & mask) {
      size_t i = m->bidx[h] - 1;
      if (strcmp(m->keys[i], key) == 0) return (long)i;
    }
    return -1;
  }
  for (size_t i = 0; i < o->len; i++)
    if (strcmp(o->keys[i], key) == 0) return (long)i;
  return -1;
}

Jv *jv_get(const Jv *o, const char *key) {
  long i = find_key(o, key);
  return i < 0 ? NULL : o->items[i];
}

bool jv_has(const Jv *o, const char *key) { return find_key(o, key) >= 0; }

Jv *jv_set(Jv *o, const char *key, Jv *val) {
  if (!o || o->t != JV_OBJ) {
    jv_free(val);
    return NULL;
  }
  if (!val) val = jv_null();
  long i = find_key(o, key);
  if (i >= 0) {
    jv_free(o->items[i]);
    o->items[i] = val;
    return val;
  }
  grow(o);
  o->keys[o->len] = xstrdup(key);
  o->items[o->len++] = val;
  index_add(o, o->len - 1);
  return val;
}

Jv *jv_take(Jv *o, const char *key) {
  long i = find_key(o, key);
  if (i < 0) return NULL;
  Jv *val = o->items[i];
  free(o->keys[i]);
  memmove(o->items + i, o->items + i + 1, (o->len - (size_t)i - 1) * sizeof *o->items);
  memmove(o->keys + i, o->keys + i + 1, (o->len - (size_t)i - 1) * sizeof *o->keys);
  o->len--;
  index_drop(o); // positions after i shifted
  return val;
}

bool jv_del(Jv *o, const char *key) {
  Jv *v = jv_take(o, key);
  if (!v) return false;
  jv_free(v);
  return true;
}

Jv *jv_child(Jv *o, const char *key) {
  Jv *c = jv_get(o, key);
  return c && c->t == JV_OBJ ? c : jv_set(o, key, jv_obj());
}

Jv *jv_child_arr(Jv *o, const char *key) {
  Jv *c = jv_get(o, key);
  return c && c->t == JV_ARR ? c : jv_set(o, key, jv_arr());
}

// ---- arrays ----

Jv *jv_push(Jv *a, Jv *val) {
  if (!a || a->t != JV_ARR) {
    jv_free(val);
    return NULL;
  }
  if (!val) val = jv_null();
  grow(a);
  a->items[a->len++] = val;
  return val;
}

Jv *jv_at(const Jv *a, size_t i) {
  return a && a->t == JV_ARR && i < a->len ? a->items[i] : NULL;
}

void jv_insert(Jv *a, size_t i, Jv *val) {
  if (!a || a->t != JV_ARR) {
    jv_free(val);
    return;
  }
  if (i > a->len) i = a->len;
  grow(a);
  memmove(a->items + i + 1, a->items + i, (a->len - i) * sizeof *a->items);
  a->items[i] = val ? val : jv_null();
  a->len++;
}

Jv *jv_remove(Jv *a, size_t i) {
  if (!a || a->t != JV_ARR || i >= a->len) return NULL;
  Jv *v = a->items[i];
  memmove(a->items + i, a->items + i + 1, (a->len - i - 1) * sizeof *a->items);
  a->len--;
  return v;
}

void jv_clear(Jv *a) {
  if (!a) return;
  for (size_t i = 0; i < a->len; i++) {
    jv_free(a->items[i]);
    if (a->keys) free(a->keys[i]);
  }
  a->len = 0;
  index_drop(a);
}

size_t jv_len(const Jv *v) {
  return v && (v->t == JV_ARR || v->t == JV_OBJ) ? v->len : 0;
}

// ---- typed access ----

static const Jv *pick(const Jv *o, const char *key) { return key ? jv_get(o, key) : o; }

const char *jv_gets(const Jv *o, const char *key, const char *fallback) {
  const Jv *v = pick(o, key);
  return v && v->t == JV_STR ? v->s : fallback;
}

double jv_getn(const Jv *o, const char *key, double fallback) {
  const Jv *v = pick(o, key);
  return v && v->t == JV_NUM ? v->n : fallback;
}

int64_t jv_geti(const Jv *o, const char *key, int64_t fallback) {
  const Jv *v = pick(o, key);
  return v && v->t == JV_NUM && isfinite(v->n) ? (int64_t)v->n : fallback;
}

bool jv_truthy(const Jv *v) {
  if (!v) return false;
  switch (v->t) {
    case JV_NULL: return false;
    case JV_BOOL: return v->b;
    case JV_NUM: return v->n != 0 && !isnan(v->n);
    case JV_STR: return v->s[0] != 0;
    default: return true;
  }
}

bool jv_getb(const Jv *o, const char *key) { return jv_truthy(pick(o, key)); }

bool jv_is(const Jv *v, JvType t) { return v && v->t == t; }

Jv *jv_path(const Jv *o, const char *dotted) {
  const Jv *cur = o;
  const char *p = dotted;
  char part[256];
  while (cur && *p) {
    const char *dot = strchr(p, '.');
    size_t n = dot ? (size_t)(dot - p) : strlen(p);
    if (n >= sizeof part) return NULL;
    memcpy(part, p, n);
    part[n] = 0;
    cur = jv_get(cur, part);
    p += n + (dot ? 1 : 0);
  }
  return (Jv *)cur;
}

Jv *jv_sets(Jv *o, const char *key, const char *s) { return jv_set(o, key, jv_str(s)); }
Jv *jv_setn(Jv *o, const char *key, double n) { return jv_set(o, key, jv_num(n)); }
Jv *jv_setb(Jv *o, const char *key, bool b) { return jv_set(o, key, jv_bool(b)); }
Jv *jv_setnull(Jv *o, const char *key) { return jv_set(o, key, jv_null()); }
Jv *jv_pushs(Jv *a, const char *s) { return jv_push(a, jv_str(s)); }

// ---- parsing ----

typedef struct {
  const char *p, *end;
  int depth;
} Rd;

static void ws(Rd *r) {
  while (r->p < r->end && (*r->p == ' ' || *r->p == '\t' || *r->p == '\r' || *r->p == '\n')) r->p++;
}

static int hexval(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

static bool hex4(Rd *r, unsigned *out) {
  if (r->end - r->p < 4) return false;
  unsigned v = 0;
  for (int i = 0; i < 4; i++) {
    int d = hexval(r->p[i]);
    if (d < 0) return false;
    v = v << 4 | (unsigned)d;
  }
  r->p += 4;
  *out = v;
  return true;
}

static void put_cp(Buf *b, unsigned cp) {
  char o[4];
  if (cp < 0x80) {
    buf_putc(b, (char)cp);
  } else if (cp < 0x800) {
    o[0] = (char)(0xC0 | cp >> 6), o[1] = (char)(0x80 | (cp & 0x3F));
    buf_put(b, o, 2);
  } else if (cp < 0x10000) {
    o[0] = (char)(0xE0 | cp >> 12), o[1] = (char)(0x80 | (cp >> 6 & 0x3F)), o[2] = (char)(0x80 | (cp & 0x3F));
    buf_put(b, o, 3);
  } else {
    o[0] = (char)(0xF0 | cp >> 18), o[1] = (char)(0x80 | (cp >> 12 & 0x3F)), o[2] = (char)(0x80 | (cp >> 6 & 0x3F)), o[3] = (char)(0x80 | (cp & 0x3F));
    buf_put(b, o, 4);
  }
}

static char *parse_str(Rd *r) {
  if (r->p >= r->end || *r->p != '"') return NULL;
  const char *start = ++r->p;
  while (r->p < r->end && *r->p != '"' && *r->p != '\\') r->p++;
  if (r->p == r->end) return NULL;
  size_t prefix = (size_t)(r->p - start);
  if (*r->p == '"') {
    r->p++;
    return xstrndup(start, prefix);
  }
  Buf b = {0};
  buf_put(&b, start, prefix);
  while (r->p < r->end && *r->p != '"') {
    const char *run = r->p;
    while (r->p < r->end && *r->p != '"' && *r->p != '\\') r->p++;
    buf_put(&b, run, (size_t)(r->p - run));
    if (r->p >= r->end || *r->p == '"') break;
    r->p++; // backslash
    if (r->p >= r->end) goto bad;
    char c = *r->p++;
    switch (c) {
      case '"': buf_putc(&b, '"'); break;
      case '\\': buf_putc(&b, '\\'); break;
      case '/': buf_putc(&b, '/'); break;
      case 'b': buf_putc(&b, '\b'); break;
      case 'f': buf_putc(&b, '\f'); break;
      case 'n': buf_putc(&b, '\n'); break;
      case 'r': buf_putc(&b, '\r'); break;
      case 't': buf_putc(&b, '\t'); break;
      case 'u': {
        unsigned cp;
        if (!hex4(r, &cp)) goto bad;
        if (cp >= 0xD800 && cp <= 0xDBFF && r->end - r->p >= 6 && r->p[0] == '\\' && r->p[1] == 'u') {
          Rd save = *r;
          unsigned lo;
          r->p += 2;
          if (hex4(r, &lo) && lo >= 0xDC00 && lo <= 0xDFFF) cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
          else *r = save;
        }
        if (cp >= 0xD800 && cp <= 0xDFFF) cp = 0xFFFD; // lone surrogate
        if (cp == 0) cp = 0xFFFD;                      // C strings cannot hold NUL
        put_cp(&b, cp);
        break;
      }
      default: goto bad;
    }
  }
  if (r->p >= r->end) goto bad;
  r->p++; // closing quote
  return buf_take(&b);
bad:
  buf_free(&b);
  return NULL;
}

static Jv *parse_val(Rd *r);

static Jv *parse_val(Rd *r) {
  ws(r);
  if (r->p >= r->end || ++r->depth > 512) return NULL;
  Jv *v = NULL;
  char c = *r->p;
  if (c == '{') {
    r->p++;
    v = jv_obj();
    ws(r);
    if (r->p < r->end && *r->p == '}') {
      r->p++;
      goto done;
    }
    for (;;) {
      ws(r);
      char *k = parse_str(r);
      if (!k) goto fail;
      ws(r);
      if (r->p >= r->end || *r->p != ':') {
        free(k);
        goto fail;
      }
      r->p++;
      Jv *item = parse_val(r);
      if (!item) {
        free(k);
        goto fail;
      }
      jv_set(v, k, item); // a repeated key keeps the last value, like JSON.parse
      free(k);
      ws(r);
      if (r->p < r->end && *r->p == ',') {
        r->p++;
        continue;
      }
      if (r->p < r->end && *r->p == '}') {
        r->p++;
        goto done;
      }
      goto fail;
    }
  }
  if (c == '[') {
    r->p++;
    v = jv_arr();
    ws(r);
    if (r->p < r->end && *r->p == ']') {
      r->p++;
      goto done;
    }
    for (;;) {
      Jv *item = parse_val(r);
      if (!item) goto fail;
      jv_push(v, item);
      ws(r);
      if (r->p < r->end && *r->p == ',') {
        r->p++;
        continue;
      }
      if (r->p < r->end && *r->p == ']') {
        r->p++;
        goto done;
      }
      goto fail;
    }
  }
  if (c == '"') {
    char *s = parse_str(r);
    if (!s) return NULL;
    v = jv_str_own(s);
    goto done;
  }
  if (r->end - r->p >= 4 && memcmp(r->p, "true", 4) == 0) {
    r->p += 4;
    v = jv_bool(true);
    goto done;
  }
  if (r->end - r->p >= 5 && memcmp(r->p, "false", 5) == 0) {
    r->p += 5;
    v = jv_bool(false);
    goto done;
  }
  if (r->end - r->p >= 4 && memcmp(r->p, "null", 4) == 0) {
    r->p += 4;
    v = jv_null();
    goto done;
  }
  if (c == '-' || (c >= '0' && c <= '9')) {
    char tmp[64];
    size_t n = 0;
    while (r->p + n < r->end && n < sizeof tmp - 1 && strchr("+-0123456789.eE", r->p[n])) n++;
    memcpy(tmp, r->p, n);
    tmp[n] = 0;
    char *e;
    double d = strtod(tmp, &e);
    if (e == tmp) return NULL;
    r->p += e - tmp;
    v = jv_num(d);
    goto done;
  }
  return NULL;
done:
  r->depth--;
  return v;
fail:
  jv_free(v);
  return NULL;
}

Jv *jv_parsen(const char *text, size_t n) {
  if (!text) return NULL;
  Rd r = {text, text + n, 0};
  if (n >= 3 && (unsigned char)text[0] == 0xEF && (unsigned char)text[1] == 0xBB && (unsigned char)text[2] == 0xBF) r.p += 3; // BOM
  Jv *v = parse_val(&r);
  ws(&r);
  if (v && r.p != r.end) {
    jv_free(v);
    return NULL;
  }
  return v;
}

Jv *jv_parse(const char *text) { return text ? jv_parsen(text, strlen(text)) : NULL; }

// ---- output ----

void jv_fmt_num(double n, char out[40]) {
  if (!isfinite(n)) {
    strcpy(out, "null"); // what JSON.stringify writes; String(n) would say NaN / Infinity
    return;
  }
  if (n == 0) {
    strcpy(out, "0");
    return;
  }
  // Shortest digits that read back as the same double, as ECMAScript Number::toString does.
  char buf[40];
  int prec;
  for (prec = 1; prec <= 17; prec++) {
    snprintf(buf, sizeof buf, "%.*e", prec - 1, n);
    if (strtod(buf, NULL) == n) break;
  }
  bool neg = buf[0] == '-';
  char digits[24];
  int k = 0;
  const char *p = buf + (neg ? 1 : 0);
  for (; *p && *p != 'e'; p++)
    if (*p >= '0' && *p <= '9') digits[k++] = *p;
  while (k > 1 && digits[k - 1] == '0') k--;
  digits[k] = 0;
  int e = atoi(p + 1);
  int pt = e + 1; // position of the decimal point relative to the digits
  char *o = out;
  if (neg) *o++ = '-';
  if (k <= pt && pt <= 21) {
    memcpy(o, digits, (size_t)k);
    o += k;
    for (int i = k; i < pt; i++) *o++ = '0';
  } else if (0 < pt && pt <= 21) {
    memcpy(o, digits, (size_t)pt);
    o += pt;
    *o++ = '.';
    memcpy(o, digits + pt, (size_t)(k - pt));
    o += k - pt;
  } else if (-6 < pt && pt <= 0) {
    *o++ = '0';
    *o++ = '.';
    for (int i = 0; i < -pt; i++) *o++ = '0';
    memcpy(o, digits, (size_t)k);
    o += k;
  } else {
    *o++ = digits[0];
    if (k > 1) {
      *o++ = '.';
      memcpy(o, digits + 1, (size_t)(k - 1));
      o += k - 1;
    }
    o += sprintf(o, "e%c%d", pt - 1 >= 0 ? '+' : '-', abs(pt - 1));
  }
  *o = 0;
}

static void put_quoted(Buf *b, const char *s) {
  static const char hex[] = "0123456789abcdef";
  buf_putc(b, '"');
  const char *run = s;
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    const char *esc = NULL;
    char u[7];
    switch (*p) {
      case '"': esc = "\\\""; break;
      case '\\': esc = "\\\\"; break;
      case '\b': esc = "\\b"; break;
      case '\f': esc = "\\f"; break;
      case '\n': esc = "\\n"; break;
      case '\r': esc = "\\r"; break;
      case '\t': esc = "\\t"; break;
      default:
        if (*p < 0x20) {
          u[0] = '\\', u[1] = 'u', u[2] = '0', u[3] = '0', u[4] = hex[*p >> 4], u[5] = hex[*p & 15], u[6] = 0;
          esc = u;
        }
    }
    if (!esc) continue;
    buf_put(b, run, (size_t)((const char *)p - run));
    buf_puts(b, esc);
    run = (const char *)p + 1;
  }
  buf_puts(b, run);
  buf_putc(b, '"');
}

char *jv_quote(const char *s) {
  Buf b = {0};
  put_quoted(&b, s ? s : "");
  return buf_take(&b);
}

static void newline(Buf *b, int indent, int depth) {
  buf_putc(b, '\n');
  for (int i = 0; i < indent * depth; i++) buf_putc(b, ' ');
}

static void emit(Buf *b, const Jv *v, int indent, int depth) {
  char num[40];
  switch (v ? v->t : JV_NULL) {
    case JV_NULL: buf_puts(b, "null"); return;
    case JV_BOOL: buf_puts(b, v->b ? "true" : "false"); return;
    case JV_NUM:
      jv_fmt_num(v->n, num);
      buf_puts(b, num);
      return;
    case JV_STR: put_quoted(b, v->s); return;
    case JV_ARR:
    case JV_OBJ: {
      bool obj = v->t == JV_OBJ;
      buf_putc(b, obj ? '{' : '[');
      if (!v->len) {
        buf_putc(b, obj ? '}' : ']');
        return;
      }
      for (size_t i = 0; i < v->len; i++) {
        if (i) buf_putc(b, ',');
        if (indent) newline(b, indent, depth + 1);
        if (obj) {
          put_quoted(b, v->keys[i]);
          buf_puts(b, indent ? ": " : ":");
        }
        emit(b, v->items[i], indent, depth + 1);
      }
      if (indent) newline(b, indent, depth);
      buf_putc(b, obj ? '}' : ']');
      return;
    }
  }
}

char *jv_stringify(const Jv *v, int indent) {
  Buf b = {0};
  emit(&b, v, indent, 0);
  return buf_take(&b);
}
