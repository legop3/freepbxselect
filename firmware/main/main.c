// Classic Bluetooth HID gamepad for the original ESP32.
// HID setup follows Espressif's public-domain bt_hid_mouse_device example (ESP-IDF v5.4.2).
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
#include "driver/gpio.h"
#include "esp_bt.h"
#include "esp_bt_main.h"
#include "esp_gap_bt_api.h"
#include "esp_hidd_api.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_task_wdt.h"
#include "esp_timer.h"
#include "nvs_flash.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "reconnect_policy.h"
#include "status_led.h"
#include "sdkconfig.h"

#if !defined(CONFIG_BT_CLASSIC_MAX_RECONNECT_ON_COLLISION) || CONFIG_BT_CLASSIC_MAX_RECONNECT_ON_COLLISION < 10
#error "Classic Bluetooth collision retry support is required (ESP-IDF v5.4.5 or newer)"
#endif
#ifdef SELECT_KEEPALIVE
#include "keepalive.h"
#endif

#ifdef SELECT_KEYBOARD
#define DEVICE_NAME "FreePBX Select Keyboard"
#define REPORT_SIZE 8
#define HID_SUBCLASS ESP_HID_CLASS_KBD
#define HID_MINOR ESP_BT_COD_MINOR_PERIPHERAL_KEYBOARD
#else
#define DEVICE_NAME "FreePBX Select Gamepad"
#define REPORT_SIZE 4
#define HID_SUBCLASS ESP_HID_CLASS_GPD
#define HID_MINOR ESP_BT_COD_MINOR_PERIPHERAL_GAMEPAD
#endif
#define STATUS_LED_GPIO GPIO_NUM_23
#define CONNECT_TIMEOUT_MS 10000
#define STARTUP_TIMEOUT_MS 60000
#define DEBOUNCE_MS 30
#define MIN_PRESS_MS 150
#define MIN_NEUTRAL_MS 100
static const char *TAG = "selector";
static const gpio_num_t pins[] = {GPIO_NUM_25, GPIO_NUM_26, GPIO_NUM_27};

#ifdef SELECT_KEYBOARD
// Standard eight-byte keyboard input report, without a report ID.
// Modifier byte, reserved byte, six keyboard usages; one-byte LED output.
static uint8_t descriptor[] = {
    0x05,0x01, 0x09,0x06, 0xa1,0x01,
    0x05,0x07, 0x19,0xe0, 0x29,0xe7, 0x15,0x00, 0x25,0x01,
    0x75,0x01, 0x95,0x08, 0x81,0x02,
    0x75,0x08, 0x95,0x01, 0x81,0x03,
    0x05,0x08, 0x19,0x01, 0x29,0x05, 0x75,0x01, 0x95,0x05, 0x91,0x02,
    0x75,0x03, 0x95,0x01, 0x91,0x03,
    0x05,0x07, 0x19,0x00, 0x29,0x65, 0x15,0x00, 0x25,0x65,
    0x75,0x08, 0x95,0x06, 0x81,0x00,
    0xc0
};
#else
// Three physical buttons, plus an actual HID hat switch and neutral X/Y axes.
// Generic browser mappings use the three button bits; standard mappings use the hat.
static uint8_t descriptor[] = {
    0x05,0x01, 0x09,0x05, 0xa1,0x01, // Generic Desktop / Game Pad
    0x05,0x09, 0x19,0x01, 0x29,0x03, 0x15,0x00, 0x25,0x01,
    0x75,0x01, 0x95,0x03, 0x81,0x02,
    0x75,0x05, 0x95,0x01, 0x81,0x03,
    0x05,0x01, 0x09,0x39, 0x15,0x00, 0x25,0x07,
    0x35,0x00, 0x46,0x3b,0x01, 0x65,0x14,
    0x75,0x04, 0x95,0x01, 0x81,0x42, // hat, null state = 8
    0x65,0x00, 0x35,0x00, 0x45,0x00,
    0x75,0x04, 0x95,0x01, 0x81,0x03,
    0x09,0x30, 0x09,0x31, 0x15,0x81, 0x25,0x7f,
    0x75,0x08, 0x95,0x02, 0x81,0x02,
    0xc0
};
#endif
static esp_hidd_app_param_t app = {
    .name = DEVICE_NAME, .description = "Three-button contact selector",
    .provider = "FreePBX Select", .subclass = HID_SUBCLASS,
    .desc_list = descriptor, .desc_list_len = sizeof(descriptor)
};
static esp_hidd_qos_param_t qos;
typedef enum {STARTING, WAITING, CONNECTING, CONNECTED} link_state_t;
static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;
static link_state_t state = STARTING;
static bool have_host;
static esp_bd_addr_t host;
static int64_t changed_at;
static unsigned retry_delay_ms;
static unsigned generation;
static uint8_t reported;
static int64_t now_ms(void) { return esp_timer_get_time()/1000; }

// Called with lock held; duplicate callbacks must not postpone the next retry.
static void set_state_locked(link_state_t next) {
    if(state==next) return;
    if(next==WAITING) {
        retry_delay_ms = reconnect_delay(state==CONNECTING);
    } else if(next==CONNECTED) {
        retry_delay_ms=0;
    }
    state = next;
    changed_at = now_ms();
    generation++;
    reported = 0;
}
static void set_state(link_state_t next) {
    portENTER_CRITICAL(&lock);
    set_state_locked(next);
    portEXIT_CRITICAL(&lock);
}
static void remember_host(const uint8_t *address) {
    portENTER_CRITICAL(&lock);
    memcpy(host,address,sizeof(host));
    have_host = true;
    portEXIT_CRITICAL(&lock);
}
static void scan_waiting(void) {
    portENTER_CRITICAL(&lock);
    bool paired = have_host;
    bool waiting = state==WAITING;
    portEXIT_CRITICAL(&lock);
    if(!waiting) return;
    // Do not advertise for new pairings when a saved computer is known.
    esp_bt_gap_set_scan_mode(ESP_BT_CONNECTABLE,
        paired ? ESP_BT_NON_DISCOVERABLE : ESP_BT_GENERAL_DISCOVERABLE);
}
static void disconnected(void) {
    set_state(WAITING);
    scan_waiting();
}
// A rejected API call must not undo an asynchronous connection that has
// already completed, or count the same failure twice.
static void connect_request_failed(unsigned attempt_generation) {
    portENTER_CRITICAL(&lock);
    bool current=state==CONNECTING && generation==attempt_generation;
    if(current) set_state_locked(WAITING);
    portEXIT_CRITICAL(&lock);
    if(current) scan_waiting();
}
static void make_report(uint8_t mask, uint8_t out[REPORT_SIZE]) {
#ifdef SELECT_KEYBOARD
    memset(out,0,REPORT_SIZE);
    // A/B/C (USB HID usages 0x04/05/06), usable as accessibility switches.
    out[2] = mask==1 ? 0x04 : mask==2 ? 0x05 : mask==4 ? 0x06 : 0;
#else
    out[0] = mask;
    out[1] = mask==1 ? 6 : mask==2 ? 0 : mask==4 ? 2 : 8;
    out[2] = out[3] = 0;
#endif
}
static void gap_cb(esp_bt_gap_cb_event_t event, esp_bt_gap_cb_param_t *p) {
    switch(event) {
    case ESP_BT_GAP_CFM_REQ_EVT:
        esp_bt_gap_ssp_confirm_reply(p->cfm_req.bda,true);
        break;
    case ESP_BT_GAP_PIN_REQ_EVT: {
        esp_bt_pin_code_t pin = {'1','2','3','4'};
        esp_bt_gap_pin_reply(p->pin_req.bda,!p->pin_req.min_16_digit,4,pin);
        break;
    }
    case ESP_BT_GAP_AUTH_CMPL_EVT:
        ESP_LOGI(TAG,"Authentication status: %d",p->auth_cmpl.stat);
        break;
    default: break;
    }
}
static void hid_cb(esp_hidd_cb_event_t event, esp_hidd_cb_param_t *p) {
    switch(event) {
    case ESP_HIDD_INIT_EVT:
        if(p->init.status != ESP_HIDD_SUCCESS) esp_restart();
        ESP_ERROR_CHECK(esp_bt_hid_device_register_app(&app,&qos,&qos));
        break;
    case ESP_HIDD_REGISTER_APP_EVT: {
        if(p->register_app.status != ESP_HIDD_SUCCESS) esp_restart();
        if(p->register_app.in_use) remember_host(p->register_app.bd_addr);
        else if(esp_bt_gap_get_bond_device_num()==1) {
            // The stack stores link keys and virtual cable information in NVS.
            esp_bd_addr_t saved[1]; int count=1;
            if(esp_bt_gap_get_bond_device_list(&count,saved)==ESP_OK && count==1)
                remember_host(saved[0]);
        }
        disconnected();
        ESP_LOGI(TAG,"HID ready");
        break;
    }
    case ESP_HIDD_OPEN_EVT:
        if(p->open.status != ESP_HIDD_SUCCESS) {
            ESP_LOGW(TAG,"HID open failed: status=%d conn_status=%d",p->open.status,p->open.conn_status);
            disconnected(); break;
        }
        if(p->open.conn_status == ESP_HIDD_CONN_STATE_CONNECTED) {
            remember_host(p->open.bd_addr);
            set_state(CONNECTED);
            esp_bt_gap_set_scan_mode(ESP_BT_NON_CONNECTABLE,ESP_BT_NON_DISCOVERABLE);
            ESP_LOGI(TAG,"Connected");
        } else if(p->open.conn_status == ESP_HIDD_CONN_STATE_CONNECTING) {
            set_state(CONNECTING);
        } else if(p->open.conn_status == ESP_HIDD_CONN_STATE_DISCONNECTED) {
            disconnected();
        }
        break;
    case ESP_HIDD_CLOSE_EVT:
        if(p->close.conn_status == ESP_HIDD_CONN_STATE_DISCONNECTED ||
           p->close.status != ESP_HIDD_SUCCESS) {
            ESP_LOGI(TAG,"Disconnected; retry enabled");
            disconnected();
        }
        break;
    case ESP_HIDD_VC_UNPLUG_EVT:
        if(p->vc_unplug.status == ESP_HIDD_SUCCESS) {
            portENTER_CRITICAL(&lock);
            have_host=false;
            memset(host,0,sizeof(host));
            portEXIT_CRITICAL(&lock);
            disconnected();
        }
        break;
    case ESP_HIDD_GET_REPORT_EVT: {
#ifdef SELECT_KEYBOARD
        if(p->get_report.report_type==ESP_HIDD_REPORT_TYPE_OUTPUT && p->get_report.report_id==0) {
            uint8_t leds=0;
            esp_bt_hid_device_send_report(ESP_HIDD_REPORT_TYPE_OUTPUT,0,1,&leds);
            break;
        }
#endif
        if(p->get_report.report_type != ESP_HIDD_REPORT_TYPE_INPUT ||
           p->get_report.report_id != 0) {
            esp_bt_hid_device_report_error(ESP_HID_PAR_HANDSHAKE_RSP_ERR_INVALID_REP_ID);
            break;
        }
        uint8_t value, data[REPORT_SIZE];
        portENTER_CRITICAL(&lock);
        value=reported;
        portEXIT_CRITICAL(&lock);
        make_report(value,data);
        esp_bt_hid_device_send_report(ESP_HIDD_REPORT_TYPE_INPUT,0,sizeof(data),data);
        break;
    }
    #ifdef SELECT_KEYBOARD
    case ESP_HIDD_SET_REPORT_EVT:
        // No physical LEDs; acknowledge the host keyboard LED report.
        esp_bt_hid_device_report_error(p->set_report.report_type==ESP_HIDD_REPORT_TYPE_OUTPUT &&
            p->set_report.report_id==0 && p->set_report.len==1 ?
            ESP_HID_PAR_HANDSHAKE_RSP_SUCCESS : ESP_HID_PAR_HANDSHAKE_RSP_ERR_INVALID_PARAM);
        break;
#endif
    case ESP_HIDD_SEND_REPORT_EVT:
        // Retry the current state if the Bluetooth stack could not send it.
        if(p->send_report.status != ESP_HIDD_SUCCESS) {
            portENTER_CRITICAL(&lock);
            generation++;
            portEXIT_CRITICAL(&lock);
        }
        break;
    default: break;
    }
}
static uint8_t read_buttons(void) {
    uint8_t result=0;
    for(unsigned i=0;i<3;i++) if(!gpio_get_level(pins[i])) result|=1u<<i;
    return result;
}
static void controller_task(void *arg) {
    ESP_ERROR_CHECK(esp_task_wdt_add(NULL));
    uint8_t candidate=0, stable=0, sent=0xff;
    int64_t candidate_at=now_ms(), sent_at=0;
    unsigned seen_generation=0;
    bool armed=false;
    link_state_t previous=STARTING;
    for(;;) {
        ESP_ERROR_CHECK(esp_task_wdt_reset());
        int64_t now=now_ms();
        uint8_t raw=read_buttons();
        if(raw!=candidate) { candidate=raw; candidate_at=now; }
        if(now-candidate_at>=DEBOUNCE_MS) stable=candidate;

        link_state_t link;
        unsigned gen;
        int64_t since;
        bool attempt=false;
        unsigned attempt_generation=0;
        unsigned attempt_delay_ms=0;
        esp_bd_addr_t target;
        portENTER_CRITICAL(&lock);
        link=state; since=now-changed_at; gen=generation;
        if(link==WAITING && have_host && since>=retry_delay_ms) {
            memcpy(target,host,sizeof(target));
            attempt_delay_ms=retry_delay_ms;
            set_state_locked(CONNECTING);
            attempt_generation=generation;
            attempt=true;
        }
        portEXIT_CRITICAL(&lock);

        // Reflect HID readiness, not pairing or the CPU keep-alive activity.
        gpio_set_level(STATUS_LED_GPIO,status_led_level(link==CONNECTED,now));

        if(attempt) {
            ESP_LOGI(TAG,"Reconnecting to saved host (retry delay %u ms)",attempt_delay_ms);
            if(esp_bt_hid_device_connect(target)!=ESP_OK)
                connect_request_failed(attempt_generation);
        } else if((link==CONNECTING && since>CONNECT_TIMEOUT_MS) ||
                  (link==STARTING && since>STARTUP_TIMEOUT_MS)) {
            ESP_LOGW(TAG,"Bluetooth %s timed out after %lld ms; restarting",
                     link==CONNECTING?"connection":"startup",(long long)since);
            esp_restart();
        }

        if(link!=CONNECTED) {
            armed=false; sent=0xff;
        } else {
            if(previous!=CONNECTED) { armed=false; sent=0xff; }
            if(gen!=seen_generation) sent=0xff;
            // Do not place a call from a button held through reconnection.
            if(!stable && !raw) armed=true;
            uint8_t desired=armed && (stable==1 || stable==2 || stable==4) ? stable : 0;
            if(sent!=0xff && desired!=sent) {
                // A neutral report between directions; give browser polling time.
                if(sent && now-sent_at<MIN_PRESS_MS) desired=sent;
                else if(sent && desired) desired=0;
                else if(!sent && now-sent_at<MIN_NEUTRAL_MS) desired=0;
            }
            if(sent==0xff || desired!=sent) {
                uint8_t data[REPORT_SIZE]; make_report(desired,data);
                if(esp_bt_hid_device_send_report(ESP_HIDD_REPORT_TYPE_INTRDATA,0,sizeof(data),data)==ESP_OK) {
                    sent=desired; sent_at=now;
#ifdef SELECT_KEYBOARD
                    // One key pulse per physical press, even if held indefinitely.
                    if(desired) armed=false;
#endif
                    portENTER_CRITICAL(&lock);
                    if(state==CONNECTED) reported=desired;
                    portEXIT_CRITICAL(&lock);
                }
            }
        }
        previous=link; seen_generation=gen;
        vTaskDelay(pdMS_TO_TICKS(10));
    }
}
void app_main(void) {
    esp_err_t err=nvs_flash_init();
    // Do not silently erase pairing information on NVS errors.
    ESP_ERROR_CHECK(err);
    gpio_config_t io={.pin_bit_mask=(1ULL<<25)|(1ULL<<26)|(1ULL<<27),
        .mode=GPIO_MODE_INPUT,.pull_up_en=GPIO_PULLUP_ENABLE,
        .pull_down_en=GPIO_PULLDOWN_DISABLE,.intr_type=GPIO_INTR_DISABLE};
    ESP_ERROR_CHECK(gpio_config(&io));
    gpio_config_t led={.pin_bit_mask=(1ULL<<STATUS_LED_GPIO),
        .mode=GPIO_MODE_OUTPUT,.pull_up_en=GPIO_PULLUP_DISABLE,
        .pull_down_en=GPIO_PULLDOWN_DISABLE,.intr_type=GPIO_INTR_DISABLE};
    ESP_ERROR_CHECK(gpio_config(&led));
    ESP_ERROR_CHECK(gpio_set_level(STATUS_LED_GPIO,1));
    ESP_ERROR_CHECK(esp_bt_controller_mem_release(ESP_BT_MODE_BLE));
    esp_bt_controller_config_t cfg=BT_CONTROLLER_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_bt_controller_init(&cfg));
    ESP_ERROR_CHECK(esp_bt_controller_enable(ESP_BT_MODE_CLASSIC_BT));
    esp_bluedroid_config_t blue=BT_BLUEDROID_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_bluedroid_init_with_cfg(&blue));
    ESP_ERROR_CHECK(esp_bluedroid_enable());
    ESP_ERROR_CHECK(esp_bt_gap_register_callback(gap_cb));
    ESP_ERROR_CHECK(esp_bt_gap_set_device_name(DEVICE_NAME));
    esp_bt_cod_t cod={0};
    cod.major=ESP_BT_COD_MAJOR_DEV_PERIPHERAL;
    cod.minor=HID_MINOR;
    ESP_ERROR_CHECK(esp_bt_gap_set_cod(cod,ESP_BT_SET_COD_MAJOR_MINOR));
    esp_bt_io_cap_t cap=ESP_BT_IO_CAP_NONE;
    ESP_ERROR_CHECK(esp_bt_gap_set_security_param(ESP_BT_SP_IOCAP_MODE,&cap,sizeof(cap)));
    esp_bt_pin_code_t pin={0};
    ESP_ERROR_CHECK(esp_bt_gap_set_pin(ESP_BT_PIN_TYPE_VARIABLE,0,pin));
    ESP_ERROR_CHECK(esp_bt_hid_device_register_callback(hid_cb));
    changed_at=now_ms();
    ESP_ERROR_CHECK(esp_bt_hid_device_init());
    if(xTaskCreate(controller_task,"controller",4096,NULL,5,NULL)!=pdPASS) esp_restart();
#ifdef SELECT_KEEPALIVE
    keepalive_start();
#endif
}
