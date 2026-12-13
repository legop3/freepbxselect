#pragma once
#include <stdbool.h>
#include <stdint.h>

// Active high, two complete flashes per second while HID is disconnected.
static inline bool status_led_level(bool connected, int64_t elapsed_ms) {
    return connected || ((elapsed_ms / 250) % 2 == 0);
}
