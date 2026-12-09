# Build the ESP32 binary on the builder's native architecture, not under ARM emulation.
FROM --platform=$BUILDPLATFORM espressif/idf:v5.4.2 AS firmware
WORKDIR /controller
COPY firmware/CMakeLists.txt firmware/sdkconfig.defaults ./
COPY firmware/main ./main
RUN bash -c 'source /opt/esp/idf/export.sh && idf.py set-target esp32 && idf.py build && idf.py merge-bin -o freepbxselect-gamepad.bin'
RUN mkdir -p /firmware-dist && cp build/freepbxselect-gamepad.bin build/bootloader/bootloader.bin build/partition_table/partition-table.bin build/freepbxselect_gamepad.bin /firmware-dist/
COPY firmware/web/ /firmware-dist/

# Bundle the actual flashing UI and all of its JavaScript dependencies locally.
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS flasher
WORKDIR /bundle
RUN npm install --no-audit --no-fund --save-exact esp-web-tools@10.4.0 esbuild@0.25.5
RUN ./node_modules/.bin/esbuild node_modules/esp-web-tools/dist/install-button.js --bundle --format=esm --platform=browser --target=es2022 --outfile=/install-button.js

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
COPY --from=firmware /firmware-dist/ ./src/public/firmware/
COPY --from=flasher /install-button.js ./src/public/firmware/install-button.js
USER node
EXPOSE 3000 3443 40000/udp
CMD ["node","src/server.js"]
