#pragma once
#include "base.h"

int cli_main(int argc, char **argv);
int setup_menu(const char *mode);
bool host_autostart_on(void);
bool host_set_autostart(bool on);
bool host_request_start(void);
int gateway_main(void);
int supervise_gateway(void);
