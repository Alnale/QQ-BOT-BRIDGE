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

#define RETIRED_COMMAND_NOTICE "画图功能已停用，暂时不能生成图片。"

char *expand_command_alias(const char *text);
bool is_help_command(const char *text);
bool is_retired_command(const char *text);   // /画图

typedef struct {
  bool found;
  char *usage;   // the argument is missing
  char *prompt;  // the request for the model
} PromptCommand;
PromptCommand expand_prompt_command(const char *text, bool hasQuote, bool isGroup);

char *help_text(bool isGroup);
Button *help_buttons(bool isGroup, size_t *n);   // temporary array
