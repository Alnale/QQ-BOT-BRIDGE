#pragma once
#include "jv.h"
#include <stdbool.h>

// The QQ bot accounts this computer has signed in with (the login screen), kept encrypted for the
// current Windows user in data\qq-accounts.dat, with the sign-in preferences: whether each account's
// AppSecret is remembered, and whether the app signs in by itself when it starts. The account in use is
// still the one in qq-credentials.dat (or .env): signing in writes the chosen account there, through
// `activate`.

// Puts an account to work: saves it as the credentials in use and (re)starts the bot. Returns an HTTP
// status and sets *out; host.c.
typedef int (*AccountActivate)(const Jv *draft, Jv **out);

// /api/accounts (GET), /api/accounts/login, /api/accounts/switch, /api/accounts/remove,
// /api/accounts/prefs (POST). Returns 0 when `path` is not one of them.
int accounts_request(const char *method, const char *path, const Jv *body, Jv **out, AccountActivate activate);

// At start-up: whether to sign in by itself (automatic sign-in is on and the account in use is
// remembered). An account whose AppSecret is not to be remembered loses it here, from the
// credentials in use too, so it has to be typed again.
bool accounts_boot(void);
void accounts_sync_owner(const char *appId, const char *ownerOpenid);
