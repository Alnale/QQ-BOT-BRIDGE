#pragma once
#include "jv.h"

#define CREDENTIALS_BACKUP_EXT L"qqbot-credentials"

// NULL on success, or a user-facing error. Both run the password derivation outside the runtime lock.
const char *credentials_backup_export(const char *path, const char *password);
const char *credentials_backup_import(const char *path, const char *password, Jv **draft);
