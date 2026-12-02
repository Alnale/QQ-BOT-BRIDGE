#include "commands.h"
#include <string.h>

// Shown in /帮助 and installed by setup-menu. desc <= 30 units (QQ limit).
const PanelCommand GROUP_COMMANDS[] = {
    {"/帮助", "查看机器人能做什么、怎么用", false}, {"/总结", "总结群里最近的聊天要点", false},
    {"/翻译", "翻译引用的消息或后面的文字", false}, {"/搜索", "联网搜索并整理要点和来源", false},
    {"/画图", "按描述画图，仅限 Gemini 模型", false}, {"/表情", "根据聊天气氛发一张应景表情包", false},
    {"/提醒", "定时提醒，例：10分钟后 开会", true},   {"/模型", "查看或切换 AI 模型和推理等级", false},
    {"/新对话", "归档上下文，开启新对话", false},       {"/停止", "停止机器人正在做的事", false},
};
const PanelCommand C2C_COMMANDS[] = {
    {"/帮助", "查看机器人能做什么、怎么用", false}, {"/模型", "查看或切换 AI 模型和推理等级", false},
    {"/推理", "切换推理等级，默认 high", false},       {"/新对话", "归档上下文，开启新对话", false},
    {"/停止", "停止机器人正在做的事", false},           {"/撤回", "撤回机器人刚发的上一条消息", false},
    {"/提醒", "定时提醒，例：10分钟后 开会", false},   {"/翻译", "翻译引用的消息或后面的文字", false},
    {"/搜索", "联网搜索并整理要点和来源", false},       {"/画图", "按描述画图，仅限 Gemini 模型", false},
};
const size_t N_GROUP_COMMANDS = sizeof GROUP_COMMANDS / sizeof *GROUP_COMMANDS;
const size_t N_C2C_COMMANDS = sizeof C2C_COMMANDS / sizeof *C2C_COMMANDS;

static bool is_bare_command(const char *word) {
  char *w = tlower(word);
  for (size_t i = 0; i < N_GROUP_COMMANDS; i++)
    if (str_eq(w, GROUP_COMMANDS[i].command + 1)) return true;
  for (size_t i = 0; i < N_C2C_COMMANDS; i++)
    if (str_eq(w, C2C_COMMANDS[i].command + 1)) return true;
  static const char *const extra[] = {"model", "effort", "status", "new", "stop", "nick", "ping", "help", "状态"};
  for (size_t i = 0; i < sizeof extra / sizeof *extra; i++)
    if (str_eq(w, extra[i])) return true;
  return false;
}

// The first run of non-space characters, and the rest after it.
static char *first_word(const char *t, const char **rest) {
  const char *p = t;
  size_t l;
  while (*p && !js_space_at(p, &l)) p++;
  *rest = p;
  return tndup(t, (size_t)(p - t));
}

char *expand_command_alias(const char *text) {
  char *t = ttrim(text);
  const char *rest;
  // Panel names QQ stores without the leading "/": only an exact command word at the very start counts.
  if (*t && *t != '/' && is_bare_command(first_word(t, &rest))) t = tfmt("/%s", t);
  if (*t != '/') return t;
  char *cmd = first_word(t, &rest);
  static const char *const aliases[][2] = {{"/新对话", "/new"}, {"/重置", "/new"},   {"/状态", "/status"}, {"/在吗", "/ping"},
                                           {"/帮助", "/help"},  {"/菜单", "/help"}, {"/指令", "/help"}};
  for (size_t i = 0; i < sizeof aliases / sizeof *aliases; i++)
    if (str_eq(cmd, aliases[i][0])) return ttrim(tfmt("%s%s", aliases[i][1], rest));
  return t;
}

bool is_help_command(const char *text) { return _stricmp(ttrim(text), "/help") == 0; }

// Drawing needs Gemini (Antigravity's generate_image); Claude cannot draw.
bool is_gemini_only_command(const char *text) {
  static const char *const w[] = {"/画图", NULL};
  return starts_with_command(text, w);
}

// Task commands ask for a capability beyond plain chat; in groups they are whitelist-only.
bool is_task_command(const char *text) {
  static const char *const w[] = {"/总结", "/翻译", "/搜索", "/画图", "/表情", "/提醒", NULL};
  return starts_with_command(text, w);
}

PromptCommand expand_prompt_command(const char *text, bool hasQuote, bool isGroup) {
  char *t = ttrim(text);
  static const char *const cmds[] = {"/总结", "/翻译", "/搜索", "/画图", "/表情", "/提醒"};
  const char *cmd = NULL;
  for (size_t i = 0; i < sizeof cmds / sizeof *cmds && !cmd; i++) {
    size_t n = strlen(cmds[i]);
    if (strncmp(t, cmds[i], n) == 0 && (t[n] == 0 || t[n] == ' ' || t[n] == '\n')) cmd = cmds[i];
  }
  if (!cmd) return (PromptCommand){0};
  char *extra = ttrim(t + strlen(cmd));
  PromptCommand r = {.found = true};
  if (str_eq(cmd, "/总结")) {
    Buf b = {0};
    buf_printf(&b, "请总结%s最近的聊天：先一句话说清在聊什么，再列 3 到 6 条要点、结论或待办，标明是谁说的。", isGroup ? "群里" : "我们");
    if (isGroup)
      buf_puts(&b, "\n材料是输入里的「群里最近的聊天」和此前的聊天记录；没有这些材料就直接说明看不到群里的消息（群主需要在群设置里给机器人打开「接收所有消息」）。");
    if (*extra) buf_printf(&b, "\n特别关注：%s", extra);
    buf_puts(&b, "\n回答要短，适合手机阅读。");
    r.prompt = tkeep(buf_take(&b));
  } else if (str_eq(cmd, "/翻译")) {
    if (!*extra && !hasQuote) r.usage = tdup("用法：/翻译 要翻译的内容，或者引用一条消息后发 /翻译");
    else
      r.prompt = *extra ? tfmt("把下面的内容翻译成中文；如果原文是中文，就翻译成英文。只给译文，必要时补一句难点说明：\n%s", extra)
                        : tdup("把我引用的那条消息翻译成中文；如果原文是中文，就翻译成英文。只给译文，必要时补一句难点说明。");
  } else if (str_eq(cmd, "/搜索")) {
    if (!*extra) r.usage = tdup("用法：/搜索 要查的内容，例如：/搜索 明天北京天气");
    else r.prompt = tfmt("联网搜索：%s\n给出 3 到 5 条要点，信息要新，标注日期。来源链接放最后；群里直接发网址可能被拦，必要时用图文卡片发链接。", extra);
  } else if (str_eq(cmd, "/画图")) {
    if (!*extra) r.usage = tdup("用法：/画图 画面描述，例如：/画图 一只戴墨镜的橘猫在海边");
    else r.prompt = tfmt("根据这个描述生成一张图片，并用 qq_bot_send_media 工具（file_type=1，chat_key 和 msg_id 用本条消息头部的值）把图片发到当前聊天：%s\n发出后用一句话说明画了什么。如果你没有可用的生成图片或发送图片工具，直接说明，不要假装画好了。", extra);
  } else if (str_eq(cmd, "/表情")) {
    r.prompt = tfmt("从表情包库里挑一张最符合%s的表情包，用 qq_bot_send_media 工具（chat_key 和 msg_id 用本条消息头部的值）作为图片发到当前聊天，最多再配一句很短的话。", *extra ? tfmt("「%s」", extra) : "最近聊天气氛");
  } else if (str_eq(cmd, "/提醒")) {
    if (!*extra) r.usage = tdup("用法：/提醒 时间 事情，例如：/提醒 10分钟后 开会、/提醒 明天早上8点 交作业");
    else
      r.prompt = tfmt("用定时消息工具（schedule，action=add）给当前聊天设一个提醒：%s\n时间按北京时间（+08:00）理解，提醒内容写成到点时直接发出的一句话。设好后告诉我具体的提醒时间；时间说得不清楚就先问我。", extra);
  }
  return r;
}

char *help_text(bool isGroup) {
  Buf b = {0};
  buf_puts(&b, isGroup ? "在群里 @我 加指令就能用：" : "可用指令（也可以点输入框旁的菜单）：");
  const PanelCommand *list = isGroup ? GROUP_COMMANDS : C2C_COMMANDS;
  size_t n = isGroup ? N_GROUP_COMMANDS : N_C2C_COMMANDS;
  for (size_t i = 0; i < n; i++) buf_printf(&b, "\n%s  %s%s", list[i].command, list[i].desc, isGroup && list[i].adminOnly ? "（仅管理员）" : "");
  buf_puts(&b, isGroup ? "\n其他：/状态  /撤回  /推理 等级  /nick 称呼" : "\n其他：/总结  /表情  /状态  /nick 称呼");
  return tkeep(buf_take(&b));
}

// Buttons for /帮助. Commands that need text after them only go into the input box.
Button *help_buttons(bool isGroup, size_t *count) {
  const PanelCommand *list = isGroup ? GROUP_COMMANDS : C2C_COMMANDS;
  size_t n = isGroup ? N_GROUP_COMMANDS : N_C2C_COMMANDS, k = 0;
  Button *out = talloc(n * sizeof *out);
  for (size_t i = 0; i < n; i++) {
    const char *c = list[i].command;
    if (str_eq(c, "/帮助")) continue;
    bool needsArg = str_eq(c, "/翻译") || str_eq(c, "/搜索") || str_eq(c, "/画图") || str_eq(c, "/提醒");
    out[k++] = (Button){.label = c + 1, .command = needsArg ? tfmt("%s ", c) : c, .noEnter = needsArg};
  }
  *count = k;
  return out;
}
