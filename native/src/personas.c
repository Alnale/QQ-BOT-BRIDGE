// Unified persona card book: any card can be bound to any AI backend,
// each backend holds at most one card, and unbound backends run cleanly with defaults.
#include "personas.h"
#include "console.h"
#include "fsx.h"
#include <math.h>
#include <shlwapi.h>
#include <stdlib.h>
#include <string.h>

#define NAME_LIMIT 512
#define TEXT_LIMIT (256 * 1024)
#define TARGET_COUNT 4

static const char *const target_names[TARGET_COUNT] = {"claude", "gemini", "deepseek", "third-party"};
static const char *const target_labels[TARGET_COUNT] = {"Claude", "Gemini", "DeepSeek", "第三方"};
static const char *const legacy_book_names[TARGET_COUNT] = {
    "personas.json", "personas-gemini.json", "personas-deepseek.json", "personas-third-party.json"};

static const char *main_book_path(void) { return tkeep(data_path("personas.json")); }
static char *prompt_path(void) { return tkeep(path_join(PROJECT_DIR, "claude-system-prompt.md")); }

static int parse_target(const char *name) {
  if (!name) return -1;
  for (int i = 0; i < TARGET_COUNT; i++)
    if (str_eq(name, target_names[i])) return i;
  return -1;
}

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
  if (!id || !*id) return -1;
  for (size_t i = 0; jv_is(items, JV_ARR) && i < items->len; i++)
    if (str_eq(jv_gets(items->items[i], "id", ""), id)) return (long)i;
  return -1;
}

static Jv *bindings_of(Jv *book) {
  Jv *b = jv_get(book, "bindings");
  if (!jv_is(b, JV_OBJ)) b = jv_set(book, "bindings", jv_obj());
  for (int i = 0; i < TARGET_COUNT; i++)
    if (!jv_is(jv_get(b, target_names[i]), JV_STR)) jv_sets(b, target_names[i], "");
  return b;
}

static const char *bound_id(const Jv *book, PersonaTarget target) {
  const Jv *b = jv_get(book, "bindings");
  if (jv_is(b, JV_OBJ)) return jv_gets(b, target_names[target], "");
  return target == PERSONA_CLAUDE ? jv_gets(book, "active", "") : "";
}

static Jv *bound_card(Jv *book, PersonaTarget target) {
  const char *id = bound_id(book, target);
  Jv *items = jv_get(book, "items");
  long index = *id ? item_index(items, id) : -1;
  return index < 0 ? NULL : jv_at(items, (size_t)index);
}

static Jv *targets_for_card(const Jv *book, const char *id) {
  Jv *arr = jv_arr();
  if (!id || !*id) return arr;
  for (int i = 0; i < TARGET_COUNT; i++)
    if (str_eq(bound_id(book, (PersonaTarget)i), id)) jv_pushs(arr, target_names[i]);
  return arr;
}

static bool card_is_bound_to(const Jv *book, const char *id, PersonaTarget target) {
  return id && *id && str_eq(bound_id(book, target), id);
}

// First run: import an existing claude-system-prompt.md (or the Node version's fallback) as a card
// bound to Claude, so existing users do not lose their setup. Fresh installs have none and stay empty.
static bool seed_from_prompt(Jv *book) {
  char *file = prompt_path();
  if (!file_exists(file)) file = tkeep(path_join(PROJECT_DIR, "app\\claude-system-prompt.md"));
  if (!file_exists(file)) return false;
  size_t n = 0;
  char *text = file_read(file, &n);
  if (!text) return false;
  const char *id = new_id();
  Jv *item = jv_obj();
  jv_sets(item, "id", id);
  jv_sets(item, "name", "默认人设");
  jv_sets(item, "text", text);
  jv_setn(item, "revision", 1);
  jv_setn(item, "updated_at", (double)now_ms());
  free(text);
  jv_insert(items_of(book), 0, item);
  jv_sets(bindings_of(book), target_names[PERSONA_CLAUDE], id);
  jv_sets(book, "active", id);
  return true;
}

static bool merge_legacy_books(Jv *book) {
  bool merged = false;
  Jv *items = items_of(book);
  Jv *bindings = bindings_of(book);
  for (int t = PERSONA_GEMINI; t < TARGET_COUNT; t++) {
    const char *path = tkeep(data_path(legacy_book_names[t]));
    if (!file_exists(path)) continue;
    Jv *legacy = json_read_file(path);
    if (!jv_is(legacy, JV_OBJ)) {
      jv_free(legacy);
      continue;
    }
    const char *legacyActive = jv_gets(legacy, "active", "");
    const char *mappedActive = "";
    Jv *legacyItems = jv_get(legacy, "items");
    if (jv_is(legacyItems, JV_ARR)) {
      for (size_t i = 0; i < legacyItems->len; i++) {
        Jv *src = legacyItems->items[i];
        if (!jv_is(src, JV_OBJ)) continue;
        const char *oldId = jv_gets(src, "id", "");
        Jv *copy = jv_clone(src);
        const char *finalId = oldId;
        if (!valid_id(oldId) || item_index(items, oldId) >= 0) {
          finalId = new_id();
          jv_sets(copy, "id", finalId);
        }
        if (*legacyActive && str_eq(oldId, legacyActive)) mappedActive = tdup(finalId);
        jv_push(items, copy);
        merged = true;
      }
    }
    if (*mappedActive && item_index(items, mappedActive) >= 0) {
      jv_sets(bindings, target_names[t], mappedActive);
      merged = true;
    }
    jv_free(legacy);
  }
  return merged;
}

static Jv *load_book(bool *migrated) {
  *migrated = false;
  const char *path = main_book_path();
  bool existed = file_exists(path);
  Jv *book = json_read_for_update(path, JV_OBJ, NULL);
  if (!book) return NULL;
  Jv *items = items_of(book);
  bool hadBindings = jv_is(jv_get(book, "bindings"), JV_OBJ);
  Jv *bindings = bindings_of(book);
  if (!hadBindings) {
    const char *oldActive = tdup(jv_gets(book, "active", ""));
    if (*oldActive && item_index(items, oldActive) >= 0) jv_sets(bindings, target_names[PERSONA_CLAUDE], oldActive);
    bool mergedLegacy = merge_legacy_books(book);
    bool seeded = (!existed && items->len == 0) ? seed_from_prompt(book) : false;
    *migrated = existed || mergedLegacy || seeded;
  }
  // Drop dangling bindings pointing to missing cards.
  for (int i = 0; i < TARGET_COUNT; i++) {
    const char *id = jv_gets(bindings, target_names[i], "");
    if (*id && item_index(items, id) < 0) {
      jv_sets(bindings, target_names[i], "");
      *migrated = true;
    }
  }
  jv_sets(book, "active", tdup(jv_gets(bindings, target_names[PERSONA_CLAUDE], "")));
  return book;
}

Jv *persona_active(PersonaTarget target) {
  if (target < PERSONA_CLAUDE || target >= TARGET_COUNT) return NULL;
  Jv *book = json_read_file(main_book_path());
  if (jv_is(book, JV_OBJ)) {
    if (jv_is(jv_get(book, "bindings"), JV_OBJ)) {
      Jv *card = jv_clone(bound_card(book, target));
      jv_free(book);
      return card;
    }
    if (target == PERSONA_CLAUDE) {
      Jv *card = jv_clone(bound_card(book, PERSONA_CLAUDE));
      jv_free(book);
      return card;
    }
  }
  jv_free(book);
  if (target != PERSONA_CLAUDE) {
    Jv *legacy = json_read_file(tkeep(data_path(legacy_book_names[target])));
    if (jv_is(legacy, JV_OBJ)) {
      const char *id = jv_gets(legacy, "active", "");
      Jv *items = jv_get(legacy, "items");
      long index = *id ? item_index(items, id) : -1;
      Jv *card = index < 0 ? NULL : jv_clone(jv_at(items, (size_t)index));
      jv_free(legacy);
      return card;
    }
    jv_free(legacy);
  }
  return NULL;
}

char *persona_claude_prompt_file(void) {
  const char *bookPath = main_book_path();
  char *mine = prompt_path();
  if (file_exists(bookPath)) {
    Jv *book = json_read_file(bookPath);
    if (!jv_is(book, JV_OBJ)) {
      jv_free(book);
      return NULL;
    }
    Jv *card = bound_card(book, PERSONA_CLAUDE);
    if (!card) {
      jv_free(book);
      return NULL;
    }
    if (file_exists(mine)) {
      jv_free(book);
      return mine;
    }
    const char *text = jv_gets(card, "text", "");
    char *out = NULL;
    if (file_write_atomic(mine, text, strlen(text))) out = mine;
    else {
      char *fallback = tkeep(data_path("claude-system-prompt.md"));
      if (file_write_atomic(fallback, text, strlen(text))) out = fallback;
    }
    jv_free(book);
    return out;
  }
  if (file_exists(mine)) return mine;
  char *legacy = tkeep(path_join(PROJECT_DIR, "app\\claude-system-prompt.md"));
  return file_exists(legacy) ? legacy : NULL;
}

static bool persist_book(Jv *book, bool mirrorClaude) {
  const char *claudeId = tdup(bound_id(book, PERSONA_CLAUDE));
  jv_sets(book, "active", claudeId);
  if (!mirrorClaude) return json_write_atomic(main_book_path(), book);

  const char *file = prompt_path();
  bool existed = file_exists(file);
  size_t previousSize = 0;
  char *previous = existed ? file_read(file, &previousSize) : NULL;
  if (existed && !previous) return false;

  Jv *claudeCard = bound_card(book, PERSONA_CLAUDE);
  bool fileChanged = false;
  bool fileOk = true;
  if (claudeCard) {
    const char *text = jv_gets(claudeCard, "text", "");
    fileOk = file_write_atomic(file, text, strlen(text));
    fileChanged = fileOk;
  } else if (existed) {
    fileOk = file_remove(file);
    fileChanged = fileOk;
  }

  bool saved = fileOk && json_write_atomic(main_book_path(), book);
  if (fileChanged && !saved) {
    bool restored = existed ? file_write_atomic(file, previous, previousSize) : file_remove(file);
    if (!restored) log_line("ERROR", "Could not restore Claude persona prompt", file);
  }
  free(previous);
  return saved;
}

// ---- actions ----

static int do_list(const Jv *args, Jv *book, int filterTarget, Jv **out) {
  const char *term = ttrim(jv_gets(args, "query", ""));
  if (strlen(term) > NAME_LIMIT) return fail(out, 400, "搜索词最多 512 个 UTF-8 字节");
  wchar_t *query = *term ? u8_to_w(term) : NULL;
  const char *active = filterTarget >= 0 ? bound_id(book, (PersonaTarget)filterTarget) : bound_id(book, PERSONA_CLAUDE);
  Jv *items = items_of(book), *rows = jv_arr(), *result = jv_obj();
  for (size_t i = 0; i < items->len; i++) {
    Jv *item = items->items[i];
    if (query) {
      wchar_t *name = u8_to_w(jv_gets(item, "name", ""));
      bool hit = StrStrIW(name, query) != NULL;
      free(name);
      if (!hit) continue;
    }
    const char *id = jv_gets(item, "id", "");
    Jv *boundTargets = targets_for_card(book, id);
    bool isActive = filterTarget >= 0 ? card_is_bound_to(book, id, (PersonaTarget)filterTarget) : (boundTargets->len > 0);
    Jv *row = jv_obj();
    jv_sets(row, "id", id);
    jv_sets(row, "name", jv_gets(item, "name", ""));
    jv_setn(row, "revision", jv_getn(item, "revision", 0));
    jv_setn(row, "updated_at", jv_getn(item, "updated_at", 0));
    jv_setb(row, "active", isActive);
    jv_set(row, "targets", boundTargets);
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
  jv_sets(result, "active", active);
  jv_set(result, "bindings", jv_clone(bindings_of(book)));
  jv_set(result, "items", rows);
  *out = result;
  return 200;
}

static int do_get(const Jv *args, Jv *book, int filterTarget, Jv **out) {
  const char *id = jv_gets(args, "id", "");
  if (!valid_id(id)) return fail(out, 400, "请提供有效的卡片 ID");
  Jv *items = items_of(book);
  long i = item_index(items, id);
  if (i < 0) return fail(out, 404, "人设卡已不存在");
  Jv *boundTargets = targets_for_card(book, id);
  bool isActive = filterTarget >= 0 ? card_is_bound_to(book, id, (PersonaTarget)filterTarget) : (boundTargets->len > 0);
  Jv *o = jv_clone(items->items[i]);
  jv_setb(o, "active", isActive);
  jv_set(o, "targets", boundTargets);
  jv_set(o, "bindings", jv_clone(bindings_of(book)));
  jv_setb(o, "restartRequired", false);
  *out = o;
  return 200;
}

static int do_save(const Jv *args, Jv *book, Jv **out, bool *claudeDirty) {
  const char *name = ttrim(jv_gets(args, "name", ""));
  const char *text = jv_gets(args, "text", NULL);
  if (!*name) return fail(out, 400, "名称不能为空");
  if (strlen(name) > NAME_LIMIT) return fail(out, 400, "名称最多 512 个 UTF-8 字节");
  if (!text) return fail(out, 400, "请输入人设内容");
  if (strlen(text) > TEXT_LIMIT) return fail(out, 400, "人设内容最多 256 KiB");

  bool bindMask[TARGET_COUNT] = {false};
  if (jv_has(args, "targets")) {
    const Jv *list = jv_get(args, "targets");
    if (!jv_is(list, JV_ARR)) return fail(out, 400, "绑定后端格式无效");
    for (size_t i = 0; i < list->len; i++) {
      int t = parse_target(jv_gets(list->items[i], NULL, NULL));
      if (t < 0) return fail(out, 400, "人设类别无效");
      bindMask[t] = true;
    }
  }

  const char *id = new_id();
  Jv *item = jv_obj();
  jv_sets(item, "id", id);
  jv_sets(item, "name", name);
  jv_sets(item, "text", text);
  jv_setn(item, "revision", 1);
  jv_setn(item, "updated_at", (double)now_ms());
  jv_insert(items_of(book), 0, item);

  Jv *bindings = bindings_of(book);
  for (int t = 0; t < TARGET_COUNT; t++) {
    if (!bindMask[t]) continue;
    jv_sets(bindings, target_names[t], id);
    if (t == PERSONA_CLAUDE) *claudeDirty = true;
  }

  Jv *boundTargets = targets_for_card(book, id);
  Jv *o = jv_clone(item);
  jv_setb(o, "active", boundTargets->len > 0);
  jv_set(o, "targets", boundTargets);
  jv_set(o, "bindings", jv_clone(bindings));
  jv_setb(o, "restartRequired", *claudeDirty);
  *out = o;
  return 200;
}

static int do_update(const Jv *args, Jv *book, Jv **out, bool *claudeDirty) {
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
  bool boundToClaude = card_is_bound_to(book, id, PERSONA_CLAUDE);
  if (boundToClaude) *claudeDirty = true;
  jv_setn(item, "revision", revision + 1);
  jv_setn(item, "updated_at", (double)now_ms());
  Jv *boundTargets = targets_for_card(book, id);
  Jv *o = jv_clone(item);
  jv_setb(o, "active", boundTargets->len > 0);
  jv_set(o, "targets", boundTargets);
  jv_set(o, "bindings", jv_clone(bindings_of(book)));
  jv_setb(o, "restartRequired", boundToClaude);
  *out = o;
  return 200;
}

static int do_delete(const Jv *args, Jv *book, Jv **out) {
  const char *id = jv_gets(args, "id", "");
  if (!valid_id(id)) return fail(out, 400, "请提供有效的卡片 ID");
  Jv *items = items_of(book);
  long i = item_index(items, id);
  if (i < 0) return fail(out, 404, "人设卡已不存在");

  char *boundLabels[TARGET_COUNT];
  size_t boundCount = 0;
  for (int t = 0; t < TARGET_COUNT; t++)
    if (card_is_bound_to(book, id, (PersonaTarget)t)) boundLabels[boundCount++] = (char *)target_labels[t];
  if (boundCount > 0)
    return fail(out, 400, tfmt("这张人设卡正在绑定给 %s，请先解绑后再删除", tjoin(boundLabels, boundCount, "、")));

  if (jv_has(args, "if_revision") &&
      jv_getn(args, "if_revision", -1) != jv_getn(items->items[i], "revision", 0))
    return fail(out, 409, "人设卡已修改，请重新打开后再操作");
  jv_free(jv_remove(items, (size_t)i));
  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  jv_sets(o, "id", id);
  jv_set(o, "bindings", jv_clone(bindings_of(book)));
  *out = o;
  return 200;
}

static int do_bind(const Jv *args, Jv *book, int target, Jv **out, bool *claudeDirty) {
  if (target < 0) return fail(out, 400, "请选择要绑定的 AI 后端");
  const char *id = jv_gets(args, "id", "");
  if (!valid_id(id)) return fail(out, 400, "请提供有效的卡片 ID");
  Jv *items = items_of(book);
  long i = item_index(items, id);
  if (i < 0) return fail(out, 404, "人设卡已不存在");
  Jv *bindings = bindings_of(book);
  const char *previousId = tdup(jv_gets(bindings, target_names[target], ""));
  jv_sets(bindings, target_names[target], id);
  if (target == PERSONA_CLAUDE) *claudeDirty = true;
  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  jv_sets(o, "id", id);
  jv_sets(o, "target", target_names[target]);
  jv_sets(o, "previousId", previousId);
  jv_set(o, "targets", targets_for_card(book, id));
  jv_set(o, "bindings", jv_clone(bindings));
  jv_setb(o, "restartRequired", target == PERSONA_CLAUDE);
  *out = o;
  return 200;
}

static int do_unbind(const Jv *args, Jv *book, int target, bool allTargets, Jv **out, bool *claudeDirty) {
  const char *id = jv_gets(args, "id", "");
  if (*id && !valid_id(id)) return fail(out, 400, "请提供有效的卡片 ID");
  Jv *bindings = bindings_of(book);
  Jv *unbound = jv_arr();

  if (allTargets) {
    if (!*id) {
      for (int t = 0; t < TARGET_COUNT; t++) {
        const char *cur = jv_gets(bindings, target_names[t], "");
        if (!*cur) continue;
        jv_sets(bindings, target_names[t], "");
        jv_pushs(unbound, target_names[t]);
        if (t == PERSONA_CLAUDE) *claudeDirty = true;
      }
    } else {
      for (int t = 0; t < TARGET_COUNT; t++) {
        if (!str_eq(jv_gets(bindings, target_names[t], ""), id)) continue;
        jv_sets(bindings, target_names[t], "");
        jv_pushs(unbound, target_names[t]);
        if (t == PERSONA_CLAUDE) *claudeDirty = true;
      }
    }
  } else {
    if (target < 0) return fail(out, 400, "请选择要解绑的 AI 后端");
    const char *cur = tdup(jv_gets(bindings, target_names[target], ""));
    if (*id && *cur && !str_eq(cur, id)) return fail(out, 400, "该 AI 后端当前未绑定这张人设卡");
    if (*cur) {
      jv_sets(bindings, target_names[target], "");
      jv_pushs(unbound, target_names[target]);
      if (target == PERSONA_CLAUDE) *claudeDirty = true;
    }
  }

  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  if (*id) jv_sets(o, "id", id);
  jv_sets(o, "target", allTargets ? "all" : target_names[target]);
  jv_set(o, "unboundTargets", unbound);
  if (*id) jv_set(o, "targets", targets_for_card(book, id));
  jv_set(o, "bindings", jv_clone(bindings));
  jv_setb(o, "restartRequired", *claudeDirty);
  *out = o;
  return 200;
}

int personas_request(const char *action, const Jv *args, Jv **out) {
  *out = NULL;
  bool isList = str_eq(action, "list");
  bool isGet = str_eq(action, "get");
  bool isSave = str_eq(action, "save");
  bool isUpdate = str_eq(action, "update");
  bool isDelete = str_eq(action, "delete");
  bool isBind = str_eq(action, "activate") || str_eq(action, "bind");
  bool isUnbind = str_eq(action, "deactivate") || str_eq(action, "unbind");
  if (!isList && !isGet && !isSave && !isUpdate && !isDelete && !isBind && !isUnbind)
    return fail(out, 400, "使用 list、get、save、update、delete、bind 或 unbind");

  int target = -1;
  bool targetIsAll = false;
  if (jv_has(args, "target")) {
    const char *name = jv_gets(args, "target", "");
    if (str_eq(name, "all")) {
      if (isBind) return fail(out, 400, "人设类别无效");
      targetIsAll = true;
    } else {
      target = parse_target(name);
      if (target < 0) return fail(out, 400, "人设类别无效");
    }
  } else if (isBind) {
    target = PERSONA_CLAUDE; // backward compatibility for activate without target
  } else if (isUnbind) {
    targetIsAll = true;
  }

  FileLock *lock = flock_acquire(tkeep(data_path("personas")));
  if (!lock) return fail(out, 500, "人设卡正忙，请重试");
  bool migrated = false;
  Jv *book = load_book(&migrated);
  bool claudeDirty = false;
  int status;
  if (!book) status = fail(out, 500, "无法读取人设卡");
  else if (isList) status = do_list(args, book, target, out);
  else if (isGet) status = do_get(args, book, target, out);
  else if (isSave) status = do_save(args, book, out, &claudeDirty);
  else if (isUpdate) status = do_update(args, book, out, &claudeDirty);
  else if (isDelete) status = do_delete(args, book, out);
  else if (isBind) status = do_bind(args, book, target, out, &claudeDirty);
  else status = do_unbind(args, book, target, targetIsAll, out, &claudeDirty);

  bool mutate = !isList && !isGet;
  if ((migrated || (mutate && status == 200)) && !persist_book(book, claudeDirty)) {
    jv_free(*out);
    status = fail(out, 500, "无法保存人设卡");
  }
  if (status == 200 && !jv_has(*out, "target"))
    jv_sets(*out, "target", target >= 0 ? target_names[target] : "all");
  jv_free(book);
  flock_release(lock);
  if (mutate && status == 200) console_personas_changed();
  return status;
}
