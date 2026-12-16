# Hardware registry & validation

## Boards

| id | Board | Logic | Languages | Firmware simulation | Build/flash support |
|---|---|---|---|---|---|
| `esp32-devkit-v1` | ESP32 DevKit V1 (DOIT 30-pin) | 3.3 V | C++, MicroPython | circuit-only | supported (not hardware-verified here) |
| `esp32-s3-devkitc-1` | ESP32-S3-DevKitC-1 | 3.3 V | C++, MicroPython | circuit-only | supported (not hardware-verified here) |
| `esp32-c3-devkitm-1` | ESP32-C3-DevKitM-1 | 3.3 V | C++, MicroPython | circuit-only | supported (not hardware-verified here) |
| `arduino-uno-r3` | Arduino Uno R3 | 5 V | C++ | **ATmega328P (AVR8js)** | supported (not hardware-verified here) |
| `arduino-uno-r4-minima` | Arduino Uno R4 Minima | 5 V | C++ | circuit-only | flash marked *untested* (confirmation required) |
| `arduino-nano` | Arduino Nano (ATmega328P) | 5 V | C++ | **ATmega328P (AVR8js)** | supported (not hardware-verified here) |
| `rpi-pico` | Raspberry Pi Pico | 3.3 V | MicroPython, C++ | circuit-only | supported (not hardware-verified here) |

Each `BoardDefinition` (see `core/registry/types.ts`) contains: MCU, clock, memory, logic voltage, 5 V tolerance, per-pin capabilities (`digital-in/out`, `adc`, `dac`, `pwm`, `touch`, `i2c`, `spi`, `uart`, `interrupt`), ADC unit/channel, DAC/touch channels, restriction flags, power pins with voltages and current budgets, buses (default and alternates), header order for rendering, pin-mux model (`fixed` vs `flexible`), toolchain (FQBN, core, Boards Manager URL), MicroPython firmware flashing method, USB VID/PID identification, simulation backend and support level, and datasheet references.

Pin flags interpreted generically by the validator: `input-only`, `strapping`, `flash`, `psram`, `usb-serial`, `usb`, `adc2-wifi`, `no-pullup`, `analog-only`, `onboard-led`, `internal`.

Pins resolve by id or alias, case-insensitively (`25`, `D25`, `IO25` → `GPIO25`; `SDA` → `A4` on the Uno).

The registry constructor verifies every definition (duplicate ids/aliases, header and bus references). Data was authored from the vendor references listed in each definition; please report discrepancies with your board revision.

## Components (23)

LED, resistor, push button, potentiometer, breadboard (layout aid), DHT11, DHT22, BME280, capacitive soil moisture, LDR module, HC-SR04, PIR HC-SR501, **water leak / water level sensor module**, **ACS712 hall-effect current sensor (5 A; 20 A/30 A variants via firmware sensitivity)**, SSD1306 OLED (I2C), LCD1602 + PCF8574 (I2C), ST7789 TFT (SPI), SG90 servo, relay module, active/passive buzzer, 28BYJ-48 + ULN2003, HC-05, nRF24L01+.

The water sensor's analog output follows its supply (power it from 3V3 on ESP32). The ACS712 needs 5 V and outputs up to ~3.4 V over its 5 A range (more on the 20/30 A variants): on 3.3 V boards the validator requires a divider — see below.

Each `ComponentDefinition` declares pins with roles (`power`, `ground`, `signal`, `bus`, `passive`), required board capabilities, bus kind/signal, output high level (`supply` or volts), input tolerance, supply range and current, I2C address property, properties (hardware and simulation stimuli), firmware libraries per architecture with the headers they provide, MicroPython modules/mip packages, firmware symbols, simulation model and render hints.

## ESP32 DevKit V1 (`esp32-devkit-v1`) in detail

DOIT 30-pin board, ESP32-WROOM-32, 3.3 V logic (**not 5 V tolerant**), Wi-Fi + Bluetooth, USB bridge CP210x / CH340 / CH9102 (identified by VID/PID, "possible" confidence because other ESP32 boards use the same bridges). FQBN `esp32:esp32:esp32doit-devkit-v1` (Boards Manager URL `https://espressif.github.io/arduino-esp32/package_esp32_index.json`).

| Pins | Restriction enforced by validation |
|---|---|
| GPIO34, 35, 36 (VP), 39 (VN) | input-only, no internal pull-ups (`PIN_INPUT_ONLY` for outputs) — good ADC1 inputs |
| GPIO32, 33, 34, 35, 36, 39 | **ADC1** — usable for analog reads with Wi-Fi on |
| GPIO0, 2, 4, 12–15, 25–27 | **ADC2** — `PIN_ADC2_WIFI` error when the project uses Wi-Fi |
| GPIO0, 2, 5, 12, 15 | strapping pins (`PIN_STRAPPING` warning); GPIO2 is the on-board LED |
| GPIO1 (TX0), 3 (RX0) | USB serial — upload and `Serial` (`PIN_USB_SERIAL` warning) |
| GPIO6–11 | SPI flash — not on the header model (`PIN_FLASH` blocking if referenced) |
| GPIO16/17 | PSRAM on WROVER modules (warning) |
| DAC | GPIO25, 26 |
| Power | `3V3` (500 mA budget shared with the ESP32), `VIN` (5 V from USB), `GND` |

Default buses: I2C SDA 21 / SCL 22, VSPI SCK 18 / MISO 19 / MOSI 23 / CS 5 (flexible pin mux: other pins produce `BUS_NON_DEFAULT_PINS` info only). PWM (LEDC) is available on every output-capable GPIO; ADC reads are 12-bit (`analogRead` 0–4095, `analogReadMilliVolts` calibrated).

Tested: registry integrity, alias resolution, validation rules above (unit tests), every template on this board, build/upload/serial flows against test doubles, and the Smart Infrastructure Monitor firmware compiled with the real esp32 core 4.0.0 (ESP32, S3, C3). Not tested here: flashing and running on a physical board.

## Adding a board

1. Create `core/registry/boards/<family>.ts` exporting a `BoardDefinition` (use `pin()` / `espGpio()` helpers).
2. Add it to `BUILTIN_BOARDS` in `core/registry/registry.ts`.
3. Run `npm test` — the registry tests and the "every template validates on every supported board" test catch most mistakes.

## Validation rules (`core/validation/rules.ts`)

| Code | Severity | Detects |
|---|---|---|
| `BOARD_UNKNOWN`, `COMPONENT_UNKNOWN` | blocking | model references unknown hardware |
| `WIRE_INVALID_ENDPOINT`, `PIN_NOT_ON_BOARD` | error | wire to a pin/component that does not exist |
| `PIN_FLASH` / `PIN_INTERNAL` | blocking / error | flash-connected or non-header pins |
| `PIN_INPUT_ONLY`, `PIN_ANALOG_ONLY`, `PIN_NO_ADC`, `PIN_NO_PWM`, `PIN_NO_DAC`, `PIN_NOT_OUTPUT`… | error | component needs a capability the pin lacks (with free-pin suggestions) |
| `PIN_STRAPPING`, `PIN_USB_SERIAL`, `PIN_USB`, `PIN_PSRAM` | warning | boot/upload/USB/PSRAM conflicts |
| `PIN_ADC2_WIFI` | error with Wi-Fi, else warning | ESP32 ADC2 analog read with Wi-Fi |
| `BUS_PIN_MISMATCH` / `BUS_NON_DEFAULT_PINS` | error (fixed mux) / info (flexible) | I2C/SPI/UART signal on the wrong pin |
| `NET_SHORT`, `NET_RAIL_CONFLICT` | blocking | supply shorted to GND / two rails joined |
| `NET_GPIO_SHORT`, `NET_GPIO_TO_RAIL`, `OUTPUT_CONTENTION` | error / warning / warning | shorted GPIOs, GPIO tied to a rail, multiple drivers |
| `SUPPLY_OVERVOLTAGE` / `SUPPLY_UNDERVOLTAGE` | error / warning | component supply outside its range |
| `SUPPLY_TO_GROUND`, `GROUND_TO_SUPPLY`, `GROUND_NOT_GROUNDED`, `POWER_FROM_GPIO` | blocking / blocking / warning / warning | power pin mistakes |
| `LOGIC_OVERVOLTAGE` | error (signal) / warning (bus pull-ups) | e.g. HC-SR04 ECHO 5 V into a 3.3 V ESP32. A resistive divider (series resistor to the GPIO + resistor from the GPIO to GND) is recognised and the scaled level is checked |
| `INPUT_OVERVOLTAGE` | error | 5 V board driving a 3.6 V input (e.g. HC-05 RXD) |
| `LED_NO_RESISTOR`, `LED_REVERSED` | warning | LED wiring |
| `I2C_ADDRESS_CONFLICT` | error | two devices with one address on a bus |
| `RAIL_OVERLOAD` | warning | estimated peak current over a rail's budget |
| `PIN_UNCONNECTED` / `COMPONENT_UNCONNECTED` | warning / info | incomplete wiring |
| `FEATURE_UNSUPPORTED` | error | Wi-Fi/Bluetooth on a board without it |
| `PIN_ONBOARD_LED` | info | input sharing the on-board LED pin |

### Gating policy

- **Build** is blocked only by BLOCKING diagnostics (compiling is harmless).
- **Upload** is blocked by BLOCKING; ERROR requires explicit confirmation ("your physical wiring differs from the model").
- WARNING and INFO never block.
