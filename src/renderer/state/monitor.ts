import { create } from 'zustand';
import { InfraMonitor, type DataOrigin, type MonitorSnapshot } from '../../core/monitor/engine';
import type { formatCommand } from '../../core/monitor/protocol';
import { call, errorMessage } from '../api/client';
import { useProject } from './project';
import { useSerial } from './runtime';
import { useUi } from './ui';

/**
 * Renderer side of the infrastructure monitor. One InfraMonitor (core/monitor)
 * is fed from whichever stream is active:
 *   - 'hardware'  : the Serial Monitor connection (serial.data events) — REAL readings
 *   - 'simulator' : the in-app simulator's UART (ATmega328P firmware emulation) — SIMULATED
 *   - 'wokwi'     : stdout of a wokwi-cli run started from IoT-OS — SIMULATED
 * Commands go back over the same stream, one at a time (the next is sent after
 * an ACK/NAK/timeout) so a small UART buffer is never flooded.
 */

export type SourcePref = 'auto' | DataOrigin;
type Command = Parameters<typeof formatCommand>[0];

const engine = new InfraMonitor();
const IDLE_SWITCH_MS = 5000;
const lastLineAt: Record<DataOrigin, number> = { hardware: 0, simulator: 0, wokwi: 0 };
const partial: Record<DataOrigin, string> = { hardware: '', simulator: '', wokwi: '' };
const queue: Command[] = [];
let simSend: ((text: string) => void) | null = null;

interface MonitorState {
  pref: SourcePref;
  snapshot: MonitorSnapshot;
  wokwiProcessId: string | null;
  setPref(p: SourcePref): void;
  /** Feed complete lines from a source. */
  ingestLines(origin: DataOrigin, label: string, lines: { text: string; t?: number }[]): void;
  /** Feed a raw text chunk (simulator UART, process stdout). */
  ingestChunk(origin: DataOrigin, label: string, text: string): void;
  send(cmd: Command): void;
  setLocalThreshold(metric: string, level: 'warn' | 'crit', value: number | null): void;
  refresh(): void;
  clear(): void;
  setWokwiProcess(id: string | null): void;
  registerSimulatorSender(fn: ((text: string) => void) | null): void;
}

function thresholdsKey(): string | null {
  const root = useProject.getState().snapshot?.root;
  return root ? `iotos.monitor.thresholds.${root}` : null;
}

function loadLocalThresholds(): void {
  const key = thresholdsKey();
  if (!key) return;
  try {
    const raw = localStorage.getItem(key);
    const saved = raw ? (JSON.parse(raw) as Record<string, { warn?: number | null; crit?: number | null }>) : {};
    for (const [metric, t] of Object.entries(saved)) {
      if (t.warn !== undefined) engine.setLocalThreshold(metric, 'warn', t.warn);
      if (t.crit !== undefined) engine.setLocalThreshold(metric, 'crit', t.crit);
    }
  } catch {
    /* per-viewer convenience only */
  }
}

/** Monitoring summary for the Copilot context (empty when nothing is being monitored). */
export function monitoringSummary(): string {
  return engine.summary(Date.now());
}

export function canSendCommands(origin: DataOrigin | undefined): { ok: boolean; reason: string } {
  if (!origin) return { ok: false, reason: 'No active data source' };
  if (origin === 'wokwi') return { ok: false, reason: 'wokwi-cli runs non-interactively; use an automation scenario (or the Wokwi VS Code extension) to send input' };
  if (origin === 'hardware' && !useSerial.getState().status.open) return { ok: false, reason: 'Serial port is closed' };
  if (origin === 'simulator' && !simSend) return { ok: false, reason: 'Simulator is not running' };
  return { ok: true, reason: '' };
}

function transmit(text: string): void {
  const origin = engine.currentSource?.origin;
  if (origin === 'hardware') void call('serial.write', { data: text, lineEnding: 'lf' }).catch((err: unknown) => useUi.getState().toast('error', errorMessage(err)));
  else if (origin === 'simulator') simSend?.(`${text}\n`);
}

function pump(now: number): void {
  if (queue.length === 0) return;
  if (engine.snapshot(now).commands.some((c) => c.status === 'pending')) return;
  const next = queue.shift()!;
  transmit(engine.command(next, now));
}

export const useMonitor = create<MonitorState>((set, get) => ({
  pref: 'auto',
  snapshot: engine.snapshot(Date.now()),
  wokwiProcessId: null,
  setPref(pref) {
    set({ pref });
    const cur = engine.currentSource?.origin;
    if (pref !== 'auto' && cur && cur !== pref) {
      engine.reset(null);
      loadLocalThresholds();
    }
    get().refresh();
  },
  ingestLines(origin, label, lines) {
    if (lines.length === 0) return;
    const now = Date.now();
    lastLineAt[origin] = now;
    const pref = get().pref;
    if (pref !== 'auto' && pref !== origin) return;
    const cur = engine.currentSource;
    if (!cur || cur.origin !== origin) {
      // Auto mode switches only when the current source has gone quiet.
      if (cur && pref === 'auto' && now - lastLineAt[cur.origin] < IDLE_SWITCH_MS) return;
      queue.length = 0;
      engine.reset({ origin, label });
      loadLocalThresholds();
    }
    for (const l of lines) engine.ingest(l.text, l.t ?? now);
    pump(now);
  },
  ingestChunk(origin, label, text) {
    const all = partial[origin] + text;
    const parts = all.split('\n');
    partial[origin] = parts.pop() ?? '';
    if (partial[origin].length > 4096) partial[origin] = '';
    get().ingestLines(
      origin,
      label,
      parts.map((p) => ({ text: p.replace(/\r$/, '') })),
    );
  },
  send(cmd) {
    const check = canSendCommands(engine.currentSource?.origin);
    if (!check.ok) {
      useUi.getState().toast('warning', check.reason);
      return;
    }
    queue.push(cmd);
    pump(Date.now());
    get().refresh();
  },
  setLocalThreshold(metric, level, value) {
    engine.setLocalThreshold(metric, level, value);
    const key = thresholdsKey();
    if (key) {
      try {
        const saved = JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, Record<string, number | null>>;
        saved[metric] = { ...(saved[metric] ?? {}), [level]: value };
        localStorage.setItem(key, JSON.stringify(saved));
      } catch {
        /* ignore */
      }
    }
    get().refresh();
  },
  refresh() {
    const now = Date.now();
    pump(now);
    set({ snapshot: engine.snapshot(now) });
  },
  clear() {
    queue.length = 0;
    engine.reset(null);
    loadLocalThresholds();
    get().refresh();
  },
  setWokwiProcess(id) {
    set({ wokwiProcessId: id });
    partial.wokwi = '';
  },
  registerSimulatorSender(fn) {
    simSend = fn;
  },
}));

/** Serial stream label for the active port. */
export function serialLabel(): string {
  const st = useSerial.getState().status;
  return st.port ? `${st.port} @ ${st.baud ?? '?'} baud` : 'Serial port';
}
