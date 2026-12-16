# Theme 08 — IoT & Smart Infrastructure: IoT-OS demo guide

IoT-OS is unchanged as a development environment (editor, circuit model, validation, build/flash, simulator, serial, AI). The Theme 08 expansion adds an end-to-end **smart infrastructure monitoring** workflow on top of it:

| Capability | Where |
|---|---|
| ESP32 infrastructure monitoring firmware (Arduino C++) | template *Smart Infrastructure Monitor* — [MONITORING.md](MONITORING.md#the-smart-infrastructure-monitor-template) |
| Sensors: temperature/humidity (DHT22), water leak, energy (ACS712) | hardware registry (two new parts) + validation |
| Real-time telemetry, history, thresholds, alerts, timeline, disconnection warnings | **Monitor** page — [MONITORING.md](MONITORING.md) |
| Automated responses (fan, shut-off valve, buzzer, alarm LED) executed by firmware | template firmware; confirmed via `EVT ACT` |
| Simulation: in-app (Uno/Nano, real firmware, DHT22 emulated) and Wokwi (ESP32) | [SIMULATOR.md](SIMULATOR.md), [WOKWI.md](WOKWI.md) |
| AI-assisted monitoring development/debugging | Copilot MONITORING context + actions — [AI.md](AI.md) |

## Run it

Requirements: Node.js ≥ 22. Optional: Arduino CLI (real builds), Wokwi CLI + token (ESP32 simulation), an ESP32 DevKit V1 + parts (hardware demo), an AI API key.

```sh
npm install
npm run build            # typecheck + build
npm start                # Electron app (run `npx install-electron` first if npm blocked the download)
# or without Electron:
npm run host             # prints http://127.0.0.1:<port>/#token=… — open it in a browser
```

For real builds: `arduino-cli core install arduino:avr esp32:esp32` (with the ESP32 Boards Manager URL; Home → *Environment setup check* shows the exact commands) and `arduino-cli lib install "DHT sensor library" "Adafruit Unified Sensor"` (or *Libraries* view / the build's "install missing libraries" prompt).

## Demo script

### A. In-app simulation (no hardware, ~3 min)

1. Home → **New project** → board **Arduino Uno R3**, template **Smart Infrastructure Monitor** → Create. Show `src/main.cpp`, `include/thresholds.h` and the generated `include/config.h` (pins come from the circuit). Problems: 0.
2. **Build** (needs Arduino CLI + the AVR core + DHT library).
3. **Simulator** → **Run**. The real compiled firmware runs on the emulated ATmega328P; the DHT22 is emulated at protocol level, so the serial console shows `EVT BOOT …` and telemetry frames.
4. Activity bar → **Monitor**: badge **SIMULATED · IoT-OS simulator**, live readings with sparklines and thresholds.
5. Back to *Simulator*, select **leak1**, drag *Wetness* to ~0.6 → Monitor: *Detected by IoT-OS* LEAK, *Firmware alerts* LEAK critical, actuators VALVE/BUZZER **ON · confirmed**, alarm LED lit on the canvas, alert badge on the activity bar.
6. Select **dht1**, raise *Temperature* above 30 °C → TEMP_HIGH warning, FAN ON (fan relay energised on the canvas). Select **current1**, raise *Load current* above 3 A → POWER_HIGH warning.
7. Thresholds: set *Temperature warning* to 35 → **Send to device** → command `SET TEMP_WARN 35` → `acked` → TEMP_HIGH clears and the fan switches off. **Mute** silences the buzzer while the valve stays closed.
8. Return wetness to 0 → LEAK cleared, valve reopened; the timeline shows condition → alert → response → clear with timestamps.
9. Copilot (needs an API key): **Explain telemetry**, **Suggest thresholds**, **Debug automation**; *Monitoring firmware* returns a reviewable proposal.

### B. ESP32 in Wokwi

1. New project → **ESP32 DevKit V1** + Smart Infrastructure Monitor → **Build** (esp32 core).
2. Monitor → *Wokwi simulation* → **Generate Wokwi files** → accept the proposal (note the stand-in rows for the leak and current sensors).
3. **Run in Wokwi** (wokwi-cli + token) → Monitor source **SIMULATED · Wokwi**; or **Run automation test** to execute the generated scenario (humidity → fan, leak → valve, clear). Without the CLI, open the folder in VS Code with the Wokwi extension.

### C. Real hardware (ESP32 DevKit V1)

Wire as in [MONITORING.md](MONITORING.md#the-smart-infrastructure-monitor-template) (the Simulator canvas and `docs/HARDWARE.md` of the project show the same wiring; the ACS712 needs the 10 kΩ/20 kΩ divider). Use relay modules to switch the fan and a **normally-open solenoid valve** (energising the relay closes the water line) from their own supply — never power them from the ESP32. Then **Upload** (pre-flight checks run), **Serial Monitor → Open** at 115200, and open the **Monitor**: badge **REAL HARDWARE**. Wet the water sensor, warm the DHT22, run a load through the ACS712. Unplug the DHT22 → `DHT fault` in Sensors; unplug USB → stream shows *no data*.

## What requires physical hardware

- Real readings, relay/buzzer actuation and anything under "C" above; upload and device detection with a real board (`npm run test:hw` with `IOTOS_HW_*`).
- None of the hardware paths were exercised on a physical board during this work (no board was attached).

## Verification performed

| Check | Result |
|---|---|
| Unit + integration (`npm test`) | 172 passed, 1 skipped (hardware test, opt-in); baseline before the expansion 150 passed, 1 skipped |
| E2E (`npm run test:e2e`) | 4 passed — includes the full monitoring flow and the light/dark theme in the real UI |
| Typecheck (`npm run typecheck`) | clean |
| Python analytics (`python3 -m unittest discover -s tools`) | 2 passed |
| Template firmware compile (arduino-cli 1.3.1) | ESP32 DevKit V1 / S3 / C3 (esp32 4.0.0): no warnings; Uno (avr 1.8.8): 32 % flash, 28 % RAM |
| Firmware behaviour | the compiled Uno firmware runs in the IoT-OS AVR emulator in tests: DHT22 decode, leak/current/temperature alerts, relays energised, SET/ACK, MUTE, NAK, DHT fault, CLEAR |
| Wokwi | files + CLI invocation tested against a test double; **not run against the live Wokwi service** (no token/network) |
