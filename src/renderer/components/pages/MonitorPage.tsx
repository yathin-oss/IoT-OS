import { Activity, AlertTriangle, BellOff, Bot, CircuitBoard, Cloud, ExternalLink, Play, RefreshCw, Square, Trash2, Usb } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { WokwiStatus } from '../../../core/ipc/contract';
import type { MetricState, MonitorSnapshot, TimelineEvent } from '../../../core/monitor/engine';
import { call, errorMessage } from '../../api/client';
import { MONITOR_AI, runCommand } from '../../commands';
import { canSendCommands, useMonitor, type SourcePref } from '../../state/monitor';
import { useProject } from '../../state/project';
import { useAi, useApp, useBuild, useSerial } from '../../state/runtime';
import { useUi } from '../../state/ui';
import { useSim } from '../simulator/simStore';

const time = (t: number | null) => (t ? new Date(t).toLocaleTimeString() : '—');
const LEVEL_BADGE: Record<string, string> = { normal: 'ok', warning: 'warn', critical: 'err', unknown: '' };
const SEV_BADGE: Record<TimelineEvent['severity'], string> = { info: 'info', ok: 'ok', warning: 'warn', critical: 'err' };

function originBadge(snap: MonitorSnapshot) {
  if (!snap.source) return <span className="badge">no source</span>;
  if (snap.source.origin === 'hardware') return <span className="badge ok" data-testid="monitor-origin">REAL HARDWARE</span>;
  return (
    <span className="badge warn" data-testid="monitor-origin">
      SIMULATED · {snap.source.origin === 'wokwi' ? 'Wokwi' : 'IoT-OS simulator'}
    </span>
  );
}

function Sparkline({ m }: { m: MetricState }) {
  const pts = m.history.slice(-120);
  if (pts.length < 2) return <svg className="mon-spark" />;
  const vals = pts.map((p) => p.v);
  const lines = [m.thresholds.warn, m.thresholds.crit].filter((x): x is number => x !== null);
  const lo = Math.min(...vals, ...lines);
  const hi = Math.max(...vals, ...lines);
  const span = hi - lo || 1;
  const t0 = pts[0]!.t;
  const tspan = pts.at(-1)!.t - t0 || 1;
  const x = (t: number) => ((t - t0) / tspan) * 100;
  const y = (v: number) => 28 - ((v - lo) / span) * 26;
  return (
    <svg className="mon-spark" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden>
      {m.thresholds.warn !== null && <line x1={0} x2={100} y1={y(m.thresholds.warn)} y2={y(m.thresholds.warn)} style={{ stroke: 'var(--warn)' }} strokeDasharray="2 2" strokeWidth={0.6} />}
      {m.thresholds.crit !== null && <line x1={0} x2={100} y1={y(m.thresholds.crit)} y2={y(m.thresholds.crit)} style={{ stroke: 'var(--err)' }} strokeDasharray="2 2" strokeWidth={0.6} />}
      <polyline fill="none" style={{ stroke: 'var(--accent)' }} strokeWidth={1.2} vectorEffect="non-scaling-stroke" points={pts.map((p) => `${x(p.t)},${y(p.v)}`).join(' ')} />
    </svg>
  );
}

function MetricCard({ m }: { m: MetricState }) {
  return (
    <div className={`card mon-card lvl-${m.level}`} data-testid={`metric-${m.key}`} data-level={m.level}>
      <div className="row">
        <span className="grow muted">{m.label}</span>
        <span className={`badge ${LEVEL_BADGE[m.level]}`}>{m.level}</span>
      </div>
      <div className="mon-value">
        {m.value === null || m.level === 'unknown' ? '—' : m.value.toFixed(m.decimals)}
        <span className="faint"> {m.unit}</span>
      </div>
      <Sparkline m={m} />
      <div className="faint" style={{ fontSize: 11 }}>
        {m.thresholds.warn !== null && `warn ≥ ${m.thresholds.warn} `}
        {m.thresholds.crit !== null && `crit ≥ ${m.thresholds.crit} `}
        {(m.thresholds.warn !== null || m.thresholds.crit !== null) && `(${m.thresholds.origin})`}
      </div>
    </div>
  );
}

function ThresholdRow({ m, snap }: { m: MetricState; snap: MonitorSnapshot }) {
  const { send, setLocalThreshold } = useMonitor();
  const [warn, setWarn] = useState(m.thresholds.warn?.toString() ?? '');
  const [crit, setCrit] = useState(m.thresholds.crit?.toString() ?? '');
  useEffect(() => setWarn(m.thresholds.warn?.toString() ?? ''), [m.thresholds.warn]);
  useEffect(() => setCrit(m.thresholds.crit?.toString() ?? ''), [m.thresholds.crit]);
  const device = snap.monitoringFirmware && canSendCommands(snap.source?.origin).ok;
  const apply = () => {
    for (const [level, text] of [
      ['warn', warn],
      ['crit', crit],
    ] as const) {
      const value = text.trim() === '' ? null : Number(text);
      if (value !== null && !Number.isFinite(value)) return useUi.getState().toast('warning', `${m.label}: "${text}" is not a number`);
      if (value === m.thresholds[level]) continue;
      const key = m.settingKeys[level];
      if (key && device && value !== null) send({ kind: 'set', key, value });
      else setLocalThreshold(m.key, level, value);
    }
  };
  return (
    <tr>
      <td>
        {m.label} <span className="faint">{m.unit}</span>
      </td>
      <td>
        <input className="input mon-num" value={warn} onChange={(e) => setWarn(e.target.value)} data-testid={`threshold-${m.key}-warn`} aria-label={`${m.label} warning threshold`} />
      </td>
      <td>
        <input className="input mon-num" value={crit} onChange={(e) => setCrit(e.target.value)} data-testid={`threshold-${m.key}-crit`} aria-label={`${m.label} critical threshold`} />
      </td>
      <td className="faint">{[m.settingKeys.warn, m.settingKeys.crit].filter(Boolean).join(', ') || 'IoT-OS only'}</td>
      <td>
        <span className="badge">{m.thresholds.origin}</span>
      </td>
      <td>
        <button className="btn sm" onClick={apply} data-testid={`threshold-apply-${m.key}`} title={device && (m.settingKeys.warn || m.settingKeys.crit) ? 'Sends SET to the device; the new value applies when it acknowledges' : 'Evaluated by IoT-OS only'}>
          {device && (m.settingKeys.warn || m.settingKeys.crit) ? 'Send to device' : 'Apply locally'}
        </button>
      </td>
    </tr>
  );
}

function WokwiPanel() {
  const snapshot = useProject((s) => s.snapshot);
  const settings = useApp((s) => s.settings);
  const lastBuild = useBuild((s) => s.last);
  const { wokwiProcessId, setWokwiProcess, setPref } = useMonitor();
  const [st, setSt] = useState<WokwiStatus | null>(null);
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const reload = () =>
    call('wokwi.status')
      .then((s) => {
        setSt(s);
        setError(null);
      })
      .catch((e: unknown) => setError(errorMessage(e)));
  useEffect(() => {
    if (snapshot) void reload();
  }, [snapshot?.root, snapshot?.circuit, lastBuild, wokwiProcessId, settings?.wokwi.hasToken]);
  if (!snapshot) return null;
  const run = async (scenario: boolean) => {
    try {
      setPref('wokwi');
      const { processId } = await call('wokwi.run', { scenario, timeoutMs: scenario ? 120_000 : 300_000 });
      setWokwiProcess(processId);
      useUi.getState().toast('info', scenario ? 'Wokwi automation scenario started' : 'Wokwi simulation started');
    } catch (e) {
      useUi.getState().toast('error', errorMessage(e));
    }
    void reload();
  };
  const generate = async () => {
    try {
      const p = await call('wokwi.generate');
      if (p) useUi.getState().openTab({ id: `proposal:${p.id}`, kind: 'proposal', title: 'Wokwi files', proposalId: p.id });
    } catch (e) {
      useUi.getState().toast('error', errorMessage(e));
    }
  };
  return (
    <div className="card mon-section" data-testid="wokwi-panel">
      <div className="section-title">
        <Cloud size={13} /> Wokwi simulation (ESP32)
        <span className="spacer" />
        <button className="icon-btn" title="Refresh" onClick={() => void reload()}>
          <RefreshCw size={12} />
        </button>
      </div>
      {error && <div className="empty">{error}</div>}
      {st && !st.board.supported && <div className="empty">{st.board.reason}</div>}
      {st?.board.supported && (
        <div style={{ padding: '0 12px 10px' }}>
          <div className="kv" style={{ padding: 0 }}>
            <span className="k">Wokwi files</span>
            <span>{st.files.diagram && st.files.toml ? `diagram.json + wokwi.toml${st.files.scenario ? ' + automation scenario' : ''}` : 'not generated'}</span>
            <span className="k">Firmware</span>
            <span>{st.firmware ? `${st.firmware.path}${st.firmware.stale ? ' — sources changed, rebuild' : ''}` : 'no successful build — Build first'}</span>
            <span className="k">wokwi-cli</span>
            <span>{st.cli.installed ? st.cli.path : <span className="muted">not installed — {st.cli.install}</span>}</span>
            <span className="k">CI token</span>
            <span>{st.tokenConfigured ? 'configured' : 'not set (Wokwi CI dashboard → token, or WOKWI_CLI_TOKEN)'}</span>
          </div>
          <div className="row" style={{ flexWrap: 'wrap', marginTop: 8 }}>
            <button className="btn sm" onClick={() => void generate()} data-testid="wokwi-generate">
              <CircuitBoard size={12} /> Generate Wokwi files
            </button>
            {st.running || wokwiProcessId ? (
              <button className="btn sm" onClick={() => void call('wokwi.stop').then(reload)}>
                <Square size={12} /> Stop Wokwi
              </button>
            ) : (
              <>
                <button className="btn sm primary" disabled={!st.cli.installed || !st.tokenConfigured || !st.firmware || !st.files.toml} onClick={() => void run(false)}>
                  <Play size={12} /> Run in Wokwi
                </button>
                <button className="btn sm" disabled={!st.cli.installed || !st.tokenConfigured || !st.firmware || !st.files.scenario} onClick={() => void run(true)} title="Runs the generated automation scenario and fails if the expected serial events do not appear">
                  <Play size={12} /> Run automation test
                </button>
              </>
            )}
            <button className="btn sm ghost" onClick={() => void call('app.openExternal', { url: 'https://docs.wokwi.com/' })}>
              <ExternalLink size={12} /> Wokwi docs
            </button>
          </div>
          {!st.tokenConfigured && (
            <div className="row" style={{ marginTop: 8 }}>
              <input className="input grow" type="password" placeholder="Wokwi CI token (wok_…)" value={token} onChange={(e) => setToken(e.target.value)} aria-label="Wokwi CI token" />
              <button
                className="btn sm"
                disabled={token.trim().length < 10}
                onClick={() =>
                  void call('settings.setWokwiToken', { token })
                    .then((s) => {
                      useApp.setState({ settings: s });
                      setToken('');
                    })
                    .catch((e: unknown) => useUi.getState().toast('error', errorMessage(e)))
                }
              >
                Save token
              </button>
            </div>
          )}
          <p className="faint" style={{ fontSize: 11, margin: '8px 0 4px' }}>
            Without the CLI: open this project folder in VS Code with the Wokwi extension (it reads wokwi.toml and diagram.json). Part mapping:
          </p>
          <table className="table">
            <tbody>
              {st.mapping.map((m) => (
                <tr key={m.componentId}>
                  <td>{m.label}</td>
                  <td>
                    <span className={`badge ${m.mode === 'native' ? 'ok' : m.mode === 'stand-in' ? 'warn' : ''}`}>{m.mode}</span>
                  </td>
                  <td className="muted">{m.wokwiType ?? '—'}</td>
                  <td className="faint">{m.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function MonitorPage() {
  const { snapshot: snap, pref, setPref, refresh, clear, send } = useMonitor();
  const project = useProject((s) => s.snapshot);
  const serialOpen = useSerial((s) => s.status.open);
  const simRunning = useSim((s) => s.running);
  const aiReady = useAi((s) => !!s.status?.configured && !s.busy);
  useEffect(() => {
    const id = setInterval(refresh, 500);
    return () => clearInterval(id);
  }, [refresh]);

  const measurements = snap.metrics.filter((m) => m.kind === 'measurement');
  const actuators = snap.metrics.filter((m) => m.kind === 'actuator');
  const activeConditions = snap.conditions.filter((c) => c.clearedAt === null);
  const sendCheck = canSendCommands(snap.source?.origin);

  return (
    <div className="page" data-testid="monitor-page">
      <div className="page-inner" style={{ maxWidth: 1280 }}>
        <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap' }}>
          <Activity size={18} />
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>Infrastructure Monitor</h2>
          {originBadge(snap)}
          <span className={`badge ${snap.connection === 'live' ? 'ok' : snap.connection === 'stale' ? 'err' : ''}`} data-testid="monitor-connection">
            {snap.connection === 'live' ? 'live' : snap.connection === 'stale' ? 'no data — device disconnected or not reporting' : 'waiting for data'}
          </span>
          <span className="spacer" />
          <span className="faint" style={{ fontSize: 12 }}>
            {snap.source?.label ?? ''} {snap.firmware ? `· ${snap.firmware.name} ${snap.firmware.version}` : snap.frames ? '· plain telemetry' : ''} · {snap.frames} frames
          </span>
          <select className="select" value={pref} onChange={(e) => setPref(e.target.value as SourcePref)} aria-label="Data source" data-testid="monitor-source">
            <option value="auto">Source: auto</option>
            <option value="hardware">Serial (hardware)</option>
            <option value="simulator">IoT-OS simulator</option>
            <option value="wokwi">Wokwi</option>
          </select>
          <button className="icon-btn" title="Clear monitoring session" onClick={clear}>
            <Trash2 size={13} />
          </button>
        </div>

        {snap.frames === 0 && (
          <div className="card empty" style={{ marginBottom: 12 }}>
            <h4>No telemetry yet</h4>
            The monitor reads <code>name:value</code> telemetry and <code>EVT …</code> events from whichever stream is active. Start one:
            <div className="row" style={{ marginTop: 8, flexWrap: 'wrap' }}>
              <button className="btn sm" disabled={serialOpen} onClick={() => runCommand('serial.open')}>
                <Usb size={12} /> {serialOpen ? 'Serial open — waiting for data' : 'Open serial (real device)'}
              </button>
              <button className="btn sm" disabled={!project || simRunning} onClick={() => useUi.getState().setActivity('simulator')}>
                <CircuitBoard size={12} /> {simRunning ? 'Simulator running' : 'Run the in-app simulator (Uno/Nano)'}
              </button>
              <span className="faint">or run the ESP32 firmware in Wokwi below.</span>
            </div>
            {!project && <p className="faint">Tip: create a project from the “Smart Infrastructure Monitor” template.</p>}
          </div>
        )}

        {snap.discrepancies.length > 0 && (
          <div className="card mon-section mon-warn" data-testid="monitor-discrepancies">
            {snap.discrepancies.map((d) => (
              <div key={d} className="row">
                <AlertTriangle size={13} style={{ color: 'var(--warn)' }} /> {d}
              </div>
            ))}
          </div>
        )}

        <div className="mon-grid">
          {measurements.map((m) => (
            <MetricCard key={m.key} m={m} />
          ))}
        </div>

        <div className="mon-cols">
          <div className="card mon-section">
            <div className="section-title">Actuators (firmware-reported)</div>
            {actuators.length === 0 && snap.actuators.length === 0 && <div className="empty">No actuator states reported.</div>}
            {snap.actuators.map((a) => (
              <div key={a.name} className="list-row" data-testid={`actuator-${a.name}`} data-on={a.on ? '1' : '0'}>
                <span className={`badge ${a.on ? 'warn' : ''}`}>{a.on === null ? '?' : a.on ? 'ON' : 'OFF'}</span>
                <span className="grow">{a.name}</span>
                <span className="faint" style={{ fontSize: 11 }}>{a.confirmedAt ? `confirmed ${time(a.confirmedAt)}${a.reason ? ` · ${a.reason}` : ''}` : 'from telemetry'}</span>
              </div>
            ))}
            <div className="section-title">Sensors</div>
            {snap.sensors.length === 0 && <div className="empty">No sensor data yet.</div>}
            {snap.sensors.map((s) => (
              <div key={s.name} className="list-row" data-testid={`sensor-${s.name}`}>
                <span className={`badge ${s.status === 'ok' ? 'ok' : 'err'}`}>{s.status}</span>
                <span className="grow">{s.name}</span>
                <span className="faint" style={{ fontSize: 11 }}>
                  {s.reason ?? ''} {s.status !== 'ok' ? `since ${time(s.since)}` : ''}
                </span>
              </div>
            ))}
          </div>

          <div className="card mon-section">
            <div className="section-title">Detected by IoT-OS</div>
            <div data-testid="monitor-conditions">
              {activeConditions.length === 0 && <div className="empty">No threshold exceeded.</div>}
              {activeConditions.map((c) => (
                <div key={c.id} className="list-row">
                  <span className={`badge ${c.level === 'critical' ? 'err' : 'warn'}`}>{c.level}</span>
                  <span className="grow">{c.code}</span>
                  <span className="faint" style={{ fontSize: 11 }}>
                    {c.value} ≥ {c.threshold} · {time(c.detectedAt)}
                  </span>
                </div>
              ))}
            </div>
            <div className="section-title">Firmware alerts</div>
            <div data-testid="monitor-alerts">
              {snap.alertHistory.length === 0 && <div className="empty">{snap.monitoringFirmware ? 'No alerts raised.' : 'The firmware does not send EVT ALERT events.'}</div>}
              {[...snap.alertHistory].reverse().slice(0, 12).map((a) => (
                <div key={a.id} className="list-row" data-active={a.clearedAt === null ? '1' : '0'}>
                  <span className={`badge ${a.clearedAt !== null ? 'ok' : a.severity === 'critical' ? 'err' : 'warn'}`}>{a.clearedAt !== null ? 'cleared' : a.severity}</span>
                  <span className="grow">{a.code}</span>
                  <span className="faint" style={{ fontSize: 11 }}>
                    {time(a.raisedAt)}
                    {a.clearedAt !== null ? ` → ${time(a.clearedAt)}` : ''}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="card mon-section">
            <div className="section-title">
              Commands sent
              <span className="spacer" />
              <button className="btn sm ghost" disabled={!sendCheck.ok || !snap.monitoringFirmware} title={sendCheck.reason || 'Ask the device for its thresholds'} onClick={() => send({ kind: 'get-config' })}>
                <RefreshCw size={11} /> Read config
              </button>
              <button className="btn sm ghost" disabled={!sendCheck.ok || !snap.monitoringFirmware} title={sendCheck.reason || 'Silence the leak buzzer (valve stays closed)'} onClick={() => send({ kind: 'mute' })} data-testid="monitor-mute">
                <BellOff size={11} /> Mute
              </button>
            </div>
            <div data-testid="monitor-commands">
              {snap.commands.length === 0 && <div className="empty">{sendCheck.ok ? 'No commands sent.' : `Commands unavailable: ${sendCheck.reason}.`}</div>}
              {[...snap.commands].reverse().slice(0, 10).map((c) => (
                <div key={c.id} className="list-row">
                  <span className={`badge ${c.status === 'acked' ? 'ok' : c.status === 'pending' ? 'info' : 'err'}`}>{c.status}</span>
                  <code className="grow">{c.text}</code>
                  <span className="faint" style={{ fontSize: 11 }}>{c.reply ?? time(c.sentAt)}</span>
                </div>
              ))}
            </div>
          </div>
        </div>

        {measurements.length > 0 && (
          <div className="card mon-section">
            <div className="section-title">Thresholds</div>
            <table className="table">
              <thead>
                <tr>
                  <th>Metric</th>
                  <th>Warning ≥</th>
                  <th>Critical ≥</th>
                  <th>Device setting</th>
                  <th>Source</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {measurements.map((m) => (
                  <ThresholdRow key={m.key} m={m} snap={snap} />
                ))}
              </tbody>
            </table>
            <p className="faint" style={{ fontSize: 11, margin: '6px 10px' }}>
              Device thresholds change only when the firmware acknowledges (ACK). Runtime changes last until reset; edit include/thresholds.h to make them permanent. “Apply locally” thresholds are evaluated by IoT-OS only and never change firmware behaviour.
            </p>
          </div>
        )}

        <div className="mon-cols two">
          <div className="card mon-section">
            <div className="section-title">Event timeline</div>
            <div className="mon-timeline" data-testid="monitor-timeline">
              {snap.timeline.length === 0 && <div className="empty">No events yet.</div>}
              {[...snap.timeline].reverse().slice(0, 150).map((e) => (
                <div key={e.id} className="list-row" style={{ fontSize: 12 }}>
                  <span className="faint mono">{time(e.t)}</span>
                  <span className={`badge ${SEV_BADGE[e.severity]}`}>{e.category}</span>
                  <span className="grow">{e.text}</span>
                </div>
              ))}
            </div>
          </div>
          <div className="col">
            <div className="card mon-section">
              <div className="section-title">
                <Bot size={13} /> Copilot
              </div>
              <div className="row" style={{ flexWrap: 'wrap', padding: '0 10px 10px' }}>
                {MONITOR_AI.map((a) => (
                  <button key={a.id} className="btn sm" disabled={!aiReady || !project} onClick={() => runCommand(a.id)} title={a.title}>
                    {a.label}
                  </button>
                ))}
              </div>
              <p className="faint" style={{ fontSize: 11, margin: '0 10px 10px' }}>
                The Copilot receives this monitor's summary (labelled real or simulated) with the circuit and firmware. Firmware changes come back as reviewable proposals.
              </p>
            </div>
            <WokwiPanel />
          </div>
        </div>
      </div>
    </div>
  );
}

/** Compact side-bar view for the Monitor activity. */
export function MonitorSideView() {
  const snap = useMonitor((s) => s.snapshot);
  const active = snap.alertHistory.filter((a) => a.clearedAt === null);
  return (
    <>
      <div className="sidebar-head">Monitor</div>
      <div className="sidebar-body">
        <div className="kv">
          <span className="k">Source</span>
          <span>{snap.source ? (snap.source.origin === 'hardware' ? 'Real hardware' : `Simulated (${snap.source.origin === 'wokwi' ? 'Wokwi' : 'IoT-OS'})`) : '—'}</span>
          <span className="k">Stream</span>
          <span>{snap.connection}</span>
          <span className="k">Active alerts</span>
          <span>{active.length}</span>
        </div>
        {active.map((a) => (
          <div key={a.id} className="list-row">
            <span className={`badge ${a.severity === 'critical' ? 'err' : 'warn'}`}>{a.severity}</span> {a.code}
          </div>
        ))}
        <div style={{ padding: 10 }}>
          <button className="btn sm" onClick={() => useUi.getState().openTab({ id: 'monitor', kind: 'monitor', title: 'Monitor' })}>
            Open dashboard
          </button>
        </div>
      </div>
    </>
  );
}
