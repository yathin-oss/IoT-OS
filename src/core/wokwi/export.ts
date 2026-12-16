import { buildGraph, derivePinMap } from '../circuit/graph';
import type { Circuit, ComponentInstance, HardwareModel } from '../project/schema';
import { getRegistry, type HardwareRegistry } from '../registry/registry';
import type { ComponentDefinition } from '../registry/types';

/**
 * Exports an IoT-OS circuit to a Wokwi project (diagram.json + wokwi.toml), for
 * the Wokwi VS Code extension or the Wokwi CLI.
 *
 * Formats follow the official documentation (docs.wokwi.com: diagram-format,
 * vscode/project-config, wokwi-ci/automation-scenarios) and the part pin names in
 * the wokwi-elements sources. Only parts whose pins were verified are mapped
 * natively. Sensors Wokwi has no model for are replaced by an explicitly labelled
 * STAND-IN control (a potentiometer for analog outputs, a slide switch for
 * digital outputs) that produces the same kind of signal on the same GPIO; the
 * mapping table returned here is shown to the user so nothing is passed off as
 * the real part.
 */

export const WOKWI_BOARDS: Record<string, { type: string; pin: (id: string) => string | null; ground: string; logicRail: string }> = {
  'esp32-devkit-v1': {
    type: 'wokwi-esp32-devkit-v1',
    pin(id) {
      const special: Record<string, string> = { GPIO36: 'VP', GPIO39: 'VN', GPIO16: 'RX2', GPIO17: 'TX2', GPIO3: 'RX0', GPIO1: 'TX0', '3V3': '3V3', VIN: 'VIN', GND: 'GND.1' };
      if (special[id]) return special[id]!;
      const m = /^GPIO(\d+)$/.exec(id);
      const header = ['13', '12', '14', '27', '26', '25', '33', '32', '35', '34', '15', '2', '4', '5', '18', '19', '21', '22', '23'];
      return m && header.includes(m[1]!) ? `D${m[1]}` : null;
    },
    ground: 'GND.1',
    logicRail: '3V3',
  },
};

export type WokwiMappingMode = 'native' | 'stand-in' | 'omitted';

export interface WokwiPartMapping {
  componentId: string;
  label: string;
  type: string;
  name: string;
  mode: WokwiMappingMode;
  wokwiType: string | null;
  note: string;
}

export interface WokwiExport {
  supported: boolean;
  reason: string | null;
  diagram: WokwiDiagram | null;
  mapping: WokwiPartMapping[];
  /** Wires that could not be represented (omitted parts, pins missing on the Wokwi board). */
  skippedWires: string[];
}

export interface WokwiDiagram {
  version: 1;
  author: string;
  editor: 'wokwi';
  parts: { type: string; id: string; top: number; left: number; rotate?: number; attrs: Record<string, string> }[];
  connections: [string, string, string, string[]][];
}

interface NativePart {
  type: string;
  pins: Record<string, string>;
  attrs?: (inst: ComponentInstance) => Record<string, string>;
}

const NATIVE: Record<string, NativePart> = {
  led: { type: 'wokwi-led', pins: { A: 'A', K: 'C' }, attrs: (i) => ({ color: String(i.props['color'] ?? 'red') }) },
  resistor: { type: 'wokwi-resistor', pins: { '1': '1', '2': '2' }, attrs: (i) => ({ value: String(i.props['resistance'] ?? 220) }) },
  dht22: {
    type: 'wokwi-dht22',
    pins: { VCC: 'VCC', DATA: 'SDA', GND: 'GND' },
    attrs: (i) => ({ temperature: String(i.props['temperature'] ?? 24), humidity: String(i.props['humidity'] ?? 55) }),
  },
  'relay-module': { type: 'wokwi-relay-module', pins: { VCC: 'VCC', GND: 'GND', IN: 'IN' } },
  'buzzer-active': { type: 'wokwi-buzzer', pins: { SIG: '2', GND: '1' } },
  'buzzer-passive': { type: 'wokwi-buzzer', pins: { SIG: '2', GND: '1' } },
  potentiometer: { type: 'wokwi-potentiometer', pins: { VCC: 'VCC', SIG: 'SIG', GND: 'GND' } },
};

/** Stand-in for a sensor: which of our pins carries the signal and what the control means. */
function standIn(def: ComponentDefinition): { kind: 'analog' | 'digital'; signal: string } | null {
  if (def.sim.model === 'analog-sensor' && def.sim.outputPin) return { kind: 'analog', signal: def.sim.outputPin };
  if (def.sim.model === 'digital-sensor' && def.sim.outputPin) return { kind: 'digital', signal: def.sim.outputPin };
  return null;
}

/** Control name used by the Wokwi automation scenario for a stand-in / native part. */
export function wokwiControl(type: string): string | null {
  if (type === 'wokwi-potentiometer') return 'position';
  return null;
}

export function exportWokwiDiagram(hardware: HardwareModel, circuit: Circuit, registry: HardwareRegistry = getRegistry()): WokwiExport {
  const boardMap = WOKWI_BOARDS[hardware.boardId];
  const board = registry.getBoard(hardware.boardId);
  if (!boardMap || !board) {
    return {
      supported: false,
      reason: `Wokwi export currently supports the ESP32 DevKit V1 only (its Wokwi pin names are verified). ${board?.name ?? hardware.boardId} is not mapped.`,
      diagram: null,
      mapping: [],
      skippedWires: [],
    };
  }
  const graph = buildGraph(circuit, board.id, registry);
  const pinMap = derivePinMap(graph);
  const parts: WokwiDiagram['parts'] = [{ type: boardMap.type, id: 'esp', top: 0, left: 0, attrs: {} }];
  const connections: WokwiDiagram['connections'] = [
    ['esp:TX0', '$serialMonitor:RX', '', []],
    ['esp:RX0', '$serialMonitor:TX', '', []],
  ];
  const mapping: WokwiPartMapping[] = [];
  const skippedWires: string[] = [];
  const omitted = new Set<string>();
  /** Resistors replaced by a direct connection (divider in front of an analog stand-in). */
  const bypassed = new Set<string>();
  const directSignal = new Map<string, string>();
  const pinOf = new Map<string, Record<string, string>>();

  const place = (inst: ComponentInstance) => ({ left: Math.round(inst.x + 260), top: Math.round(inst.y) });

  for (const inst of circuit.components) {
    const def = registry.getComponent(inst.type);
    const name = def?.name ?? inst.type;
    if (!def || !def.electrical) {
      omitted.add(inst.id);
      if (def && !def.electrical) continue;
      mapping.push({ componentId: inst.id, label: inst.label, type: inst.type, name, mode: 'omitted', wokwiType: null, note: 'Unknown component type' });
      continue;
    }
    const native = NATIVE[inst.type];
    if (native) {
      parts.push({ type: native.type, id: inst.id, ...place(inst), attrs: native.attrs?.(inst) ?? {} });
      pinOf.set(inst.id, native.pins);
      mapping.push({ componentId: inst.id, label: inst.label, type: inst.type, name, mode: 'native', wokwiType: native.type, note: inst.type === 'buzzer-active' ? 'Wokwi buzzer (it sounds while the pin is HIGH only if driven with a tone; the alarm state is visible in the serial log).' : '' });
      continue;
    }
    const si = standIn(def);
    if (si) {
      const binding = pinMap.find((b) => b.componentId === inst.id && b.componentPin === si.signal);
      if (!binding) {
        omitted.add(inst.id);
        mapping.push({ componentId: inst.id, label: inst.label, type: inst.type, name, mode: 'omitted', wokwiType: null, note: `${si.signal} is not wired to a GPIO` });
        continue;
      }
      const gpio = boardMap.pin(binding.boardPin.id);
      if (!gpio) {
        omitted.add(inst.id);
        mapping.push({ componentId: inst.id, label: inst.label, type: inst.type, name, mode: 'omitted', wokwiType: null, note: `${binding.boardPin.label} is not on the Wokwi board` });
        continue;
      }
      // Divider resistors in front of the GPIO are replaced by a direct connection: the
      // stand-in produces the voltage the ADC would see (Wokwi does not model analog dividers).
      let ratio = 1;
      if (binding.via) {
        bypassed.add(binding.via);
        const gpioNet = graph.netOf.get(`board:${binding.boardPin.id}`);
        const top = Number(graph.instances.get(binding.via)?.props['resistance'] ?? 0);
        for (const e of gpioNet?.endpoints ?? []) {
          if (e.kind !== 'component' || e.instance.id === binding.via || e.def.sim.model !== 'resistor') continue;
          const other = e.def.pins.find((p) => p.id !== e.pin.id)!;
          if (graph.netOf.get(`${e.instance.id}:${other.id}`)?.hasGround) {
            bypassed.add(e.instance.id);
            const bottom = Number(e.instance.props['resistance'] ?? 0);
            if (top > 0 && bottom > 0) ratio = bottom / (top + bottom);
          }
        }
      }
      directSignal.set(inst.id, `esp:${gpio}`);
      if (si.kind === 'analog') {
        // Initial position = the simulated stimulus default, as seen at the ADC (3.3 V full scale).
        const pd = def.props.find((p) => p.key === def.sim.stimulus);
        const raw = typeof inst.props[def.sim.stimulus ?? ''] === 'number' ? (inst.props[def.sim.stimulus ?? ''] as number) : Number(pd?.default ?? 0);
        const t = pd?.min !== undefined && pd.max !== undefined && pd.max > pd.min ? (raw - pd.min) / (pd.max - pd.min) : raw;
        // Stand-ins are powered from the logic rail; 'supply'-relative outputs scale with it.
        const [lo, hi] = def.sim.outputRange === 'supply' || !def.sim.outputRange ? [0, board.logicVoltage] : def.sim.outputRange;
        const volts = (lo + (hi - lo) * Math.max(0, Math.min(1, t))) * ratio;
        const value = Math.round(Math.max(0, Math.min(1, volts / board.logicVoltage)) * 1023);
        parts.push({ type: 'wokwi-potentiometer', id: inst.id, ...place(inst), attrs: { value: String(value) } });
        connections.push([`${inst.id}:VCC`, `esp:${boardMap.logicRail}`, 'red', []], [`${inst.id}:GND`, `esp:${boardMap.ground}`, 'black', []], [`${inst.id}:SIG`, `esp:${gpio}`, 'green', []]);
        mapping.push({
          componentId: inst.id,
          label: inst.label,
          type: inst.type,
          name,
          mode: 'stand-in',
          wokwiType: 'wokwi-potentiometer',
          note: `STAND-IN: Wokwi has no ${name}. A potentiometer drives ${gpio} with the voltage the ADC would see${binding.via ? ` after the ${binding.via.toUpperCase()} divider (bypassed; ratio ${ratio.toFixed(3)})` : ''}. Turn it to simulate ${def.sim.stimulus ?? 'the reading'}.`,
        });
      } else {
        parts.push({ type: 'wokwi-slide-switch', id: inst.id, ...place(inst), attrs: { value: '' } });
        connections.push([`${inst.id}:1`, `esp:${boardMap.ground}`, 'black', []], [`${inst.id}:3`, `esp:${boardMap.logicRail}`, 'red', []], [`${inst.id}:2`, `esp:${gpio}`, 'green', []]);
        mapping.push({ componentId: inst.id, label: inst.label, type: inst.type, name, mode: 'stand-in', wokwiType: 'wokwi-slide-switch', note: `STAND-IN: Wokwi has no ${name}. A slide switch drives ${gpio} LOW (left) or HIGH (right).` });
      }
      omitted.add(inst.id); // its own wires are replaced by the connections above
      continue;
    }
    omitted.add(inst.id);
    mapping.push({ componentId: inst.id, label: inst.label, type: inst.type, name, mode: 'omitted', wokwiType: null, note: def.sim.notes ? `Not exported: ${def.sim.notes}` : 'No verified Wokwi part mapping' });
  }
  for (const id of bypassed) {
    const inst = graph.instances.get(id)!;
    mapping.push({ componentId: id, label: inst.label, type: inst.type, name: 'Resistor', mode: 'omitted', wokwiType: null, note: 'Divider resistor bypassed (Wokwi resistors cannot be combined with analog parts)' });
    const pi = parts.findIndex((p) => p.id === id);
    if (pi >= 0) parts.splice(pi, 1);
    const mi = mapping.findIndex((m) => m.componentId === id && m.mode === 'native');
    if (mi >= 0) mapping.splice(mi, 1);
  }

  const endpoint = (node: string, pin: string): string | null => {
    if (node === 'board') {
      const canonical = registry.resolveBoardPin(board.id, pin);
      const p = canonical ? boardMap.pin(canonical.id) : null;
      return p ? `esp:${p}` : null;
    }
    if (omitted.has(node) || bypassed.has(node)) return null;
    const p = pinOf.get(node)?.[pin];
    return p ? `${node}:${p}` : null;
  };
  for (const w of circuit.wires) {
    // Stand-in and bypassed-divider wiring was already replaced above.
    if ([w.from.node, w.to.node].some((n) => directSignal.has(n) || bypassed.has(n))) continue;
    const a = endpoint(w.from.node, w.from.pin);
    const b = endpoint(w.to.node, w.to.pin);
    if (!a || !b) {
      skippedWires.push(`${w.from.node}.${w.from.pin} — ${w.to.node}.${w.to.pin}`);
      continue;
    }
    const color = a.endsWith('GND.1') || b.endsWith('GND.1') ? 'black' : /3V3|VIN/.test(a + b) ? 'red' : 'green';
    connections.push([a, b, color, []]);
  }

  return {
    supported: true,
    reason: null,
    diagram: { version: 1, author: 'IoT-OS', editor: 'wokwi', parts, connections },
    mapping,
    skippedWires,
  };
}

/** wokwi.toml for an arduino-cli build (paths relative to the project root, forward slashes). */
export function wokwiToml(firmware: string, elf: string | null): string {
  return [
    '# Generated by IoT-OS. Used by the Wokwi VS Code extension and wokwi-cli.',
    '# Build the project in IoT-OS first; these paths point at its arduino-cli output.',
    '[wokwi]',
    'version = 1',
    `firmware = '${firmware}'`,
    ...(elf ? [`elf = '${elf}'`] : []),
    '',
  ].join('\n');
}

/**
 * Automation scenario (wokwi-cli --scenario) that exercises the infra-monitor
 * firmware: humidity → ventilation fan, water leak → valve + alert, leak cleared.
 * Returns null when the circuit lacks the parts it needs.
 */
export function infraMonitorScenario(exp: WokwiExport): string | null {
  if (!exp.diagram) return null;
  const has = (id: string, type: string) => exp.diagram!.parts.some((p) => p.id === id && p.type === type);
  if (!has('dht1', 'wokwi-dht22') || !has('leak1', 'wokwi-potentiometer')) return null;
  return `# Generated by IoT-OS: verifies the Smart Infrastructure Monitor automation in Wokwi.
# Run: wokwi-cli . --scenario wokwi/infra-monitor.scenario.yaml --timeout 60000
# (Wokwi automation scenarios are an alpha feature of the Wokwi CLI.)
name: IoT-OS infrastructure monitor automation
version: 1
author: IoT-OS
steps:
  - wait-serial: 'EVT BOOT infra-monitor'
  # Environmental: humidity above HUM_WARN (80 %) must switch the ventilation fan on.
  - set-control:
      part-id: dht1
      name: humidity
      value: 92
  - wait-serial: 'EVT ALERT HUM_HIGH WARNING'
  - wait-serial: 'EVT ACT FAN ON HUM_HIGH'
  - set-control:
      part-id: dht1
      name: humidity
      value: 50
  - wait-serial: 'EVT CLEAR HUM_HIGH'
  - wait-serial: 'EVT ACT FAN OFF NORMAL'
  # Water leakage: sensor wet (stand-in potentiometer) -> critical alert, valve closed, buzzer.
  - set-control:
      part-id: leak1
      name: position
      value: 0.8
  - wait-serial: 'EVT ALERT LEAK CRITICAL'
  - wait-serial: 'EVT ACT VALVE ON LEAK'
  # Normal conditions restored -> alert cleared, valve reopened.
  - set-control:
      part-id: leak1
      name: position
      value: 0
  - wait-serial: 'EVT CLEAR LEAK'
  - wait-serial: 'EVT ACT VALVE OFF NORMAL'
`;
}
