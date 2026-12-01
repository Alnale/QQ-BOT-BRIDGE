#pragma once
#include "jv.h"

void update_boot(void);
int update_request(const Jv *args, Jv **out);
void update_prepare_exit(void);
int update_apply(const char *parentHandle);

const char *update_select(const Jv *release, Jv **manifest); // shared by the checker and dev tests
