#include "inbound.h"
#include <stdlib.h>
#include <string.h>

#define MAX_RENDER 1500
enum { MT_ARK = 3, MT_PARALLEL = 101, MT_CHAT_RECORD = 102, MT_QUOTE = 103 };

// Number(x) for message_type, which QQ sends as a number (strings are tolerated).
static int num_of(const Jv *v) {
  if (jv_is(v, JV_NUM)) return (int)v->n;
  if (jv_is(v, JV_STR)) return atoi(v->s);
  return 0;
}

Author describe_author(const char *type, const Jv *author) {
  bool group = str_eq(type, "group");
  const char *nick = group ? jv_gets(author, "member_nickname", NULL) : NULL;
  if (!nick || !*nick) nick = jv_gets(author, "username", "");
  Author a;
  a.nickname = tslice(ttrim(nick), 32);
  a.role = tdup(group ? jv_gets(author, "member_role", "") : "");
  a.roleLabel = tdup(str_eq(a.role, "owner") ? "群主" : str_eq(a.role, "admin") ? "管理员" : "");
  return a;
}

// `<@member_openid>` -> `@昵称`, `<@all>` -> `@全体成员`; mentions of this bot are dropped.
char *render_mentions(const char *content, const Jv *mentions) {
  char *text = tdup(content ? content : "");
  for (size_t i = 0; i < jv_len(mentions); i++) {
    const Jv *m = jv_at(mentions, i);
    const char *id = jv_gets(m, "member_openid", NULL);
    if (!id || !*id) id = jv_gets(m, "id", NULL);
    if (!id || !*id) continue;
    const char *who = jv_gets(m, "member_nickname", NULL);
    if (!who || !*who) who = jv_gets(m, "username", NULL);
    char *name = jv_getb(m, "is_you") ? "" : tfmt("@%s", who && *who ? who : tslice(id, 6));
    text = treplace(treplace(text, tfmt("<@%s>", id), name), tfmt("<@!%s>", id), name);
  }
  text = treplace(text, "<@all>", "@全体成员");
  // .replace(/[ \t]{2,}/g, ' ')
  Buf b = {0};
  for (const char *p = text; *p;) {
    if ((*p == ' ' || *p == '\t') && (p[1] == ' ' || p[1] == '\t')) {
      while (*p == ' ' || *p == '\t') p++;
      buf_putc(&b, ' ');
    } else {
      buf_putc(&b, *p++);
    }
  }
  return ttrim(tkeep(buf_take(&b)));
}

bool mentions_bot(const Jv *mentions) {
  for (size_t i = 0; i < jv_len(mentions); i++)
    if (jv_getb(jv_at(mentions, i), "is_you")) return true;
  return false;
}

typedef struct {
  char **items;
  size_t len, cap;
} List;

static void list_push(List *l, char *s) {
  if (l->len == l->cap) {
    size_t cap = l->cap ? l->cap * 2 : 16;
    char **n = talloc(cap * sizeof *n);
    if (l->len) memcpy(n, l->items, l->len * sizeof *n);
    l->items = n;
    l->cap = cap;
  }
  l->items[l->len++] = s;
}

// A bare image URL (http...png/jpg/gif/webp, maybe with a query): dropped from card text.
static bool is_image_url(const char *s) {
  if (_strnicmp(s, "http://", 7) != 0 && _strnicmp(s, "https://", 8) != 0) return false;
  size_t l;
  for (const char *p = s; *p; p++)
    if (js_space_at(p, &l)) return false;
  const char *q = strchr(s, '?');
  char *path = tlower(q ? tndup(s, (size_t)(q - s)) : s);
  const char *dot = strrchr(path, '.');
  if (!dot || !strstr(path, "://")) return false;
  return str_eq(dot, ".png") || str_eq(dot, ".jpg") || str_eq(dot, ".jpeg") || str_eq(dot, ".gif") || str_eq(dot, ".webp");
}

// Keys like icon, pic_url, app_token, appid are skipped: /(?:^|_)(?:icon|pic|...)(?:_|$)/i
static bool skipped_key(const char *k) {
  static const char *const words[] = {"icon", "pic", "image", "avatar", "cover", "token", "sign", "appid", "ver"};
  char *l = tlower(k);
  for (size_t w = 0; w < sizeof words / sizeof *words; w++) {
    size_t n = strlen(words[w]);
    for (const char *p = l; (p = strstr(p, words[w])); p++) {
      bool startOk = p == l || p[-1] == '_';
      bool endOk = p[n] == 0 || p[n] == '_';
      if (startOk && endOk) return true;
    }
  }
  return false;
}

static void flatten(const Jv *v, List *out, int depth) {
  if (out->len > 30 || depth > 4 || !v || v->t == JV_NULL) return;
  if (v->t == JV_STR || v->t == JV_NUM) {
    char num[40];
    const char *raw = v->t == JV_STR ? v->s : (jv_fmt_num(v->n, num), num);
    char *s = ttrim(raw);
    if (*s && !is_image_url(s)) list_push(out, s);
    return;
  }
  if (v->t == JV_ARR) {
    for (size_t i = 0; i < v->len; i++) flatten(v->items[i], out, depth + 1);
    return;
  }
  if (v->t == JV_OBJ) {
    for (size_t i = 0; i < v->len; i++)
      if (!skipped_key(v->keys[i])) flatten(v->items[i], out, depth + 1);
  }
}

char *render_ark(const Jv *ark) {
  if (!jv_is(ark, JV_OBJ)) return tdup("");
  static const char *const kinds[][2] = {{"tuwen", "图文"},  {"feed", "动态"},     {"miniapp", "小程序"},        {"map", "位置"},
                                         {"contact_card", "名片"}, {"video_share", "视频分享"}, {"music_together", "一起听"}, {"picture", "图片"}};
  List parts = {0};
  flatten(jv_get(ark, "fields"), &parts, 0);
  List unique = {0};
  const char *prompt = jv_gets(ark, "prompt", NULL);
  List all = {0};
  if (prompt) list_push(&all, ttrim(prompt));
  for (size_t i = 0; i < parts.len; i++) list_push(&all, ttrim(parts.items[i]));
  for (size_t i = 0; i < all.len; i++) {
    if (!*all.items[i]) continue;
    bool dup = false;
    for (size_t k = 0; k < unique.len && !dup; k++) dup = str_eq(unique.items[k], all.items[i]);
    if (!dup) list_push(&unique, all.items[i]);
  }
  const char *type = jv_gets(ark, "ark_type", NULL);
  const char *label = NULL;
  for (size_t i = 0; i < sizeof kinds / sizeof *kinds && type; i++)
    if (str_eq(type, kinds[i][0])) label = kinds[i][1];
  if (!label) label = jv_gets(ark, "ark_name", NULL);
  if (!label || !*label) label = type && *type ? type : "卡片";
  return tslice(tfmt("[%s卡片] %s", label, tjoin(unique.items, unique.len, " | ")), 600);
}

static char *attachment_note(const Jv *attachments) {
  List l = {0};
  for (size_t i = 0; i < jv_len(attachments); i++) {
    const Jv *a = jv_at(attachments, i);
    const char *t = jv_gets(a, "content_type", "");
    const char *asr = jv_gets(a, "asr_refer_text", NULL), *fn = jv_gets(a, "filename", NULL);
    if (str_eq(t, "voice")) list_push(&l, asr && *asr ? tfmt("[语音: %s]", asr) : tdup("[语音]"));
    else if (str_starts(t, "image")) list_push(&l, tdup("[图片]"));
    else if (str_starts(t, "video")) list_push(&l, tdup("[视频]"));
    else list_push(&l, fn && *fn ? tfmt("[文件: %s]", fn) : tdup("[文件]"));
  }
  return tjoin(l.items, l.len, " ");
}

static size_t joined_len(const List *l) {
  size_t n = 0;
  for (size_t i = 0; i < l->len; i++) n += js_length(l->items[i]) + (i ? 1 : 0);
  return n;
}

static void render_elements(const Jv *elements, int depth, List *lines) {
  for (size_t i = 0; i < jv_len(elements); i++) {
    const Jv *el = jv_at(elements, i);
    if (!el || el->t == JV_NULL || joined_len(lines) > MAX_RENDER) break;
    char *pad = tdup("");
    for (int d = 0; d < depth; d++) pad = tfmt("%s  ", pad);
    List body = {0};
    char *c = ttrim(jv_gets(el, "content", ""));
    if (*c) list_push(&body, c);
    char *note = attachment_note(jv_get(el, "attachments"));
    if (*note) list_push(&body, note);
    if (jv_truthy(jv_get(el, "ark_data"))) {
      char *ark = render_ark(jv_get(el, "ark_data"));
      if (*ark) list_push(&body, ark);
    }
    if (body.len) list_push(lines, tfmt("%s%s", pad, tjoin(body.items, body.len, " ")));
    const Jv *kids = jv_get(el, "msg_elements");
    if (jv_is(kids, JV_ARR) && kids->len && depth < 3) render_elements(kids, depth + 1, lines);
  }
}

static void nested_attachments(const Jv *elements, Jv *out, int depth) {
  for (size_t i = 0; i < jv_len(elements); i++) {
    if (out->len >= 6 || depth > 3) break;
    const Jv *el = jv_at(elements, i);
    const Jv *atts = jv_get(el, "attachments");
    for (size_t k = 0; k < jv_len(atts); k++)
      if (out->len < 6) jv_push(out, jv_clone(atts->items[k]));
    nested_attachments(jv_get(el, "msg_elements"), out, depth + 1);
  }
}

bool extract_quoted(const Jv *d, const char *refMsgIdx, Quoted *out) {
  if (num_of(jv_get(d, "message_type")) != MT_QUOTE) return false;
  const Jv *els = jv_get(d, "msg_elements");
  if (!jv_len(els)) return false;
  const Jv *el = NULL;
  for (size_t i = 0; refMsgIdx && i < els->len && !el; i++)
    if (str_eq(jv_gets(els->items[i], "msg_idx", NULL), refMsgIdx)) el = els->items[i];
  if (!el) el = els->items[0];
  Jv *one = jv_arr();
  jv_push(one, jv_clone(el));
  List lines = {0};
  render_elements(one, 0, &lines);
  char *text = ttrim(tjoin(lines.items, lines.len, "\n"));
  Jv *atts = jv_arr();
  nested_attachments(one, atts, 0);
  jv_free(one);
  if (!*text && !atts->len) {
    jv_free(atts);
    return false;
  }
  out->text = tslice(text, 800);
  out->attachments = atts;
  return true;
}

Extras render_extras(const Jv *d) {
  int type = num_of(jv_get(d, "message_type"));
  List parts = {0};
  if (jv_truthy(jv_get(d, "ark_data"))) list_push(&parts, render_ark(jv_get(d, "ark_data")));
  const Jv *els = jv_get(d, "msg_elements");
  if (type == MT_CHAT_RECORD) {
    List lines = {0};
    render_elements(els, 0, &lines);
    if (lines.len) list_push(&parts, tfmt("[转发的聊天记录]\n%s", tjoin(lines.items, lines.len, "\n")));
  } else if (type == MT_PARALLEL || (type == MT_ARK && jv_is(els, JV_ARR))) {
    List lines = {0};
    render_elements(els, 0, &lines);
    if (lines.len) list_push(&parts, tjoin(lines.items, lines.len, "\n"));
  }
  List kept = {0};
  for (size_t i = 0; i < parts.len; i++)
    if (*parts.items[i]) list_push(&kept, parts.items[i]);
  Extras e;
  e.text = tslice(tjoin(kept.items, kept.len, "\n"), MAX_RENDER);
  e.attachments = jv_arr();
  if (type == MT_CHAT_RECORD || type == MT_PARALLEL) nested_attachments(els, e.attachments, 0);
  return e;
}

char *summarize_for_context(const Jv *d) {
  List l = {0};
  char *text = render_mentions(jv_gets(d, "content", ""), jv_get(d, "mentions"));
  Extras ex = render_extras(d);
  jv_free(ex.attachments);
  char *media = attachment_note(jv_get(d, "attachments"));
  if (*text) list_push(&l, text);
  if (*ex.text) list_push(&l, ex.text);
  if (*media) list_push(&l, media);
  return tslice(tcollapse_space(tjoin(l.items, l.len, " ")), 200);
}
