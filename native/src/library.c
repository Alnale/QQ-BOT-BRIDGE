#include "library.h"
#include "console.h"
#include "core.h"
#include "fsx.h"
#include "rt.h"
#include "tools.h"
#include <math.h>
#include <shlwapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define PAGE 50
#define INLINE_LIMIT (5u * 1024 * 1024)
#define NAME_LIMIT 512
#define TEXT_LIMIT 65536

static char *directory(void) { return tkeep(data_path("library")); }
static wchar_t *wide(const char *s) { return (wchar_t *)tkeep((char *)u8_to_w(s)); }
static bool valid_id(const char *s) {
  return strlen(s) == 38 && strspn(s, "0123456789") == 13 && s[13] == '-' &&
         strspn(s + 14, "abcdef0123456789") == 24;
}

static bool valid_kind(const char *s) {
  return str_eq(s, "text") || str_eq(s, "image") || str_eq(s, "video");
}

static bool valid_extension(const char *ext) {
  const char *extensions[] = {"png", "jpg", "gif", "webp", "bmp", "avif", "mp4", "mov", "avi", "mkv"};
  for (size_t i = 0; i < ARRAYSIZE(extensions); i++) if (str_eq(ext, extensions[i])) return true;
  return false;
}

static const char *extension(const unsigned char *p, size_t n, bool video) {
  if (n < 12) return NULL;
  if (video) {
    if (!memcmp(p + 4, "ftyp", 4)) {
      if (!memcmp(p + 8, "avif", 4) || !memcmp(p + 8, "avis", 4) || !memcmp(p + 8, "heic", 4)) return NULL;
      return !memcmp(p + 8, "qt  ", 4) ? "mov" : "mp4";
    }
    if (!memcmp(p, "RIFF", 4) && !memcmp(p + 8, "AVI ", 4)) return "avi";
    if (!memcmp(p, "\x1a\x45\xdf\xa3", 4)) return "mkv";
  } else {
    if (!memcmp(p, "\x89PNG\r\n\x1a\n", 8)) return "png";
    if (!memcmp(p, "\xff\xd8\xff", 3)) return "jpg";
    if (!memcmp(p + 4, "ftyp", 4) && (!memcmp(p + 8, "avif", 4) || !memcmp(p + 8, "avis", 4))) return "avif";
    if (!memcmp(p, "GIF87a", 6) || !memcmp(p, "GIF89a", 6)) return "gif";
    if (!memcmp(p, "RIFF", 4) && !memcmp(p + 8, "WEBP", 4)) return "webp";
    if (!memcmp(p, "BM", 2)) return "bmp";
  }
  return NULL;
}

static const char *new_id(void) {
  return tfmt("%013lld-%s", (long long)now_ms(), tkeep(random_hex(12)));
}

static char *record_path(const char *id) { return tfmt("%s\\%s.json", directory(), id); }

static const char *blob_path(const Jv *item) {
  const char *key = jv_gets(item, "blob", jv_gets(item, "id", ""));
  const char *ext = jv_gets(item, "extension", "");
  return valid_id(key) && valid_extension(ext) ? tfmt("%s\\%s.%s", directory(), key, ext) : NULL;
}

// In-progress sends and players may hold a file open. Retire the unreferenced blob on a later
// listing if Windows cannot remove it immediately, including when the writer was a CLI process.
static bool remove_blob(const char *path) {
  wchar_t *file = u8_to_w(path);
  DWORD attrs = GetFileAttributesW(file);
  if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_READONLY))
    SetFileAttributesW(file, attrs & ~FILE_ATTRIBUTE_READONLY);
  bool done = DeleteFileW(file) || GetLastError() == ERROR_FILE_NOT_FOUND;
  free(file);
  return done;
}

static void retire_blob(const char *path) {
  if (path && !remove_blob(path)) file_write(tfmt("%s.retired", path), "", 0);
}

static void sweep_retired(const char *dir) {
  WIN32_FIND_DATAW fd;
  HANDLE scan = FindFirstFileW(wide(tfmt("%s\\*.retired", dir)), &fd);
  if (scan == INVALID_HANDLE_VALUE) return;
  do {
    char *mark = w_to_u8(fd.cFileName);
    size_t n = strlen(mark);
    if (n > 47 && str_ends(mark, ".retired") && mark[38] == '.') {
      char *key = xstrndup(mark, 38), *ext = xstrndup(mark + 39, n - 47);
      if (valid_id(key) && valid_extension(ext) && remove_blob(tfmt("%s\\%s.%s", dir, key, ext)))
        file_remove(tfmt("%s\\%s", dir, mark));
      free(key);
      free(ext);
    }
    free(mark);
  } while (FindNextFileW(scan, &fd));
  FindClose(scan);
}

static int fail(Jv **out, int status, const char *message) {
  *out = jv_obj();
  jv_sets(*out, "error", message);
  return status;
}

typedef struct {
  const char *text, *path, *encoded, *name, *ext, *blob;
  int64_t bytes;
} Source;

static unsigned source_count(const Jv *args) {
  unsigned explicit = jv_has(args, "text") + jv_has(args, "file_path") + jv_has(args, "data_base64");
  return explicit ? explicit : (jv_has(args, "chat_key") || jv_has(args, "msg_id"));
}

static const char *read_source(const Jv *args, const char *kind, Source *src) {
  if (source_count(args) != 1) return "请选择一个素材来源";
  src->text = jv_gets(args, "text", NULL);
  src->path = jv_gets(args, "file_path", NULL);
  src->encoded = jv_gets(args, "data_base64", NULL);
  bool is_text = str_eq(kind, "text");
  if (!src->text && !src->path && !src->encoded && (jv_has(args, "chat_key") || jv_has(args, "msg_id"))) {
    const char *chat = jv_gets(args, "chat_key", ""), *msg_id = jv_gets(args, "msg_id", "");
    if (!*chat || !*msg_id) return "请提供原消息的 chat_key 和 msg_id";
    Jv *state = state_read(), *msg = jv_get(jv_get(state, "inbox"), msg_id);
    if (!msg || !str_eq(jv_gets(msg, "chatKey", ""), chat)) {
      jv_free(state);
      return "找不到对应的原消息";
    }
    double index = jv_getn(args, "attachment_index", jv_has(args, "attachment_index") ? -1 : 0);
    Jv *media = jv_get(msg, "localMedia");
    if (is_text) src->text = tdup(jv_gets(msg, "content", ""));
    else if (index >= 0 && index < (double)jv_len(media) && floor(index) == index) {
      Jv *item = jv_at(media, (size_t)index);
      src->path = tdup(jv_gets(item, "localPath", ""));
      src->name = tdup(jv_gets(item, "filename", ""));
    }
    jv_free(state);
  }
  if (is_text) {
    if (!src->text || strlen(src->text) > TEXT_LIMIT || !*ttrim(src->text))
      return "请输入文本，最多 65,536 个 UTF-8 字节";
    src->bytes = (int64_t)strlen(src->text);
  } else if ((!src->path || !*src->path) && !src->encoded) {
    return "请选择本地文件、Base64 数据或已下载的消息附件";
  }
  return NULL;
}

static const char *stage_blob(Source *src, const char *stem, bool video) {
  if (src->path && *src->path) {
    wchar_t *path = wide(src->path);
    HANDLE file = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (file == INVALID_HANDLE_VALUE) return "无法打开源文件";
    LARGE_INTEGER len;
    unsigned char head[16];
    DWORD got = 0;
    if (GetFileType(file) == FILE_TYPE_DISK && GetFileSizeEx(file, &len) && len.QuadPart <= MEDIA_HARD_LIMIT &&
        ReadFile(file, head, sizeof head, &got, NULL)) {
      src->ext = extension(head, got, video);
      src->bytes = len.QuadPart;
    }
    if (!src->ext) {
      CloseHandle(file);
      return "文件格式与分类不符，或文件超过 200 MiB";
    }
    src->blob = tfmt("%s.%s", stem, src->ext);
    wchar_t *dest = wide(src->blob);
    rt_yield_begin();
    BOOL copied = CopyFileW(path, dest, TRUE);
    DWORD copy_error = copied ? ERROR_SUCCESS : GetLastError();
    rt_yield_end();
    CloseHandle(file);
    if (!copied) {
      if (copy_error != ERROR_FILE_EXISTS && copy_error != ERROR_ALREADY_EXISTS) retire_blob(src->blob);
      return "无法复制文件到媒体库";
    }
    if (!src->name || !*src->name) src->name = tkeep(path_basename(src->path));
    return NULL;
  }
  const char *encoded = src->encoded;
  size_t n = strlen(encoded), digits = strspn(encoded, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");
  if (!n || n > 4 * ((INLINE_LIMIT + 2) / 3) || n % 4 || n - digits > 2 || strspn(encoded + digits, "=") != n - digits)
    return "请输入最多 5 MiB 的 Base64 文件数据";
  size_t bytes;
  unsigned char *data = base64_decode(encoded, &bytes);
  src->ext = bytes <= INLINE_LIMIT ? extension(data, bytes, video) : NULL;
  src->bytes = (int64_t)bytes;
  src->blob = src->ext ? tfmt("%s.%s", stem, src->ext) : NULL;
  bool saved = src->blob && file_write(src->blob, data, bytes);
  free(data);
  if (!saved) {
    if (src->blob) remove_blob(src->blob);
    return "文件格式与分类不符、文件超过 5 MiB 或写入失败";
  }
  return NULL;
}

static int mutate(const char *action, const Jv *args, Jv **out) {
  bool create = str_eq(action, "save"), erase = str_eq(action, "delete");
  const char *id = create ? new_id() : jv_gets(args, "id", "");
  if (!valid_id(id)) return fail(out, 400, "请提供有效的条目 ID");
  const char *name = jv_gets(args, "name", NULL);
  if (!erase && jv_has(args, "name") && (!name || strlen(name) > NAME_LIMIT))
    return fail(out, 400, "名称最多 512 个 UTF-8 字节");
  if (!create && !erase && name && !*ttrim(name)) return fail(out, 400, "名称不能为空");
  bool check_revision = !create && jv_has(args, "if_revision");
  double expected = jv_getn(args, "if_revision", -1);
  if (check_revision && !(expected >= 0 && expected < 9007199254740991.0 && floor(expected) == expected))
    return fail(out, 400, "条目版本无效");

  char *meta = record_path(id);
  Jv *initial = create ? NULL : json_read_file(meta);
  if (!create && !initial) return fail(out, 404, "条目已不存在");
  const char *kind = tdup(create ? jv_gets(args, "kind", "") : jv_gets(initial, "kind", ""));
  jv_free(initial);
  if (!valid_kind(kind)) return fail(out, 400, "分类必须为 text、image 或 video");
  if (!create && !erase && jv_has(args, "kind") && !str_eq(kind, jv_gets(args, "kind", "")))
    return fail(out, 400, "编辑时需保留原分类");
  bool replace = !erase && (create || source_count(args) > 0);
  if (!create && !erase && !replace && !name) return fail(out, 400, "请提供新名称或替换内容");

  const char *dir = directory();
  mkdirs(dir);
  const char *blob_key = create ? id : replace ? new_id() : NULL;
  bool text = str_eq(kind, "text");
  Source src = {0};
  if (replace) {
    const char *problem = read_source(args, kind, &src);
    if (!problem && !text) problem = stage_blob(&src, tfmt("%s\\%s", dir, blob_key), str_eq(kind, "video"));
    if (problem) return fail(out, 400, problem);
  }

  // Copy large files before taking the cross-process lock. Re-read the latest record under
  // the lock, then publish a new file reference and metadata with one atomic JSON replacement.
  FileLock *lock = flock_acquire(tfmt("%s\\items", dir));
  Jv *item = lock ? (create ? jv_obj() : json_read_file(meta)) : NULL;
  const char *problem = NULL, *old_blob = NULL;
  int status = 500;
  double revision = jv_getn(item, "revision", 0);
  if (!lock) problem = "媒体库正忙，请重试";
  else if (!item) { status = 404; problem = "条目已不存在"; }
  else if (check_revision && expected != revision) { status = 409; problem = "条目已修改，请重新打开后再操作"; }
  else if (erase) {
    old_blob = blob_path(item);
    if (!file_remove(meta)) problem = "无法删除条目";
  } else {
    if (create) {
      const char *fallback = text ? tslice(src.text, 40) : kind;
      jv_sets(item, "id", id);
      jv_sets(item, "kind", kind);
      jv_sets(item, "name", name && *ttrim(name) ? name : (src.name && *src.name ? src.name : fallback));
    } else if (name) jv_sets(item, "name", name);
    if (replace) {
      old_blob = blob_path(item);
      jv_setn(item, "bytes", (double)src.bytes);
      if (text) jv_sets(item, "text", src.text);
      else {
        jv_sets(item, "extension", src.ext);
        if (!create) jv_sets(item, "blob", blob_key);
      }
    }
    jv_setn(item, "revision", revision + 1);
    jv_setn(item, "updated_at", (double)now_ms());
    if (!json_write_atomic(meta, item)) problem = STATE_SAVE_ERROR;
  }
  flock_release(lock);
  if (problem) {
    if (src.blob) retire_blob(src.blob);
    jv_free(item);
    return fail(out, status, problem);
  }

  retire_blob(old_blob);
  console_library_changed(kind);
  if (erase) {
    jv_free(item);
    item = jv_obj();
    jv_setb(item, "ok", true);
    jv_sets(item, "id", id);
  } else jv_del(item, "blob");
  *out = item;
  return 200;
}

static bool matches(const Jv *row, const wchar_t *query) {
  if (!query) return true;
  wchar_t *name = u8_to_w(jv_gets(row, "name", ""));
  bool found = StrStrIW(name, query) != NULL;
  free(name);
  return found;
}

static int list(const Jv *args, Jv **out) {
  const char *before = jv_gets(args, "before", ""), *kind = jv_gets(args, "kind", "");
  const char *term = ttrim(jv_gets(args, "query", ""));
  if (*before && !valid_id(before)) return fail(out, 400, "分页游标无效");
  if (*kind && !valid_kind(kind)) return fail(out, 400, "分类必须为 text、image 或 video");
  if (strlen(term) > NAME_LIMIT) return fail(out, 400, "搜索词最多 512 个 UTF-8 字节");
  const wchar_t *query = *term ? wide(term) : NULL;
  const char *dir = directory();
  sweep_retired(dir);
  WIN32_FIND_DATAW fd;
  HANDLE scan = FindFirstFileW(wide(tfmt("%s\\*.json", dir)), &fd);
  Jv *rows = jv_arr(), *result = jv_obj();
  DWORD err = scan == INVALID_HANDLE_VALUE ? GetLastError() : ERROR_SUCCESS;
  if (scan != INVALID_HANDLE_VALUE) {
    do {
      char *file = w_to_u8(fd.cFileName);
      if (str_ends(file, ".json")) {
        file[strlen(file) - 5] = 0;
        if (valid_id(file) && (!*before || strcmp(file, before) < 0)) {
          size_t i = 0;
          while (i < rows->len && strcmp(jv_gets(rows->items[i], "id", ""), file) > 0) i++;
          if (i <= PAGE) {
            char *path = xasprintf("%s\\%s.json", dir, file);
            Jv *row = json_read_file(path);
            free(path);
            if (jv_is(row, JV_OBJ) && str_eq(jv_gets(row, "id", ""), file) &&
                (!*kind || str_eq(jv_gets(row, "kind", ""), kind)) && matches(row, query)) {
              jv_del(row, "text");
              jv_del(row, "blob");
              jv_insert(rows, i, row);
              if (rows->len > PAGE + 1) jv_free(jv_remove(rows, PAGE + 1));
            } else jv_free(row);
          }
        }
      }
      free(file);
    } while (FindNextFileW(scan, &fd));
    err = GetLastError();
    FindClose(scan);
  }
  if (err != ERROR_NO_MORE_FILES && err != ERROR_FILE_NOT_FOUND && err != ERROR_PATH_NOT_FOUND) {
    jv_free(rows);
    jv_free(result);
    return fail(out, 500, "无法读取媒体库");
  }
  if (rows->len > PAGE) {
    jv_sets(result, "next_before", jv_gets(rows->items[PAGE - 1], "id", ""));
    jv_free(jv_remove(rows, PAGE));
  }
  jv_set(result, "items", rows);
  *out = result;
  return 200;
}

int library_request(const char *action, const Jv *args, Jv **out) {
  if (str_eq(action, "list")) return list(args, out);
  if (str_eq(action, "save") || str_eq(action, "update") || str_eq(action, "delete")) return mutate(action, args, out);
  if (!str_eq(action, "get")) return fail(out, 400, "使用 list、get、save、update 或 delete");
  const char *id = jv_gets(args, "id", "");
  if (!valid_id(id)) return fail(out, 400, "请提供有效的条目 ID");
  Jv *item = json_read_file(record_path(id));
  if (!item) return fail(out, 404, "条目已不存在");
  const char *path = blob_path(item);
  if (path) jv_sets(item, "file_path", path);
  jv_del(item, "blob");
  *out = item;
  return 200;
}

static Jv *send_item(const Jv *args, const char *persona) {
  const char *id = jv_gets(args, "id", "");
  if (!valid_id(id) || !*jv_gets(args, "chat_key", "")) return tool_error("qq_bot_library", "Provide a library id and chat_key");
  FileLock *lock = flock_acquire(tfmt("%s\\items", directory()));
  if (!lock) return tool_error("qq_bot_library", "Media library is busy");
  Jv *item = json_read_file(record_path(id));
  bool text = str_eq(jv_gets(item, "kind", ""), "text");
  const char *path = blob_path(item);
  // Keep the selected file available while the network send yields. Mutations can still publish
  // a replacement or remove the record, and defer physical removal until the handle closes.
  HANDLE pin = path ? CreateFileW(wide(path), GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL)
                    : INVALID_HANDLE_VALUE;
  flock_release(lock);
  if (!item) return tool_error("qq_bot_library", "Library item not found");
  if (!text && pin == INVALID_HANDLE_VALUE) {
    jv_free(item);
    return tool_error("qq_bot_library", "Cannot open the stored media file");
  }
  Jv *send = jv_obj();
  const char *keys[] = {"chat_key", "msg_id", "private_to_sender", "content"};
  for (size_t i = 0; i < ARRAYSIZE(keys); i++) if (jv_has(args, keys[i])) jv_set(send, keys[i], jv_clone(jv_get(args, keys[i])));
  if (text) jv_sets(send, "content", jv_gets(item, "text", ""));
  else {
    jv_sets(send, "file_path", path);
    jv_setn(send, "file_type", str_eq(jv_gets(item, "kind", ""), "video") ? 2 : 1);
    if (jv_getb(item, "hakimi_sticker") || str_starts(jv_gets(item, "name", ""), "哈基米表情"))
      jv_setb(send, "_hakimi_sticker", true);
  }
  Jv *result = handle_tool_call(text ? "qq_bot_reply" : "qq_bot_send_media", send, persona);
  if (pin != INVALID_HANDLE_VALUE) {
    CloseHandle(pin);
    const char *mark = tfmt("%s.retired", path);
    if (file_size(mark) >= 0 && remove_blob(path)) file_remove(mark);
  }
  jv_free(send);
  jv_free(item);
  return result;
}

Jv *library_tool(const Jv *args, const char *persona) {
  const char *action = jv_gets(args, "action", "");
  if (str_eq(action, "send")) return send_item(args, persona);
  Jv *result;
  if (library_request(action, args, &result) == 200) return tool_result(result, false);
  Jv *err = tool_error("qq_bot_library", jv_gets(result, "error", ""));
  jv_free(result);
  return err;
}

int library_cli(int argc, char **argv) {
  if (!argc || str_eq(argv[0], "--help")) {
    puts("QQBot.exe media list|get|save|update|delete|send [request.json|-]");
    return 0;
  }
  if (argc > 2) return 2;
  Jv *args = argc == 1 ? jv_obj() : NULL;
  if (argc == 2 && str_eq(argv[1], "-")) {
    Buf buf = {0};
    char part[8192];
    size_t n;
    while ((n = fread(part, 1, sizeof part, stdin))) {
      if (buf.len + n > 8 * 1024 * 1024) { buf_free(&buf); return 2; }
      buf_put(&buf, part, n);
    }
    args = jv_parsen(buf.p, buf.len);
    buf_free(&buf);
  } else if (argc == 2 && file_size(argv[1]) <= 8 * 1024 * 1024) args = json_read_file(argv[1]);
  if (!jv_is(args, JV_OBJ)) { jv_free(args); fputs("Expected a JSON object\n", stderr); return 2; }
  jv_sets(args, "action", argv[0]);
  Jv *result = library_tool(args, NULL);
  bool failed = jv_getb(result, "isError");
  fputs(jv_gets(jv_at(jv_get(result, "content"), 0), "text", ""), failed ? stderr : stdout);
  fputc('\n', failed ? stderr : stdout);
  jv_free(result);
  jv_free(args);
  return failed ? 1 : 0;
}
