/**
 * Known telemetry metrics and how their thresholds map to device settings.
 * Unknown metrics in a frame are still recorded and plotted; they simply have no
 * default thresholds until the user sets local ones.
 */

export interface MetricDefinition {
  key: string;
  label: string;
  unit: string;
  /** Physical sensor that produces the metric (for fault correlation). */
  sensor?: string;
  kind: 'measurement' | 'actuator';
  /** Device setting names (EVT CONFIG / SET) holding the warning / critical thresholds. */
  warnKey?: string;
  critKey?: string;
  /** Default thresholds (used until the device reports its configuration). */
  warn?: number;
  crit?: number;
  /** Clear a condition only after the value drops this far below the threshold. */
  hysteresis: number;
  decimals: number;
}

export const METRICS: MetricDefinition[] = [
  { key: 'temp', label: 'Temperature', unit: '°C', sensor: 'DHT', kind: 'measurement', warnKey: 'TEMP_WARN', critKey: 'TEMP_CRIT', warn: 30, crit: 38, hysteresis: 1, decimals: 1 },
  { key: 'hum', label: 'Humidity', unit: '%', sensor: 'DHT', kind: 'measurement', warnKey: 'HUM_WARN', warn: 80, hysteresis: 3, decimals: 1 },
  { key: 'water', label: 'Water sensor', unit: '% wet', sensor: 'LEAK', kind: 'measurement', critKey: 'LEAK_PCT', crit: 25, hysteresis: 5, decimals: 0 },
  { key: 'amps', label: 'Load current', unit: 'A', sensor: 'CURRENT', kind: 'measurement', warnKey: 'AMPS_WARN', critKey: 'AMPS_CRIT', warn: 3, crit: 4.5, hysteresis: 0.2, decimals: 2 },
  { key: 'watts', label: 'Power (est.)', unit: 'W', sensor: 'CURRENT', kind: 'measurement', hysteresis: 0, decimals: 0 },
  { key: 'kwh', label: 'Energy', unit: 'kWh', sensor: 'CURRENT', kind: 'measurement', hysteresis: 0, decimals: 4 },
  { key: 'fan', label: 'Cooling fan', unit: '', kind: 'actuator', hysteresis: 0, decimals: 0 },
  { key: 'valve', label: 'Water shut-off valve', unit: '', kind: 'actuator', hysteresis: 0, decimals: 0 },
  { key: 'buzzer', label: 'Alarm buzzer', unit: '', kind: 'actuator', hysteresis: 0, decimals: 0 },
];

export function metricDef(key: string): MetricDefinition {
  return METRICS.find((m) => m.key === key) ?? { key, label: key, unit: '', kind: 'measurement', hysteresis: 0, decimals: 2 };
}

/** Device setting name -> metric/level it controls. */
export function settingTarget(settingKey: string): { metric: string; level: 'warn' | 'crit' } | null {
  for (const m of METRICS) {
    if (m.warnKey === settingKey) return { metric: m.key, level: 'warn' };
    if (m.critKey === settingKey) return { metric: m.key, level: 'crit' };
  }
  return null;
}

/** Condition code used by the firmware for a metric (matches EVT ALERT codes). */
export const CONDITION_CODES: Record<string, string> = {
  temp: 'TEMP_HIGH',
  hum: 'HUM_HIGH',
  water: 'LEAK',
  amps: 'POWER_HIGH',
};
