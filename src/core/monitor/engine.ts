import { CONDITION_CODES, METRICS, metricDef, settingTarget } from './metrics';
import { formatCommand, MonitorLineParser, type DeviceMessage, type Severity } from './protocol';

/**
 * Infrastructure monitoring engine. Pure and deterministic: feed it text lines
 * from a device stream with timestamps and it maintains the monitoring model.
 *
 * It keeps four things strictly apart (docs/MONITORING.md):
 *  - DETECTED CONDITIONS: what IoT-OS itself concludes from the readings and thresholds.
 *  - GENERATED ALERTS:    what the firmware reports it raised (EVT ALERT / CLEAR).
 *  - COMMANDS SENT:       what IoT-OS asked the device to do (SET / GET / MUTE), with ACK/NAK/timeout.
 *  - CONFIRMED RESPONSES: actuator changes the firmware reports it executed (EVT ACT), and
 *                         actuator states carried in telemetry frames.
 * Nothing here switches hardware: automation lives in the firmware.
 */

export type DataOrigin = 'hardware' | 'simulator' | 'wokwi';

export interface MonitorSource {
  origin: DataOrigin;
  /** e.g. "/dev/cu.usbserial-0001 @ 115200" or "In-app simulator (ATmega328P)". */
  label: string;
}

export type Level = 'normal' | 'warning' | 'critical' | 'unknown';

export interface ThresholdState {
  warn: number | null;
  crit: number | null;
  /** Where the active values came from. */
  origin: 'default' | 'device' | 'local';
}

export interface MetricState {
  key: string;
  label: string;
  unit: string;
  kind: 'measurement' | 'actuator';
  decimals: number;
  value: number | null;
  t: number | null;
  level: Level;
  thresholds: ThresholdState;
  /** Device setting names, when the firmware owns this metric's thresholds. */
  settingKeys: { warn?: string; crit?: string };
  history: { t: number; v: number }[];
}

export interface ConditionRecord {
  id: number;
  metric: string;
  code: string;
  level: Severity;
  value: number;
  threshold: number;
  detectedAt: number;
  clearedAt: number | null;
}

export interface AlertRecord {
  id: number;
  code: string;
  severity: Severity;
  value: number | null;
  raisedAt: number;
  clearedAt: number | null;
}

export interface CommandRecord {
  id: number;
  text: string;
  sentAt: number;
  status: 'pending' | 'acked' | 'rejected' | 'timeout';
  reply: string | null;
  repliedAt: number | null;
}

export interface ActuatorState {
  name: string;
  on: boolean | null;
  /** Time of the last EVT ACT confirmation from the firmware. */
  confirmedAt: number | null;
  reason: string | null;
}

export interface SensorState {
  name: string;
  status: 'ok' | 'fault' | 'missing';
  reason: string | null;
  since: number;
}

export type TimelineCategory = 'condition' | 'alert' | 'command' | 'response' | 'sensor' | 'device';

export interface TimelineEvent {
  id: number;
  t: number;
  category: TimelineCategory;
  severity: 'info' | 'ok' | 'warning' | 'critical';
  text: string;
}

export interface MonitorSnapshot {
  source: MonitorSource | null;
  connection: 'waiting' | 'live' | 'stale';
  lastFrameAt: number | null;
  frames: number;
  firmware: { name: string; version: string; bootedAt: number } | null;
  /** True once the firmware has identified itself with EVT BOOT (it then owns alerting/automation). */
  monitoringFirmware: boolean;
  metrics: MetricState[];
  conditions: ConditionRecord[];
  activeAlerts: AlertRecord[];
  alertHistory: AlertRecord[];
  commands: CommandRecord[];
  actuators: ActuatorState[];
  sensors: SensorState[];
  timeline: TimelineEvent[];
  /** Dashboard-detected conditions the firmware has not (yet) alerted on, or vice versa. */
  discrepancies: string[];
}

export interface MonitorOptions {
  /** No frame for this long → "stale" (device disconnected, hung or not streaming). */
  staleMs?: number;
  /** A sensor whose metrics are absent from this many consecutive frames is "missing". */
  missingFrames?: number;
  commandTimeoutMs?: number;
  historyPoints?: number;
}

const ACTUATOR_METRICS: Record<string, string> = { fan: 'FAN', valve: 'VALVE', buzzer: 'BUZZER' };

export class InfraMonitor {
  private readonly parser = new MonitorLineParser();
  private readonly opts: Required<MonitorOptions>;
  private source: MonitorSource | null = null;
  private seq = 0;
  private frames = 0;
  private lastFrameAt: number | null = null;
  private firmware: MonitorSnapshot['firmware'] = null;
  private readonly metrics = new Map<string, MetricState>();
  private readonly conditions: ConditionRecord[] = [];
  private readonly alerts: AlertRecord[] = [];
  private readonly commands: CommandRecord[] = [];
  private readonly actuators = new Map<string, ActuatorState>();
  private readonly sensors = new Map<string, SensorState>();
  private readonly absentFrames = new Map<string, number>();
  private readonly timeline: TimelineEvent[] = [];
  private readonly local = new Map<string, { warn?: number | null; crit?: number | null }>();
  private readonly device = new Map<string, number>();
  private framesSinceCondition = new Map<string, number>();

  constructor(options: MonitorOptions = {}) {
    this.opts = { staleMs: 5000, missingFrames: 3, commandTimeoutMs: 3000, historyPoints: 600, ...options };
  }

  /** Starts a fresh session for a new source; thresholds set locally are kept. */
  reset(source: MonitorSource | null): void {
    this.parser.reset();
    this.source = source;
    this.frames = 0;
    this.lastFrameAt = null;
    this.firmware = null;
    this.metrics.clear();
    this.conditions.length = 0;
    this.alerts.length = 0;
    this.commands.length = 0;
    this.actuators.clear();
    this.sensors.clear();
    this.absentFrames.clear();
    this.timeline.length = 0;
    this.device.clear();
    this.framesSinceCondition.clear();
  }

  get currentSource(): MonitorSource | null {
    return this.source;
  }

  /* ------------------------------ input ------------------------------ */

  /** Ingest one line of device output. Returns the parsed message (or null). */
  ingest(line: string, t: number): DeviceMessage | null {
    const msg = this.parser.parse(line);
    if (!msg) return null;
    switch (msg.type) {
      case 'frame':
        this.onFrame(msg.values, t);
        break;
      case 'boot':
        this.firmware = { name: msg.firmware, version: msg.version, bootedAt: t };
        // A reboot clears firmware-side alert state; close what was open.
        for (const a of this.alerts) if (a.clearedAt === null) a.clearedAt = t;
        this.push(t, 'device', 'info', `Firmware started: ${msg.firmware} ${msg.version}`.trim());
        break;
      case 'config': {
        this.device.set(msg.key, msg.value);
        const target = settingTarget(msg.key);
        const m = target ? this.metrics.get(target.metric) : undefined;
        if (m && target) m.thresholds = this.thresholdsFor(target.metric);
        break;
      }
      case 'alert':
        this.onAlert(msg.code, msg.severity, msg.value, t);
        break;
      case 'clear': {
        const open = this.alerts.find((a) => a.code === msg.code && a.clearedAt === null);
        if (open) {
          open.clearedAt = t;
          this.push(t, 'alert', 'ok', `Firmware cleared alert ${msg.code}`);
        }
        break;
      }
      case 'act': {
        const st = this.actuator(msg.actuator);
        st.on = msg.on;
        st.confirmedAt = t;
        st.reason = msg.reason;
        this.push(t, 'response', 'info', `Device switched ${msg.actuator} ${msg.on ? 'ON' : 'OFF'}${msg.reason ? ` (${msg.reason})` : ''}`);
        break;
      }
      case 'fault':
        this.setSensor(msg.sensor, 'fault', msg.reason, t);
        break;
      case 'restored':
        this.setSensor(msg.sensor, 'ok', null, t);
        break;
      case 'ack':
      case 'nak':
        this.onReply(msg, t);
        break;
      case 'info':
        this.push(t, 'device', 'info', msg.text);
        break;
    }
    return msg;
  }

  /** Records a command sent to the device and returns the exact text to transmit. */
  command(cmd: Parameters<typeof formatCommand>[0], t: number): string {
    const text = formatCommand(cmd);
    this.commands.push({ id: ++this.seq, text, sentAt: t, status: 'pending', reply: null, repliedAt: null });
    if (this.commands.length > 100) this.commands.splice(0, this.commands.length - 100);
    this.push(t, 'command', 'info', `Sent: ${text}`);
    return text;
  }

  /** Sets a threshold evaluated only by IoT-OS (not sent to the device). */
  setLocalThreshold(metric: string, level: 'warn' | 'crit', value: number | null): void {
    this.local.set(metric, { ...(this.local.get(metric) ?? {}), [level]: value });
    const m = this.metrics.get(metric);
    if (m) m.thresholds = this.thresholdsFor(metric);
  }

  /** Advances time-based state (stale stream, command timeouts). */
  tick(now: number): void {
    for (const c of this.commands) {
      if (c.status === 'pending' && now - c.sentAt > this.opts.commandTimeoutMs) {
        c.status = 'timeout';
        this.push(now, 'command', 'warning', `No reply to "${c.text}" within ${this.opts.commandTimeoutMs / 1000} s`);
      }
    }
  }

  /* ------------------------------ output ------------------------------ */

  snapshot(now: number): MonitorSnapshot {
    this.tick(now);
    const connection = this.lastFrameAt === null ? 'waiting' : now - this.lastFrameAt > this.opts.staleMs ? 'stale' : 'live';
    const order = (k: string) => {
      const i = METRICS.findIndex((m) => m.key === k);
      return i < 0 ? 1000 : i;
    };
    return {
      source: this.source,
      connection,
      lastFrameAt: this.lastFrameAt,
      frames: this.frames,
      firmware: this.firmware,
      monitoringFirmware: this.firmware !== null,
      metrics: [...this.metrics.values()].sort((a, b) => order(a.key) - order(b.key) || a.key.localeCompare(b.key)).map((m) => ({ ...m, thresholds: { ...m.thresholds }, history: m.history.slice() })),
      conditions: this.conditions.slice(-200).map((c) => ({ ...c })),
      activeAlerts: this.alerts.filter((a) => a.clearedAt === null).map((a) => ({ ...a })),
      alertHistory: this.alerts.slice(-200).map((a) => ({ ...a })),
      commands: this.commands.map((c) => ({ ...c })),
      actuators: [...this.actuators.values()].map((a) => ({ ...a })),
      sensors: [...this.sensors.values()].map((s) => ({ ...s })),
      timeline: this.timeline.slice(),
      discrepancies: this.discrepancies(),
    };
  }

  /** Compact, deterministic text for the AI context (MONITORING section). */
  summary(now: number): string {
    const s = this.snapshot(now);
    if (!s.source && s.frames === 0) return '';
    const iso = (t: number) => new Date(t).toISOString().slice(11, 19);
    const fmt = (m: MetricState) => (m.value === null ? 'n/a' : `${m.value.toFixed(m.decimals)}${m.unit ? ` ${m.unit}` : ''}`);
    const lines: string[] = [];
    lines.push(`Source: ${s.source ? `${s.source.label} — ${s.source.origin === 'hardware' ? 'REAL HARDWARE readings' : s.source.origin === 'wokwi' ? 'SIMULATED (Wokwi)' : 'SIMULATED (IoT-OS simulator)'}` : 'none'}`);
    lines.push(`Stream: ${s.connection}${s.lastFrameAt ? `, last frame ${((now - s.lastFrameAt) / 1000).toFixed(1)} s ago` : ''}, ${s.frames} frames`);
    lines.push(`Firmware: ${s.firmware ? `${s.firmware.name} ${s.firmware.version} (IoT-OS monitoring protocol)` : 'did not identify itself (no EVT BOOT seen) — plain telemetry only'}`);
    lines.push('Readings (value | warn/crit thresholds [origin] | dashboard level):');
    for (const m of s.metrics) {
      const th = m.kind === 'measurement' && (m.thresholds.warn !== null || m.thresholds.crit !== null) ? ` | warn ${m.thresholds.warn ?? '-'} / crit ${m.thresholds.crit ?? '-'} [${m.thresholds.origin}]` : '';
      lines.push(`- ${m.key} (${m.label}): ${m.kind === 'actuator' ? (m.value ? 'ON' : 'OFF') : fmt(m)}${th}${m.kind === 'measurement' ? ` | ${m.level}` : ''}`);
    }
    const faults = s.sensors.filter((x) => x.status !== 'ok');
    lines.push(`Sensor problems: ${faults.length ? faults.map((f) => `${f.name} ${f.status}${f.reason ? ` (${f.reason})` : ''} since ${iso(f.since)}`).join('; ') : 'none'}`);
    const conds = s.conditions.filter((c) => c.clearedAt === null);
    lines.push(`Detected by IoT-OS (active): ${conds.length ? conds.map((c) => `${c.code} ${c.level} at ${c.value} (threshold ${c.threshold})`).join('; ') : 'none'}`);
    lines.push(`Firmware alerts (active): ${s.activeAlerts.length ? s.activeAlerts.map((a) => `${a.code} ${a.severity}${a.value !== null ? ` ${a.value}` : ''} since ${iso(a.raisedAt)}`).join('; ') : 'none'}`);
    lines.push(`Actuators (confirmed by firmware): ${s.actuators.length ? s.actuators.map((a) => `${a.name} ${a.on === null ? 'unknown' : a.on ? 'ON' : 'OFF'}${a.confirmedAt ? ` @${iso(a.confirmedAt)}` : ' (from telemetry)'}`).join('; ') : 'none reported'}`);
    const cmds = s.commands.slice(-5);
    if (cmds.length) lines.push(`Recent commands: ${cmds.map((c) => `"${c.text}" ${c.status}${c.reply ? ` (${c.reply})` : ''}`).join('; ')}`);
    if (s.discrepancies.length) lines.push(`Discrepancies: ${s.discrepancies.join('; ')}`);
    const recent = s.timeline.slice(-15);
    if (recent.length) lines.push(`Recent events:\n${recent.map((e) => `  ${iso(e.t)} [${e.category}/${e.severity}] ${e.text}`).join('\n')}`);
    return lines.join('\n');
  }

  /* ----------------------------- internals ----------------------------- */

  private push(t: number, category: TimelineCategory, severity: TimelineEvent['severity'], text: string): void {
    this.timeline.push({ id: ++this.seq, t, category, severity, text });
    if (this.timeline.length > 500) this.timeline.splice(0, this.timeline.length - 500);
  }

  private thresholdsFor(metric: string): ThresholdState {
    const def = metricDef(metric);
    const local = this.local.get(metric);
    const dw = def.warnKey !== undefined ? this.device.get(def.warnKey) : undefined;
    const dc = def.critKey !== undefined ? this.device.get(def.critKey) : undefined;
    const fromDevice = dw !== undefined || dc !== undefined;
    const warn = local?.warn !== undefined ? local.warn : (dw ?? def.warn ?? null);
    const crit = local?.crit !== undefined ? local.crit : (dc ?? def.crit ?? null);
    const origin = local && (local.warn !== undefined || local.crit !== undefined) ? 'local' : fromDevice ? 'device' : 'default';
    return { warn, crit, origin };
  }

  private actuator(name: string): ActuatorState {
    let st = this.actuators.get(name);
    if (!st) {
      st = { name, on: null, confirmedAt: null, reason: null };
      this.actuators.set(name, st);
    }
    return st;
  }

  private setSensor(name: string, status: SensorState['status'], reason: string | null, t: number): void {
    const prev = this.sensors.get(name);
    if (prev?.status === status) return;
    this.sensors.set(name, { name, status, reason, since: t });
    if (status === 'ok') {
      if (prev) this.push(t, 'sensor', 'ok', `${name} sensor readings restored`);
    } else {
      this.push(t, 'sensor', 'warning', status === 'fault' ? `${name} sensor fault reported by firmware: ${reason}` : `${name} sensor readings missing from the last ${this.opts.missingFrames} frames — check wiring/power`);
    }
  }

  private onFrame(values: Record<string, number>, t: number): void {
    this.frames++;
    this.lastFrameAt = t;
    for (const [key, v] of Object.entries(values)) {
      if (!Number.isFinite(v)) continue;
      const def = metricDef(key);
      let m = this.metrics.get(key);
      if (!m) {
        m = {
          key,
          label: def.label,
          unit: def.unit,
          kind: def.kind,
          decimals: def.decimals,
          value: null,
          t: null,
          level: 'unknown',
          thresholds: this.thresholdsFor(key),
          settingKeys: { ...(def.warnKey ? { warn: def.warnKey } : {}), ...(def.critKey ? { crit: def.critKey } : {}) },
          history: [],
        };
        this.metrics.set(key, m);
      }
      m.value = v;
      m.t = t;
      m.thresholds = this.thresholdsFor(key);
      m.history.push({ t, v });
      if (m.history.length > this.opts.historyPoints) m.history.splice(0, m.history.length - this.opts.historyPoints);
      if (def.kind === 'actuator') {
        const st = this.actuator(ACTUATOR_METRICS[key] ?? key.toUpperCase());
        st.on = v >= 0.5;
      } else this.evaluate(m, t);
    }
    // Sensor presence: metrics seen before but absent now.
    const bySensor = new Map<string, boolean>();
    for (const m of this.metrics.values()) {
      const sensor = metricDef(m.key).sensor;
      if (!sensor) continue;
      bySensor.set(sensor, (bySensor.get(sensor) ?? false) || m.key in values);
    }
    for (const [sensor, present] of bySensor) {
      if (present) {
        this.absentFrames.set(sensor, 0);
        const st = this.sensors.get(sensor);
        if (!st) this.sensors.set(sensor, { name: sensor, status: 'ok', reason: null, since: t });
        else if (st.status === 'missing') this.setSensor(sensor, 'ok', null, t);
      } else {
        const n = (this.absentFrames.get(sensor) ?? 0) + 1;
        this.absentFrames.set(sensor, n);
        if (n >= this.opts.missingFrames && this.sensors.get(sensor)?.status !== 'fault') this.setSensor(sensor, 'missing', null, t);
      }
      for (const m of this.metrics.values()) if (metricDef(m.key).sensor === sensor && !present && !(m.key in values)) m.level = 'unknown';
    }
    for (const code of this.framesSinceCondition.keys()) this.framesSinceCondition.set(code, this.framesSinceCondition.get(code)! + 1);
  }

  private evaluate(m: MetricState, t: number): void {
    const v = m.value!;
    const { warn, crit } = m.thresholds;
    const code = CONDITION_CODES[m.key] ?? `${m.key.toUpperCase()}_HIGH`;
    const open = this.conditions.find((c) => c.metric === m.key && c.clearedAt === null);
    const hyst = metricDef(m.key).hysteresis;
    let level: Severity | null = null;
    if (crit !== null && v >= crit) level = 'critical';
    else if (warn !== null && v >= warn) level = 'warning';
    if (open) {
      // Hold a condition until the value falls below its threshold minus hysteresis.
      if (open.level === 'critical' && crit !== null && v > crit - hyst) level = 'critical';
      else if (!level) {
        const lowest = warn ?? crit;
        if (lowest !== null && v > lowest - hyst) level = warn === null ? 'critical' : 'warning';
      }
    }
    m.level = warn === null && crit === null ? 'normal' : (level ?? 'normal');
    if (level && (!open || open.level !== level)) {
      if (open) open.clearedAt = t;
      const threshold = level === 'critical' ? crit! : (warn ?? crit)!;
      this.conditions.push({ id: ++this.seq, metric: m.key, code, level, value: v, threshold, detectedAt: t, clearedAt: null });
      if (this.conditions.length > 400) this.conditions.splice(0, this.conditions.length - 400);
      this.framesSinceCondition.set(code, 0);
      this.push(t, 'condition', level, `Detected ${m.label} ${v.toFixed(m.decimals)}${m.unit ? ` ${m.unit}` : ''} ≥ ${level} threshold ${threshold}`);
    } else if (!level && open) {
      open.clearedAt = t;
      this.framesSinceCondition.delete(code);
      this.push(t, 'condition', 'ok', `${m.label} back to normal (${v.toFixed(m.decimals)}${m.unit ? ` ${m.unit}` : ''})`);
    }
  }

  private onAlert(code: string, severity: Severity, value: number | null, t: number): void {
    const open = this.alerts.find((a) => a.code === code && a.clearedAt === null);
    if (open && open.severity === severity) return;
    if (open) open.clearedAt = t;
    this.alerts.push({ id: ++this.seq, code, severity, value, raisedAt: t, clearedAt: null });
    if (this.alerts.length > 400) this.alerts.splice(0, this.alerts.length - 400);
    this.push(t, 'alert', severity, `Firmware raised ${severity.toUpperCase()} alert ${code}${value !== null ? ` (${value})` : ''}`);
  }

  private onReply(msg: Extract<DeviceMessage, { type: 'ack' | 'nak' }>, t: number): void {
    const words = msg.command.split(/\s+/);
    const verb = words[0]?.toUpperCase();
    const key = verb === 'SET' ? words[1] : undefined;
    const pending = this.commands.find((c) => {
      if (c.status !== 'pending' && c.status !== 'timeout') return false;
      const cw = c.text.split(/\s+/);
      return cw[0] === verb && (verb !== 'SET' || cw[1] === key) && (verb !== 'GET' || cw[1] === words[1]);
    });
    if (pending) {
      pending.status = msg.type === 'ack' ? 'acked' : 'rejected';
      pending.reply = msg.type === 'ack' ? 'ACK' : `NAK ${msg.reason}`;
      pending.repliedAt = t;
    }
    if (msg.type === 'ack' && verb === 'SET' && key) {
      const value = Number(words[2]);
      if (Number.isFinite(value)) {
        this.device.set(key, value);
        const target = settingTarget(key);
        if (target) {
          const m = this.metrics.get(target.metric);
          if (m) m.thresholds = this.thresholdsFor(target.metric);
        }
      }
    }
    this.push(t, 'response', msg.type === 'ack' ? 'ok' : 'warning', msg.type === 'ack' ? `Device acknowledged: ${msg.command}` : `Device rejected: ${msg.command} (${msg.reason})`);
  }

  private discrepancies(): string[] {
    if (!this.firmware) return [];
    const out: string[] = [];
    const activeAlerts = new Set(this.alerts.filter((a) => a.clearedAt === null).map((a) => a.code));
    for (const c of this.conditions) {
      if (c.clearedAt !== null) continue;
      const frames = this.framesSinceCondition.get(c.code) ?? 0;
      if (!activeAlerts.has(c.code) && frames >= 2) out.push(`IoT-OS detects ${c.code} (${c.level}) but the firmware has not raised an alert — thresholds may differ or the automation logic may be wrong`);
    }
    const activeConds = new Set(this.conditions.filter((c) => c.clearedAt === null).map((c) => c.code));
    for (const code of activeAlerts) {
      if (!activeConds.has(code) && Object.values(CONDITION_CODES).includes(code)) out.push(`Firmware reports ${code} but the readings received do not exceed the thresholds IoT-OS knows`);
    }
    return out;
  }
}
