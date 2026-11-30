#pragma once
#include "net.h"

// Handles only QQ's callback endpoint; the listener never serves local management routes.
bool gateway_webhook_enabled(void);
void webhook_http(HttpIn *req, void *ctx);
void gateway_webhook_dispatch(const char *type, Jv *payload);
