#pragma once
#include "jv.h"

// Existing requests without a target default to Claude. The caller owns *out.
int personas_request(const char *action, const Jv *args, Jv **out);

typedef enum { PERSONA_CLAUDE, PERSONA_GEMINI, PERSONA_DEEPSEEK, PERSONA_THIRD_PARTY } PersonaTarget;
Jv *persona_active(PersonaTarget target); // caller owns the selected card, or NULL
