#include <assert.h>
#include "../firmware/main/reconnect_policy.h"

int main(void) {
    assert(reconnect_delay(false)==0);
    for(unsigned attempt=0;attempt<100000;attempt++) {
        assert(reconnect_delay(true)==500);
    }
    assert(reconnect_delay(false)==0);
    assert(reconnect_delay(true)==500);
    return 0;
}
