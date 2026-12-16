import { TelemetryParser } from '../serial/telemetry';

/**
 * IoT-OS monitoring line protocol (documented in docs/MONITORING.md).
 *
 * Device → IoT-OS, one message per line, over any text stream (USB serial, the
 * in-app simulator's UART, Wokwi CLI output):
 *
 *   Telemetry frame — labelled pairs, also understood by the Serial Plotter:
 *     temp:24.6 hum:55.1 water:3 amps:0.41 watts:94.3 fan:0 valve:0 buzzer:0
 *   Event — "EVT" followed by a kind and space-separated arguments:
 *     EVT BOOT infra-monitor 1.0
 *     EVT CONFIG TEMP_WARN 30
 *     EVT ALERT TEMP_HIGH WARNING 31.2
 *     EVT CLEAR TEMP_HIGH
 *     EVT ACT FAN ON TEMP_HIGH
 *     EVT FAULT DHT no-response
 *     EVT RESTORED DHT
 *     EVT ACK SET TEMP_WARN 30
 *     EVT NAK SET TEMP_WARN 999 out-of-range
 *
 * IoT-OS → device (newline-terminated):
 *     SET <KEY> <value>   ·   GET CONFIG   ·   MUTE
 *
 * Event lines contain no "name:number" / "name=number" pairs, so the Serial
 * Plotter ignores them.
 */

export const EVENT_KINDS = ['BOOT', 'CONFIG', 'ALERT', 'CLEAR', 'ACT', 'FAULT', 'RESTORED', 'ACK', 'NAK', 'INFO'] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export type Severity = 'warning' | 'critical';

export type DeviceMessage =
  | { type: 'frame'; values: Record<string, number> }
  | { type: 'boot'; firmware: string; version: string }
  | { type: 'config'; key: string; value: number }
  | { type: 'alert'; code: string; severity: Severity; value: number | null }
  | { type: 'clear'; code: string }
  | { type: 'act'; actuator: string; on: boolean; reason: string | null }
  | { type: 'fault'; sensor: string; reason: string }
  | { type: 'restored'; sensor: string }
  | { type: 'ack'; command: string }
  | { type: 'nak'; command: string; reason: string }
  | { type: 'info'; text: string };

const KEY = /^[A-Z][A-Z0-9_]{0,31}$/;

function numOrNull(s: string | undefined): number | null {
  if (s === undefined) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Parses an "EVT …" line; returns null for anything else or malformed events. */
export function parseEvent(line: string): DeviceMessage | null {
  const text = line.trim();
  if (!text.startsWith('EVT ')) return null;
  const [, kindRaw, ...args] = text.split(/\s+/);
  const kind = kindRaw?.toUpperCase();
  switch (kind) {
    case 'BOOT':
      return { type: 'boot', firmware: args[0] ?? 'unknown', version: args[1] ?? '' };
    case 'CONFIG': {
      const value = numOrNull(args[1]);
      return args[0] && KEY.test(args[0]) && value !== null ? { type: 'config', key: args[0], value } : null;
    }
    case 'ALERT': {
      const sev = args[1]?.toLowerCase();
      if (!args[0] || !KEY.test(args[0]) || (sev !== 'warning' && sev !== 'critical')) return null;
      return { type: 'alert', code: args[0], severity: sev, value: numOrNull(args[2]) };
    }
    case 'CLEAR':
      return args[0] && KEY.test(args[0]) ? { type: 'clear', code: args[0] } : null;
    case 'ACT': {
      const state = args[1]?.toUpperCase();
      if (!args[0] || !KEY.test(args[0]) || (state !== 'ON' && state !== 'OFF')) return null;
      return { type: 'act', actuator: args[0], on: state === 'ON', reason: args[2] ?? null };
    }
    case 'FAULT':
      return args[0] && KEY.test(args[0]) ? { type: 'fault', sensor: args[0], reason: args.slice(1).join(' ') || 'fault' } : null;
    case 'RESTORED':
      return args[0] && KEY.test(args[0]) ? { type: 'restored', sensor: args[0] } : null;
    case 'ACK':
      return args.length ? { type: 'ack', command: args.join(' ') } : null;
    case 'NAK':
      return args.length ? { type: 'nak', command: args.slice(0, -1).join(' ') || args.join(' '), reason: args.length > 1 ? args.at(-1)! : 'rejected' } : null;
    case 'INFO':
      return { type: 'info', text: args.join(' ') };
    default:
      return null;
  }
}

/** Stateful line parser for one stream (keeps the telemetry header state). */
export class MonitorLineParser {
  private readonly telemetry = new TelemetryParser();

  parse(line: string): DeviceMessage | null {
    const evt = parseEvent(line);
    if (evt) return evt;
    if (line.trim().startsWith('EVT')) return null;
    const sample = this.telemetry.parse(line);
    return sample ? { type: 'frame', values: sample.values } : null;
  }

  reset(): void {
    this.telemetry.reset();
  }
}

/** Formats a command for the device. Values are validated to keep the wire format unambiguous. */
export function formatCommand(cmd: { kind: 'set'; key: string; value: number } | { kind: 'get-config' } | { kind: 'mute' }): string {
  switch (cmd.kind) {
    case 'set':
      if (!KEY.test(cmd.key)) throw new Error(`Invalid setting name "${cmd.key}"`);
      if (!Number.isFinite(cmd.value)) throw new Error('Setting value must be a finite number');
      return `SET ${cmd.key} ${Number(cmd.value.toFixed(3))}`;
    case 'get-config':
      return 'GET CONFIG';
    case 'mute':
      return 'MUTE';
  }
}
