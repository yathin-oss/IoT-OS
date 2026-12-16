import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildProject } from '../project/factory';
import { encodeDht } from '../sim/avrRuntime';
import { SimulationSession } from '../sim/session';
import { solveCircuit } from '../sim/solver';
import { buildGraph } from '../circuit/graph';
import { getRegistry } from '../registry/registry';
import { templateSpec } from '../templates/templates';
import { validateHardware } from '../validation/engine';
import { InfraMonitor } from './engine';
import { formatCommand, parseEvent, MonitorLineParser } from './protocol';
import { TelemetryParser } from '../serial/telemetry';

const ctx = { id: 'test-project-0001', now: '2026-01-01T00:00:00.000Z' };

describe('monitoring protocol', () => {
  it('parses events and frames, and keeps events out of the Serial Plotter', () => {
    expect(parseEvent('EVT ALERT TEMP_HIGH WARNING 31.2')).toEqual({ type: 'alert', code: 'TEMP_HIGH', severity: 'warning', value: 31.2 });
    expect(parseEvent('EVT ACT FAN ON TEMP_HIGH')).toEqual({ type: 'act', actuator: 'FAN', on: true, reason: 'TEMP_HIGH' });
    expect(parseEvent('EVT NAK SET TEMP_WARN 999 out-of-range')).toEqual({ type: 'nak', command: 'SET TEMP_WARN 999', reason: 'out-of-range' });
    expect(parseEvent('EVT CONFIG TEMP_WARN 30.00')).toEqual({ type: 'config', key: 'TEMP_WARN', value: 30 });
    expect(parseEvent('EVT ALERT bad severity')).toBeNull();
    expect(parseEvent('hello')).toBeNull();
    const p = new MonitorLineParser();
    expect(p.parse('temp:24.5 hum:50 fan:0')).toEqual({ type: 'frame', values: { temp: 24.5, hum: 50, fan: 0 } });
    expect(p.parse('EVT UNKNOWN 1 2 3')).toBeNull();
    const plot = new TelemetryParser();
    for (const l of ['EVT ALERT LEAK CRITICAL 60.02', 'EVT ACK SET TEMP_WARN 35.00', 'EVT CONFIG MAINS_V 230.00', 'EVT BOOT infra-monitor 1.0']) expect(plot.parse(l)).toBeNull();
  });

  it('formats commands and rejects ambiguous values', () => {
    expect(formatCommand({ kind: 'set', key: 'TEMP_WARN', value: 28.5 })).toBe('SET TEMP_WARN 28.5');
    expect(formatCommand({ kind: 'get-config' })).toBe('GET CONFIG');
    expect(() => formatCommand({ kind: 'set', key: 'temp warn', value: 1 })).toThrow();
    expect(() => formatCommand({ kind: 'set', key: 'TEMP_WARN', value: Number.NaN })).toThrow();
  });
});

describe('monitoring engine', () => {
  it('separates detected conditions, firmware alerts, commands and confirmed responses', () => {
    const m = new InfraMonitor();
    m.reset({ origin: 'hardware', label: '/dev/ttyUSB0 @ 115200' });
    let t = 1000;
    m.ingest('EVT BOOT infra-monitor 1.0', t);
    m.ingest('EVT CONFIG TEMP_WARN 30.00', t);
    m.ingest('temp:25 hum:50 water:0 fan:0', (t += 1000));
    expect(m.snapshot(t).metrics.find((x) => x.key === 'temp')).toMatchObject({ value: 25, level: 'normal', thresholds: { warn: 30, crit: 38, origin: 'device' } });
    m.ingest('temp:31 hum:50 water:0 fan:0', (t += 1000));
    let s = m.snapshot(t);
    expect(s.conditions.filter((c) => c.clearedAt === null).map((c) => c.code)).toEqual(['TEMP_HIGH']);
    expect(s.activeAlerts).toEqual([]); // the firmware has not said anything yet
    m.ingest('EVT ALERT TEMP_HIGH WARNING 31.00', t);
    m.ingest('EVT ACT FAN ON TEMP_HIGH', t);
    s = m.snapshot(t);
    expect(s.activeAlerts.map((a) => a.code)).toEqual(['TEMP_HIGH']);
    expect(s.actuators.find((a) => a.name === 'FAN')).toMatchObject({ on: true, confirmedAt: t, reason: 'TEMP_HIGH' });
    // Command → ACK updates the threshold.
    expect(m.command({ kind: 'set', key: 'TEMP_WARN', value: 35 }, t)).toBe('SET TEMP_WARN 35');
    expect(m.snapshot(t).commands.at(-1)!.status).toBe('pending');
    m.ingest('EVT ACK SET TEMP_WARN 35.00', (t += 200));
    s = m.snapshot(t);
    expect(s.commands.at(-1)).toMatchObject({ status: 'acked', reply: 'ACK' });
    expect(s.metrics.find((x) => x.key === 'temp')!.thresholds.warn).toBe(35);
    // Hysteresis: 34.5 is below the new threshold → cleared (more than 1 °C below? no: 35-1 = 34 < 34.5 → held)
    m.ingest('temp:34.5 hum:50 water:0 fan:1', (t += 1000));
    expect(m.snapshot(t).conditions.filter((c) => c.clearedAt === null).length).toBe(1);
    m.ingest('temp:33.5 hum:50 water:0 fan:1', (t += 1000));
    m.ingest('EVT CLEAR TEMP_HIGH', t);
    s = m.snapshot(t);
    expect(s.conditions.filter((c) => c.clearedAt === null)).toEqual([]);
    expect(s.activeAlerts).toEqual([]);
    expect(s.alertHistory[0]!.clearedAt).toBe(t);
    expect(s.timeline.map((e) => e.category)).toEqual(expect.arrayContaining(['condition', 'alert', 'command', 'response', 'device']));
  });

  it('reports stale streams, missing sensors, firmware faults, command timeouts and discrepancies', () => {
    const m = new InfraMonitor({ staleMs: 3000, missingFrames: 3, commandTimeoutMs: 2000 });
    m.reset({ origin: 'simulator', label: 'In-app simulator' });
    expect(m.snapshot(0).connection).toBe('waiting');
    m.ingest('EVT BOOT infra-monitor 1.0', 0);
    m.ingest('temp:24 hum:40 water:0', 1000);
    expect(m.snapshot(1500).connection).toBe('live');
    expect(m.snapshot(5000).connection).toBe('stale');
    for (let i = 2; i <= 4; i++) m.ingest('water:0', i * 1000);
    expect(m.snapshot(4000).sensors.find((x) => x.name === 'DHT')).toMatchObject({ status: 'missing' });
    m.ingest('EVT FAULT DHT no-response', 4100);
    expect(m.snapshot(4100).sensors.find((x) => x.name === 'DHT')).toMatchObject({ status: 'fault', reason: 'no-response' });
    m.ingest('EVT RESTORED DHT', 4200);
    expect(m.snapshot(4200).sensors.find((x) => x.name === 'DHT')!.status).toBe('ok');
    m.command({ kind: 'mute' }, 5000);
    expect(m.snapshot(7500).commands[0]!.status).toBe('timeout');
    // Leak detected by IoT-OS but never alerted by firmware → discrepancy after two frames.
    for (let i = 8; i <= 10; i++) m.ingest('water:60', i * 1000);
    expect(m.snapshot(10000).discrepancies.join(' ')).toMatch(/LEAK/);
    const summary = m.summary(10000);
    expect(summary).toMatch(/SIMULATED \(IoT-OS simulator\)/);
    expect(summary).toMatch(/Detected by IoT-OS \(active\): LEAK critical/);
  });

  it('uses local thresholds for metrics the firmware does not manage', () => {
    const m = new InfraMonitor();
    m.reset({ origin: 'hardware', label: 'x' });
    m.setLocalThreshold('soil', 'warn', 70);
    m.ingest('soil:75', 1);
    const s = m.snapshot(1);
    expect(s.metrics[0]).toMatchObject({ key: 'soil', level: 'warning', thresholds: { warn: 70, origin: 'local' } });
    expect(s.discrepancies).toEqual([]); // plain telemetry: firmware alerts are not expected
  });
});

describe('infra-monitor template', () => {
  it('validates on every supported board and wires the ACS712 through a divider on 3.3 V boards', () => {
    for (const boardId of ['esp32-devkit-v1', 'esp32-s3-devkitc-1', 'esp32-c3-devkitm-1', 'arduino-uno-r3', 'arduino-nano']) {
      const p = buildProject(templateSpec('infra-monitor', 'Infra', boardId, 'arduino-cpp'), ctx);
      expect(validateHardware(p.hardware, p.circuit).diagnostics.filter((d) => d.severity !== 'info')).toEqual([]);
      expect(p.files['include/config.h']).toMatch(/#define CURRENT1_PIN/);
      expect(p.manifest.dependencies.map((d) => d.name)).toContain('DHT sensor library');
      const esp = boardId.startsWith('esp32');
      expect(p.circuit.components.some((c) => c.id === 'rdiv2')).toBe(esp);
      expect(p.files['include/thresholds.h']).toContain(esp ? 'CURRENT_DIVIDER    0.6667' : 'CURRENT_DIVIDER    1.0000');
    }
  });

  it('flags the ACS712 output as over-voltage on ESP32 when the divider is removed', () => {
    const p = buildProject(templateSpec('infra-monitor', 'Infra', 'esp32-devkit-v1', 'arduino-cpp'), ctx);
    const circuit = { ...p.circuit, wires: p.circuit.wires.filter((w) => w.to.node !== 'rdiv2' && w.from.node !== 'rdiv2') };
    const v = validateHardware(p.hardware, circuit);
    expect(v.diagnostics.some((d) => d.code === 'LOGIC_OVERVOLTAGE' && d.target?.componentId === 'current1')).toBe(true);
  });

  it('solves the divider voltage in circuit-level simulation', () => {
    const p = buildProject(templateSpec('infra-monitor', 'Infra', 'esp32-devkit-v1', 'arduino-cpp'), ctx);
    const reg = getRegistry();
    const board = reg.requireBoard('esp32-devkit-v1');
    const graph = buildGraph(p.circuit, board.id);
    const r = solveCircuit({ graph, board, mcuPins: new Map(), props: (id) => ({ ...p.circuit.components.find((c) => c.id === id)!.props, ...(id === 'current1' ? { current: 0 } : {}) }) });
    expect(r.pinVolts.get('GPIO35')).toBeCloseTo(2.5 * (2 / 3), 2);
  });
});

describe('DHT emulation', () => {
  it('encodes DHT22 and DHT11 frames with checksums', () => {
    expect(encodeDht('dht22', 24.6, 55.1)).toEqual([0x02, 0x27, 0x00, 0xf6, (0x02 + 0x27 + 0xf6) & 0xff]);
    expect(encodeDht('dht22', -10.1, 0)[2]).toBe(0x80);
    expect(encodeDht('dht11', 25, 60)).toEqual([60, 0, 25, 0, 85]);
  });
});

/**
 * Runs the REAL template firmware (tests/fixtures/infra-monitor-uno.hex, compiled
 * with arduino-cli 1.3.1 + arduino:avr 1.8.8 + DHT sensor library 1.4.6 from
 * src/core/templates/infraMonitorFirmware.ts; see docs/TESTING.md to regenerate)
 * on the ATmega328P emulator, with the DHT22 protocol emulated, and feeds its
 * serial output to the monitoring engine.
 */
describe('infra-monitor firmware on the AVR simulator', () => {
  const hex = readFileSync(new URL('../../../tests/fixtures/infra-monitor-uno.hex', import.meta.url), 'utf8');

  function session(mutate?: (p: ReturnType<typeof buildProject>) => void) {
    const p = buildProject(templateSpec('infra-monitor', 'Infra', 'arduino-uno-r3', 'arduino-cpp'), ctx);
    mutate?.(p);
    const s = new SimulationSession({ circuit: p.circuit, hardware: p.hardware, firmwareHex: hex });
    const monitor = new InfraMonitor();
    monitor.reset({ origin: 'simulator', label: 'In-app simulator (ATmega328P)' });
    let simMs = 0;
    let partial = '';
    let raw = '';
    s.onSerial((b) => {
      const text = partial + new TextDecoder().decode(b);
      raw += text.slice(partial.length);
      const lines = text.split('\n');
      partial = lines.pop()!;
      for (const l of lines) monitor.ingest(l.replace(/\r$/, ''), simMs);
    });
    const run = (ms: number) => {
      let snap = s.step(20);
      for (let t = 20; t < ms; t += 20) snap = s.step(20);
      simMs += ms;
      return snap;
    };
    return { s, monitor, run, raw: () => raw, now: () => simMs };
  }

  it('reads the emulated DHT22, raises alerts and drives the actuators through firmware logic', () => {
    const { s, monitor, run, now } = session();
    run(2500);
    let snap = monitor.snapshot(now());
    expect(snap.firmware).toMatchObject({ name: 'infra-monitor', version: '1.0' });
    expect(snap.metrics.find((m) => m.key === 'temp')!.value).toBe(24);
    expect(snap.metrics.find((m) => m.key === 'hum')!.value).toBe(55);
    expect(snap.activeAlerts).toEqual([]);

    s.setStimulus('dht1', 'temperature', 33);
    s.setStimulus('leak1', 'wetness', 0.6);
    s.setStimulus('current1', 'current', 3.5);
    const sim = run(4500);
    snap = monitor.snapshot(now());
    expect(snap.activeAlerts.map((a) => `${a.code}:${a.severity}`).sort()).toEqual(['LEAK:critical', 'POWER_HIGH:warning', 'TEMP_HIGH:warning']);
    expect(Object.fromEntries(snap.actuators.map((a) => [a.name, a.on]))).toMatchObject({ FAN: true, VALVE: true, BUZZER: true });
    expect(snap.actuators.find((a) => a.name === 'VALVE')!.confirmedAt).not.toBeNull();
    expect(snap.metrics.find((m) => m.key === 'amps')!.value).toBeCloseTo(3.5, 1);
    expect(snap.discrepancies).toEqual([]);
    // The simulated hardware reflects the firmware's outputs (relay IN is active LOW).
    expect(sim.components['fan1']).toEqual({ kind: 'relay', energized: true });
    expect(sim.components['valve1']).toEqual({ kind: 'relay', energized: true });
    expect(sim.components['alarm1']).toMatchObject({ kind: 'led', on: true });

    // Threshold change from IoT-OS → firmware ACK → temperature alert clears, fan stops.
    // One command at a time, as the Monitor UI does (see docs/MONITORING.md: AVR UART overrun).
    s.sendSerial(`${monitor.command({ kind: 'set', key: 'TEMP_WARN', value: 35 }, now())}\n`);
    run(300);
    s.sendSerial(`${monitor.command({ kind: 'mute' }, now())}\n`);
    run(2500);
    snap = monitor.snapshot(now());
    expect(snap.commands.map((c) => c.status)).toEqual(['acked', 'acked']);
    expect(snap.metrics.find((m) => m.key === 'temp')!.thresholds).toMatchObject({ warn: 35, origin: 'device' });
    expect(snap.activeAlerts.map((a) => a.code).sort()).toEqual(['LEAK', 'POWER_HIGH']);
    expect(Object.fromEntries(snap.actuators.map((a) => [a.name, a.on]))).toMatchObject({ FAN: false, VALVE: true, BUZZER: false });

    // Normal conditions restored → alerts clear, valve reopens.
    s.setStimulus('leak1', 'wetness', 0);
    s.setStimulus('current1', 'current', 0.5);
    run(2500);
    snap = monitor.snapshot(now());
    expect(snap.activeAlerts).toEqual([]);
    expect(snap.actuators.find((a) => a.name === 'VALVE')!.on).toBe(false);
    expect(snap.conditions.filter((c) => c.clearedAt === null)).toEqual([]);
  }, 30_000);

  it('reports a DHT fault when the sensor is unpowered, and rejects invalid commands', () => {
    const { s, monitor, run, now } = session((p) => {
      p.circuit.wires = p.circuit.wires.filter((w) => !(w.to.node === 'dht1' && w.to.pin === 'VCC'));
    });
    run(4500);
    s.sendSerial('SET TEMP_WARN 500\n');
    run(300);
    s.sendSerial('REBOOT\n');
    run(300);
    const snap = monitor.snapshot(now());
    expect(snap.sensors.find((x) => x.name === 'DHT')).toMatchObject({ status: 'fault', reason: 'no-response' });
    expect(snap.metrics.some((m) => m.key === 'temp')).toBe(false);
    expect(snap.timeline.map((e) => e.text).join('\n')).toMatch(/rejected: SET TEMP_WARN 500 \(out-of-range\)[\s\S]*rejected: REBOOT \(unknown-command\)/);
  }, 30_000);
});
