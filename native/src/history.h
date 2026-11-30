#pragma once
#include "jv.h"

// Import the old rolling history once per generation, then append a complete transcript entry.
bool history_record(const char *chat, const char *backend, int64_t epoch, const Jv *legacy, const Jv *message);
#define HISTORY_ATTACHMENT_HOST "qqbot-attachments.invalid"
#define LIBRARY_ASSET_HOST "qqbot-media.invalid"

int history_view(const Jv *args, Jv **out);

