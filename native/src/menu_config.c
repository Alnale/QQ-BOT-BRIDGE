#include "menu_config.h"
#include "commands.h"
#include "core.h"
#include "fsx.h"
#include "net.h"
#include <stdlib.h>
#include <string.h>

static Jv *err_obj(const char *msg) {
  Jv *o = jv_obj();
  jv_sets(o, "error", msg);
  return o;
}

// QQ counts ASCII (< 0x80) as 1 unit and non-ASCII (e.g. CJK) codepoints as 2 units.
static size_t qq_char_units(const char *s) {
  size_t units = 0;
  for (const unsigned char *p = (const unsigned char *)(s ? s : ""); *p;) {
    if (*p < 0x80) {
      units += 1;
      p += 1;
    } else {
      units += 2;
      if ((*p & 0xE0) == 0xC0 && p[1]) p += 2;
      else if ((*p & 0xF0) == 0xE0 && p[1] && p[2]) p += 3;
      else if ((*p & 0xF8) == 0xF0 && p[1] && p[2] && p[3]) p += 4;
      else p += 1;
    }
  }
  return units;
}

static size_t utf8_codepoints(const char *s) {
  size_t count = 0;
  for (const unsigned char *p = (const unsigned char *)(s ? s : ""); *p; p++)
    if ((*p & 0xC0) != 0x80) count++;
  return count;
}

static bool valid_https_url(const char *url) {
  if (!url || !str_starts(url, "https://")) return false;
  const char *rest = url + 8;
  if (!*rest) return false;
  for (const unsigned char *p = (const unsigned char *)url; *p; p++)
    if (*p <= 0x20) return false;
  return true;
}

static bool valid_panel_id(const char *id) {
  return id && *id && !str_eq(id, ".") && !str_eq(id, "..") && !strpbrk(id, "/\\?#%");
}

// ---- gateway-local panel library ----
// QQ keeps only one all-scope panel per scene: creating another one replaces the previous. The
// gateway therefore stores its own list in data/menu-panels.json so several panels can be kept and
// edited; pushing one to QQ updates/replaces the scene's remote panel, the rest stay local.

static Jv *local_store_new(void) {
  Jv *store = jv_obj();
  jv_setn(store, "version", 1);
  jv_set(store, "panels", jv_arr());
  jv_set(store, "menus", jv_arr());
  return store;
}

static Jv *local_store_load(void) {
  char *path = data_path("menu-panels.json");
  Jv *store = json_read_file(path);
  free(path);
  if (jv_is(store, JV_OBJ) && jv_is(jv_get(store, "panels"), JV_ARR)) {
    if (!jv_is(jv_get(store, "menus"), JV_ARR)) jv_set(store, "menus", jv_arr());
    return store;
  }
  jv_free(store);
  return local_store_new();
}

static bool local_store_save(Jv *store) {
  char *path = data_path("menu-panels.json");
  bool ok = json_write_atomic(path, store);
  free(path);
  return ok;
}

static Jv *local_panels(Jv *store) {
  Jv *panels = jv_get(store, "panels");
  return jv_is(panels, JV_ARR) ? panels : jv_set(store, "panels", jv_arr());
}

static Jv *local_menus(Jv *store) {
  Jv *menus = jv_get(store, "menus");
  return jv_is(menus, JV_ARR) ? menus : jv_set(store, "menus", jv_arr());
}

static long local_find(Jv *panels, const char *localId) {
  if (!localId || !*localId) return -1;
  for (size_t i = 0; i < panels->len; i++)
    if (str_eq(jv_gets(panels->items[i], "local_id", ""), localId)) return (long)i;
  return -1;
}

static Jv *local_panels_of(Jv *store, const char *scope) {
  Jv *out = jv_arr();
  Jv *panels = local_panels(store);
  for (size_t i = 0; i < panels->len; i++)
    if (str_eq(jv_gets(panels->items[i], "scope", ""), scope)) jv_push(out, jv_clone(panels->items[i]));
  return out;
}

static void local_attach(Jv *res, Jv *store) {
  Jv *local = jv_child(res, "local");
  jv_set(local, "c2cPanels", local_panels_of(store, "c2c"));
  jv_set(local, "groupPanels", local_panels_of(store, "group"));
  jv_set(local, "menus", jv_clone(local_menus(store)));
  jv_setn(local, "count", (double)jv_len(local_panels(store)));
  jv_setn(local, "menuCount", (double)jv_len(local_menus(store)));
}

static Jv *local_menu_reply(Jv *rec) {
  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  jv_sets(o, "local_id", jv_gets(rec, "local_id", ""));
  jv_sets(o, "name", jv_gets(rec, "name", ""));
  jv_set(o, "menu", jv_clone(jv_get(rec, "menu")));
  jv_setb(o, "synced", jv_getb(rec, "synced"));
  if (jv_has(rec, "remote_version")) jv_setn(o, "remote_version", jv_getn(rec, "remote_version", 0));
  return o;
}

// Adopts the existing QQ custom menu into local presets on first load and refreshes version metadata.
static bool local_reconcile_menu(Jv *store, const Jv *menuObj, double version) {
  bool changed = false;
  Jv *menus = local_menus(store);
  const Jv *items = jv_is(menuObj, JV_OBJ) ? jv_get(menuObj, "items") : NULL;
  size_t remoteCount = jv_is(items, JV_ARR) ? items->len : 0;
  Jv *syncedRec = NULL;
  for (size_t i = 0; i < menus->len; i++) {
    if (jv_getb(menus->items[i], "synced")) {
      syncedRec = menus->items[i];
      break;
    }
  }
  if (syncedRec) {
    if (remoteCount == 0 && jv_len(jv_get(jv_get(syncedRec, "menu"), "items")) > 0) {
      jv_setb(syncedRec, "synced", false);
      jv_del(syncedRec, "remote_version");
      changed = true;
    } else if (version > 0 && jv_getn(syncedRec, "remote_version", 0) != version) {
      jv_setn(syncedRec, "remote_version", version);
      changed = true;
    }
  } else if (menus->len == 0 && remoteCount > 0) {
    Jv *rec = jv_obj();
    jv_sets(rec, "local_id", tkeep(uuid_v4()));
    jv_sets(rec, "name", "当前 QQ 菜单");
    jv_set(rec, "menu", jv_clone(menuObj));
    jv_setb(rec, "synced", true);
    if (version > 0) jv_setn(rec, "remote_version", version);
    jv_sets(rec, "synced_at", tkeep(iso_time(now_ms())));
    jv_sets(rec, "updated_at", tkeep(iso_time(now_ms())));
    jv_push(menus, rec);
    changed = true;
  }
  return changed;
}

static Jv *local_reply(Jv *rec) {
  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  jv_sets(o, "local_id", jv_gets(rec, "local_id", ""));
  jv_sets(o, "scope", jv_gets(rec, "scope", ""));
  jv_sets(o, "target_type", jv_gets(rec, "target_type", "all"));
  jv_set(o, "panel", jv_clone(jv_get(rec, "panel")));
  if (jv_is(jv_get(rec, "openids"), JV_ARR)) jv_set(o, "openids", jv_clone(jv_get(rec, "openids")));
  if (*jv_gets(rec, "remote_panel_id", "")) jv_sets(o, "remote_panel_id", jv_gets(rec, "remote_panel_id", ""));
  if (jv_has(rec, "remote_version")) jv_setn(o, "remote_version", jv_getn(rec, "remote_version", 0));
  return o;
}

// Adopts remote panels the local store does not know yet, refreshes versions for synced ones and
// clears the sync link of panels that disappeared from QQ.
static bool local_reconcile(Jv *store, Jv *c2cRemote, Jv *groupRemote) {
  bool changed = false;
  Jv *panels = local_panels(store);
  for (size_t i = 0; i < panels->len; i++) {
    Jv *rec = panels->items[i];
    const char *rid = jv_gets(rec, "remote_panel_id", "");
    if (!*rid) continue;
    Jv *remote = str_eq(jv_gets(rec, "scope", ""), "group") ? groupRemote : c2cRemote;
    Jv *match = NULL;
    for (size_t j = 0; j < remote->len; j++)
      if (str_eq(jv_gets(remote->items[j], "panel_id", ""), rid)) {
        match = remote->items[j];
        break;
      }
    if (!match) {
      jv_del(rec, "remote_panel_id");
      jv_del(rec, "remote_version");
      changed = true;
    } else {
      double version = jv_getn(match, "version", 0);
      if (version > 0 && jv_getn(rec, "remote_version", 0) != version) {
        jv_setn(rec, "remote_version", version);
        changed = true;
      }
    }
  }
  for (int g = 0; g <= 1; g++) {
    const char *scope = g ? "group" : "c2c";
    Jv *remote = g ? groupRemote : c2cRemote;
    for (size_t j = 0; j < remote->len; j++) {
      Jv *rr = remote->items[j];
      const char *rid = jv_gets(rr, "panel_id", "");
      const Jv *panel = jv_get(rr, "panel");
      if (!*rid || !jv_is(panel, JV_OBJ)) continue;
      bool known = false;
      for (size_t i = 0; i < panels->len && !known; i++)
        known = str_eq(jv_gets(panels->items[i], "remote_panel_id", ""), rid);
      if (known) continue;
      Jv *rec = jv_obj();
      jv_sets(rec, "local_id", tkeep(uuid_v4()));
      jv_sets(rec, "scope", scope);
      jv_sets(rec, "target_type", jv_gets(rr, "target_type", "all"));
      const Jv *ids = jv_get(rr, g ? "group_openids" : "user_openids");
      if (jv_is(ids, JV_ARR)) jv_set(rec, "openids", jv_clone(ids));
      jv_set(rec, "panel", jv_clone(panel));
      jv_sets(rec, "remote_panel_id", rid);
      if (jv_has(rr, "version")) jv_setn(rec, "remote_version", jv_getn(rr, "version", 0));
      jv_sets(rec, "synced_at", tkeep(iso_time(now_ms())));
      jv_sets(rec, "updated_at", tkeep(iso_time(now_ms())));
      jv_push(panels, rec);
      changed = true;
    }
  }
  return changed;
}

static bool has_credentials(const Config *cfg) {
  return cfg && *cfg->appId && *cfg->appSecret && !cfg->credentialsUnreadable;
}

static Jv *limits_json(void) {
  Jv *o = jv_obj();
  Jv *m = jv_child(o, "menu");
  jv_setn(m, "maxItems", QQ_MENU_MAX_ITEMS);
  jv_setn(m, "nameMaxUnits", QQ_MENU_NAME_MAX_UNITS);
  jv_setn(m, "maxSubItems", QQ_MENU_MAX_SUB_ITEMS);
  jv_setn(m, "subNameMaxUnits", QQ_MENU_SUB_NAME_MAX_UNITS);
  Jv *p = jv_child(o, "panel");
  jv_setn(p, "maxTotalPanels", QQ_PANEL_MAX_TOTAL);
  jv_setn(p, "maxItems", QQ_PANEL_MAX_ITEMS);
  jv_setn(p, "nameMaxUnits", QQ_PANEL_NAME_MAX_UNITS);
  jv_setn(p, "descMaxUnits", QQ_PANEL_DESC_MAX_UNITS);
  jv_setn(p, "remarkMaxChars", QQ_PANEL_REMARK_MAX_CHARS);
  jv_setn(p, "maxTargets", QQ_PANEL_MAX_TARGETS);
  return o;
}

// Build a recommended C2C custom menu from FAMILIES[] so all installed model families stay in sync.
static Jv *default_menu_json(void) {
  Jv *menu = jv_obj();
  Jv *items = jv_child_arr(menu, "items");
  static const char *const groups[] = {"Gemini", "Claude", "DeepSeek"};
  for (size_t g = 0; g < sizeof groups / sizeof *groups; g++) {
    Jv *subs = jv_arr();
    for (size_t i = 0; i < N_FAMILIES && subs->len < QQ_MENU_MAX_SUB_ITEMS; i++) {
      const Family *f = &FAMILIES[i];
      if (!f->menuLabel) continue;
      const char *fam = f->claude ? "Claude" : f->deepseek ? "DeepSeek" : "Gemini";
      if (!str_eq(fam, groups[g])) continue;
      Jv *sub = jv_obj();
      jv_sets(sub, "type", "send_message");
      jv_sets(sub, "name", f->menuLabel);
      jv_sets(sub, "send_message", tfmt("/model %s", f->key));
      jv_push(subs, sub);
    }
    if (subs->len) {
      Jv *grp = jv_obj();
      jv_sets(grp, "type", "menu");
      jv_sets(grp, "name", groups[g]);
      jv_set(grp, "sub_menu_items", subs);
      jv_push(items, grp);
    } else {
      jv_free(subs);
    }
  }
  // Reasoning effort submenu (QQ cap: max 5 sub-items)
  {
    Jv *grp = jv_obj();
    jv_sets(grp, "type", "menu");
    jv_sets(grp, "name", "推理等级");
    Jv *subs = jv_child_arr(grp, "sub_menu_items");
    static const char *const tiers[] = {"low", "medium", "high", "xhigh", "max"};
    for (size_t i = 0; i < sizeof tiers / sizeof *tiers; i++) {
      Jv *sub = jv_obj();
      jv_sets(sub, "type", "send_message");
      jv_sets(sub, "name", tiers[i]);
      jv_sets(sub, "send_message", tfmt("/effort %s", tiers[i]));
      jv_push(subs, sub);
    }
    jv_push(items, grp);
  }
  static const char *const quick[][2] = {
      {"状态", "/status"},
      {"新对话", "/new"},
      {"停止", "/stop"},
      {"撤回", "/撤回"},
  };
  for (size_t i = 0; i < sizeof quick / sizeof *quick && items->len < QQ_MENU_MAX_ITEMS; i++) {
    Jv *btn = jv_obj();
    jv_sets(btn, "type", "send_message");
    jv_sets(btn, "name", quick[i][0]);
    jv_sets(btn, "send_message", quick[i][1]);
    jv_push(items, btn);
  }
  return menu;
}

static Jv *default_panel_items(bool group) {
  const PanelCommand *commands = group ? GROUP_COMMANDS : C2C_COMMANDS;
  size_t count = group ? N_GROUP_COMMANDS : N_C2C_COMMANDS;
  Jv *items = jv_arr();
  for (size_t i = 0; i < count && items->len < QQ_PANEL_MAX_ITEMS; i++) {
    Jv *item = jv_obj();
    jv_sets(item, "type", "command");
    jv_sets(item, "name", commands[i].command);
    jv_sets(item, "desc", commands[i].desc);
    if (group) jv_setb(item, "only_admin", commands[i].adminOnly);
    jv_push(items, item);
  }
  return items;
}

static Jv *defaults_json(void) {
  Jv *o = jv_obj();
  jv_set(o, "menu", default_menu_json());
  Jv *c2c = jv_child(o, "c2cPanel");
  jv_sets(c2c, "remark", "qq-bot 好友指令");
  jv_set(c2c, "items", default_panel_items(false));
  Jv *grp = jv_child(o, "groupPanel");
  jv_sets(grp, "remark", "qq-bot 群聊指令");
  jv_set(grp, "items", default_panel_items(true));
  return o;
}

// Validate and normalize custom menu items according to QQ Bot OpenAPI v2 (/v2/menu).
static Jv *validate_menu(const Jv *menu, char **error) {
  const Jv *items = jv_is(menu, JV_OBJ) ? jv_get(menu, "items") : NULL;
  if (!jv_is(items, JV_ARR)) {
    *error = tdup("菜单格式错误：缺少 items 数组。");
    return NULL;
  }
  if (items->len > QQ_MENU_MAX_ITEMS) {
    *error = tfmt("一级菜单项最多 %d 个（当前 %zu 个）。", QQ_MENU_MAX_ITEMS, items->len);
    return NULL;
  }
  Jv *out = jv_obj();
  Jv *cleanItems = jv_child_arr(out, "items");
  for (size_t i = 0; i < items->len; i++) {
    const Jv *it = items->items[i];
    if (!jv_is(it, JV_OBJ)) {
      *error = tfmt("第 %zu 个一级菜单项必须是对象。", i + 1);
      jv_free(out);
      return NULL;
    }
    const char *type = ttrim(jv_gets(it, "type", ""));
    const char *name = ttrim(jv_gets(it, "name", ""));
    size_t nameUnits = qq_char_units(name);
    if (!*name) {
      *error = tfmt("第 %zu 个一级菜单项名称不能为空。", i + 1);
      jv_free(out);
      return NULL;
    }
    if (nameUnits > QQ_MENU_NAME_MAX_UNITS) {
      *error = tfmt("第 %zu 个一级菜单「%s」名称超过上限（%zu/%d 字符，中文算 2 字符）。",
                    i + 1, name, nameUnits, QQ_MENU_NAME_MAX_UNITS);
      jv_free(out);
      return NULL;
    }
    Jv *clean = jv_obj();
    jv_sets(clean, "type", type);
    jv_sets(clean, "name", name);
    if (str_eq(type, "send_message")) {
      const char *msg = ttrim(jv_gets(it, "send_message", ""));
      if (!*msg) {
        *error = tfmt("一级菜单「%s」的发送指令内容不能为空。", name);
        jv_free(clean);
        jv_free(out);
        return NULL;
      }
      jv_sets(clean, "send_message", msg);
    } else if (str_eq(type, "link")) {
      const char *url = ttrim(jv_gets(it, "link", ""));
      if (!valid_https_url(url)) {
        *error = tfmt("一级菜单「%s」的跳转链接必须以 https:// 开头且不能包含空格。", name);
        jv_free(clean);
        jv_free(out);
        return NULL;
      }
      jv_sets(clean, "link", url);
    } else if (str_eq(type, "switch")) {
      const char *sid = ttrim(jv_gets(it, "switch_id", ""));
      if (!*sid) {
        *error = tfmt("开关菜单「%s」的 switch_id 不能为空。", name);
        jv_free(clean);
        jv_free(out);
        return NULL;
      }
      jv_sets(clean, "switch_id", sid);
      jv_setb(clean, "default", jv_getb(it, "default"));
    } else if (str_eq(type, "menu")) {
      const Jv *subs = jv_get(it, "sub_menu_items");
      if (!jv_is(subs, JV_ARR) || subs->len == 0) {
        *error = tfmt("二级菜单组「%s」至少需要 1 个子菜单项。", name);
        jv_free(clean);
        jv_free(out);
        return NULL;
      }
      if (subs->len > QQ_MENU_MAX_SUB_ITEMS) {
        *error = tfmt("二级菜单组「%s」的子菜单最多 %d 个（当前 %zu 个）。",
                      name, QQ_MENU_MAX_SUB_ITEMS, subs->len);
        jv_free(clean);
        jv_free(out);
        return NULL;
      }
      Jv *cleanSubs = jv_child_arr(clean, "sub_menu_items");
      for (size_t j = 0; j < subs->len; j++) {
        const Jv *sub = subs->items[j];
        if (!jv_is(sub, JV_OBJ)) {
          *error = tfmt("二级菜单组「%s」第 %zu 个子项格式错误。", name, j + 1);
          jv_free(clean);
          jv_free(out);
          return NULL;
        }
        const char *st = ttrim(jv_gets(sub, "type", ""));
        const char *sn = ttrim(jv_gets(sub, "name", ""));
        size_t sUnits = qq_char_units(sn);
        if (!*sn) {
          *error = tfmt("二级菜单组「%s」第 %zu 个子项名称不能为空。", name, j + 1);
          jv_free(clean);
          jv_free(out);
          return NULL;
        }
        if (sUnits > QQ_MENU_SUB_NAME_MAX_UNITS) {
          *error = tfmt("二级菜单「%s / %s」名称超过上限（%zu/%d 字符，中文算 2 字符）。",
                        name, sn, sUnits, QQ_MENU_SUB_NAME_MAX_UNITS);
          jv_free(clean);
          jv_free(out);
          return NULL;
        }
        Jv *cs = jv_obj();
        jv_sets(cs, "type", st);
        jv_sets(cs, "name", sn);
        if (str_eq(st, "send_message")) {
          const char *msg = ttrim(jv_gets(sub, "send_message", ""));
          if (!*msg) {
            *error = tfmt("二级菜单「%s / %s」的发送指令内容不能为空。", name, sn);
            jv_free(cs);
            jv_free(clean);
            jv_free(out);
            return NULL;
          }
          jv_sets(cs, "send_message", msg);
        } else if (str_eq(st, "link")) {
          const char *url = ttrim(jv_gets(sub, "link", ""));
          if (!valid_https_url(url)) {
            *error = tfmt("二级菜单「%s / %s」的跳转链接必须以 https:// 开头且不能包含空格。", name, sn);
            jv_free(cs);
            jv_free(clean);
            jv_free(out);
            return NULL;
          }
          jv_sets(cs, "link", url);
        } else {
          *error = tfmt("二级菜单「%s / %s」仅支持 send_message 或 link，不支持嵌套菜单或开关。", name, sn);
          jv_free(cs);
          jv_free(clean);
          jv_free(out);
          return NULL;
        }
        jv_push(cleanSubs, cs);
      }
    } else {
      *error = tfmt("一级菜单「%s」类型无效（仅支持 send_message / link / menu / switch）。", name);
      jv_free(clean);
      jv_free(out);
      return NULL;
    }
    jv_push(cleanItems, clean);
  }
  return out;
}

// Validate and normalize panel items + remark according to QQ Bot OpenAPI v2 (/v2/panels).
static Jv *validate_panel(const Jv *body, const char *scope, char **error) {
  bool isGroup = str_eq(scope, "group");
  const Jv *items = jv_get(body, "items");
  if (!jv_is(items, JV_ARR) || items->len == 0) {
    *error = tdup("指令面板至少需要 1 个指令项；如需清空，请删除该面板。");
    return NULL;
  }
  if (items->len > QQ_PANEL_MAX_ITEMS) {
    *error = tfmt("单个指令面板最多配置 %d 个指令项（当前 %zu 个）。", QQ_PANEL_MAX_ITEMS, items->len);
    return NULL;
  }
  const char *remark = ttrim(jv_gets(body, "remark", ""));
  size_t remarkChars = utf8_codepoints(remark);
  if (remarkChars > QQ_PANEL_REMARK_MAX_CHARS) {
    *error = tfmt("面板备注最多 %d 个字符（当前 %zu 个）。", QQ_PANEL_REMARK_MAX_CHARS, remarkChars);
    return NULL;
  }
  Jv *panel = jv_obj();
  Jv *cleanItems = jv_child_arr(panel, "items");
  for (size_t i = 0; i < items->len; i++) {
    const Jv *it = items->items[i];
    if (!jv_is(it, JV_OBJ)) {
      *error = tfmt("第 %zu 个面板项格式错误。", i + 1);
      jv_free(panel);
      return NULL;
    }
    const char *type = ttrim(jv_gets(it, "type", "command"));
    const char *name = ttrim(jv_gets(it, "name", ""));
    const char *desc = ttrim(jv_gets(it, "desc", ""));
    if (!*name) {
      *error = tfmt("第 %zu 个面板项名称不能为空。", i + 1);
      jv_free(panel);
      return NULL;
    }
    size_t nameUnits = qq_char_units(name);
    if (nameUnits > QQ_PANEL_NAME_MAX_UNITS) {
      *error = tfmt("第 %zu 个面板项「%s」名称超过上限（%zu/%d 字符，中文算 2 字符）。",
                    i + 1, name, nameUnits, QQ_PANEL_NAME_MAX_UNITS);
      jv_free(panel);
      return NULL;
    }
    size_t descUnits = qq_char_units(desc);
    if (descUnits > QQ_PANEL_DESC_MAX_UNITS) {
      *error = tfmt("面板项「%s」描述超过上限（%zu/%d 字符，中文算 2 字符）。",
                    name, descUnits, QQ_PANEL_DESC_MAX_UNITS);
      jv_free(panel);
      return NULL;
    }
    Jv *clean = jv_obj();
    jv_sets(clean, "type", type);
    jv_sets(clean, "name", name);
    jv_sets(clean, "desc", desc);
    if (str_eq(type, "command")) {
      // valid
    } else if (str_eq(type, "link")) {
      const char *url = ttrim(jv_gets(it, "link", ""));
      if (!valid_https_url(url)) {
        *error = tfmt("面板项「%s」的跳转链接必须以 https:// 开头且不能包含空格。", name);
        jv_free(clean);
        jv_free(panel);
        return NULL;
      }
      jv_sets(clean, "link", url);
    } else {
      *error = tfmt("面板项「%s」类型无效（仅支持 command 或 link）。", name);
      jv_free(clean);
      jv_free(panel);
      return NULL;
    }
    if (isGroup) jv_setb(clean, "only_admin", jv_getb(it, "only_admin"));
    jv_push(cleanItems, clean);
  }
  if (*remark) jv_sets(panel, "remark", remark);
  return panel;
}

static Jv *validate_openids(const Jv *list, const char *label, char **error) {
  if (!jv_is(list, JV_ARR) || list->len == 0) {
    *error = tfmt("指定对象模式至少需要填写 1 个%s。", label);
    return NULL;
  }
  if (list->len > QQ_PANEL_MAX_TARGETS) {
    *error = tfmt("单次最多关联 %d 个%s（当前 %zu 个）。", QQ_PANEL_MAX_TARGETS, label, list->len);
    return NULL;
  }
  Jv *clean = jv_arr();
  for (size_t i = 0; i < list->len; i++) {
    const char *id = ttrim(jv_gets(list->items[i], NULL, ""));
    if (!*id) {
      *error = tfmt("第 %zu 个%s不能为空。", i + 1, label);
      jv_free(clean);
      return NULL;
    }
    jv_pushs(clean, id);
  }
  return clean;
}

// Fetch all panel records for a scope, following cursor pagination if present.
static Jv *fetch_panels(const Config *cfg, const char *scope, QErr *err) {
  Jv *all = jv_arr();
  char *cursor = NULL;
  for (int page = 0; page < 5; page++) {
    char *path = cursor && *cursor
                     ? tfmt("/v2/panels?scope=%s&cursor=%s", scope, tkeep(url_encode(cursor)))
                     : tfmt("/v2/panels?scope=%s", scope);
    Jv *res = qq_api(path, "GET", NULL, cfg, err);
    if (!res) {
      jv_free(all);
      return NULL;
    }
    Jv *records = jv_get(res, "records");
    if (jv_is(records, JV_ARR)) {
      for (size_t i = 0; i < records->len; i++) jv_push(all, jv_clone(records->items[i]));
    }
    const char *next = jv_gets(res, "next_cursor", "");
    bool more = jv_has(res, "is_end") && !jv_getb(res, "is_end") && *next;
    cursor = more ? tdup(next) : NULL;
    jv_free(res);
    if (!more) break;
  }
  return all;
}

static int action_get(Jv **out) {
  const Config *cfg = config_load();
  Jv *store = local_store_load();
  Jv *res = jv_obj();
  jv_setb(res, "configured", has_credentials(cfg));
  jv_set(res, "limits", limits_json());
  jv_set(res, "defaults", defaults_json());
  if (!has_credentials(cfg)) {
    local_attach(res, store);
    jv_free(store);
    *out = res;
    return 200;
  }
  QErr e = {0};
  Jv *menuRes = qq_api("/v2/menu", "GET", NULL, cfg, &e);
  if (!menuRes) {
    // Keep the local library usable when QQ cannot be reached; the UI shows the error as a notice.
    jv_sets(res, "error", e.message ? e.message : "获取好友自定义菜单失败。");
    local_attach(res, store);
    jv_free(store);
    *out = res;
    return 200;
  }
  Jv *c2cPanels = fetch_panels(cfg, "c2c", &e);
  if (!c2cPanels) {
    jv_sets(res, "error", e.message ? e.message : "获取好友指令面板失败。");
    jv_free(menuRes);
    local_attach(res, store);
    jv_free(store);
    *out = res;
    return 200;
  }
  Jv *groupPanels = fetch_panels(cfg, "group", &e);
  if (!groupPanels) {
    jv_sets(res, "error", e.message ? e.message : "获取群聊指令面板失败。");
    jv_free(c2cPanels);
    jv_free(menuRes);
    local_attach(res, store);
    jv_free(store);
    *out = res;
    return 200;
  }
  Jv *menuObj = jv_get(menuRes, "menu");
  double menuVer = jv_getn(menuRes, "version", 0);
  bool storeChanged = local_reconcile(store, c2cPanels, groupPanels);
  if (local_reconcile_menu(store, menuObj, menuVer)) storeChanged = true;
  if (storeChanged) local_store_save(store);
  Jv *remote = jv_child(res, "remote");
  jv_set(remote, "menu", jv_is(menuObj, JV_OBJ) ? jv_clone(menuObj) : jv_parse("{\"items\":[]}"));
  jv_setn(remote, "menuVersion", menuVer);
  jv_setn(remote, "totalPanels", (double)(c2cPanels->len + groupPanels->len));
  jv_set(remote, "c2cPanels", c2cPanels);
  jv_set(remote, "groupPanels", groupPanels);
  local_attach(res, store);
  jv_free(store);
  jv_free(menuRes);
  *out = res;
  return 200;
}

static int action_save_menu(const Jv *body, Jv **out) {
  const Config *cfg = config_load();
  if (!has_credentials(cfg)) {
    *out = err_obj("请先配置并登录 QQ 机器人凭证。");
    return 400;
  }
  char *verr = NULL;
  const Jv *rawMenu = jv_get(body, "menu");
  if (!rawMenu && jv_has(body, "items")) rawMenu = body;
  Jv *clean = validate_menu(rawMenu, &verr);
  if (!clean) {
    *out = err_obj(verr ? verr : "自定义菜单格式错误。");
    return 400;
  }
  Jv *req = jv_obj();
  jv_set(req, "menu", clean);
  QErr e = {0};
  Jv *apiRes = qq_api("/v2/menu", "PUT", req, cfg, &e);
  if (!apiRes) {
    jv_free(req);
    *out = err_obj(e.message ? e.message : "同步自定义菜单失败。");
    return e.status ? 502 : 500;
  }
  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  jv_set(o, "menu", jv_take(req, "menu"));
  if (jv_has(apiRes, "version")) jv_setn(o, "menuVersion", jv_getn(apiRes, "version", 0));
  jv_free(req);
  jv_free(apiRes);
  *out = o;
  return 200;
}

static int action_save_panel(const Jv *body, Jv **out) {
  const Config *cfg = config_load();
  if (!has_credentials(cfg)) {
    *out = err_obj("请先配置并登录 QQ 机器人凭证。");
    return 400;
  }
  const char *scope = ttrim(jv_gets(body, "scope", ""));
  if (!str_eq(scope, "c2c") && !str_eq(scope, "group")) {
    *out = err_obj("场景 scope 必须是 c2c（好友）或 group（群聊）。");
    return 400;
  }
  char *verr = NULL;
  Jv *panel = validate_panel(body, scope, &verr);
  if (!panel) {
    *out = err_obj(verr ? verr : "指令面板格式错误。");
    return 400;
  }
  const char *panelId = ttrim(jv_gets(body, "panel_id", ""));
  QErr e = {0};
  if (*panelId) {
    if (!valid_panel_id(panelId)) {
      jv_free(panel);
      *out = err_obj("面板 ID 格式无效。");
      return 400;
    }
    Jv *req = jv_obj();
    jv_set(req, "panel", panel);
    Jv *apiRes = qq_api(tfmt("/v2/panels/%s", tkeep(url_encode(panelId))), "PUT", req, cfg, &e);
    if (!apiRes) {
      jv_free(req);
      *out = err_obj(e.message ? e.message : "更新指令面板失败。");
      return e.status ? 502 : 500;
    }
    Jv *o = jv_obj();
    jv_setb(o, "ok", true);
    jv_sets(o, "panel_id", panelId);
    jv_sets(o, "scope", scope);
    jv_set(o, "panel", jv_take(req, "panel"));
    if (jv_has(apiRes, "version")) jv_setn(o, "version", jv_getn(apiRes, "version", 0));
    jv_free(req);
    jv_free(apiRes);
    *out = o;
    return 200;
  }

  // Creating a new panel: check total panel count (c2c + group) against official cap (20).
  const char *targetType = ttrim(jv_gets(body, "target_type", "all"));
  if (!str_eq(targetType, "all") && !str_eq(targetType, "specific")) {
    jv_free(panel);
    *out = err_obj("生效范围 target_type 必须是 all（全部）或 specific（指定对象）。");
    return 400;
  }
  Jv *targets = NULL;
  const char *targetKey = str_eq(scope, "group") ? "group_openids" : "user_openids";
  if (str_eq(targetType, "specific")) {
    const Jv *rawTargets = jv_get(body, targetKey);
    if (!rawTargets) rawTargets = jv_get(body, "openids");
    targets = validate_openids(rawTargets, str_eq(scope, "group") ? "群 OpenID" : "用户 OpenID", &verr);
    if (!targets) {
      jv_free(panel);
      *out = err_obj(verr ? verr : "指定对象列表无效。");
      return 400;
    }
  }
  Jv *c2cExisting = fetch_panels(cfg, "c2c", &e);
  Jv *grpExisting = c2cExisting ? fetch_panels(cfg, "group", &e) : NULL;
  if (c2cExisting && grpExisting) {
    size_t total = c2cExisting->len + grpExisting->len;
    jv_free(c2cExisting);
    jv_free(grpExisting);
    if (total >= QQ_PANEL_MAX_TOTAL) {
      jv_free(targets);
      jv_free(panel);
      *out = err_obj(tfmt("指令面板总数已达官方上限（%d 个），请先删除不需要的面板后再新建。", QQ_PANEL_MAX_TOTAL));
      return 400;
    }
  } else {
    jv_free(c2cExisting);
    jv_free(grpExisting);
    e = (QErr){0};
  }
  Jv *req = jv_obj();
  jv_sets(req, "scope", scope);
  jv_sets(req, "target_type", targetType);
  if (targets) jv_set(req, targetKey, targets);
  jv_set(req, "panel", panel);
  Jv *apiRes = qq_api("/v2/panels", "POST", req, cfg, &e);
  if (!apiRes) {
    jv_free(req);
    *out = err_obj(e.message ? e.message : "创建指令面板失败。");
    return e.status ? 502 : 500;
  }
  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  Jv *id = jv_get(apiRes, "panel_id");
  if (jv_is(id, JV_STR)) jv_sets(o, "panel_id", id->s);
  else if (jv_is(id, JV_NUM)) jv_sets(o, "panel_id", tkeep(jv_stringify(id, 0)));
  jv_sets(o, "scope", scope);
  jv_sets(o, "target_type", targetType);
  jv_set(o, "panel", jv_take(req, "panel"));
  jv_free(req);
  jv_free(apiRes);
  *out = o;
  return 200;
}

static int action_delete_panel(const Jv *body, Jv **out) {
  const Config *cfg = config_load();
  if (!has_credentials(cfg)) {
    *out = err_obj("请先配置并登录 QQ 机器人凭证。");
    return 400;
  }
  const char *panelId = ttrim(jv_gets(body, "panel_id", ""));
  if (!valid_panel_id(panelId)) {
    *out = err_obj("请提供有效的 panel_id。");
    return 400;
  }
  QErr e = {0};
  Jv *apiRes = qq_api(tfmt("/v2/panels/%s", tkeep(url_encode(panelId))), "DELETE", NULL, cfg, &e);
  if (!apiRes && e.status != 404) {
    *out = err_obj(e.message ? e.message : "删除指令面板失败。");
    return e.status ? 502 : 500;
  }
  jv_free(apiRes);
  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  jv_sets(o, "panel_id", panelId);
  *out = o;
  return 200;
}

static int action_panel_targets(const Jv *body, Jv **out) {
  const Config *cfg = config_load();
  if (!has_credentials(cfg)) {
    *out = err_obj("请先配置并登录 QQ 机器人凭证。");
    return 400;
  }
  const char *panelId = ttrim(jv_gets(body, "panel_id", ""));
  const char *scope = ttrim(jv_gets(body, "scope", ""));
  const char *op = ttrim(jv_gets(body, "op", ""));
  if (!valid_panel_id(panelId)) {
    *out = err_obj("请提供有效的 panel_id。");
    return 400;
  }
  if (!str_eq(scope, "c2c") && !str_eq(scope, "group")) {
    *out = err_obj("场景 scope 必须是 c2c 或 group。");
    return 400;
  }
  if (!str_eq(op, "add") && !str_eq(op, "delete")) {
    *out = err_obj("操作 op 必须是 add 或 delete。");
    return 400;
  }
  const char *targetKey = str_eq(scope, "group") ? "group_openids" : "user_openids";
  const Jv *raw = jv_get(body, targetKey);
  if (!raw) raw = jv_get(body, "openids");
  char *verr = NULL;
  Jv *clean = validate_openids(raw, str_eq(scope, "group") ? "群 OpenID" : "用户 OpenID", &verr);
  if (!clean) {
    *out = err_obj(verr ? verr : "对象 OpenID 列表无效。");
    return 400;
  }
  Jv *req = jv_obj();
  jv_sets(req, "op", op);
  jv_set(req, targetKey, clean);
  QErr e = {0};
  Jv *apiRes = qq_api(tfmt("/v2/panels/%s/target", tkeep(url_encode(panelId))), "PUT", req, cfg, &e);
  jv_free(req);
  if (!apiRes) {
    *out = err_obj(e.message ? e.message : "修改面板关联对象失败。");
    return e.status ? 502 : 500;
  }
  jv_free(apiRes);
  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  jv_sets(o, "panel_id", panelId);
  *out = o;
  return 200;
}

static const char *target_key_of(const char *scope) {
  return str_eq(scope, "group") ? "group_openids" : "user_openids";
}

// Saves a panel in the gateway's own library. No QQ call: creating another panel never replaces an
// existing one; push_panel syncs the chosen panel to QQ afterwards.
static int action_save_local_panel(const Jv *body, Jv **out) {
  const char *scope = ttrim(jv_gets(body, "scope", ""));
  if (!str_eq(scope, "c2c") && !str_eq(scope, "group")) {
    *out = err_obj("场景 scope 必须是 c2c（好友）或 group（群聊）。");
    return 400;
  }
  char *verr = NULL;
  Jv *panel = validate_panel(body, scope, &verr);
  if (!panel) {
    *out = err_obj(verr ? verr : "指令面板格式错误。");
    return 400;
  }
  Jv *store = local_store_load();
  Jv *panels = local_panels(store);
  const char *localId = ttrim(jv_gets(body, "local_id", ""));
  long idx = *localId ? local_find(panels, localId) : -1;
  if (*localId && idx < 0) {
    jv_free(panel);
    jv_free(store);
    *out = err_obj("该本地面板不存在（可能已在别处删除），请刷新后重试。");
    return 400;
  }
  Jv *rec;
  if (idx >= 0) {
    rec = panels->items[idx];
    if (!str_eq(jv_gets(rec, "scope", ""), scope)) {
      jv_free(panel);
      jv_free(store);
      *out = err_obj("本地面板所属场景不匹配。");
      return 400;
    }
  } else {
    rec = jv_obj();
    jv_sets(rec, "local_id", tkeep(uuid_v4()));
    jv_sets(rec, "scope", scope);
    jv_sets(rec, "target_type", "all");
    jv_push(panels, rec);
  }
  const char *targetType = jv_is(jv_get(body, "target_type"), JV_STR)
                               ? ttrim(jv_gets(body, "target_type", "all"))
                               : jv_gets(rec, "target_type", "all");
  if (!str_eq(targetType, "all") && !str_eq(targetType, "specific")) {
    jv_free(panel);
    jv_free(store);
    *out = err_obj("生效范围 target_type 必须是 all（全部）或 specific（指定对象）。");
    return 400;
  }
  if (str_eq(targetType, "specific")) {
    const Jv *rawIds = jv_get(body, target_key_of(scope));
    if (!jv_is(rawIds, JV_ARR)) rawIds = jv_get(body, "openids");
    Jv *ids = NULL;
    if (jv_is(rawIds, JV_ARR) && rawIds->len) {
      ids = validate_openids(rawIds, str_eq(scope, "group") ? "群 OpenID" : "用户 OpenID", &verr);
      if (!ids) {
        jv_free(panel);
        jv_free(store);
        *out = err_obj(verr ? verr : "指定对象列表无效。");
        return 400;
      }
    } else if (jv_len(jv_get(rec, "openids")) > 0) {
      ids = jv_clone(jv_get(rec, "openids"));
    } else {
      jv_free(panel);
      jv_free(store);
      *out = err_obj("指定对象模式请至少填写 1 个 OpenID；也可先改为「全部」，同步后再到 QQ 侧增删对象。");
      return 400;
    }
    jv_set(rec, "openids", ids);
  } else {
    jv_del(rec, "openids");
  }
  jv_sets(rec, "target_type", targetType);
  jv_set(rec, "panel", panel);
  jv_sets(rec, "updated_at", tkeep(iso_time(now_ms())));
  if (!local_store_save(store)) {
    jv_free(store);
    *out = err_obj("无法写入网关本地面板文件（data/menu-panels.json）。");
    return 500;
  }
  *out = local_reply(rec);
  jv_free(store);
  return 200;
}

static int action_delete_local_panel(const Jv *body, Jv **out) {
  const char *localId = ttrim(jv_gets(body, "local_id", ""));
  Jv *store = local_store_load();
  Jv *panels = local_panels(store);
  long idx = local_find(panels, localId);
  if (idx < 0) {
    jv_free(store);
    *out = err_obj("该本地面板不存在（可能已被删除）。");
    return 400;
  }
  Jv *rec = panels->items[idx];
  const char *remoteId = jv_gets(rec, "remote_panel_id", "");
  if (*remoteId) {
    const Config *cfg = config_load();
    if (has_credentials(cfg)) {
      QErr e = {0};
      Jv *apiRes = qq_api(tfmt("/v2/panels/%s", tkeep(url_encode(remoteId))), "DELETE", NULL, cfg, &e);
      if (!apiRes && e.status != 404) {
        jv_free(store);
        *out = err_obj(e.message ? e.message : "删除 QQ 侧面板失败，本地面板已保留。");
        return e.status ? 502 : 500;
      }
      jv_free(apiRes);
    }
  }
  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  jv_sets(o, "local_id", localId);
  if (*remoteId) jv_sets(o, "remote_panel_id", remoteId);
  jv_free(jv_remove(panels, (size_t)idx));
  local_store_save(store);
  jv_free(store);
  *out = o;
  return 200;
}

// Pushes one local panel to QQ. Updating uses PUT; a panel that vanished from QQ is recreated with
// POST. QQ keeps one all-scope panel per scene, so a POST clears the sync link of the other local
// all-scope panels of that scene (they stay saved locally).
static int action_push_panel(const Jv *body, Jv **out) {
  const Config *cfg = config_load();
  if (!has_credentials(cfg)) {
    *out = err_obj("请先配置并登录 QQ 机器人凭证。");
    return 400;
  }
  const char *localId = ttrim(jv_gets(body, "local_id", ""));
  Jv *store = local_store_load();
  Jv *panels = local_panels(store);
  long idx = local_find(panels, localId);
  if (idx < 0) {
    jv_free(store);
    *out = err_obj("该本地面板不存在（可能已被删除）。");
    return 400;
  }
  Jv *rec = panels->items[idx];
  const char *scope = jv_gets(rec, "scope", "");
  const char *targetType = jv_gets(rec, "target_type", "all");
  Jv *panel = jv_get(rec, "panel");
  if (!str_eq(scope, "c2c") && !str_eq(scope, "group")) {
    jv_free(store);
    *out = err_obj("本地面板场景无效。");
    return 400;
  }
  if (!jv_is(panel, JV_OBJ)) {
    jv_free(store);
    *out = err_obj("本地面板内容为空，无法同步。");
    return 400;
  }
  QErr e = {0};
  Jv *apiRes = NULL;
  bool created = false;
  bool replaced = false;
  const char *remoteId = jv_gets(rec, "remote_panel_id", "");
  if (*remoteId) {
    Jv *req = jv_obj();
    jv_set(req, "panel", jv_clone(panel));
    apiRes = qq_api(tfmt("/v2/panels/%s", tkeep(url_encode(remoteId))), "PUT", req, cfg, &e);
    jv_free(req);
    if (!apiRes && e.status == 404) {
      remoteId = "";
      e = (QErr){0};
    } else if (!apiRes) {
      jv_free(store);
      *out = err_obj(e.message ? e.message : "同步指令面板到 QQ 失败。");
      return e.status ? 502 : 500;
    }
  }
  if (!*remoteId) {
    if (str_eq(targetType, "specific") && jv_len(jv_get(rec, "openids")) == 0) {
      jv_free(apiRes);
      jv_free(store);
      *out = err_obj("该面板按指定对象生效，但还没有 OpenID；请先在本地面板里填写。");
      return 400;
    }
    Jv *req = jv_obj();
    jv_sets(req, "scope", scope);
    jv_sets(req, "target_type", targetType);
    if (str_eq(targetType, "specific")) jv_set(req, target_key_of(scope), jv_clone(jv_get(rec, "openids")));
    jv_set(req, "panel", jv_clone(panel));
    apiRes = qq_api("/v2/panels", "POST", req, cfg, &e);
    jv_free(req);
    if (!apiRes) {
      jv_free(store);
      *out = err_obj(e.message ? e.message : "创建指令面板失败。");
      return e.status ? 502 : 500;
    }
    Jv *id = jv_get(apiRes, "panel_id");
    char *newId = NULL;
    if (jv_is(id, JV_STR)) newId = xstrdup(id->s);
    else if (jv_is(id, JV_NUM)) newId = jv_stringify(id, 0);
    if (!newId || !*newId) {
      free(newId);
      jv_free(apiRes);
      jv_free(store);
      *out = err_obj("QQ 未返回面板 ID，请刷新后到开放平台核对。");
      return 502;
    }
    jv_sets(rec, "remote_panel_id", newId);
    free(newId);
    created = true;
  }
  if (jv_has(apiRes, "version")) jv_setn(rec, "remote_version", jv_getn(apiRes, "version", 0));
  jv_sets(rec, "synced_at", tkeep(iso_time(now_ms())));
  jv_free(apiRes);
  if (created && str_eq(targetType, "all")) {
    for (size_t i = 0; i < panels->len; i++) {
      Jv *other = panels->items[i];
      if (other == rec) continue;
      if (!str_eq(jv_gets(other, "scope", ""), scope)) continue;
      if (!str_eq(jv_gets(other, "target_type", "all"), "all")) continue;
      if (*jv_gets(other, "remote_panel_id", "")) {
        jv_del(other, "remote_panel_id");
        jv_del(other, "remote_version");
        replaced = true;
      }
    }
  }
  if (!local_store_save(store)) {
    jv_free(store);
    *out = err_obj("面板已同步到 QQ，但写入网关本地面板文件失败。");
    return 500;
  }
  Jv *o = local_reply(rec);
  jv_setb(o, "replaced", replaced);
  jv_free(store);
  *out = o;
  return 200;
}

// ---- gateway-local custom menu presets ----

static int action_save_local_menu(const Jv *body, Jv **out) {
  char *verr = NULL;
  const Jv *rawMenu = jv_get(body, "menu");
  if (!rawMenu && jv_has(body, "items")) rawMenu = body;
  Jv *clean = validate_menu(rawMenu, &verr);
  if (!clean) {
    *out = err_obj(verr ? verr : "自定义菜单格式错误。");
    return 400;
  }
  const char *name = ttrim(jv_gets(body, "name", ""));
  if (utf8_codepoints(name) > 64) {
    jv_free(clean);
    *out = err_obj("菜单方案名称最多 64 个字符。");
    return 400;
  }
  Jv *store = local_store_load();
  Jv *menus = local_menus(store);
  const char *localId = ttrim(jv_gets(body, "local_id", ""));
  long idx = *localId ? local_find(menus, localId) : -1;
  if (*localId && idx < 0) {
    jv_free(clean);
    jv_free(store);
    *out = err_obj("该本地菜单方案不存在（可能已在别处删除），请刷新后重试。");
    return 400;
  }
  Jv *rec;
  if (idx >= 0) {
    rec = menus->items[idx];
  } else {
    rec = jv_obj();
    jv_sets(rec, "local_id", tkeep(uuid_v4()));
    jv_setb(rec, "synced", false);
    jv_push(menus, rec);
  }
  jv_sets(rec, "name", *name ? name : tfmt("自定义菜单方案 #%zu", menus->len));
  jv_set(rec, "menu", clean);
  jv_sets(rec, "updated_at", tkeep(iso_time(now_ms())));
  if (!local_store_save(store)) {
    jv_free(store);
    *out = err_obj("无法写入网关本地配置文件（data/menu-panels.json）。");
    return 500;
  }
  *out = local_menu_reply(rec);
  jv_free(store);
  return 200;
}

static int action_push_menu(const Jv *body, Jv **out) {
  const Config *cfg = config_load();
  if (!has_credentials(cfg)) {
    *out = err_obj("请先配置并登录 QQ 机器人凭证。");
    return 400;
  }
  const char *localId = ttrim(jv_gets(body, "local_id", ""));
  Jv *store = local_store_load();
  Jv *menus = local_menus(store);
  long idx = local_find(menus, localId);
  if (idx < 0) {
    jv_free(store);
    *out = err_obj("该本地菜单方案不存在（可能已被删除）。");
    return 400;
  }
  Jv *rec = menus->items[idx];
  char *verr = NULL;
  Jv *clean = validate_menu(jv_get(rec, "menu"), &verr);
  if (!clean) {
    jv_free(store);
    *out = err_obj(verr ? verr : "自定义菜单格式错误。");
    return 400;
  }
  Jv *req = jv_obj();
  jv_set(req, "menu", clean);
  QErr e = {0};
  Jv *apiRes = qq_api("/v2/menu", "PUT", req, cfg, &e);
  jv_free(req);
  if (!apiRes) {
    jv_free(store);
    *out = err_obj(e.message ? e.message : "同步自定义菜单到 QQ 失败。");
    return e.status ? 502 : 500;
  }
  bool replaced = false;
  for (size_t i = 0; i < menus->len; i++) {
    Jv *other = menus->items[i];
    if (other == rec) continue;
    if (jv_getb(other, "synced")) {
      jv_setb(other, "synced", false);
      jv_del(other, "remote_version");
      replaced = true;
    }
  }
  jv_setb(rec, "synced", true);
  if (jv_has(apiRes, "version")) jv_setn(rec, "remote_version", jv_getn(apiRes, "version", 0));
  jv_sets(rec, "synced_at", tkeep(iso_time(now_ms())));
  jv_free(apiRes);
  if (!local_store_save(store)) {
    jv_free(store);
    *out = err_obj("菜单已同步到 QQ，但写入网关本地配置文件失败。");
    return 500;
  }
  Jv *o = local_menu_reply(rec);
  jv_setb(o, "replaced", replaced);
  jv_free(store);
  *out = o;
  return 200;
}

static int action_delete_local_menu(const Jv *body, Jv **out) {
  const char *localId = ttrim(jv_gets(body, "local_id", ""));
  Jv *store = local_store_load();
  Jv *menus = local_menus(store);
  long idx = local_find(menus, localId);
  if (idx < 0) {
    jv_free(store);
    *out = err_obj("该本地菜单方案不存在（可能已被删除）。");
    return 400;
  }
  Jv *rec = menus->items[idx];
  bool wasSynced = jv_getb(rec, "synced");
  if (wasSynced) {
    const Config *cfg = config_load();
    if (has_credentials(cfg)) {
      Jv *req = jv_obj();
      jv_set(req, "menu", jv_parse("{\"items\":[]}"));
      QErr e = {0};
      Jv *apiRes = qq_api("/v2/menu", "PUT", req, cfg, &e);
      jv_free(req);
      if (!apiRes) {
        jv_free(store);
        *out = err_obj(e.message ? e.message : "清空 QQ 侧菜单失败，本地方案已保留。");
        return e.status ? 502 : 500;
      }
      jv_free(apiRes);
    }
  }
  Jv *o = jv_obj();
  jv_setb(o, "ok", true);
  jv_sets(o, "local_id", localId);
  jv_setb(o, "clearedRemote", wasSynced);
  jv_free(jv_remove(menus, (size_t)idx));
  local_store_save(store);
  jv_free(store);
  *out = o;
  return 200;
}

int menu_config_request(const char *method, const Jv *body, Jv **out) {
  if (str_eq(method, "GET")) return action_get(out);
  if (!str_eq(method, "POST")) {
    *out = err_obj("仅支持 GET 或 POST 请求。");
    return 405;
  }
  const char *action = jv_gets(body, "action", "");
  if (!*action || str_eq(action, "get")) return action_get(out);
  if (str_eq(action, "save_menu")) return action_save_menu(body, out);
  if (str_eq(action, "save_local_menu")) return action_save_local_menu(body, out);
  if (str_eq(action, "push_menu")) return action_push_menu(body, out);
  if (str_eq(action, "delete_local_menu")) return action_delete_local_menu(body, out);
  if (str_eq(action, "save_panel")) return action_save_panel(body, out);
  if (str_eq(action, "save_local_panel")) return action_save_local_panel(body, out);
  if (str_eq(action, "delete_local_panel")) return action_delete_local_panel(body, out);
  if (str_eq(action, "push_panel")) return action_push_panel(body, out);
  if (str_eq(action, "delete_panel")) return action_delete_panel(body, out);
  if (str_eq(action, "panel_targets")) return action_panel_targets(body, out);
  *out = err_obj("未知的菜单操作。");
  return 400;
}
