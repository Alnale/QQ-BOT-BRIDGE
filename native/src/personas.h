#pragma once
#include "jv.h"

// Persona cards (text-only, managed from the desktop console). The active card is mirrored to
// claude-system-prompt.md, which sessions.c hands to the CLI. The caller owns *out.
int personas_request(const char *action, const Jv *args, Jv **out);
