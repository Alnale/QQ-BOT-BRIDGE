// Gateway menu & command panel configuration API (/api/menu):
// Reads, validates against QQ Bot OpenAPI v2 limits, and syncs C2C custom menus
// (/v2/menu) and C2C / Group command panels (/v2/panels).
#pragma once
#include "jv.h"

// Official QQ Bot OpenAPI v2 limits
#define QQ_MENU_MAX_ITEMS 10
#define QQ_MENU_NAME_MAX_UNITS 10
#define QQ_MENU_MAX_SUB_ITEMS 5
#define QQ_MENU_SUB_NAME_MAX_UNITS 14

#define QQ_PANEL_MAX_TOTAL 20
#define QQ_PANEL_MAX_ITEMS 20
#define QQ_PANEL_NAME_MAX_UNITS 14
#define QQ_PANEL_DESC_MAX_UNITS 30
#define QQ_PANEL_REMARK_MAX_CHARS 255
#define QQ_PANEL_MAX_TARGETS 20

int menu_config_request(const char *method, const Jv *body, Jv **out);
