#include "cli.h"
#include "commands.h"
#include "fsx.h"
#include "net.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static const char menu_json[] = {
#embed "menu.json"
  , 0
};

static Jv *panel_items(bool group) {
  const PanelCommand *commands = group ? GROUP_COMMANDS : C2C_COMMANDS;
  size_t count = group ? N_GROUP_COMMANDS : N_C2C_COMMANDS;
  Jv *items = jv_arr();
  for (size_t i = 0; i < count; i++) {
    Jv *item = jv_obj();
    jv_sets(item, "type", "command");
    jv_sets(item, "name", commands[i].command);
    jv_sets(item, "desc", commands[i].desc);
    if (group) jv_setb(item, "only_admin", commands[i].adminOnly);
    jv_push(items, item);
  }
  return items;
}

static bool show_current(const Config *cfg, const char *label, const char *path) {
  QErr e = {0};
  Jv *response = qq_api(path, "GET", NULL, cfg, &e);
  if (!response) { fprintf(stderr, "%s\n", e.message); return false; }
  printf("%s：%s\n", label, tkeep(jv_stringify(response, 0)));
  jv_free(response);
  return true;
}

static bool save_record(const char *path, Jv *record) {
  if (json_write_atomic(path, record)) return true;
  fprintf(stderr, "无法保存面板记录：%s\n", path);
  return false;
}

static int update_menu(const Config *cfg, bool remove, const char *path, Jv *record, const Jv *menu) {
  Jv *panels = jv_get(record, "panels");
  if (!jv_is(panels, JV_ARR)) { fputs("面板记录格式错误。\n", stderr); return 1; }
  for (size_t i = 0; i < panels->len; i++) {
    if (!jv_is(panels->items[i], JV_NUM) && !*jv_gets(panels->items[i], NULL, "")) {
      fputs("面板记录含有无效 ID。\n", stderr);
      return 1;
    }
  }
  if (!save_record(path, record)) return 1;
  QErr e = {0};
  Jv *body = jv_obj();
  jv_set(body, "menu", remove ? jv_parse("{\"items\":[]}") : jv_clone(menu));
  Jv *result = qq_api("/v2/menu", "PUT", body, cfg, &e);
  jv_free(body);
  if (!result) { fprintf(stderr, "%s\n", e.message); return 1; }
  jv_free(result);

  // Checkpoint every completed remote change so retries can remove exactly the panels we own.
  while (panels->len) {
    Jv *v = panels->items[0];
    const char *id = jv_is(v, JV_STR) ? v->s : tkeep(jv_stringify(v, 0));
    result = qq_api(tfmt("/v2/panels/%s", tkeep(url_encode(id))), "DELETE", NULL, cfg, &e);
    if (!result && e.status != 404) { fprintf(stderr, "%s\n", e.message); return 1; }
    jv_free(result);
    jv_free(jv_remove(panels, 0));
    if (!save_record(path, record)) return 1;
  }
  if (remove) {
    jv_del(record, "appliedAt");
    if (!save_record(path, record)) return 1;
    puts("已清空菜单并删除登记的面板。");
    return 0;
  }
  for (int group = 0; group <= 1; group++) {
    body = jv_obj();
    jv_sets(body, "scope", group ? "group" : "c2c");
    jv_sets(body, "target_type", "all");
    Jv *panel = jv_child(body, "panel");
    jv_set(panel, "items", panel_items(group));
    jv_sets(panel, "remark", "qq-bot 内置指令");
    result = qq_api("/v2/panels", "POST", body, cfg, &e);
    jv_free(body);
    if (!result) { fprintf(stderr, "%s\n", e.message); return 1; }
    Jv *id = jv_get(result, "panel_id");
    if (!jv_is(id, JV_NUM) && !*jv_gets(id, NULL, "")) {
      fputs("QQ 未返回面板 ID，请在 QQ 开放平台核对刚创建的面板。\n", stderr);
      jv_free(result);
      return 1;
    }
    printf("创建 %s 面板：%s\n", group ? "group" : "c2c", tkeep(jv_stringify(id, 0)));
    jv_push(panels, jv_clone(id));
    jv_free(result);
    if (!save_record(path, record)) return 1;
  }
  jv_set(record, "appliedAt", jv_str_own(iso_time(now_ms())));
  return save_record(path, record) ? 0 : 1;
}

int setup_menu(const char *mode) {
  const Config *cfg = config_load();
  if (!show_current(cfg, "当前菜单", "/v2/menu") ||
      !show_current(cfg, "当前 c2c 指令面板", "/v2/panels?scope=c2c") ||
      !show_current(cfg, "当前 group 指令面板", "/v2/panels?scope=group")) return 1;
  Jv *menu = jv_parse(menu_json);
  if (!mode) {
    puts("将设置的私聊菜单：");
    puts(menu_json);
    for (int group = 0; group <= 1; group++) {
      Jv *items = panel_items(group);
      printf("将创建的 %s 面板：%s\n", group ? "group" : "c2c", tkeep(jv_stringify(items, 2)));
      jv_free(items);
    }
    puts("加 --apply 执行，--remove 撤销。");
    jv_free(menu);
    return 0;
  }
  char *path = tkeep(data_path("menu-setup.json"));
  wchar_t *guard = u8_to_w(tfmt("%s.lock", path));
  HANDLE lock = CreateFileW(guard, GENERIC_WRITE | DELETE, 0, NULL, OPEN_ALWAYS, FILE_FLAG_DELETE_ON_CLOSE, NULL);
  free(guard);
  if (lock == INVALID_HANDLE_VALUE) { fputs("无法锁定面板记录。\n", stderr); jv_free(menu); return 1; }
  Jv *record = file_exists(path) ? json_read_file(path) : jv_parse("{\"panels\":[]}");
  int code = update_menu(cfg, str_eq(mode, "--remove"), path, record, menu);
  jv_free(record);
  jv_free(menu);
  CloseHandle(lock);
  return code;
}
