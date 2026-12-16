# Infrastructure monitoring

The **Monitor** (activity bar → pulse icon, or *Open Infrastructure Monitor* in the command palette) is a live dashboard for any device that streams telemetry. It is built for the **Smart Infrastructure Monitor** template, but works with any firmware that prints `name:value` pairs.

```
device firmware ──text lines──▶ stream ──▶ core/monitor (InfraMonitor) ──▶ Monitor page · Copilot context
  (all automation)              │                                         ▲
                                ├─ USB serial (SerialManager)  REAL       │ SET / GET / MUTE (one at a time)
                                ├─ in-app simulator UART       SIMULATED ─┘
                                └─ wokwi-cli stdout            SIMULATED (read-only)
```

## Data sources: real vs. simulated

Every monitoring session has exactly one source, shown as a badge on the page and in the AI context:

| Source | Badge | Where the lines come from | Commands |
|---|---|---|---|
| Serial (hardware) | **REAL HARDWARE** | The Serial Monitor connection (existing `SerialManager`, no new communication channel) | yes |
| IoT-OS simulator | **SIMULATED · IoT-OS simulator** | UART of the ATmega328P emulator (Uno/Nano) running the compiled firmware | yes |
| Wokwi | **SIMULATED · Wokwi** | stdout of a `wokwi-cli` run started from IoT-OS ([WOKWI.md](WOKWI.md)) | no (non-interactive) |

*Source: auto* follows whichever stream is producing lines and only switches when the current one has been silent for 5 s; pick a fixed source in the drop-down to pin it. Simulated readings are never shown as real ones.

Why serial and not MQTT/HTTP: the device already talks to IoT-OS over USB serial, the in-app simulator and Wokwi both expose a serial console, and the existing Serial Monitor, plotter, export and AI debugging all consume it. A network transport would have duplicated the device communication layer without enabling anything the demo needs; it remains a natural extension (a second line source feeding the same engine).

## Protocol

Device → IoT-OS, one message per line (`core/monitor/protocol.ts`):

| Line | Meaning |
|---|---|
| `temp:24.6 hum:55.1 water:3 amps:0.41 watts:94 kwh:0.0012 fan:0 valve:0 buzzer:0` | telemetry frame (same labelled-pair format as the Serial Plotter) |
| `EVT BOOT infra-monitor 1.0` | firmware identifies itself (enables alert/discrepancy tracking) |
| `EVT CONFIG TEMP_WARN 30.00` | current device setting |
| `EVT ALERT TEMP_HIGH WARNING 31.2` / `EVT ALERT LEAK CRITICAL 60` | alert raised by the firmware |
| `EVT CLEAR TEMP_HIGH` | alert cleared by the firmware |
| `EVT ACT FAN ON TEMP_HIGH` | firmware switched an actuator output (with reason) |
| `EVT FAULT DHT no-response` / `EVT RESTORED DHT` | sensor failure / recovery |
| `EVT ACK SET TEMP_WARN 28.00` / `EVT NAK SET TEMP_WARN 999 out-of-range` | reply to a command |

IoT-OS → device: `SET <KEY> <value>`, `GET CONFIG`, `MUTE` (newline-terminated). Event lines contain no `name:number` pairs, so the Serial Plotter ignores them.

Known metrics (`core/monitor/metrics.ts`): `temp` (°C), `hum` (%), `water` (% wet), `amps` (A RMS), `watts` (W, estimated), `kwh`, and actuator states `fan`, `valve`, `buzzer`. Unknown metrics are still displayed and can be given local thresholds.

## What the dashboard shows — four separate things

| Panel | Meaning | Produced by |
|---|---|---|
| **Detected by IoT-OS** | a reading crossed a threshold known to IoT-OS (with hysteresis) | the dashboard |
| **Firmware alerts** | the firmware raised / cleared an alert | `EVT ALERT` / `EVT CLEAR` |
| **Commands sent** | what IoT-OS asked the device; `pending` → `acked` / `rejected` / `timeout` (3 s) | the dashboard + `EVT ACK/NAK` |
| **Actuators** | output state; *confirmed* when the firmware reported `EVT ACT`, otherwise *from telemetry* | the firmware |

The dashboard never switches anything itself. A *confirmed* actuator means the firmware drove its output pin; it does not prove that the fan spun or the valve closed — that needs a feedback sensor. When the firmware has identified itself, mismatches are listed as **discrepancies** (e.g. IoT-OS detects a leak for two frames but the firmware has not alerted — wrong threshold or wrong automation logic).

Other states: **stream** `waiting` / `live` / `no data` (no frame for 5 s → device disconnected, reset or not reporting); **sensors** `ok` / `fault` (firmware-reported) / `missing` (a sensor's metrics absent from 3 consecutive frames → check wiring and power).

## Thresholds

Thresholds have an origin: `default` (built-in), `device` (reported by `EVT CONFIG` or confirmed by `ACK`) or `local`.

- For metrics the firmware owns (`TEMP_WARN`, `TEMP_CRIT`, `HUM_WARN`, `LEAK_PCT`, `AMPS_WARN`, `AMPS_CRIT`, `MAINS_V`), **Send to device** sends `SET`; the dashboard uses the new value only after the firmware acknowledges it. Runtime changes last until reset — edit `include/thresholds.h` to make them permanent.
- **Apply locally** thresholds are evaluated by IoT-OS only (stored per project in the browser/app storage) and never change firmware behaviour.

Commands are queued and sent one at a time (the next one after ACK/NAK/timeout). On the ATmega328P this is necessary: the DHT library disables interrupts for several milliseconds per read and the AVR UART has a one-byte receive buffer, so characters of back-to-back commands can be lost — the emulator reproduces this faithfully. Garbled commands are answered with `NAK` and show up as `rejected`.

## The Smart Infrastructure Monitor template

*New Project → Smart Infrastructure Monitor* (ESP32 DevKit V1 default; also ESP32-S3, ESP32-C3, Uno, Nano). Pins are allocated from the board registry and validated; the firmware reads them from the generated `include/config.h`.

| Function | Part (registry type) | ESP32 DevKit V1 | Uno / Nano |
|---|---|---|---|
| Temperature & humidity | DHT22 (`dht22`) | DATA → GPIO4, VCC 3V3 | D2, 5V |
| Water leakage | Water sensor module (`water-leak-sensor`) | S → GPIO34 (ADC1), + 3V3 | A0, 5V |
| Load current / energy | ACS712-05B (`acs712-current`) | OUT → 10 kΩ → GPIO35, GPIO35 → 20 kΩ → GND, VCC VIN (5 V) | A1 direct, 5V |
| Cooling / ventilation fan | relay module (`relay-module`, active LOW) | IN → GPIO26, VCC VIN | D7 |
| Water shut-off valve | relay module | IN → GPIO27, VCC VIN | D8 |
| Alarm buzzer | active buzzer | GPIO25 | D6 |
| Alarm LED | LED + 220 Ω | GPIO33 | D4 |

Automation (in `src/main.cpp`, thresholds in `include/thresholds.h`):

| Condition | Alert | Response |
|---|---|---|
| temp ≥ `TEMP_WARN` (30 °C) / ≥ `TEMP_CRIT` (38 °C) | `TEMP_HIGH` WARNING / CRITICAL | fan relay ON |
| humidity ≥ `HUM_WARN` (80 %) | `HUM_HIGH` WARNING | fan relay ON (ventilation) |
| water ≥ `LEAK_PCT` (25 % wet) | `LEAK` CRITICAL | valve relay ON (close), buzzer pattern; `MUTE` silences the buzzer only |
| current ≥ `AMPS_WARN` (3 A) / ≥ `AMPS_CRIT` (4.5 A) | `POWER_HIGH` WARNING / CRITICAL | warning only |
| any active alert | — | alarm LED ON |
| value back below threshold − hysteresis (1 °C, 3 %, 5 %, 0.2 A) | `CLEAR` | response switched off, valve reopened |
| DHT fails twice | `EVT FAULT DHT` | fan keeps its last state (fail-safe), temperature/humidity omitted from frames |
| ACS712 output pinned near 0 V / the rail | `EVT FAULT CURRENT` | current omitted from frames |

Energy: true RMS over a 40 ms window (two 50 Hz cycles), apparent power = I<sub>RMS</sub> × `MAINS_V` (default 230 V, assumes a resistive load), energy integrated into `kwh`. The zero-current offset is measured at boot (load must be off at power-up).

Verified here: the firmware compiles without warnings for ESP32 DevKit V1, ESP32-S3 and ESP32-C3 (arduino-cli 1.3.1, esp32 core 4.0.0) and for the Uno (arduino:avr 1.8.8, 32 % flash / 28 % RAM); the Uno build runs in the IoT-OS AVR emulator in the automated tests (DHT22, leak, current, relays, SET/ACK, MUTE, CLEAR). It has **not** been run on a physical board.

## AI

The Copilot receives the monitor summary as a **MONITORING** context section (source and real/simulated label, readings with thresholds and origins, sensor problems, detected conditions, firmware alerts, confirmed actuators, recent commands, discrepancies, last 15 events). Monitor page / command palette actions: *Explain telemetry*, *Suggest thresholds*, *Diagnose sensors*, *Debug automation*, *Monitoring firmware* (code change as a reviewable proposal). See [AI.md](AI.md).

## Offline analytics (Python)

`tools/analyze_telemetry.py` (standard library only) summarises a Serial Monitor export (*Export log*) or a raw capture such as `wokwi-cli . > run.log`: per-metric statistics, alerts with durations, actuator switching, sensor faults and energy; `--csv` writes the frames for spreadsheets, `--json` prints a machine-readable summary.

```sh
python3 tools/analyze_telemetry.py serial-2026-12-16.log --csv frames.csv
python3 -m unittest discover -s tools
```
