#include <assert.h>
#include "../firmware/main/status_led.h"

int main(void) {
    for(int64_t t=0;t<2000;t++) {
        assert(status_led_level(true,t));
        assert(status_led_level(false,t)==((t%500)<250));
    }
    return 0;
}
