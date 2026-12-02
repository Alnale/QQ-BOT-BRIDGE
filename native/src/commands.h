// The command panels, Chinese aliases and "task" commands (port of app\qq-commands.mjs).
#pragma once
#include "base.h"
#include "core.h"

typedef struct {
  const char *command, *desc;
  bool adminOnly;
} PanelCommand;
extern const PanelCommand GROUP_COMMANDS[];
extern const PanelCommand C2C_COMMANDS[];
extern const size_t N_GROUP_COMMANDS, N_C2C_COMMANDS;

#define GEMINI_ONLY_NOTICE "画图只在 Gemini 模型下能用。发 /模型 切到 Gemini（比如 /model neon）再画。"

char *expand_command_alias(const char *text);
bool is_help_command(const char *text);
bool is_gemini_only_command(const char *text);   // /画图
bool is_task_command(const char *text);          // /总结 /翻译 /搜索 /画图 /表情 /提醒

typedef struct {
  bool found;
  char *usage;   // the argument is missing
  char *prompt;  // the request for the model
} PromptCommand;
PromptCommand expand_prompt_command(const char *text, bool hasQuote, bool isGroup);

char *help_text(bool isGroup);
Button *help_buttons(bool isGroup, size_t *n);   // temporary array
