# Simulator

The circuit editor and the simulator share one model: `.iotos/circuit.json`. The canvas is a view over it; every edit is a pure operation from `core/circuit/operations.ts` recorded in undo history.

## Editing

Add (drag from the palette or double-click), move, rotate (`R`, `Shift+R`), duplicate (`⌘/Ctrl+D`), delete (`Del`), wire (click a pin, then another pin; `Esc` cancels), disconnect (inspector), re-assign a component pin to another board pin (inspector), edit properties and labels, change board and radio features, zoom (wheel), pan (drag the background, middle button or Space), undo/redo (`⌘/Ctrl+Z`, `⌘/Ctrl+Shift+Z`). Validation updates live while editing; **Save circuit** writes the model.

## Engine (decision D5)

A hybrid of:

1. **MCU emulation** — `core/sim/avrRuntime.ts` runs the actual compiled firmware (`.hex` from the last successful build) on an ATmega328P emulated by [AVR8js](https://github.com/wokwi/avr8js) (MIT): instruction set, timers 0/1/2 (`millis`, `delay`, `analogWrite` PWM), GPIO ports B/C/D with pull-ups, ADC (`analogRead`) and USART0 (`Serial`, both directions).
2. **Circuit solver** — `core/sim/solver.ts`, a logic-level model over the circuit graph:
   - nets are ideal conductors; pressed buttons merge nets;
   - strong drivers: supply rails, GND, MCU outputs, potentiometer wipers, analog sensor outputs, digital sensor outputs; disagreeing strong drivers are reported as a **short circuit**;
   - weak drivers: MCU pull-ups and values propagated through series resistors into otherwise undriven nets;
   - LEDs light when V(anode) − V(cathode) ≥ 75 % of their forward voltage; brightness follows PWM duty;
   - servos derive their angle from the measured pulse width; buzzers from level/frequency; relays from IN level (active-low aware).
   - an undriven net tied through two or more resistors to driven nets settles at the conductance-weighted average (resistive dividers, e.g. the ACS712 10 kΩ/20 kΩ divider on ESP32);
   - DHT11/DHT22 report their temperature/humidity stimuli.
   It is **not SPICE**: no currents or analog transients.
3. **Protocol emulation** — DHT11/DHT22 on the ATmega328P: when the firmware pulls DATA low for ≥ 500 µs and releases it, the sensor answers with the datasheet waveform (80 µs low/high, 40 bits of 50 µs low + 26/70 µs high, checksum), scheduled on the CPU clock. The unmodified Adafruit DHT library decodes it. The sensor stays silent if it is not powered/grounded.

The MCU and the solver run in lock-step slices (4 per 20 ms step) inside a **Web Worker**, paced to real time (0.25×–2×). Pin activity is tracked per cycle to compute duty cycle, frequency and pulse width; a single level change in a window is reported as a level, not PWM.

## Capability matrix

| Board | Firmware execution | Circuit simulation |
|---|---|---|
| Arduino Uno R3, Arduino Nano | ✅ AVR8js (GPIO, PWM, timers, ADC, Serial) | ✅ |
| ESP32 / ESP32-S3 / ESP32-C3, Uno R4 Minima, Raspberry Pi Pico | ❌ (no emulator) | ✅ with manual pin driving (High/Low/PWM/pull-up) in the inspector |

| Component | Simulated |
|---|---|
| LED, resistor, push button, potentiometer, soil moisture, LDR, PIR, relay, active/passive buzzer, SG90 servo | ✅ |
| DHT11/DHT22 | ✅ protocol emulated on Uno/Nano (temperature/humidity sliders); readings shown on circuit-only boards |
| Water leak sensor, ACS712 current sensor | ✅ analog output (wetness / load-current sliders; ACS712 DC model at 5 V) |
| HC-SR04 | ❌ echo timing not emulated (firmware reads fail as with a disconnected sensor) |
| BME280, SSD1306, LCD1602, ST7789 | ❌ I2C/SPI device emulation not implemented |
| Stepper, HC-05, nRF24L01+ | ❌ |

Unsupported parts are labelled "no sim" in the palette and "not simulated" on the canvas — nothing is animated without an underlying model.

## Workflow

1. Build the project (Uno/Nano) — the simulator uses the last successful build and warns if sources changed since.
2. Press **Run**. The banner shows mode, firmware age, simulated time and real-time ratio.
3. Click buttons, drag sliders for analog sensors/potentiometers in the inspector, watch LEDs/servo/relay state and the simulated serial console (with input).
4. Editing the circuit stops the simulation (to avoid showing stale behaviour). Switching to another tab (e.g. the Monitor) keeps it running; closing the Simulator tab or switching projects stops it.
5. Firmware that speaks the monitoring protocol feeds the **Monitor** (source *SIMULATED · IoT-OS simulator*), which can also send it `SET`/`GET`/`MUTE` commands through the simulated UART.

ESP32 firmware cannot run in the in-app simulator; use the Wokwi workflow ([WOKWI.md](WOKWI.md)).
