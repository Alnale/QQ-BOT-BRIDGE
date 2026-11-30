// Persona cards: named system prompts, text only. Managed from the desktop console (see console.c)
// much like the media library, but stored as one small JSON file. The active card is mirrored to
// <project>\claude-system-prompt.md, the file sessions.c passes to Claude with --system-prompt-file.
// A running CLI keeps the copy it started with, so the page tells the user to restart afterwards.
#include "personas.h"
#include "console.h"
#include "fsx.h"
#include <math.h>
#include <shlwapi.h>
#include <stdlib.h>
#include <string.h>

#define NAME_LIMIT 512
#define TEXT_LIMIT (256 * 1024)

static const char *book_path(void) { return tkeep(data_path("personas.json")); }

static char *prompt_path(void) { return tkeep(path_join(PROJECT_DIR, "claude-system-prompt.md")); }

static bool valid_id(const char *s) {
  return strlen(s) == 38 && strspn(s, "0123456789") == 13 && s[13] == '-' &&
         strspn(s + 14, "abcdef0123456789") == 24;
}

static const char *new_id(void) {
  return tfmt("%013lld-%s", (long long)now_ms(), tkeep(random_hex(12)));
}

static int fail(Jv **out, int status, const char *message) {
  *out = jv_obj();
  jv_sets(*out, "error", message);
  return status;
}

static Jv *items_of(Jv *book) {
  Jv *items = jv_get(book, "items");
  return jv_is(items, JV_ARR) ? items : jv_set(book, "items", jv_arr());
}

static long item_index(const Jv *items, const char *id) {
  for (size_t i = 0; jv_is(items, JV_ARR) && i < items->len; i++)
    if (str_eq(jv_gets(items->items[i], "id", ""), id)) return (long)i;
  return -1;
}

// First run: take the existing persona file (the Node version's location as fallback) as one card,
// so nothing is lost when the page opens.
static void seed_from_prompt(Jv *book) {
  char *file = prompt_path();
  if (!file_exists(file)) file = tkeep(path_join(PROJECT_DIR, "app\\claude-system-prompt.md"));
  if (!file_exists(file)) return;
  size_t n = 0;
  char *text = file_read(file, &n);
  if (!text) return;
  const char *id = new_id();
  Jv *item = jv_obj();
  jv_sets(item, "id", id);
  jv_sets(item, "name", "默认人设");
  jv_sets(item, "text", text);
  jv_setn(item, "revision", 1);
  jv_setn(item, "updated_at", (double)now_ms());
  free(text);
  jv_insert(items_of(book), 0, item);
  jv_sets(book, "active", id);
}

static Jv *load_book(bool *seeded) {
  *seeded = false;
  Jv *book = json_read_file(book_path());
  if (!jv_is(book, JV_OBJ)) {
    jv_free(book);
    book = jv_obj();
  }
  items_of(book);
  if (!jv_get(book, "active")) jv_sets(book, "active", "");
  if (items_of(book)->len == 0 && !*jv_gets(book, "active", "")) {
    seed_from_prompt(book);
    *seeded = jv_len(items_of(book)) > 0;
  }
  return book;
}

static bool write_prompt(const char *text) {
  return file_write(prompt_path(), text, strlen(text));
}

// ---- actions ----

static int do_list(const Jv *args, Jv *book, Jv **out) {
  const char *term = ttrim(jv_gets(args, "query", ""));
  if (strlen(term) > NAME_LIMIT) return fail(out, 400, "搜索词最多 512 个 UTF-8 字节");
  wchar_t *query = *term ? u8_to_w(term) : NULL;
  const char *active = jv_gets(book, "active", "");
  Jv *items = items_of(book), *rows = jv_arr(), *result = jv_obj();
  for (size_t i = 0; i < items->len; i++) {
    Jv *item = items->items[i];
    if (query) {
      wchar_t *name = u8_to_w(jv_gets(item, "name", ""));
      bool hit = StrStrIW(name, query) != NULL;
      free(name);
      if (!hit) continue;
    }
    Jv *row = jv_obj();
    jv_sets(row, "id", jv_gets(item, "id", ""));
    jv_sets(row, "name", jv_gets(item, "name", ""));
    jv_setn(row, "revision", jv_getn(item, "revision", 0));
    jv_setn(row, "updated_at", jv_getn(item, "updated_at", 0));
    jv_setb(row, "active", str_eq(jv_gets(item, "id", ""), active));
    jv_push(rows, row);
  }
  free(query);
  for (size_t i = 1; i < rows->len; i++) { // newest first
    Jv *row = rows->items[i];
    size_t j = i;
    while (j > 0 && jv_getn(rows->items[j - 1], "updated_at", 0) < jv_getn(row, "updated_at", 0))
      rows->items[j] = rows->items[j - 1], j--;
    rows->items[j] = row;
  }
  jv_set(result, "active", jv_str(active));
  jv_set(result, "items", rows);
  *out = result;
  return 200;
}

static int do_get(const Jv *args, Jv *book, Jv **out) {
  const char *id = jv_gets(args, "id", "");
  if (!valid_id(id)) return fail(out, 400, "请提供有效的卡片 ID");
  Jv *items = items_of(book);
  long i = item_index(items, id);
  if (i < 0) return fail(out, 404, "人设卡已不存在");
  Jv *o = jv_clone(items->items[i]);
  jv_setb(o, "active", str_eq(id, jv_gets(book, "active", "")));
  jv_setb(o, "restartRequired", false);
  *out = o;
  return 200;
}

static int do_save(const Jv *args, Jv *book, Jv **out) {
  const char *name = ttrim(jv_gets(args, "name", ""));
  const char *text = jv_gets(args, "text", NULL);
  if (!*name) return fail(out, 400, "名称不能为空");
  if (strlen(name) > NAME_LIMIT) return fail(out, 400, "名称最多 512 个 UTF-8 字节");
  if (!text) return fail(out, 400, "请输入人设内容");
  if (strlen(text) > TEXT_LIMIT) return fail(out, 400, "人设内容最多 256 KiB");
  const char *id = new_id();
  Jv *item = jv_obj();
  jv_sets(item, "id", id);
  jv_sets(item, "name", name);
  jv_sets(item, "text", text);
  jv_setn(item, "revision", 1);
  jv_setn(item, "updated_at", (double)now_ms());
  jv_insert(items_of(book), 0, item);
  Jv *o = jv_clone(item);
  jv_setb(o, "active", false);
  jv_setb(o, "restartRequired", false);
  *out = o;
  return 200;
}

static int do_update(const Jv *args, Jv *book, Jv **out) {
  const char *id = jv_gets(args, "id", "");
  if (!valid_id(id)) return fail(out, 400, "请提供有效的卡片 ID");
  Jv *items = items_of(book);
  long i = item_index(items, id);
  if (i < 0) return fail(out, 404, "人设卡已不存在");
  Jv *item = items->items[i];
  double revision = jv_getn(item, "revision", 0);
  if (jv_has(args, "if_revision")) {
    double expected = jv_getn(args, "if_revision", -1);
    if (!(expected >= 0 && expected < 9007199254740991.0 && floor(expected) == expected))
      return fail(out, 400, "卡片版本无效");
    if (expected != revision) return fail(out, 409, "人设卡已修改，请重新打开后再操作");
  }
  bool changed = false;
  if (jv_has(args, "name")) {
    const char *name = ttrim(jv_gets(args, "name", ""));
    if (!*name) return fail(out, 400, "名称不能为空");
    if (strlen(name) > NAME_LIMIT) return fail(out, 400, "名称最多 512 个 UTF-8 字节");
    jv_sets(item, "name", name);
    changed = true;
  }
  if (jv_has(args, "text")) {
    const char *text = jv_gets(args, "text", NULL);
    if (!text) return fail(out, 400, "请输入人设内容");
    if (strlen(text) > TEXT_LIMIT) return fail(out, 400, "人设内容最多 256 KiB");
    jv_sets(item, "text", text);
    changed = true;
  }
  if (!changed) return fail(out, 400, "请提供新名称或新内容");
  bool active = str_eq(id, jv_gets(book, "active", ""));
  jv_setn(item, "revision", revision + 1);
  jv_setn(item, "updated_at", (double)now_ms());
  if (active && !write_prompt(jv_gets(item, "text", ""))) return fail(out, 500, "无法写入人设文件");
  Jv *o = jv_clone(item);
  jv_setb(o, "active", active);
  jv_setb(o, "restartRequired", active);
  *out = o;
  return 200;
}

static int do_delete(const Jv *args, Jv *book, Jv **out) {
  const char *id = jv_gets(args, "id", "");
  if (!valid_id(id)) return fail(out, 400, "请提供有效的卡片 ID");
  Jv *items = items_of(book);
  long i = item_index(items, id);
  if (i < 0) return fail(out, 404, "人设卡已不存在");
  if (str_eq(id, jv_gets(book, "active", "")))
    return fail(out, 400, "这张人设卡正在启用，请先启用其他卡片");
  if (jv_has(args, "if_revision") &&
      jv_getn(args, "if_revision", -1) != jv_getn(items->items[i], "revision", 0))
    return fail(out, 409, "人设卡已修改，请重新打开后再操作");
  jv_free(jv_remove(items, (size_t)i));
  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  jv_sets(o, "id", id);
  *out = o;
  return 200;
}

static int do_activate(const Jv *args, Jv *book, Jv **out) {
  const char *id = jv_gets(args, "id", "");
  if (!valid_id(id)) return fail(out, 400, "请提供有效的卡片 ID");
  Jv *items = items_of(book);
  long i = item_index(items, id);
  if (i < 0) return fail(out, 404, "人设卡已不存在");
  if (!write_prompt(jv_gets(items->items[i], "text", "")))
    return fail(out, 500, "无法写入人设文件");
  jv_sets(book, "active", id);
  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  jv_sets(o, "id", id);
  jv_setb(o, "restartRequired", true);
  *out = o;
  return 200;
}

int personas_request(const char *action, const Jv *args, Jv **out) {
  *out = NULL;
  bool list = str_eq(action, "list"), get = str_eq(action, "get");
  if (!list && !get && !str_eq(action, "save") && !str_eq(action, "update") &&
      !str_eq(action, "delete") && !str_eq(action, "activate"))
    return fail(out, 400, "使用 list、get、save、update、delete 或 activate");
  Jv *body = args ? (Jv *)args : jv_obj();
  FileLock *lock = flock_acquire(tkeep(data_path("personas")));
  if (!lock) {
    if (!args) jv_free(body);
    return fail(out, 500, "人设卡正忙，请重试");
  }
  bool seeded = false;
  Jv *book = load_book(&seeded);
  int status;
  if (list) status = do_list(body, book, out);
  else if (get) status = do_get(body, book, out);
  else if (str_eq(action, "save")) status = do_save(body, book, out);
  else if (str_eq(action, "update")) status = do_update(body, book, out);
  else if (str_eq(action, "delete")) status = do_delete(body, book, out);
  else status = do_activate(body, book, out);
  bool mutate = !list && !get;
  if ((seeded || (mutate && status == 200)) && !json_write_atomic(book_path(), book)) {
    jv_free(*out);
    status = fail(out, 500, "无法保存人设卡");
  }
  jv_free(book);
  if (!args) jv_free(body);
  flock_release(lock);
  if (mutate && status == 200) console_personas_changed();
  return status;
}
