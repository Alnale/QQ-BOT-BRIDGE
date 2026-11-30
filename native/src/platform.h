#pragma once
#include "core.h"

// Named, non-channel QQ OpenAPI operations. IDs, query parameters and JSON bodies
// stay separate; callers cannot select a host or construct a path.
Jv *platform_call(const char *operation, const Jv *args, bool local, QErr *err);
int platform_cli(int argc, char **argv);
