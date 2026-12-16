# Wokwi simulation (ESP32)

The in-app simulator executes firmware only for the ATmega328P. To run the **actual ESP32 Arduino C++ firmware** with simulated sensors, IoT-OS integrates with [Wokwi](https://wokwi.com) through its two officially supported, file-based entry points:

1. the **Wokwi VS Code extension**, which reads `wokwi.toml` + `diagram.json` from a project folder;
2. the **Wokwi CLI** (`wokwi-cli`), which runs the same files headless and prints the simulated serial console.

There is no in-app embedding and no undocumented API: IoT-OS generates the files and starts the real `wokwi-cli` executable with your own token.

## Workflow

1. Create or open an **ESP32 DevKit V1** project (e.g. the Smart Infrastructure Monitor template) and **Build** it. The build output used is `.iotos/build/out/sketch.ino.merged.bin` (full flash image written by arduino-cli with ESP32 core 3.x/4.x) and `sketch.ino.elf`.
2. Monitor → *Wokwi simulation* → **Generate Wokwi files**. This produces a reviewable proposal with:
   - `diagram.json` — board, parts and wires converted from `.iotos/circuit.json`;
   - `wokwi.toml` — `[wokwi] version = 1`, `firmware`, `elf` paths (relative, forward slashes);
   - `wokwi/infra-monitor.scenario.yaml` — automation test (Smart Infrastructure Monitor circuit only).
   Regenerate after changing the circuit.
3. Either
   - **VS Code**: open the project folder, *Wokwi: Start Simulator*; or
   - **Run in Wokwi** (needs `wokwi-cli` and a token): the simulated serial output streams into the Monitor with the source **SIMULATED · Wokwi**. **Run automation test** runs the scenario; if an expected line does not appear before the timeout, `wokwi-cli` exits with its timeout exit code (42 by default) and the process is shown as failed.

Equivalent command line: `wokwi-cli . --timeout 120000 [--scenario wokwi/infra-monitor.scenario.yaml]`.

### Installing the CLI and the token

- Install: `curl -L https://wokwi.com/ci/install.sh | sh` (macOS/Linux) or `iwr https://wokwi.com/ci/install.ps1 -useb | iex` (Windows). IoT-OS looks for `wokwi-cli` on PATH, in the usual extra directories and in `~/.wokwi/bin`; another location can be set in Settings → Toolchains (`wokwi-cli`).
- Token: create one in the Wokwi CI dashboard. Enter it in Monitor → Wokwi (stored like AI keys: OS keychain or a 0600 file) or set `WOKWI_CLI_TOKEN`. The token is passed **only** to `wokwi-cli` through its environment; it is stripped from every other tool's environment and never appears in process logs.

## Part mapping

Only parts whose Wokwi pin names were verified (Wokwi docs and the `wokwi-elements` sources) are mapped natively. The Monitor lists the mapping for the open project.

| IoT-OS part | Wokwi | Notes |
|---|---|---|
| ESP32 DevKit V1 | `wokwi-esp32-devkit-v1` (`esp`) | `GPIOn` → `Dn`, GPIO36/39 → `VP`/`VN`, `3V3`, `VIN`, `GND` → `GND.1`; UART0 wired to `$serialMonitor` |
| LED, resistor | `wokwi-led` (A, C), `wokwi-resistor` (1, 2) | colour / resistance copied |
| DHT22 | `wokwi-dht22` (VCC, SDA, GND) | initial temperature/humidity copied |
| Relay module | `wokwi-relay-module` (VCC, GND, IN) | |
| Active / passive buzzer | `wokwi-buzzer` (2 = +, 1 = −) | |
| Potentiometer | `wokwi-potentiometer` (VCC, SIG, GND) | |
| Water leak sensor, ACS712, soil moisture, LDR (any analog sensor) | **STAND-IN** `wokwi-potentiometer` | Wokwi has no such part. The pot (powered from 3V3) drives the same GPIO with the voltage the ADC would see; turn it to simulate the reading. |
| PIR (digital sensors) | **STAND-IN** `wokwi-slide-switch` | left = LOW, right = HIGH |
| Everything else (I2C/SPI displays, BME280, HC-SR04, servo, stepper, radios…) | omitted | listed with the wires that were not exported |

Divider resistors in front of a stand-in (the ACS712 10 kΩ/20 kΩ divider) are bypassed, because Wokwi resistors cannot be combined with analog parts; the stand-in already produces the post-divider voltage. With the template, the current pot starts at the 0 A position (≈1.67 V at the ADC); moving it either way increases the measured RMS current (the firmware measures magnitude).

## Automation scenario

`wokwi/infra-monitor.scenario.yaml` (Wokwi automation scenarios are an alpha feature of the CLI) uses only documented steps and controls — `wait-serial`, `set-control` with `dht1` `humidity` and the potentiometer `position`:

1. wait for `EVT BOOT infra-monitor`;
2. humidity 92 % → expect `EVT ALERT HUM_HIGH WARNING` and `EVT ACT FAN ON HUM_HIGH`; back to 50 % → `CLEAR` and fan OFF;
3. leak stand-in to 0.8 → expect `EVT ALERT LEAK CRITICAL` and `EVT ACT VALVE ON LEAK`; back to 0 → `EVT CLEAR LEAK`, valve OFF.

(The DHT22 temperature control name is not documented, so the environmental step uses humidity; temperature can be changed interactively in the simulator.)

## Limitations

- Board support: ESP32 DevKit V1 only (the only board whose Wokwi pin names were verified). S3/C3, Uno, Nano and Pico report "not mapped".
- **Not verified against the live Wokwi service here**: no Wokwi token or network access to Wokwi was available during development. The file formats and CLI flags follow the official documentation; IoT-OS's side (generation, invocation, token handling, streaming into the Monitor) is tested with a `wokwi-cli` test double (`tests/fixtures/fake-wokwi-cli.mjs`).
- `wokwi-cli` runs non-interactively, so the Monitor cannot send `SET`/`MUTE` to a Wokwi run; use the scenario's `write-serial` step or the VS Code extension's serial console.
- Firmware must be built by IoT-OS first; Wokwi does not compile.
