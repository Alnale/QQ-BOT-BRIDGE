// JSON values as a mutable tree, with JavaScript semantics where the gateway relies on them:
// objects keep insertion order, a missing key differs from null, output matches JSON.stringify
// (numbers, escaping, 2-space indentation). Strings are UTF-8.
//
// Ownership: a value belongs to its parent once set or pushed; jv_free frees the whole subtree.
// Getters return borrowed pointers that stay valid until the parent changes.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef enum { JV_NULL, JV_BOOL, JV_NUM, JV_STR, JV_ARR, JV_OBJ } JvType;

typedef struct Jv Jv;
struct Jv {
  JvType t;
  bool b;
  double n;
  char *s;
  size_t len, cap; // JV_ARR / JV_OBJ
  Jv **items;
  char **keys;     // JV_OBJ
  uint32_t *bidx;  // JV_OBJ only: lazily built key index once the object is large
  size_t bcap;     // buckets in bidx (power of two)
};

Jv *jv_parse(const char *text);              // NULL on malformed input
Jv *jv_parsen(const char *text, size_t n);
char *jv_stringify(const Jv *v, int indent); // indent 0: compact; 2: like JSON.stringify(v, null, 2)
char *jv_quote(const char *s);               // a JSON string literal

Jv *jv_null(void);
Jv *jv_bool(bool b);
Jv *jv_num(double n);
Jv *jv_str(const char *s);                   // copies; NULL -> null
Jv *jv_strn(const char *s, size_t n);
Jv *jv_str_own(char *s);                     // takes ownership of a malloc'ed string
Jv *jv_arr(void);
Jv *jv_obj(void);
Jv *jv_clone(const Jv *v);
void jv_free(Jv *v);

// objects
Jv *jv_get(const Jv *o, const char *key);    // NULL when o is not an object or has no such key
bool jv_has(const Jv *o, const char *key);
Jv *jv_set(Jv *o, const char *key, Jv *val); // replaces (and frees) an existing value; returns val
bool jv_del(Jv *o, const char *key);
Jv *jv_take(Jv *o, const char *key);         // removes the member and hands it to the caller
Jv *jv_child(Jv *o, const char *key);        // the object member key, created (or replaced) as {} when it is not an object
Jv *jv_child_arr(Jv *o, const char *key);    // same for an array

// arrays
Jv *jv_push(Jv *a, Jv *val);
Jv *jv_at(const Jv *a, size_t i);
void jv_insert(Jv *a, size_t i, Jv *val);
Jv *jv_remove(Jv *a, size_t i);              // hands the item to the caller
void jv_clear(Jv *a);
size_t jv_len(const Jv *v);                  // items or members; 0 for scalars and NULL

// typed reads with fallbacks (key may be NULL to read v itself)
const char *jv_gets(const Jv *o, const char *key, const char *fallback); // only real strings
double jv_getn(const Jv *o, const char *key, double fallback);           // only real numbers
int64_t jv_geti(const Jv *o, const char *key, int64_t fallback);
bool jv_getb(const Jv *o, const char *key);                               // JS truthiness of the member
bool jv_truthy(const Jv *v);                                              // JS truthiness (missing = false)
bool jv_is(const Jv *v, JvType t);
Jv *jv_path(const Jv *o, const char *dotted);                             // "a.b.c"; no array indexes

// typed writes
Jv *jv_sets(Jv *o, const char *key, const char *s);
Jv *jv_setn(Jv *o, const char *key, double n);
Jv *jv_setb(Jv *o, const char *key, bool b);
Jv *jv_setnull(Jv *o, const char *key);
Jv *jv_pushs(Jv *a, const char *s);

// Number formatting exactly as JavaScript's String(n).
void jv_fmt_num(double n, char out[40]);
