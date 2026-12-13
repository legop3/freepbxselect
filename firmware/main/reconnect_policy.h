#pragma once
#include <stdbool.h>

// Start immediately on boot or established-link loss. Failed attempts
// always wait the same short interval, regardless of failure count.
#define RECONNECT_RETRY_MS 500u
static inline unsigned reconnect_delay(bool failed_attempt) {
    return failed_attempt ? RECONNECT_RETRY_MS : 0u;
}
