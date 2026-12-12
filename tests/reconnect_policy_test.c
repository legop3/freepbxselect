#include <assert.h>
#include "../firmware/main/reconnect_policy.h"

int main(void) {
    unsigned delay=0;
    const unsigned expected[]={500,1000,2000,4000,5000,5000};
    for(unsigned i=0;i<sizeof(expected)/sizeof(expected[0]);i++) {
        delay=reconnect_delay_after_failure(delay);
        assert(delay==expected[i]);
    }
    // After a successful connection a new failure series starts at zero.
    assert(reconnect_delay_after_failure(0)==500);
    assert(reconnect_delay_after_failure(5000)==5000);
    return 0;
}
