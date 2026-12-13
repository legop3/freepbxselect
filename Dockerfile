# syntax=docker/dockerfile:1
ARG FIRMWARE_SOURCE=firmware-export
# Compile only when firmware changes (CI caches just the exported binaries).
FROM --platform=$BUILDPLATFORM espressif/idf:v5.4.5 AS firmware
WORKDIR /controller
COPY firmware/CMakeLists.txt firmware/sdkconfig.defaults firmware/sdkconfig.keepalive.defaults ./
COPY firmware/main ./main
RUN bash -c 'source /opt/esp/idf/export.sh && idf.py set-target esp32 && idf.py build && idf.py merge-bin -o freepbxselect-gamepad.bin'
RUN mkdir -p /firmware-dist && cp build/freepbxselect-gamepad.bin build/bootloader/bootloader.bin build/partition_table/partition-table.bin build/freepbxselect_gamepad.bin /firmware-dist/

# Same hardware/config, separate build directory and HID identity.
RUN bash -c 'source /opt/esp/idf/export.sh && idf.py -B build-keyboard -DSELECT_KEYBOARD=ON build && idf.py -B build-keyboard -DSELECT_KEYBOARD=ON merge-bin -o freepbxselect-keyboard.bin'
RUN cp build-keyboard/freepbxselect-keyboard.bin build-keyboard/freepbxselect_keyboard.bin /firmware-dist/ && \
    cp build-keyboard/bootloader/bootloader.bin /firmware-dist/keyboard-bootloader.bin && \
    cp build-keyboard/partition_table/partition-table.bin /firmware-dist/keyboard-partition-table.bin

# Isolated configuration: do not change CPU frequency or tasks in normal builds.
RUN bash -c 'source /opt/esp/idf/export.sh && idf.py -B build-keepalive -DSDKCONFIG=/controller/sdkconfig.keepalive -DSDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.keepalive.defaults" -DSELECT_KEYBOARD=ON -DSELECT_KEEPALIVE=ON build && idf.py -B build-keepalive -DSDKCONFIG=/controller/sdkconfig.keepalive -DSDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.keepalive.defaults" -DSELECT_KEYBOARD=ON -DSELECT_KEEPALIVE=ON merge-bin -o freepbxselect-keyboard-keepalive.bin'
RUN cp build-keepalive/freepbxselect-keyboard-keepalive.bin build-keepalive/freepbxselect_keyboard_keepalive.bin /firmware-dist/ && \
    cp build-keepalive/bootloader/bootloader.bin /firmware-dist/keepalive-bootloader.bin && \
    cp build-keepalive/partition_table/partition-table.bin /firmware-dist/keepalive-partition-table.bin

FROM scratch AS firmware-export
COPY --from=firmware /firmware-dist/ /

FROM scratch AS firmware-cached
COPY .build/firmware/ /

FROM ${FIRMWARE_SOURCE} AS firmware-selected

# Use the official precompiled browser distribution, including lazy-loaded chunks.
# npm pack fetches the single published package without installing its dependencies.
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS flasher
WORKDIR /bundle
RUN npm pack --ignore-scripts esp-web-tools@10.4.0 && \
    tar -xzf esp-web-tools-10.4.0.tgz && \
    test -s package/dist/web/install-button.js && \
    test -n "$(find package/dist/web -name 'install-dialog-*.js' -print -quit)" && \
    mkdir /flasher-dist && cp package/dist/web/*.js /flasher-dist/

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg espeak-ng python3 python3-venv ca-certificates curl openssl && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/piper && /opt/piper/bin/pip install --no-cache-dir piper-tts
RUN mkdir -p /opt/voices && \
    curl -fsSL https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/amy/medium/en_US-amy-medium.onnx -o /opt/voices/en_US-amy-medium.onnx && \
    curl -fsSL https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/amy/medium/en_US-amy-medium.onnx.json -o /opt/voices/en_US-amy-medium.onnx.json
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
COPY --from=firmware-selected / ./src/public/firmware/
COPY firmware/web/ ./src/public/firmware/
COPY --from=flasher /flasher-dist/ ./src/public/firmware/vendor/
USER node
EXPOSE 3000 3443 40000/udp
CMD ["node","src/server.js"]
