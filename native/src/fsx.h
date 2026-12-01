// Files: paths of the project and its data, whole-file reads, atomic JSON writes, the cross-process
// lock the Node version used (<file>.lock created exclusively; same protocol, so both can run side
// by side during the migration), the gateway log and .env parsing. Paths are UTF-8.
#pragma once
#include "base.h"
#include "jv.h"

// Resolved once by fsx_init from the exe location and QQ_BOT_DATA_DIR / QQ_BOT_ENV_PATH.
extern char *PROJECT_DIR;   // folder with QQBot.exe and .env
extern char *DATA_DIR;      // <project>\data unless QQ_BOT_DATA_DIR says otherwise
extern char *MEDIA_DIR;     // <data>\media
extern char *ENV_PATH;      // <project>\.env unless QQ_BOT_ENV_PATH says otherwise
void fsx_init(void);

char *path_join(const char *a, const char *b);
char *data_path(const char *name);           // <data>\name
char *path_dirname(const char *p);
char *path_basename(const char *p);

bool file_exists(const char *path);
bool dir_exists(const char *path);
void mkdirs(const char *path);               // like mkdir -p
char *file_read(const char *path, size_t *len);     // NULL when missing or unreadable
char *file_read_limited(const char *path, size_t *len, size_t limit);
bool file_write(const char *path, const void *data, size_t n);
bool file_write_atomic(const char *path, const void *data, size_t n);
bool file_append(const char *path, const char *text);
bool file_remove(const char *path);
int64_t file_size(const char *path);         // -1 when missing
int64_t file_mtime_ms(const char *path);     // -1 when missing

Jv *json_read_file(const char *path);        // NULL when missing or malformed
Jv *json_read_for_update(const char *path, JvType type, bool *missing); // empty if missing; NULL on invalid/unreadable
bool json_write_atomic(const char *path, const Jv *v);   // pretty (2 spaces), via temp file + rename

// Runs fn(ctx) holding <target>.lock. A lock older than 10 s is taken over; after waiting 5 s it goes
// ahead anyway (same rules as withFileLock). Holds the GIL throughout: the wait is short and the
// Node version blocked its whole process the same way.
// The same lock held explicitly. Nothing that yields may run between acquire and release (rt checks).
typedef struct FileLock FileLock;
FileLock *flock_acquire(const char *target);
void flock_release(FileLock *l);

// gateway.log: "[ISO time] [LEVEL] message extra", rotated to gateway.log.1 past 2 MB.
void log_line(const char *level, const char *message, const char *extra);
void logf_(const char *level, const char *fmt, ...);
#define LOG_INFO(...) logf_("INFO", __VA_ARGS__)
#define LOG_WARN(...) logf_("WARN", __VA_ARGS__)
#define LOG_ERROR(...) logf_("ERROR", __VA_ARGS__)
// Called with every log line (the console's live log); set once at startup.
extern void (*log_listener)(const char *level, const char *message, const char *extra, int64_t at);
extern bool log_echo;   // also print log lines to stdout / stderr (default true)

// .env: KEY=VALUE lines, # comments, optional quotes. Returns an object of strings.
Jv *env_parse_file(const char *path);
