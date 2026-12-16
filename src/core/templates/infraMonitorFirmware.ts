/**
 * Firmware for the "Smart Infrastructure Monitor" template (Arduino C++, ESP32
 * family and ATmega328P). Speaks the IoT-OS monitoring protocol
 * (core/monitor/protocol.ts, docs/MONITORING.md). All automation — fan, valve,
 * buzzer, alarm LED — is decided and executed here, on the device; IoT-OS only
 * observes, plots and sends SET/GET/MUTE commands.
 */

export interface InfraThresholdOptions {
  /** Divider ratio between the ACS712 OUT pin and the ADC (1 when wired directly). */
  currentDividerRatio: number;
  boardName: string;
}

export function infraThresholdsHeader(o: InfraThresholdOptions): string {
  return `#pragma once
// Smart Infrastructure Monitor — default thresholds and calibration.
//
// These values are loaded at boot. You can change the thresholds at runtime from
// IoT-OS (Monitor → Thresholds sends "SET <KEY> <value>" over serial); runtime
// changes last until the next reset. Edit this file to make them permanent.

// Environmental monitoring (DHT22)
#define TEMP_WARN_C        30.0   // fan ON + WARNING alert at/above this temperature
#define TEMP_CRIT_C        38.0   // CRITICAL alert at/above this temperature
#define HUM_WARN_PCT       80.0   // ventilation (fan) + WARNING at/above this humidity

// Water leakage (exposed-trace water sensor)
#define LEAK_TRIGGER_PCT   25.0   // CRITICAL leak alert, shut-off valve relay + buzzer

// Energy monitoring (ACS712)
#define AMPS_WARN_A        3.0    // WARNING: abnormal consumption
#define AMPS_CRIT_A        4.5    // CRITICAL: near the 5 A sensor limit
#define MAINS_VOLTAGE      230.0  // used to estimate apparent power (W = Irms x V)
#define ACS712_MV_PER_A    185.0  // 185 = 5 A, 100 = 20 A, 66 = 30 A module
#define CURRENT_DIVIDER    ${o.currentDividerRatio.toFixed(4)} // ${o.currentDividerRatio === 1 ? `ACS712 OUT wired straight to the ADC on ${o.boardName}` : `10 kΩ / 20 kΩ divider: ACS712 OUT (up to ~3.4 V at 5 V supply) scaled for the ${o.boardName} 3.3 V ADC`}

// Outputs
#define RELAY_ACTIVE_LOW   1      // most opto-isolated relay modules switch ON when IN is LOW
#define REPORT_INTERVAL_MS 1000   // telemetry frame period
`;
}

export const INFRA_MONITOR_CPP = `#include <Arduino.h>
#include "config.h"
#include "thresholds.h"
#include <DHT.h>

// IoT-OS Smart Infrastructure Monitor
// Environmental (DHT22), water leakage and energy (ACS712) monitoring with
// threshold alerts and automatic responses, reported over serial using the
// IoT-OS monitoring protocol:
//   telemetry  "temp:24.6 hum:55.1 water:3 amps:0.41 watts:94.3 kwh:0.0012 fan:0 valve:0 buzzer:0"
//   events     "EVT ALERT TEMP_HIGH WARNING 31.2", "EVT ACT FAN ON TEMP_HIGH", "EVT CLEAR TEMP_HIGH" ...
//   commands   "SET TEMP_WARN 28", "GET CONFIG", "MUTE"
// Pin numbers come from config.h, which IoT-OS generates from the circuit.

#define FW_NAME "infra-monitor"
#define FW_VERSION "1.0"

DHT dht(DHT1_PIN, DHT22);

// Runtime thresholds (defaults from thresholds.h, changeable with SET).
float tempWarn = TEMP_WARN_C, tempCrit = TEMP_CRIT_C, humWarn = HUM_WARN_PCT;
float leakPct = LEAK_TRIGGER_PCT, ampsWarn = AMPS_WARN_A, ampsCrit = AMPS_CRIT_A;
float mainsV = MAINS_VOLTAGE;

struct Setting { const char *key; float *value; float minV; float maxV; };
const Setting SETTINGS[] = {
  {"TEMP_WARN", &tempWarn, -40, 125}, {"TEMP_CRIT", &tempCrit, -40, 125},
  {"HUM_WARN", &humWarn, 1, 100},     {"LEAK_PCT", &leakPct, 1, 100},
  {"AMPS_WARN", &ampsWarn, 0.05, 30}, {"AMPS_CRIT", &ampsCrit, 0.05, 30},
  {"MAINS_V", &mainsV, 1, 400},
};
const uint8_t SETTING_COUNT = sizeof(SETTINGS) / sizeof(SETTINGS[0]);

// Hysteresis used to clear conditions (same values as the IoT-OS dashboard).
const float TEMP_HYST = 1.0, HUM_HYST = 3.0, LEAK_HYST = 5.0, AMPS_HYST = 0.2;

// Sensor state
float temperature = NAN, humidity = NAN, waterPct = 0, amps = 0, watts = 0, kwh = 0;
bool dhtOk = false, dhtFaultReported = false, currentOk = true;
uint8_t dhtFailures = 0;
float acsZeroV = 2.5;
unsigned long lastDhtRead = 0, lastReport = 0, lastEnergyMs = 0, lastBuzz = 0;

// Alert levels: 0 = normal, 1 = WARNING, 2 = CRITICAL
uint8_t tempLevel = 0, humLevel = 0, leakLevel = 0, powerLevel = 0;

// Actuators (state = what this firmware last wrote to the pin)
bool fanOn = false, valveOn = false, buzzerOn = false, buzzerPhase = false, muted = false;

char cmd[48];
uint8_t cmdLen = 0;

/* ------------------------------ helpers ------------------------------ */

float adcVolts(int pin) {
#if defined(ARDUINO_ARCH_ESP32)
  return analogReadMilliVolts(pin) / 1000.0;  // factory-calibrated on ESP32
#else
  return analogRead(pin) * 5.0 / 1023.0;
#endif
}

float adcFraction(int pin) {
#if defined(ARDUINO_ARCH_ESP32)
  return analogRead(pin) / 4095.0;
#else
  return analogRead(pin) / 1023.0;
#endif
}

void writeRelay(int pin, bool on) {
  digitalWrite(pin, (on ^ (RELAY_ACTIVE_LOW != 0)) ? HIGH : LOW);
}

void setActuator(const char *name, bool &state, bool on, const char *reason) {
  if (state == on) return;
  state = on;
  if (strcmp(name, "FAN") == 0) writeRelay(FAN1_PIN, on);
  else if (strcmp(name, "VALVE") == 0) writeRelay(VALVE1_PIN, on);
  else if (strcmp(name, "BUZZER") == 0 && !on) digitalWrite(BUZZER1_PIN, LOW);
  Serial.print(F("EVT ACT ")); Serial.print(name);
  Serial.print(on ? F(" ON ") : F(" OFF ")); Serial.println(reason);
}

// Threshold evaluation with hysteresis. crit/warn may be equal (critical-only metric).
uint8_t levelFor(float v, float warn, float crit, float hyst, uint8_t prev) {
  uint8_t lvl = 0;
  if (v >= crit) lvl = 2;
  else if (v >= warn) lvl = 1;
  if (prev == 2 && v > crit - hyst) lvl = 2;
  else if (prev > 0 && lvl == 0 && v > warn - hyst) lvl = (warn >= crit) ? 2 : 1;
  return lvl;
}

void report(const char *code, uint8_t &level, uint8_t next, float value) {
  if (next == level) return;
  level = next;
  if (next == 0) {
    Serial.print(F("EVT CLEAR ")); Serial.println(code);
  } else {
    Serial.print(F("EVT ALERT ")); Serial.print(code);
    Serial.print(next == 2 ? F(" CRITICAL ") : F(" WARNING ")); Serial.println(value, 2);
  }
}

void printConfig() {
  for (uint8_t i = 0; i < SETTING_COUNT; i++) {
    Serial.print(F("EVT CONFIG ")); Serial.print(SETTINGS[i].key); Serial.print(' ');
    Serial.println(*SETTINGS[i].value, 2);
  }
}

/* ------------------------------ sensors ------------------------------ */

void readDht() {
  float t = dht.readTemperature();
  float h = dht.readHumidity();
  if (isnan(t) || isnan(h)) {
    if (dhtFailures < 255) dhtFailures++;
    if (dhtFailures >= 2) {
      dhtOk = false;
      if (!dhtFaultReported) { Serial.println(F("EVT FAULT DHT no-response")); dhtFaultReported = true; }
    }
    return;
  }
  temperature = t; humidity = h; dhtOk = true; dhtFailures = 0;
  if (dhtFaultReported) { Serial.println(F("EVT RESTORED DHT")); dhtFaultReported = false; }
}

// True RMS over a 40 ms window (two 50 Hz cycles); a DC load reads as its magnitude.
void readCurrent() {
  float sumSq = 0, minV = 99, maxV = -99;
  uint16_t n = 0;
  unsigned long start = millis();
  while (millis() - start < 40 && n < 400) {
    float v = adcVolts(CURRENT1_PIN) / CURRENT_DIVIDER;
    float d = v - acsZeroV;
    sumSq += d * d;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
    n++;
  }
  // The ACS712 output idles at VCC/2; a reading pinned near 0 V or the rail means
  // the module is unpowered or the signal wire is open.
  bool ok = n > 0 && minV > 0.3 && maxV < 4.7;
  if (ok != currentOk) {
    currentOk = ok;
    Serial.println(ok ? F("EVT RESTORED CURRENT") : F("EVT FAULT CURRENT out-of-range"));
  }
  if (!ok) { amps = 0; watts = 0; return; }
  amps = sqrt(sumSq / n) / (ACS712_MV_PER_A / 1000.0);
  if (amps < 0.05) amps = 0;  // noise floor
  watts = amps * mainsV;
  unsigned long now = millis();
  kwh += watts * (now - lastEnergyMs) / 3600000.0 / 1000.0;
  lastEnergyMs = now;
}

/* ------------------------------ automation ------------------------------ */

void automate() {
  if (dhtOk) {
    report("TEMP_HIGH", tempLevel, levelFor(temperature, tempWarn, tempCrit, TEMP_HYST, tempLevel), temperature);
    report("HUM_HIGH", humLevel, levelFor(humidity, humWarn, 1e9, HUM_HYST, humLevel), humidity);
  }
  report("LEAK", leakLevel, levelFor(waterPct, leakPct, leakPct, LEAK_HYST, leakLevel), waterPct);
  if (currentOk) report("POWER_HIGH", powerLevel, levelFor(amps, ampsWarn, ampsCrit, AMPS_HYST, powerLevel), amps);

  // High temperature or humidity -> ventilation / cooling fan. If the DHT fails while
  // the fan is running, keep it running (fail-safe) until readings return.
  if (dhtOk) setActuator("FAN", fanOn, tempLevel > 0 || humLevel > 0, tempLevel > 0 ? "TEMP_HIGH" : humLevel > 0 ? "HUM_HIGH" : "NORMAL");
  // Water leak -> close the shut-off valve (relay) and sound the buzzer.
  setActuator("VALVE", valveOn, leakLevel > 0, leakLevel > 0 ? "LEAK" : "NORMAL");
  if (leakLevel == 0) muted = false;
  setActuator("BUZZER", buzzerOn, leakLevel > 0 && !muted, leakLevel > 0 ? (muted ? "MUTED" : "LEAK") : "NORMAL");
  // Alarm LED: any active alert.
  digitalWrite(ALARM1_PIN, (tempLevel || humLevel || leakLevel || powerLevel) ? HIGH : LOW);
}

/* ------------------------------ commands ------------------------------ */

void handleCommand(char *line) {
  char *verb = strtok(line, " ");
  if (!verb) return;
  if (strcmp(verb, "SET") == 0) {
    char *key = strtok(NULL, " ");
    char *val = strtok(NULL, " ");
    if (!key || !val) { Serial.println(F("EVT NAK SET usage")); return; }
    for (uint8_t i = 0; i < SETTING_COUNT; i++) {
      if (strcmp(key, SETTINGS[i].key) != 0) continue;
      float v = atof(val);
      if (v < SETTINGS[i].minV || v > SETTINGS[i].maxV) {
        Serial.print(F("EVT NAK SET ")); Serial.print(key); Serial.print(' '); Serial.print(val); Serial.println(F(" out-of-range"));
        return;
      }
      float old = *SETTINGS[i].value;
      *SETTINGS[i].value = v;
      if (tempWarn > tempCrit || ampsWarn > ampsCrit) {
        *SETTINGS[i].value = old;
        Serial.print(F("EVT NAK SET ")); Serial.print(key); Serial.print(' '); Serial.print(val); Serial.println(F(" warn-above-crit"));
        return;
      }
      Serial.print(F("EVT ACK SET ")); Serial.print(key); Serial.print(' '); Serial.println(v, 2);
      return;
    }
    Serial.print(F("EVT NAK SET ")); Serial.print(key); Serial.println(F(" unknown-setting"));
  } else if (strcmp(verb, "GET") == 0) {
    printConfig();
    Serial.println(F("EVT ACK GET CONFIG"));
  } else if (strcmp(verb, "MUTE") == 0) {
    muted = true;
    Serial.println(F("EVT ACK MUTE"));
  } else {
    Serial.print(F("EVT NAK ")); Serial.print(verb); Serial.println(F(" unknown-command"));
  }
}

void pollSerial() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\\r') continue;
    if (c == '\\n') {
      cmd[cmdLen] = 0;
      if (cmdLen) handleCommand(cmd);
      cmdLen = 0;
    } else if (cmdLen < sizeof(cmd) - 1) {
      cmd[cmdLen++] = c;
    }
  }
}

/* ------------------------------ main ------------------------------ */

void setup() {
  Serial.begin(115200);
  pinMode(FAN1_PIN, OUTPUT);
  pinMode(VALVE1_PIN, OUTPUT);
  pinMode(BUZZER1_PIN, OUTPUT);
  pinMode(ALARM1_PIN, OUTPUT);
  writeRelay(FAN1_PIN, false);
  writeRelay(VALVE1_PIN, false);
  digitalWrite(BUZZER1_PIN, LOW);
  digitalWrite(ALARM1_PIN, LOW);
  dht.begin();

  // ACS712 zero-current offset: assumes the monitored load is OFF at power-up.
  float sum = 0;
  for (uint8_t i = 0; i < 32; i++) sum += adcVolts(CURRENT1_PIN) / CURRENT_DIVIDER;
  float zero = sum / 32;
  if (zero > 2.2 && zero < 2.8) acsZeroV = zero;

  Serial.println();
  Serial.print(F("EVT BOOT ")); Serial.print(F(FW_NAME)); Serial.print(' '); Serial.println(F(FW_VERSION));
  printConfig();
  lastEnergyMs = millis();
}

void loop() {
  pollSerial();
  unsigned long now = millis();

  static bool firstRead = true;
  if (firstRead || now - lastDhtRead >= 2000) {  // DHT22: at most one read per 2 s
    firstRead = false;
    lastDhtRead = now;
    readDht();
  }

  if (now - lastReport >= REPORT_INTERVAL_MS) {
    lastReport = now;
    waterPct = adcFraction(LEAK1_PIN) * 100.0;
    readCurrent();
    automate();

    if (dhtOk) {
      Serial.print(F("temp:")); Serial.print(temperature, 1);
      Serial.print(F(" hum:")); Serial.print(humidity, 1); Serial.print(' ');
    }
    Serial.print(F("water:")); Serial.print(waterPct, 0);
    if (currentOk) {
      Serial.print(F(" amps:")); Serial.print(amps, 2);
      Serial.print(F(" watts:")); Serial.print(watts, 0);
      Serial.print(F(" kwh:")); Serial.print(kwh, 4);
    }
    Serial.print(F(" fan:")); Serial.print(fanOn ? 1 : 0);
    Serial.print(F(" valve:")); Serial.print(valveOn ? 1 : 0);
    Serial.print(F(" buzzer:")); Serial.println(buzzerOn ? 1 : 0);
  }

  // Active buzzer alarm pattern: 300 ms on / 300 ms off while the leak alarm sounds.
  if (buzzerOn && now - lastBuzz >= 300) {
    lastBuzz = now;
    buzzerPhase = !buzzerPhase;
    digitalWrite(BUZZER1_PIN, buzzerPhase ? HIGH : LOW);
  }
}
`;
