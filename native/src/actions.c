#include "actions.h"
#include "core.h"
#include "fsx.h"
#include "net.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

#define CONTEXT_KEEP 30
#define CONTEXT_MAX_AGE_MS (2LL * 60 * 60 * 1000)

void append_group_context(const char *chatKey, const char *msgId, const char *sender, const char *text) {
  if (!text || !*text) return;
  Jv *s = state_begin();
  if (!s) return;
  Jv *chat = jv_child(jv_child(s, "chats"), chatKey);
  Jv *old = jv_get(chat, "groupContext"), *list = jv_arr();
  int64_t now = now_ms();
  for (size_t i = 0; i < jv_len(old); i++) {
    Jv *e = old->items[i];
    if (now - jv_getn(e, "ts", 0) < CONTEXT_MAX_AGE_MS && !str_eq(jv_gets(e, "msgId", NULL), msgId)) jv_push(list, jv_clone(e));
  }
  Jv *e = jv_obj();
  if (msgId) jv_sets(e, "msgId", msgId);
  jv_sets(e, "sender", sender);
  jv_sets(e, "text", tslice(text, 200));
  jv_setn(e, "ts", (double)now);
  jv_push(list, e);
  while (list->len > CONTEXT_KEEP) jv_free(jv_remove(list, 0));
  jv_set(chat, "groupContext", list);
  state_commit(s);
}

// Chatter since the bot was last asked in this group (the asking message itself excluded); then cleared.
Jv *take_group_context(const char *chatKey, const char *excludeMsgId, size_t limit) {
  Jv *out = jv_arr();
  Jv *s = state_begin();
  if (!s) return out;
  Jv *chat = jv_get(jv_get(s, "chats"), chatKey);
  Jv *ctx = jv_get(chat, "groupContext");
  if (!jv_len(ctx)) {
    state_abort(s); // the Node version wrote the file back unchanged; nothing to write
    return out;
  }
  int64_t now = now_ms();
  for (size_t i = 0; i < ctx->len; i++) {
    Jv *e = ctx->items[i];
    if (now - jv_getn(e, "ts", 0) >= CONTEXT_MAX_AGE_MS || str_eq(jv_gets(e, "msgId", NULL), excludeMsgId)) continue;
    Jv *o = jv_obj();
    jv_set(o, "sender", jv_clone(jv_get(e, "sender")));
    jv_set(o, "text", jv_clone(jv_get(e, "text")));
    jv_set(o, "ts", jv_clone(jv_get(e, "ts")));
    jv_push(out, o);
  }
  while (out->len > limit) jv_free(jv_remove(out, 0));
  jv_set(chat, "groupContext", jv_arr());
  if (!state_commit(s)) jv_clear(out);
  return out;
}

// ---- scheduled messages (schedule.json) ----

static char *schedule_file(void) { return tkeep(data_path("schedule.json")); }

static Jv *schedule_begin(FileLock **lock) {
  *lock = flock_acquire(schedule_file());
  if (!*lock) return NULL;
  Jv *list = json_read_for_update(schedule_file(), JV_ARR, NULL);
  if (!list) flock_release(*lock);
  return list;
}

static bool schedule_end(FileLock *lock, Jv *list, bool changed) {
  bool saved = !changed || json_write_atomic(schedule_file(), list);
  jv_free(list);
  flock_release(lock);
  return saved;
}

static void schedule_unknown(Jv *entry) {
  jv_del(entry, "inFlight");
  jv_del(entry, "attemptId");
  jv_sets(entry, "delivery", "unknown");
}

int run_due_schedules(void) {
  // Only the gateway timer calls this. Claim one entry, so all other reminders
  // stay available for the next run if the process exits during a send.
  FileLock *lock;
  Jv *list = schedule_begin(&lock);
  if (!list) return 0;
  int64_t now = now_ms();
  Jv *due = NULL;
  bool changed = false;
  for (size_t i = 0; i < list->len; i++) {
    Jv *entry = list->items[i];
    const char *delivery = jv_gets(entry, "delivery", "");
    if (jv_getb(entry, "inFlight") || str_eq(delivery, "sending")) {
      logf_("ERROR", "Scheduled message %s has an unknown delivery result", jv_gets(entry, "id", "?"));
      schedule_unknown(entry);
      changed = true;
    } else if (!due && !*delivery && jv_getn(entry, "at", 0) <= (double)now) {
      due = entry;
    }
  }
  const char *attempt = NULL;
  if (due) {
    attempt = tkeep(random_hex(16));
    jv_sets(due, "attemptId", attempt);
    jv_sets(due, "delivery", "sending");
    jv_setn(due, "attemptedAt", (double)now);
    due = jv_clone(due);
    changed = true;
  }
  if (!schedule_end(lock, list, changed) || !due) {
    jv_free(due);
    return 0;
  }

  const char *persona = jv_gets(due, "persona", "");
  SendOpts options = {.chatKey = jv_gets(due, "chatKey", ""), .content = jv_gets(due, "text", ""), .noRecordHistory = true,
                      .senderName = *persona ? persona : "哈基米", .notAnswer = true, .trackDelivery = true};
  QErr error = {0};
  Jv *result = qq_send(&options, &error);
  bool sent = result != NULL;
  jv_free(result);
  if (!sent)
    log_line("ERROR", tfmt("Scheduled message %s %s", jv_gets(due, "id", "?"),
                            error.deliveryUncertain ? "has an unknown delivery result" : "failed"), error.message);
  jv_free(due);

  list = schedule_begin(&lock);
  if (!list) return 0;
  changed = false;
  for (size_t i = 0; i < list->len; i++) {
    Jv *entry = list->items[i];
    if (!str_eq(jv_gets(entry, "attemptId", NULL), attempt)) continue;
    changed = true;
    int64_t tries = jv_geti(entry, "tries", 0) + 1;
    if (error.deliveryUncertain) schedule_unknown(entry);
    else if (sent || tries >= 3) jv_free(jv_remove(list, i));
    else {
      jv_del(entry, "attemptId");
      jv_del(entry, "delivery");
      jv_setn(entry, "tries", (double)tries);
      jv_setn(entry, "at", (double)(now_ms() + 10LL * 60 * 1000));
    }
    break;
  }
  return schedule_end(lock, list, changed) ? (sent ? 1 : -1) : 0;
}

// ---- tool arguments, read the way JS reads them ----

// String(v || '') for the JSON value of one argument.
char *arg_str(const Jv *args, const char *key) {
  Jv *v = jv_get(args, key);
  if (!v) return tdup("");
  switch (v->t) {
  case JV_STR: return tdup(v->s);
  case JV_NUM: {
    if (v->n == 0 || isnan(v->n)) return tdup("");
    char b[40];
    jv_fmt_num(v->n, b);
    return tdup(b);
  }
  case JV_BOOL: return tdup(v->b ? "true" : "");
  case JV_ARR: {
    char **parts = talloc((v->len + 1) * sizeof *parts);
    for (size_t i = 0; i < v->len; i++) {
      Jv *it = v->items[i];
      char b[40];
      parts[i] = it->t == JV_STR ? it->s : it->t == JV_NUM ? (jv_fmt_num(it->n, b), tdup(b)) : it->t == JV_BOOL ? (it->b ? "true" : "false") : "";
    }
    return tjoin(parts, v->len, ",");
  }
  case JV_OBJ: return tdup("[object Object]");
  default: return tdup("");
  }
}

// Number(v): NaN for a missing argument or text that is not a number.
double arg_num(const Jv *args, const char *key) {
  Jv *v = jv_get(args, key);
  if (!v) return NAN;
  if (v->t == JV_NUM) return v->n;
  if (v->t == JV_BOOL) return v->b;
  if (v->t == JV_NULL) return 0;
  if (v->t != JV_STR) return NAN;
  char *t = ttrim(v->s);
  if (!*t) return 0;
  char *end;
  double d = strtod(t, &end);
  return *end ? NAN : d;
}

static bool set_fail(QErr *err, const char *message) {
  if (err) {
    *err = (QErr){0};
    err->message = tdup(message);
    err->detail = tfmt("%s {}", message);
  }
  return false;
}

// ---- scheduled messages: add / list / cancel ----

#define SCHEDULE_MAX_PER_CHAT 20
#define SCHEDULE_MAX_AHEAD_MS (30LL * 24 * 60 * 60 * 1000)

static bool digits(const char **p, int n, int *out) {
  int v = 0;
  for (int i = 0; i < n; i++) {
    if ((*p)[i] < '0' || (*p)[i] > '9') return false;
    v = v * 10 + ((*p)[i] - '0');
  }
  *p += n;
  *out = v;
  return true;
}

static int64_t days_from_civil(int y, int m, int d) {
  y -= m <= 2;
  int64_t era = (y >= 0 ? y : y - 399) / 400;
  int yoe = (int)(y - era * 400);
  int doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
  int doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  return era * 146097 + doe - 719468;
}

// Date.parse for ISO 8601: a date alone is UTC, a date-time without offset is local time.
static bool parse_iso(const char *s, double *out) {
  const char *p = s;
  int y, mo = 1, d = 1, h = 0, mi = 0, sec = 0, ms = 0;
  if (!digits(&p, 4, &y)) return false;
  if (*p == '-') {
    p++;
    if (!digits(&p, 2, &mo)) return false;
    if (*p == '-') {
      p++;
      if (!digits(&p, 2, &d)) return false;
    }
  }
  bool hasTime = false, hasZone = false;
  int offMin = 0;
  if (*p == 'T' || *p == 't' || *p == ' ') {
    p++;
    hasTime = true;
    if (!digits(&p, 2, &h) || *p++ != ':' || !digits(&p, 2, &mi)) return false;
    if (*p == ':') {
      p++;
      if (!digits(&p, 2, &sec)) return false;
      if (*p == '.') {
        p++;
        int frac = 0, n = 0;
        while (*p >= '0' && *p <= '9') {
          if (n < 3) frac = frac * 10 + (*p - '0'), n++;
          p++;
        }
        while (n < 3) frac *= 10, n++;
        ms = frac;
      }
    }
    if (*p == 'Z' || *p == 'z') hasZone = true, p++;
    else if (*p == '+' || *p == '-') {
      int sign = *p++ == '-' ? -1 : 1, oh, om = 0;
      if (!digits(&p, 2, &oh)) return false;
      if (*p == ':') p++;
      if (*p) {
        if (!digits(&p, 2, &om)) return false;
      }
      offMin = sign * (oh * 60 + om);
      hasZone = true;
    }
  }
  if (*p || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 24 || mi > 59 || sec > 59) return false;
  double t = (double)days_from_civil(y, mo, d) * 86400000.0 + h * 3600000.0 + mi * 60000.0 + sec * 1000.0 + ms;
  if (hasZone) t -= offMin * 60000.0;
  else if (hasTime) {
    // local time: convert through the system time zone
    SYSTEMTIME lt = {(WORD)y, (WORD)mo, 0, (WORD)d, (WORD)h, (WORD)mi, (WORD)sec, (WORD)ms}, ut;
    FILETIME ft;
    if (!TzSpecificLocalTimeToSystemTime(NULL, &lt, &ut) || !SystemTimeToFileTime(&ut, &ft)) return false;
    ULARGE_INTEGER u = {.LowPart = ft.dwLowDateTime, .HighPart = ft.dwHighDateTime};
    t = (double)((int64_t)(u.QuadPart / 10000ULL) - 11644473600000LL);
  }
  *out = t;
  return true;
}

bool parse_when(const Jv *args, double *when, QErr *err) {
  Jv *im = jv_get(args, "in_minutes");
  if (im && im->t != JV_NULL && !(im->t == JV_STR && !*im->s)) {
    double m = arg_num(args, "in_minutes");
    if (!isfinite(m) || m < 1) return set_fail(err, "in_minutes must be at least 1.");
    *when = (double)now_ms() + m * 60 * 1000;
    return true;
  }
  char *at = ttrim(jv_is(jv_get(args, "at"), JV_STR) ? jv_gets(args, "at", "") : "");
  if (!parse_iso(at, when)) return set_fail(err, "Give `at` as an ISO time with timezone (e.g. 2026-12-01T08:00:00+08:00) or `in_minutes`.");
  return true;
}

Jv *schedule_add(const char *chatKey, const char *text, double when, const char *persona, QErr *err) {
  if (!*ttrim(text ? text : "")) return set_fail(err, "text is empty."), NULL;
  double now = (double)now_ms();
  if (when < now + 30 * 1000) return set_fail(err, "The time must be at least a minute from now."), NULL;
  if (when > now + SCHEDULE_MAX_AHEAD_MS) return set_fail(err, "At most 30 days ahead."), NULL;
  FileLock *lock;
  Jv *list = schedule_begin(&lock);
  if (!list) return set_fail(err, STATE_SAVE_ERROR), NULL;
  size_t mine = 0;
  for (size_t i = 0; i < list->len; i++)
    if (str_eq(jv_gets(list->items[i], "chatKey", NULL), chatKey)) mine++;
  Jv *entry = NULL;
  if (mine >= SCHEDULE_MAX_PER_CHAT) {
    set_fail(err, tfmt("This chat already has %d scheduled messages; cancel some first.", SCHEDULE_MAX_PER_CHAT));
  } else {
    entry = jv_obj();
    jv_set(entry, "id", jv_str_own(random_hex(3)));
    jv_sets(entry, "chatKey", chatKey);
    jv_sets(entry, "text", tslice_units(text, 3000));
    jv_setn(entry, "at", when);
    if (persona) jv_sets(entry, "persona", persona);
    jv_setn(entry, "createdAt", (double)now_ms());
    jv_setn(entry, "tries", 0);
    jv_push(list, jv_clone(entry));
  }
  if (!schedule_end(lock, list, entry != NULL)) {
    jv_free(entry);
    return set_fail(err, STATE_SAVE_ERROR), NULL;
  }
  return entry;
}

static int cmp_at(const void *a, const void *b) {
  double x = jv_getn(*(Jv *const *)a, "at", 0), y = jv_getn(*(Jv *const *)b, "at", 0);
  return x < y ? -1 : x > y;
}

Jv *schedule_list(const char *chatKey) {
  Jv *list = json_read_for_update(schedule_file(), JV_ARR, NULL);
  if (!list) return NULL;
  Jv *out = jv_arr();
  Jv **mine = talloc((list->len + 1) * sizeof *mine);
  size_t n = 0;
  for (size_t i = 0; i < list->len; i++)
    if (str_eq(jv_gets(list->items[i], "chatKey", NULL), chatKey)) mine[n++] = list->items[i];
  qsort(mine, n, sizeof *mine, cmp_at); // Array.prototype.sort is stable; qsort may not be, ties are rare
  for (size_t i = 0; i < n; i++) {
    Jv *e = jv_obj();
    jv_set(e, "id", jv_clone(jv_get(mine[i], "id")));
    jv_set(e, "at", jv_str_own(iso_time((int64_t)jv_getn(mine[i], "at", 0))));
    Jv *p = jv_get(mine[i], "persona");
    if (p) jv_set(e, "persona", jv_clone(p));
    const char *delivery = jv_gets(mine[i], "delivery", NULL);
    if (delivery) jv_sets(e, "delivery", delivery);
    if (jv_getb(mine[i], "inFlight")) jv_sets(e, "delivery", "unknown");
    jv_sets(e, "text", tslice_units(jv_gets(mine[i], "text", ""), 80));
    jv_push(out, e);
  }
  jv_free(list);
  return out;
}

int schedule_cancel(const char *chatKey, const char *id) {
  FileLock *lock;
  Jv *list = schedule_begin(&lock);
  if (!list) return -1;
  int count = 0;
  for (size_t i = list->len; i > 0; i--) {
    Jv *entry = list->items[i - 1];
    if (str_eq(jv_gets(entry, "chatKey", NULL), chatKey) && str_eq(jv_gets(entry, "id", NULL), id) &&
        !str_eq(jv_gets(entry, "delivery", NULL), "sending")) {
      jv_free(jv_remove(list, i - 1));
      count++;
    }
  }
  return schedule_end(lock, list, count > 0) ? count : -1;
}

// ---- group administration ----

static const char *const GROUP_ADMIN_ACTIONS[] = {
    "members",       "member_info",   "remove",     "blacklist",          "blacklist_add",        "blacklist_del",          "mute_status",
    "mute",          "unmute",        "join_requests", "join_approve",    "join_decline",         "join_strategy_list",     "join_strategy_create",
    "join_strategy_whitelist", NULL};

// ?k=v&... for the arguments that are set.
static char *qs(const Jv *args, const char *const *keys) {
  Buf b = {0};
  for (size_t i = 0; keys[i]; i++) {
    Jv *v = jv_get(args, keys[i]);
    if (!v || v->t == JV_NULL || (v->t == JV_STR && !*v->s)) continue;
    char num[40], *s = v->t == JV_STR ? v->s : v->t == JV_NUM ? (jv_fmt_num(v->n, num), num) : v->t == JV_BOOL ? (v->b ? "true" : "false") : "";
    char *enc = url_encode(s);
    buf_printf(&b, "%c%s=%s", b.len ? '&' : '?', keys[i], enc);
    free(enc);
  }
  return tkeep(b.p ? buf_take(&b) : xstrdup(""));
}

// Up to 20 ids from an array or a comma-separated string.
static Jv *id_list(const Jv *args, const char *key, const char *fallback) {
  Jv *out = jv_arr();
  Jv *v = jv_get(args, key);
  if (jv_is(v, JV_ARR)) {
    for (size_t i = 0; i < v->len && out->len < 20; i++) {
      char *s = ttrim(v->items[i]->t == JV_STR ? v->items[i]->s : "");
      if (*s) jv_pushs(out, s);
    }
    return out;
  }
  char *all = jv_truthy(v) ? arg_str(args, key) : tdup(fallback ? fallback : "");
  char *ctx = NULL;
  for (char *p = strtok_s(all, ",", &ctx); p && out->len < 20; p = strtok_s(NULL, ",", &ctx)) {
    char *s = ttrim(p);
    if (*s) jv_pushs(out, s);
  }
  return out;
}

static Jv *api(const char *path, const char *method, Jv *body /*consumed*/, const Config *cfg, QErr *err) {
  Jv *r = qq_api(path, method, body, cfg, err);
  jv_free(body);
  return r;
}

Jv *group_admin(const char *chatKey, const Jv *args, const Config *cfg, QErr *err) {
  const char *colon = chatKey ? strchr(chatKey, ':') : NULL;
  if (!colon || strncmp(chatKey, "group:", 6) != 0 || !colon[1]) return set_fail(err, "Group administration only works in a group chat."), NULL;
  const char *targetId = colon + 1;
  char *g = tfmt("/v2/groups/%s", tkeep(url_encode(targetId)));
  char *member = ttrim(arg_str(args, "member_openid"));
  char *memberEnc = tkeep(url_encode(member));
  const char *action = jv_gets(args, "action", "");
  static const char *const cursorKeys[] = {"cursor", NULL}, *const pageKeys[] = {"cursor", "limit", NULL};
#define NEED_MEMBER()                                                                                                                                \
  if (!*member) return set_fail(err, "member_openid is required."), NULL
  if (str_eq(action, "members")) return api(tfmt("%s/members%s", g, qs(args, cursorKeys)), "GET", NULL, cfg, err);
  if (str_eq(action, "member_info")) {
    NEED_MEMBER();
    return api(tfmt("%s/members/%s", g, memberEnc), "GET", NULL, cfg, err);
  }
  if (str_eq(action, "remove") || str_eq(action, "blacklist_add") || str_eq(action, "blacklist_del")) {
    Jv *list = id_list(args, "member_openids", member);
    if (!list->len) {
      jv_free(list);
      return set_fail(err, "member_openids is required."), NULL;
    }
    Jv *body = jv_obj();
    if (str_eq(action, "remove")) {
      jv_set(body, "member_openids", list);
      return api(tfmt("%s/batch_remove_members", g), "POST", body, cfg, err);
    }
    jv_sets(body, "op", str_eq(action, "blacklist_add") ? "add" : "del");
    jv_set(body, "member_openids", list);
    return api(tfmt("%s/member_blacklist", g), "POST", body, cfg, err);
  }
  if (str_eq(action, "blacklist")) return api(tfmt("%s/member_blacklist%s", g, qs(args, pageKeys)), "GET", NULL, cfg, err);
  if (str_eq(action, "mute_status")) return api(tfmt("%s/restrict_chat_setting", g), "GET", NULL, cfg, err);
  if (str_eq(action, "mute") || str_eq(action, "unmute")) {
    double m = arg_num(args, "minutes");
    if (!(m != 0 && !isnan(m))) m = 10; // Number(x) || 10
    double minutes = fmin(30 * 24 * 60, fmax(1, m));
    NEED_MEMBER();
    char *expire = str_eq(action, "mute") ? tkeep(iso_time(now_ms() + (int64_t)(minutes * 60 * 1000))) : "";
    const char *ops[] = {str_eq(action, "mute") ? "add" : "del", "update"};
    for (int i = 0; i < (str_eq(action, "mute") ? 2 : 1); i++) {
      Jv *body = jv_obj(), *members = jv_arr(), *one = jv_obj();
      jv_sets(one, "op", ops[i]);
      jv_sets(one, "member_openid", member);
      jv_sets(one, "mute_expire_at", expire);
      jv_push(members, one);
      jv_set(body, "members", members);
      QErr e = {0};
      Jv *r = api(tfmt("%s/restrict_chat_setting", g), "POST", body, cfg, &e);
      if (r || i == 1 || !str_eq(action, "mute")) {
        if (!r && err) *err = e;
        return r;
      }
      // already muted: change the end time
    }
  }
  if (str_eq(action, "join_requests")) return api(tfmt("%s/join_request_list%s", g, qs(args, pageKeys)), "GET", NULL, cfg, err);
  if (str_eq(action, "join_approve") || str_eq(action, "join_decline")) {
    char *req = arg_str(args, "join_request_id");
    if (!*req) return set_fail(err, "join_request_id is required."), NULL;
    Jv *body = jv_obj();
    jv_sets(body, "op", str_eq(action, "join_approve") ? "approve" : "decline");
    jv_sets(body, "join_request_id", req);
    if (str_eq(action, "join_decline")) {
      char *reason = arg_str(args, "reason");
      if (*reason) jv_sets(body, "reject_reason", tslice_units(reason, 200));
      if (jv_truthy(jv_get(args, "blacklist"))) jv_setb(body, "add_to_member_blacklist", true);
    }
    if (!*member) {
      jv_free(body);
      return set_fail(err, "member_openid is required."), NULL;
    }
    return api(tfmt("%s/approval_join_request/%s", g, memberEnc), "POST", body, cfg, err);
  }
  if (str_eq(action, "join_strategy_list")) return api(tfmt("/v2/groups/join_approval_strategy%s", qs(args, pageKeys)), "GET", NULL, cfg, err);
  if (str_eq(action, "join_strategy_create")) {
    Jv *body = jv_obj(), *groups = jv_arr();
    jv_pushs(groups, targetId);
    jv_set(body, "group_openids", groups);
    Jv *en = jv_get(args, "enable");
    jv_sets(body, "is_enable", jv_is(en, JV_BOOL) && !en->b ? "off" : "on");
    char *reason = arg_str(args, "reason");
    if (*reason) jv_sets(body, "remark", tslice_units(reason, 255));
    return api("/v2/groups/join_approval_strategy", "POST", body, cfg, err);
  }
  if (str_eq(action, "join_strategy_whitelist")) {
    char *sid = arg_str(args, "strategy_id");
    if (!*sid) return set_fail(err, "strategy_id is required."), NULL;
    Jv *raw = jv_get(args, "qq_numbers"), *qq = jv_arr();
    Jv *all = jv_is(raw, JV_ARR) ? jv_clone(raw) : jv_arr();
    if (!jv_is(raw, JV_ARR)) {
      char *ctx = NULL;
      for (char *p = strtok_s(arg_str(args, "qq_numbers"), ",", &ctx); p; p = strtok_s(NULL, ",", &ctx)) jv_pushs(all, p);
    }
    for (size_t i = 0; i < all->len; i++) {
      char num[40], *s = ttrim(all->items[i]->t == JV_STR ? all->items[i]->s : all->items[i]->t == JV_NUM ? (jv_fmt_num(all->items[i]->n, num), num) : "");
      size_t l = strlen(s), k = 0;
      while (k < l && s[k] >= '0' && s[k] <= '9') k++;
      if (k == l && l >= 5 && l <= 12) jv_pushs(qq, s);
    }
    jv_free(all);
    if (!qq->len) {
      jv_free(qq);
      return set_fail(err, "qq_numbers is required (QQ numbers)."), NULL;
    }
    Jv *body = jv_obj();
    jv_sets(body, "op", str_eq(jv_gets(args, "op", NULL), "del") ? "del" : "add");
    jv_set(body, "whitelist_users", qq);
    return api(tfmt("/v2/groups/join_approval_strategy/%s/whitelist_users", tkeep(url_encode(sid))), "POST", body, cfg, err);
  }
#undef NEED_MEMBER
  char *names[32];
  size_t n = 0;
  for (; GROUP_ADMIN_ACTIONS[n]; n++) names[n] = (char *)GROUP_ADMIN_ACTIONS[n];
  Jv *a = jv_get(args, "action");
  return set_fail(err, tfmt("Unknown action \"%s\". One of: %s", jv_is(a, JV_STR) ? a->s : a ? tkeep(jv_stringify(a, 0)) : "undefined", tjoin(names, n, ", "))), NULL;
}
