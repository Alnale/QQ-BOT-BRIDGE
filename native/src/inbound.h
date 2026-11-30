// Turns the extra parts of a QQ message event into plain text the models can read (port of
// app\qq-inbound.mjs): sender nickname/role, @mentions, quoted messages, cards, chat records.
// Results are per-task temporaries; Jv results are the caller's to free.
#pragma once
#include "base.h"
#include "jv.h"

typedef struct {
  char *nickname, *role, *roleLabel;
} Author;

Author describe_author(const char *type, const Jv *author);
char *render_mentions(const char *content, const Jv *mentions);
bool mentions_bot(const Jv *mentions);
char *render_ark(const Jv *ark);

typedef struct {
  char *text;
  Jv *attachments;   // array; caller frees
} Quoted;
bool extract_quoted(const Jv *d, const char *refMsgIdx, Quoted *out);

typedef struct {
  char *text;
  Jv *attachments;   // array; caller frees
} Extras;
Extras render_extras(const Jv *d);
char *summarize_for_context(const Jv *d);
