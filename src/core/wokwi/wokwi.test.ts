import { describe, expect, it } from 'vitest';
import { buildProject } from '../project/factory';
import { templateSpec } from '../templates/templates';
import { exportWokwiDiagram, infraMonitorScenario, wokwiToml } from './export';

const ctx = { id: 'test-project-0001', now: '2026-01-01T00:00:00.000Z' };

describe('Wokwi export', () => {
  const p = buildProject(templateSpec('infra-monitor', 'Infra', 'esp32-devkit-v1', 'arduino-cpp'), ctx);
  const exp = exportWokwiDiagram(p.hardware, p.circuit);

  it('maps verified parts natively and labels stand-ins explicitly', () => {
    expect(exp.supported).toBe(true);
    const mode = Object.fromEntries(exp.mapping.map((m) => [m.componentId, `${m.mode}:${m.wokwiType}`]));
    expect(mode).toMatchObject({
      dht1: 'native:wokwi-dht22',
      fan1: 'native:wokwi-relay-module',
      valve1: 'native:wokwi-relay-module',
      buzzer1: 'native:wokwi-buzzer',
      alarm1: 'native:wokwi-led',
      r1: 'native:wokwi-resistor',
      leak1: 'stand-in:wokwi-potentiometer',
      current1: 'stand-in:wokwi-potentiometer',
      rdiv1: 'omitted:null',
      rdiv2: 'omitted:null',
    });
    expect(exp.mapping.find((m) => m.componentId === 'leak1')!.note).toMatch(/^STAND-IN: Wokwi has no Water Leak/);
    expect(exp.diagram!.parts.map((x) => x.id)).not.toContain('rdiv1');
    expect(exp.skippedWires).toEqual([]);
  });

  it('wires pins with Wokwi names and keeps circuit-to-firmware pin assignments', () => {
    const norm = (x: string) => x.split('=').sort().join('=');
    const c = exp.diagram!.connections.map(([a, b]) => norm(`${a}=${b}`));
    const want = [
        'esp:D4=dht1:SDA', // DHT1_PIN 4
        'dht1:GND=esp:GND.1',
        'fan1:IN=esp:D26',
        'valve1:IN=esp:D27',
        'esp:D25=buzzer1:2',
        'esp:D33=r1:1',
        'r1:2=alarm1:A',
        'alarm1:C=esp:GND.1',
        'leak1:SIG=esp:D34',
        'current1:SIG=esp:D35', // divider bypassed: direct to the ADC pin
        'current1:VCC=esp:3V3',
        'esp:TX0=$serialMonitor:RX',
    ].map(norm);
    for (const w of want) expect(c).toContain(w);
    // Zero current at the ADC after the 2/3 divider: 2.5 V × 2/3 = 1.667 V of 3.3 V.
    expect(exp.diagram!.parts.find((x) => x.id === 'current1')!.attrs['value']).toBe(String(Math.round((2.5 * (2 / 3)) / 3.3 * 1023)));
    expect(exp.diagram!.parts.find((x) => x.id === 'leak1')!.attrs['value']).toBe('0');
    expect(exp.diagram).toMatchObject({ version: 1, editor: 'wokwi' });
  });

  it('generates wokwi.toml and an automation scenario', () => {
    expect(wokwiToml('.iotos/build/out/sketch.ino.merged.bin', '.iotos/build/out/sketch.ino.elf')).toContain("firmware = '.iotos/build/out/sketch.ino.merged.bin'");
    const sc = infraMonitorScenario(exp)!;
    expect(sc).toMatch(/part-id: dht1\n\s+name: humidity/);
    expect(sc).toContain("wait-serial: 'EVT ACT VALVE ON LEAK'");
  });

  it('refuses boards without verified Wokwi pin names', () => {
    const uno = buildProject(templateSpec('infra-monitor', 'Infra', 'arduino-uno-r3', 'arduino-cpp'), ctx);
    const r = exportWokwiDiagram(uno.hardware, uno.circuit);
    expect(r.supported).toBe(false);
    expect(r.reason).toMatch(/ESP32 DevKit V1 only/);
  });

  it('omits parts without a verified mapping and reports their wires', () => {
    const plant = buildProject(templateSpec('plant-monitor', 'Plant', 'esp32-devkit-v1', 'arduino-cpp'), ctx);
    const r = exportWokwiDiagram(plant.hardware, plant.circuit);
    expect(r.mapping.find((m) => m.componentId === 'oled1')!.mode).toBe('omitted');
    expect(r.mapping.find((m) => m.componentId === 'soil1')!.mode).toBe('stand-in');
    expect(r.skippedWires.some((w) => w.includes('oled1'))).toBe(true);
    expect(infraMonitorScenario(r)).toBeNull();
  });
});
