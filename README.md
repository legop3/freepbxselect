# FreePBX Select

A Docker-hosted three-button contact selector for FreePBX/Asterisk. The single shared menu can be controlled through its minimal web interface or by HTTP requests from a microcontroller. The selected contact's **name** is the only main-screen content. Button 1 = previous, button 2 = start/select/cancel/hang up, button 3 = next. While connected, all three buttons hang up. The server supplies button labels in `/api/state` as `buttons`.

## Setup

1. In FreePBX, enable the Asterisk HTTP server and REST Interface (ARI), and create an ARI user with write access. Restrict Asterisk's HTTP port to the trusted LAN.
2. Edit **compose.yml directly**: set `ARI_URL`, `ARI_USER`, `ARI_PASSWORD`, `RTP_HOST` (the Docker host IP reachable from FreePBX), `INTERCOM_ENDPOINT`, and `CONTACTS_JSON`.
3. Start with `docker compose up -d`. Open `http://DOCKER-HOST:3000` (change PORT if needed).
4. Allow RTP from Asterisk to the Docker host UDP port 40000. Compose uses Linux host networking.

## TTS

The image includes **Piper TTS** and the `en_US-lessac-medium` neural voice. Piper generates raw 22050 Hz 16-bit mono PCM and FFmpeg converts it to 8 kHz G.711 mu-law for RTP. The voice can be overridden using `PIPER_MODEL` (path inside the container) and `PIPER_SAMPLE_RATE` (match the voice's sample rate). There is no external TTS service.

## Intercom auto-answer

When originating the intercom call, the app requests these SIP headers through ARI:

- `Call-Info: <sip:freepbxselect@localhost>;answer-after=0`
- `Alert-Info: <http://www.notused.com>;info=alert-autoanswer`

Whether auto-answer works depends on the SIP phone model, firmware, and its provisioning. **The headers request auto-answer but cannot override phone firmware restrictions.** Other models may require a different Alert-Info value; no phone settings are automatically changed.

## HTTP API (no authentication)

```sh
curl -X POST http://DOCKER-HOST:3000/api/1
curl -X POST http://DOCKER-HOST:3000/api/3
curl -X POST http://DOCKER-HOST:3000/api/2
curl http://DOCKER-HOST:3000/api/state
```

`GET /api/events` supplies state updates through Server-Sent Events. All clients share the same live menu. Keep the HTTP port private to a trusted network: any machine that can reach these endpoints can control and initiate phone calls.


## Persistent menu and incoming calls to extension 777

The Docker app now automatically calls the intercom whenever ARI connects, and reconnects if the menu phone is hung up. When a caller dials **777**, Asterisk can pass that caller to the same existing ARI bridge. The caller and the intercom speak without the intercom receiving a second call. On caller hangup, the menu resumes.

**This requires one manual FreePBX dialplan configuration** (the GitHub repository cannot install configuration on your PBX):

1. Back up `/etc/asterisk/extensions_override_freepbx.conf` on the FreePBX host.
2. Review [freepbx/extensions_override_freepbx.conf](freepbx/extensions_override_freepbx.conf). Merge its `[ext-local]` extension-777 override and `[freepbxselect-fallback]` context into the existing file. Do not duplicate an existing context heading. If you already have an override for 777, reconcile it instead of replacing it.
3. Run `fwconsole reload`, then `asterisk -rx 'dialplan show 777@ext-local'` to verify the effective dialplan goes through `Stasis(freepbxselect,incoming)`.
4. Test by calling **777** from a different extension. The existing intercom menu call should transition into the incoming call and return to the menu afterward.
5. Stop the Docker app and call 777 again: the fallback should dial the PJSIP phone normally. This fallback uses a direct `Dial(PJSIP/777,30)`, so it does not reproduce every FreePBX feature such as Follow Me or voicemail.

**Caution:** `extensions_override_freepbx.conf` overrides FreePBX's generated dialplan. Only extension 777 should be overridden. Review the effective dialplan before putting the change into service, especially if 777 already has custom dialplan behavior. If the PJSIP device ID differs from 777, adjust the fallback.

When an incoming call arrives during an outbound call, the app transfers it to the fallback instead of taking over the active conversation. Incoming calls are handled deterministically by the Stasis dialplan entry rather than an event-monitoring race.

## Build

Pushes to `main` trigger GitHub Actions, which tests the project and restores the cached ESP32 binaries (compiling all firmware variants only on a firmware-source cache miss). Native AMD64 and ARM64 runners then build and push their container images in parallel, using independent Docker layer caches. The final job combines both image digests into `ghcr.io/legop3/freepbxselect:latest` only after both builds succeed and the platform manifest has been checked. No emulation or changes to the Compose deployment are required.

The Asterisk/Piper functionality must be tested with your actual FreePBX and SIP phone. Watch the Docker logs for speech synthesis errors and ARI failures.

## ESP32 three-button Bluetooth controller

Use an **original ESP32** (WROOM-32 / WROVER), not S3, C3 or C6. No additional software or reconnect service is required on Fedora.

- Open `http://DOCKER-HOST:3000/firmware/` on your running FreePBX Select server. The installer and all firmware binaries are bundled into the Docker image; no GitHub Pages or separate deployment. The page includes a locally bundled ESP Web Tools flasher (no CDN needed at runtime). Chrome/Chromium requires HTTPS or localhost for USB serial. A firmware-only HTTPS listener starts automatically on port 3443 (configurable via `FIRMWARE_HTTPS_PORT`, set `0` to disable); the HTTP page links to it. The default certificate is self-signed and changes on restart; for trusted HTTPS use your existing reverse proxy or set `FIRMWARE_TLS_CERT` and `FIRMWARE_TLS_KEY` to mounted PEM files. If Chrome still blocks local HTTPS, the page gives instructions for allowing only the exact trusted HTTP origin. The binary download works over ordinary LAN HTTP.
- Download the merged firmware directly from `http://DOCKER-HOST:3000/firmware/freepbxselect-gamepad.bin`. For a fresh installation, flash at address `0x0` using esptool or an ESP32 flashing tool. The merged image overwrites NVS (including pairing); use the browser installer without erase for subsequent updates. For example: `esptool.py --chip esp32 --port /dev/ttyUSB0 write_flash 0x0 freepbxselect-gamepad.bin`.
- Firmware source and build: `firmware/`, ESP-IDF v5.4.5, `idf.py set-target esp32 && idf.py build`.

| Switch (normally open, other terminal to GND) | GPIO | Action |
| --- | --- | --- |
| Left | 25 | Button 1 |
| Up | 26 | Button 2 |
| Right | 27 | Button 3 |

All three firmware variants support an optional active-high connection status LED on GPIO 23. Wire GPIO 23 through a 330–470 ohm resistor to the LED anode (long leg), and the cathode to GND. The LED flashes twice per second while Bluetooth HID is not connected, and stays solid when connected. No LED is required for normal controller operation.

### Optional Bluetooth keyboard firmware

The same installer also offers **Bluetooth keyboard**. No wiring changes are needed. Select it before flashing or download `/firmware/freepbxselect-keyboard.bin` for a fresh install at offset 0x0. Forget the previous Bluetooth device and erase flash when switching between HID types (hosts cache the descriptor and pairing data). Pair **FreePBX Select Keyboard** instead. GPIO 25 sends A (previous), GPIO 26 sends B (call/cancel/end), GPIO 27 sends C (next). Each physical press generates one key pulse, even if held; the web app ignores key repeats. The FreePBX Select browser page must have keyboard focus; use the original gamepad firmware for background gamepad polling. For accessibility switches on iOS, try adding each key as an external switch in Settings > Accessibility > Switch Control. Actual iPhone pairing, Switch Control recognition and Guided Access compatibility require device testing.

To build the alternate firmware locally after configuring the ESP32 target, run `idf.py -B build-keyboard -DSELECT_KEYBOARD=ON build` and `idf.py -B build-keyboard -DSELECT_KEYBOARD=ON merge-bin -o freepbxselect-keyboard.bin`.

### Optional power-bank keep-alive keyboard

Choose **Bluetooth keyboard — Power Bank Keep-Alive** in the same installer. The HID name, descriptor, button mappings and reconnect logic are identical to the normal keyboard; switch between these keyboard builds without erasing flash to preserve bonding. This experimental build runs both CPU cores at 240 MHz, with two seconds of CPU load every five seconds. The load tasks run at lower priority than button handling and Bluetooth and block regularly to let the idle tasks run. Wi-Fi remains disabled to avoid shared-radio interference. No additional wiring or network connection is required.

Actual additional current and power-bank shutdown thresholds vary. Test with the phone fully charged and screen asleep, verify button latency and reconnection during bursts, and monitor temperature. This build deliberately consumes additional battery power; it cannot prevent power interruption when a dock changes the power bank's charging mode. Switch back to the normal keyboard if it doesn't help or affects responsiveness. No claim of hardware-tested keep-alive behavior is made.

The merged download is `/firmware/freepbxselect-keyboard-keepalive.bin` for fresh installs; use the web installer without erase to update an existing keyboard. To build locally in a separate configuration from the firmware directory: `idf.py -B build-keepalive -DSDKCONFIG=sdkconfig.keepalive -DSDKCONFIG_DEFAULTS='sdkconfig.defaults;sdkconfig.keepalive.defaults' -DSELECT_KEYBOARD=ON -DSELECT_KEEPALIVE=ON build`.

### Gamepad pairing

Pair **FreePBX Select Gamepad** once in Plasma Bluetooth settings; keep Bluetooth enabled and trust the device. Open FreePBX Select in a browser and press a button with the page visible once to expose the gamepad to the site. The web page must be served from a secure context (HTTPS or localhost) if required by the browser. A visible but unfocused window may continue polling; browsers can throttle or suspend hidden tabs.

Classic Bluetooth HID uses the stack's persistent bonding/virtual cable. The controller attempts to reconnect to its saved host immediately after HID initialization or an established connection disconnects. Failed attempts retry after a fixed 500 ms delay indefinitely, without backoff or a retry limit; the ESP-IDF stack retries HCI error 0x0B (Connection Already Exists) at a fixed one-second interval, with a configured ceiling of ten collision retries per attempt. A connection operation still stuck after 10 seconds triggers a restart (which can preempt remaining stack retries); startup initialization retains its 60-second timeout. Bonding is preserved. It does not enter application sleep. A held button across reconnection is ignored until released. If switching computers or repairing stale pairing, forget the old pairing and erase/reflash the ESP32. The Docker build bundles firmware automatically. GitHub Actions caches the compiled binary files keyed by the ESP32 firmware source; ordinary app changes do not download ESP-IDF. Local Docker builds compile using a native-architecture builder stage by default.

Hardware validation: pair, verify all three buttons, unplug/replug ESP32, reboot computer, disable/re-enable Bluetooth, move out of range, and repeat with the browser unfocused. No guarantee of 100% reconnection or background browser input until tested on the actual system.
