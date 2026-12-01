#include "credentials_backup.h"
#include "core.h"
#include "fsx.h"
#include "rt.h"
#include "../third_party/monocypher/monocypher.h"
#include <stdlib.h>
#include <string.h>

// Version 1: identifier, Argon2id salt, XChaCha20 nonce, authentication tag, encrypted JSON.
static const uint8_t MAGIC[] = {'Q', 'Q', 'B', 'O', 'T', 'C', 'R', '1'};
enum { SALT = sizeof MAGIC, NONCE = SALT + 16, TAG = NONCE + 24, PAYLOAD = TAG + 16, LIMIT = 8192 };

static bool derive_key(uint8_t key[32], const char *password, const uint8_t salt[16]) {
  const crypto_argon2_config config = {CRYPTO_ARGON2_ID, 65536, 3, 1};
  const crypto_argon2_inputs inputs = {(const uint8_t *)password, salt, (uint32_t)strlen(password), 16};
  rt_yield_begin();
  void *work = malloc(config.nb_blocks * (size_t)1024);
  bool allocated = work != NULL;
  if (allocated) {
    crypto_argon2(key, 32, work, config, inputs, crypto_argon2_no_extras);
    crypto_wipe(work, config.nb_blocks * (size_t)1024);
    free(work);
  }
  rt_yield_end();
  return allocated;
}

static bool valid_password(const char *password) {
  return password && strlen(password) <= 512 && utf8_count(password) >= 12;
}

const char *credentials_backup_export(const char *path, const char *password) {
  if (!valid_password(password)) return "备份密码至少需要 12 个字符。";
  const char *suffix = strrchr(path, '.');
  if (!suffix || _stricmp(suffix, ".qqbot-credentials")) return "备份文件应使用 .qqbot-credentials 扩展名。";
  const Config *cfg = config_load();
  if (!*cfg->appId || !*cfg->appSecret) return "请先保存 AppID 和 AppSecret。";

  uint8_t file[LIMIT], key[32];
  memcpy(file, MAGIC, sizeof MAGIC);
  random_bytes(file + SALT, TAG - SALT);
  if (!derive_key(key, password, file + SALT)) return "内存不足，无法生成加密备份。";

  Jv *credentials = jv_obj();
  jv_sets(credentials, "appId", cfg->appId);
  jv_sets(credentials, "appSecret", cfg->appSecret);
  jv_sets(credentials, "ownerOpenid", cfg->ownerOpenid);
  char *json = jv_stringify(credentials, 0);
  crypto_wipe(jv_get(credentials, "appSecret")->s, strlen(cfg->appSecret));
  jv_free(credentials);
  size_t len = strlen(json);
  bool fits = len <= LIMIT - PAYLOAD;
  if (fits) crypto_aead_lock(file + PAYLOAD, file + TAG, key, file + NONCE, file, TAG, (const uint8_t *)json, len);
  crypto_wipe(key, sizeof key);
  crypto_wipe(json, len);
  free(json);
  if (!fits) return "接入凭证过长，无法导出。";
  return file_write_atomic(path, file, PAYLOAD + len) ? NULL : "无法写入备份文件，请检查目标位置。";
}

const char *credentials_backup_import(const char *path, const char *password, Jv **draft) {
  *draft = NULL;
  if (!valid_password(password)) return "请输入备份时设置的密码（至少 12 个字符）。";
  size_t len = 0;
  rt_yield_begin();
  uint8_t *file = (uint8_t *)file_read_limited(path, &len, LIMIT);
  DWORD readError = GetLastError();
  rt_yield_end();
  if (!file) return readError == ERROR_FILE_TOO_LARGE ? "文件过大，无法识别为 QQ Bot 凭证备份。" : "无法读取备份文件。";
  if (len <= PAYLOAD || memcmp(file, MAGIC, sizeof MAGIC)) {
    free(file);
    return "无法识别此 QQ Bot 凭证备份格式。";
  }

  uint8_t key[32], plain[LIMIT - PAYLOAD];
  if (!derive_key(key, password, file + SALT)) {
    free(file);
    return "内存不足，无法解密备份。";
  }
  size_t textLen = len - PAYLOAD;
  bool valid = crypto_aead_unlock(plain, file + TAG, key, file + NONCE, file, TAG, file + PAYLOAD, textLen) == 0;
  crypto_wipe(key, sizeof key);
  free(file);
  Jv *saved = valid ? jv_parsen((const char *)plain, textLen) : NULL;
  crypto_wipe(plain, textLen);
  if (!valid) return "密码错误或备份文件已损坏。";
  if (!*jv_gets(saved, "appId", "") || !*jv_gets(saved, "appSecret", "") || !jv_gets(saved, "ownerOpenid", NULL)) {
    jv_free(saved);
    return "备份缺少有效的 QQ 接入凭证。";
  }
  *draft = saved;
  return NULL;
}
