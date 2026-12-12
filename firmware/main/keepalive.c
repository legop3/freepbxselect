// Optional, deliberately wasteful CPU load for low-current power banks.
// Never use Wi-Fi: the Classic Bluetooth keyboard shares its radio.
#include <stdint.h>
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"
#include "keepalive.h"

#if CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ != 240
#error "Keep-alive firmware must be built at 240 MHz"
#endif
#if CONFIG_FREERTOS_UNICORE
#error "Keep-alive firmware requires both cores"
#endif

#define BURST_US 2000000LL
#define PERIOD_US 5000000LL
#define WORK_SLICE_US 30000LL
static const char *TAG="keepalive";
static int64_t epoch_us;
static volatile uint32_t result[2];

static void load_worker(void *arg) {
    const unsigned core=(unsigned)(uintptr_t)arg;
    uint32_t a=0x12345678u+core, b=0xabcdef01u;
    for(;;) {
        int64_t now=esp_timer_get_time();
        int64_t phase=(now-epoch_us)%PERIOD_US;
        if(phase>=BURST_US) {
            // Sleep through the quiet part; both workers share a common epoch.
            TickType_t delay=pdMS_TO_TICKS((PERIOD_US-phase)/1000);
            vTaskDelay(delay>0?delay:1);
            continue;
        }
        int64_t budget=BURST_US-phase;
        if(budget>WORK_SLICE_US) budget=WORK_SLICE_US;
        const int64_t until=now+budget;
        do {
            // Unsigned arithmetic is defined on overflow. Independent
            // multiply/shift chains keep the CPU busy, with a volatile sink
            // so the compiler cannot remove the workload.
            for(unsigned i=0;i<512;i++) {
                a=(a^(a<<13))*1664525u+1013904223u;
                b=(b^(b>>11))*22695477u+a;
            }
            result[core]=a^b;
        } while(esp_timer_get_time()<until);
        // Block for a tick, not merely taskYIELD(): idle tasks must be able
        // to run on both cores and feed the existing task watchdog.
        vTaskDelay(1);
    }
}

void keepalive_start(void) {
    TaskHandle_t first=NULL;
    epoch_us=esp_timer_get_time();
    // Priority 1 is below the existing button controller (5) and Bluetooth.
    if(xTaskCreatePinnedToCore(load_worker,"bank_load0",2048,(void *)(uintptr_t)0,
                              1,&first,0)!=pdPASS) {
        ESP_LOGW(TAG,"Could not start power-bank load; keyboard remains available");
        return;
    }
    if(xTaskCreatePinnedToCore(load_worker,"bank_load1",2048,(void *)(uintptr_t)1,
                              1,NULL,1)!=pdPASS) {
        vTaskDelete(first);
        ESP_LOGW(TAG,"Could not start second load task; keyboard remains available");
        return;
    }
    ESP_LOGI(TAG,"CPU-only keep-alive: 2 s load every 5 s, both cores at 240 MHz");
}
