#include "history.h"
#include "claude.h"
#include "core.h"
#include "fsx.h"
#include <winsqlite/winsqlite3.h>
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define PAGE 50

// Open per operation (a long-lived handle would keep the file locked against renames), but only
// create the schema when the file does not exist yet, and write in WAL mode.
static sqlite3 *open_store(void) {
  sqlite3 *db = NULL;
  char *path = data_path("context.sqlite3");
  bool fresh = !file_exists(path);
  int result = sqlite3_open(path, &db);
  free(path);
  const char *schema =
      "CREATE TABLE IF NOT EXISTS seeded(chat TEXT, backend TEXT, epoch INTEGER, PRIMARY KEY(chat,backend,epoch));"
      "CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, chat TEXT, backend TEXT, epoch INTEGER,"
      " ts INTEGER, role TEXT, sender TEXT, text TEXT, media TEXT);"
      "CREATE INDEX IF NOT EXISTS context_messages ON messages(chat,backend,epoch,id);";
  bool ok = result == SQLITE_OK && sqlite3_busy_timeout(db, 1500) == SQLITE_OK &&
            sqlite3_exec(db, "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;", NULL, NULL, NULL) == SQLITE_OK &&
            (!fresh || sqlite3_exec(db, schema, NULL, NULL, NULL) == SQLITE_OK);
  if (ok) return db;
  if (db) sqlite3_close(db);
  return NULL;
}

static sqlite3_stmt *prepare(sqlite3 *db, const char *sql, const char *chat, const char *backend, int64_t epoch) {
  sqlite3_stmt *s = NULL;
  if (sqlite3_prepare_v2(db, sql, -1, &s, NULL) == SQLITE_OK &&
      sqlite3_bind_text(s, 1, chat, -1, SQLITE_STATIC) == SQLITE_OK &&
      sqlite3_bind_text(s, 2, backend, -1, SQLITE_STATIC) == SQLITE_OK &&
      sqlite3_bind_int64(s, 3, epoch) == SQLITE_OK) return s;
  sqlite3_finalize(s);
  return NULL;
}

static bool insert(sqlite3_stmt *s, const Jv *message) {
  char *media = jv_stringify(jv_get(message, "media"), 0);
  bool ok = sqlite3_bind_int64(s, 4, jv_geti(message, "ts", now_ms())) == SQLITE_OK &&
      sqlite3_bind_text(s, 5, jv_gets(message, "role", ""), -1, SQLITE_STATIC) == SQLITE_OK &&
      sqlite3_bind_text(s, 6, jv_gets(message, "sender", ""), -1, SQLITE_STATIC) == SQLITE_OK &&
      sqlite3_bind_text(s, 7, jv_gets(message, "text", ""), -1, SQLITE_STATIC) == SQLITE_OK &&
      sqlite3_bind_text(s, 8, media, -1, SQLITE_TRANSIENT) == SQLITE_OK && sqlite3_step(s) == SQLITE_DONE;
  free(media);
  return sqlite3_reset(s) == SQLITE_OK && ok;
}

static bool write_history(sqlite3 *db, const char *chat, const char *backend, int64_t epoch, const Jv *legacy, const Jv *message) {
  if (!jv_len(legacy) && !message) return true;
  if (sqlite3_exec(db, "BEGIN IMMEDIATE", NULL, NULL, NULL) != SQLITE_OK) return false;
  sqlite3_stmt *mark = prepare(db, "INSERT OR IGNORE INTO seeded VALUES(?1,?2,?3)", chat, backend, epoch);
  bool ok = mark && sqlite3_step(mark) == SQLITE_DONE;
  bool seed = ok && sqlite3_changes(db) != 0;
  sqlite3_finalize(mark);
  if (ok && (seed || message)) {
    sqlite3_stmt *add = prepare(db, "INSERT INTO messages(chat,backend,epoch,ts,role,sender,text,media)"
        " VALUES(?1,?2,?3,?4,?5,?6,?7,?8)", chat, backend, epoch);
    ok = add != NULL;
    for (size_t i = 0; ok && seed && i < jv_len(legacy); i++) ok = insert(add, legacy->items[i]);
    if (ok && message) ok = insert(add, message);
    sqlite3_finalize(add);
  }
  if (ok) ok = sqlite3_exec(db, "COMMIT", NULL, NULL, NULL) == SQLITE_OK;
  if (!ok) sqlite3_exec(db, "ROLLBACK", NULL, NULL, NULL);
  return ok;
}

bool history_record(const char *chat, const char *backend, int64_t epoch, const Jv *legacy, const Jv *message) {
  if (!jv_len(legacy) && !message) return true;
  sqlite3 *db = open_store();
  bool ok = db && write_history(db, chat, backend, epoch, legacy, message);
  if (db) sqlite3_close(db);
  if (!ok) log_line("ERROR", "Could not save session context", NULL);
  return ok;
}

static bool read_archives(sqlite3 *db, const char *chat, const char *backend, int64_t current, int64_t before, Jv *out) {
  if (before < current) current = before;
  sqlite3_stmt *s = prepare(db, "SELECT epoch, count(*), max(ts) FROM messages"
      " WHERE chat=?1 AND backend=?2 AND epoch<?3 GROUP BY epoch ORDER BY epoch DESC LIMIT 51",
      chat, backend, current);
  Jv *items = jv_child_arr(out, "archives");
  int result = SQLITE_ERROR;
  while (s && (result = sqlite3_step(s)) == SQLITE_ROW) {
    if (items->len == PAGE) {
      jv_set(out, "nextArchive", jv_clone(jv_get(items->items[PAGE - 1], "epoch")));
      break;
    }
    Jv *entry = jv_obj();
    jv_setn(entry, "epoch", (double)sqlite3_column_int64(s, 0));
    jv_setn(entry, "count", (double)sqlite3_column_int64(s, 1));
    jv_setn(entry, "lastAt", (double)sqlite3_column_int64(s, 2));
    jv_push(items, entry);
  }
  sqlite3_finalize(s);
  return result == SQLITE_DONE || result == SQLITE_ROW;
}

static const char *attachment_kind(const char *name, const char *type) {
  static const char *const images[] = {"jpg", "jpeg", "png", "gif", "webp", "bmp", "avif", "ico", NULL};
  static const char *const videos[] = {"mp4", "m4v", "webm", "mov", "mkv", "avi", "ogv", NULL};
  static const char *const audios[] = {"wav", "mp3", "m4a", "aac", "oga", "ogg", "opus", "flac", "amr", "silk", NULL};
  const char *ext = strrchr(name, '.');
  if (ext) {
    for (size_t i = 0; images[i]; i++) if (_stricmp(ext + 1, images[i]) == 0) return "image";
    for (size_t i = 0; videos[i]; i++) if (_stricmp(ext + 1, videos[i]) == 0) return "video";
    for (size_t i = 0; audios[i]; i++) if (_stricmp(ext + 1, audios[i]) == 0) return "audio";
  }
  if (_strnicmp(type, "image/", 6) == 0 && _stricmp(type, "image/svg+xml") != 0) return "image";
  if (_strnicmp(type, "video/", 6) == 0) return "video";
  if (_strnicmp(type, "audio/", 6) == 0 || _stricmp(type, "voice") == 0) return "audio";
  return "file";
}

// Only a generated filename directly inside one of the two mapped folders can be previewed.
static const char *attachment_host(const char *path, const char *filename) {
  if (!*filename || strlen(filename) > 160 ||
      strspn(filename, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-") != strlen(filename)) return NULL;
  char *parent = path_dirname(path);
  char *parentPath = str_replace(parent, "\\", "/");
  char *cache = str_replace(MEDIA_DIR, "\\", "/");
  char *libraryPath = data_path("library");
  char *library = str_replace(libraryPath, "\\", "/");
  const char *host = _stricmp(parentPath, cache) == 0 ? HISTORY_ATTACHMENT_HOST :
                     _stricmp(parentPath, library) == 0 ? LIBRARY_ASSET_HOST : NULL;
  free(library); free(libraryPath); free(cache); free(parentPath); free(parent);
  return host;
}

static void add_attachments(Jv *entry, const Jv *stored) {
  Jv *paths = jv_child_arr(entry, "media"), *attachments = NULL;
  for (size_t i = 0; i < jv_len(stored); i++) {
    const Jv *item = jv_at(stored, i);
    const char *path = jv_is(item, JV_STR) ? item->s : jv_gets(item, "localPath", "");
    if (!*path) continue;
    jv_pushs(paths, path);
    bool remote = _strnicmp(path, "https://", 8) == 0;
    const char *nameEnd = remote ? path + strcspn(path, "?#") : path + strlen(path);
    char *withoutQuery = xstrndup(path, (size_t)(nameEnd - path));
    char *filename = path_basename(withoutQuery);
    const char *name = jv_gets(item, "filename", filename);
    const char *kind = attachment_kind(filename, jv_gets(item, "contentType", ""));
    if (!attachments) attachments = jv_child_arr(entry, "attachments");
    Jv *attachment = jv_obj();
    jv_sets(attachment, "name", *name ? name : "附件");
    jv_sets(attachment, "kind", kind);
    if (!str_eq(kind, "file")) {
      const char *host = remote ? NULL : attachment_host(path, filename);
      if (host && file_exists(path)) {
        char *url = xasprintf("https://%s/%s", host, filename);
        jv_sets(attachment, "src", url);
        free(url);
      } else if (remote) {
        jv_sets(attachment, "remoteUrl", path);
      }
    }
    jv_push(attachments, attachment);
    free(filename);
    free(withoutQuery);
  }
}

static bool read_messages(sqlite3 *db, const char *chat, const char *backend, int64_t epoch, int64_t before, Jv *out) {
  sqlite3_stmt *s = prepare(db, "SELECT id, ts, role, sender, text, media FROM messages"
      " WHERE chat=?1 AND backend=?2 AND epoch=?3 AND id<?4 ORDER BY id DESC LIMIT 51",
      chat, backend, epoch);
  Jv *items = jv_child_arr(out, "messages");
  int result = SQLITE_ERROR;
  size_t bytes = 0;
  if (s && sqlite3_bind_int64(s, 4, before) == SQLITE_OK) {
    while ((result = sqlite3_step(s)) == SQLITE_ROW) {
      if (items->len == PAGE || (items->len && bytes > 2u * 1024 * 1024)) {
        jv_set(out, "nextBefore", jv_clone(jv_get(items->items[0], "id")));
        break;
      }
      Jv *entry = jv_obj();
      jv_setn(entry, "id", (double)sqlite3_column_int64(s, 0));
      jv_setn(entry, "ts", (double)sqlite3_column_int64(s, 1));
      jv_sets(entry, "role", (const char *)sqlite3_column_text(s, 2));
      jv_sets(entry, "sender", (const char *)sqlite3_column_text(s, 3));
      jv_sets(entry, "text", (const char *)sqlite3_column_text(s, 4));
      bytes += sqlite3_column_bytes(s, 4);
      Jv *media = jv_parse((const char *)sqlite3_column_text(s, 5));
      add_attachments(entry, media);
      jv_free(media);
      jv_insert(items, 0, entry);
    }
  }
  sqlite3_finalize(s);
  return result == SQLITE_DONE || result == SQLITE_ROW;
}

static int64_t cursor(const Jv *args, const char *name, int64_t fallback) {
  double value = jv_getn(args, name, -1);
  return value >= 0 && value <= 9007199254740991.0 && value == floor(value) ? (int64_t)value : fallback;
}

// Removes the messages of one archived context. The "seeded" mark stays, so the epoch is never
// imported again; attachment files stay too (the media cache is shared and expires on its own).
static int delete_archive(const char *key, const char *backend, int64_t current, int64_t epoch, Jv *out) {
  if (epoch < 0 || epoch >= current) {
    jv_sets(out, "error", "只能删除历史归档，当前上下文请用 /新对话 归档");
    return 400;
  }
  sqlite3 *db = open_store();
  sqlite3_stmt *s = db && sqlite3_exec(db, "BEGIN IMMEDIATE", NULL, NULL, NULL) == SQLITE_OK
      ? prepare(db, "DELETE FROM messages WHERE chat=?1 AND backend=?2 AND epoch=?3", key, backend, epoch) : NULL;
  bool ok = s && sqlite3_step(s) == SQLITE_DONE;
  int64_t removed = ok ? sqlite3_changes(db) : 0;
  sqlite3_finalize(s);
  if (db) {
    if (ok) ok = sqlite3_exec(db, "COMMIT", NULL, NULL, NULL) == SQLITE_OK;
    if (!ok) sqlite3_exec(db, "ROLLBACK", NULL, NULL, NULL);
    sqlite3_close(db);
  }
  if (!ok) {
    jv_sets(out, "error", "删除归档失败");
    return 500;
  }
  if (!removed) {
    jv_sets(out, "error", "这个归档已经不存在");
    return 404;
  }
  log_line("INFO", "Deleted archived context", tfmt("%s %s epoch %lld (%lld messages)", key, backend, (long long)epoch, (long long)removed));
  jv_setb(out, "ok", true);
  jv_setn(out, "deleted", (double)removed);
  return 200;
}

// {chatKey, backend, epoch?, before?, archiveBefore?} reads a page; {action:"delete", epoch} deletes an archive.
int history_view(const Jv *args, Jv **out) {
  const char *key = jv_gets(args, "chatKey", ""), *backend = jv_gets(args, "backend", "");
  bool claude = str_eq(backend, "claude"), deepseek = str_eq(backend, "deepseek");
  bool separate = claude || deepseek;
  *out = jv_obj();
  if ((!str_starts(key, "c2c:") && !str_starts(key, "group:")) || (!separate && !str_eq(backend, "agy"))) {
    jv_sets(*out, "error", "无效的会话");
    return 400;
  }
  Jv *state = claude ? claude_store_get(key) : deepseek ? deepseek_store_get(key) : state_read();
  const Jv *chat = separate ? state : jv_get(jv_get(state, "chats"), key);
  int64_t current = jv_geti(chat, separate ? "epoch" : "contextEpoch", 0);
  if (str_eq(jv_gets(args, "action", ""), "delete")) {
    jv_free(state);
    return delete_archive(key, backend, current, cursor(args, "epoch", -1), *out);
  }
  int64_t epoch = cursor(args, "epoch", current);
  int64_t before = cursor(args, "before", INT64_MAX);
  int64_t archiveBefore = cursor(args, "archiveBefore", INT64_MAX);
  sqlite3 *db = open_store();
  bool ok = db && write_history(db, key, backend, current, jv_get(chat, "history"), NULL) &&
            read_archives(db, key, backend, current, archiveBefore, *out) &&
            read_messages(db, key, backend, epoch, before, *out);
  if (db) sqlite3_close(db);
  jv_free(state);
  if (!ok) {
    jv_sets(*out, "error", "读取消息上下文失败");
    return 500;
  }
  jv_setn(*out, "currentEpoch", (double)current);
  jv_setn(*out, "epoch", (double)epoch);
  return 200;
}

