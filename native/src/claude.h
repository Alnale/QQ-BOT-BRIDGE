// Claude's own memory (claude-state.json, port of app\claude-store.mjs) and the prompt both
// CLIs get for one QQ message (buildClaudePrompt in app\claude-runner.mjs).
#pragma once
#include "base.h"
#include "jv.h"

Jv *claude_store_get(const char *chatKey);           // {epoch, seq, history, sessions}; caller frees
bool claude_store_reset(const char *chatKey);
bool claude_store_prepare(const char *chatKey, const char *model, const char *convId, int carry);
bool claude_store_commit(const char *chatKey, double epoch, const char *model, const char *convId, Jv *turns /*consumed*/, bool recordReply);

Jv *deepseek_store_get(const char *chatKey);         // data\deepseek-state.json; caller frees
bool deepseek_store_reset(const char *chatKey);
bool deepseek_store_prepare(const char *chatKey, const char *model, const char *convId, int carry);
bool deepseek_store_commit(const char *chatKey, double epoch, const char *model, const char *convId, Jv *turns /*consumed*/, bool recordReply);

typedef struct {
  const char *type, *senderLabel, *senderRole, *text;
  bool owner;                                                      // sender is the bot administrator
  const Jv *localMedia, *quotedMessage, *history, *groupContext;   // any may be NULL
} PromptParts;
char *build_claude_prompt(const PromptParts *p);    // temporary
