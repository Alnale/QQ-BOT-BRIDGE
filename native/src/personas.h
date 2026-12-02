#pragma once
#include "jv.h"

// Unified persona book with one optional active card per backend target. The caller owns *out.
int personas_request(const char *action, const Jv *args, Jv **out);

typedef enum { PERSONA_CLAUDE, PERSONA_GEMINI, PERSONA_DEEPSEEK, PERSONA_THIRD_PARTY } PersonaTarget;
Jv *persona_active(PersonaTarget target); // caller owns the bound card, or NULL
char *persona_claude_prompt_file(void);   // temporary path to an existing prompt file, or NULL if unbound
