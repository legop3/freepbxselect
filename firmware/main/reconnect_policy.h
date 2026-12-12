#pragma once

#define RECONNECT_FIRST_RETRY_MS 500u
#define RECONNECT_MAX_RETRY_MS 5000u

// A fresh boot or successful link starts with delay zero. Each failed
// connection advances the backoff, capped at five seconds.
static inline unsigned reconnect_delay_after_failure(unsigned previous_ms) {
    if(previous_ms==0) return RECONNECT_FIRST_RETRY_MS;
    if(previous_ms>=RECONNECT_MAX_RETRY_MS/2) return RECONNECT_MAX_RETRY_MS;
    return previous_ms*2;
}
