import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BuildResult, EventMap } from '../../src/core/ipc/contract';
import { InfraMonitor } from '../../src/core/monitor/engine';
import { testServices } from './helpers';

const FAKE_WOKWI = fileURLToPath(new URL('../fixtures/fake-wokwi-cli.mjs', import.meta.url));
let t: ReturnType<typeof testServices>;

beforeEach(() => {
  t = testServices();
  process.env['FAKE_WOKWI_LOG'] = join(t.dir, 'wokwi.log');
});
afterEach(async () => {
  delete process.env['FAKE_WOKWI_LOG'];
  delete process.env['FAKE_WOKWI_SERIAL'];
  await t.dispose();
});

/** Records a successful ESP32 build the way BuildPipeline persists it (the ESP32 toolchain is not available in tests). */
function fakeEsp32Build(root: string) {
  mkdirSync(join(root, '.iotos/build/out'), { recursive: true });
  writeFileSync(join(root, '.iotos/build/out/sketch.ino.merged.bin'), Buffer.alloc(16));
  writeFileSync(join(root, '.iotos/build/out/sketch.ino.elf'), Buffer.alloc(16));
  const result: Partial<BuildResult> = {
    id: 'b1',
    status: 'succeeded',
    startedAt: new Date(Date.now() + 60_000).toISOString(),
    artifacts: [
      { path: '.iotos/build/out/sketch.ino.bin', kind: 'bin', bytes: 16 },
      { path: '.iotos/build/out/sketch.ino.merged.bin', kind: 'bin', bytes: 16 },
      { path: '.iotos/build/out/sketch.ino.elf', kind: 'elf', bytes: 16 },
    ],
  };
  writeFileSync(join(root, '.iotos/build/last-build.json'), JSON.stringify(result));
}

describe('Wokwi workflow (with a wokwi-cli test double)', () => {
  it('generates Wokwi files as a proposal and runs wokwi-cli with the token only in its environment', async () => {
    const snap = await t.call('project.create', { name: 'Infra', boardId: 'esp32-devkit-v1', language: 'arduino-cpp', template: 'infra-monitor' });
    let st = await t.call('wokwi.status');
    expect(st.board.supported).toBe(true);
    expect(st.files).toEqual({ diagram: false, toml: false, scenario: false });
    expect(st.mapping.find((m) => m.componentId === 'leak1')!.mode).toBe('stand-in');

    // Not installed / no token → actionable errors, nothing runs.
    t.services.settings.update({ toolPaths: { 'wokwi-cli': join(t.dir, 'missing-wokwi-cli') } });
    t.services.resolver.clearCache();
    await expect(t.call('wokwi.run', {})).rejects.toMatchObject({ code: 'TOOL_MISSING' });
    t.services.settings.update({ toolPaths: { 'wokwi-cli': FAKE_WOKWI } });
    t.services.resolver.clearCache();
    await expect(t.call('wokwi.run', {})).rejects.toThrow(/token/);

    const proposal = (await t.call('wokwi.generate'))!;
    expect(proposal.changes.map((c) => c.path).sort()).toEqual(['diagram.json', 'wokwi.toml', 'wokwi/infra-monitor.scenario.yaml']);
    expect((proposal.notes ?? []).join('\n')).toMatch(/STAND-IN/);
    await t.call('proposals.apply', { id: proposal.id, selection: {} });
    const diagram = JSON.parse((await t.call('fs.read', { path: 'diagram.json' })).content) as { parts: { type: string }[] };
    expect(diagram.parts[0]!.type).toBe('wokwi-esp32-devkit-v1');

    await t.call('settings.setWokwiToken', { token: 'wok_test_token_0123456789abcdef0123456789ab' });
    expect((await t.call('settings.get')).wokwi.hasToken).toBe(true);
    // Firmware missing → refuses.
    await expect(t.call('wokwi.run', {})).rejects.toThrow(/does not exist/);

    fakeEsp32Build(snap.root);
    st = await t.call('wokwi.status');
    expect(st.firmware).toMatchObject({ path: '.iotos/build/out/sketch.ino.merged.bin', elf: '.iotos/build/out/sketch.ino.elf' });

    const outputs: string[] = [];
    const exited = new Promise<EventMap['process.exited']>((resolve) => {
      t.services.bus.on('process.output', (e) => outputs.push(e.text));
      t.services.bus.on('process.exited', (r) => r.tool === 'wokwi-cli' && resolve(r));
    });
    const { processId } = await t.call('wokwi.run', { scenario: true, timeoutMs: 30_000 });
    expect((await t.call('wokwi.status')).running?.processId).toBe(processId);
    const rec = await exited;
    expect(rec.exitCode).toBe(0);
    expect((await t.call('wokwi.status')).running).toBeNull();

    const call = readFileSync(process.env['FAKE_WOKWI_LOG']!, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { args: string[]; cwd: string; token: string }).at(-1)!;
    expect(call.args).toEqual(['.', '--timeout', '30000', '--scenario', 'wokwi/infra-monitor.scenario.yaml']);
    expect(call.token).toBe('wok_test_token_0123456789abcdef0123456789ab');
    // The token is never part of the recorded command line.
    expect(rec.command).not.toContain('wok_test_token');

    // The streamed output feeds the Monitor as a Wokwi (simulated) source.
    const monitor = new InfraMonitor();
    monitor.reset({ origin: 'wokwi', label: 'Wokwi CLI' });
    for (const l of outputs.join('').split('\n')) monitor.ingest(l, 1000);
    const m = monitor.snapshot(1000);
    expect(m.firmware?.name).toBe('infra-monitor');
    expect(m.metrics.find((x) => x.key === 'temp')!.value).toBe(24);
    expect(outputs.join('')).toContain('Scenario completed successfully');
  });

  it('other tools never receive the Wokwi token', async () => {
    process.env['WOKWI_CLI_TOKEN'] = 'wok_should_not_leak_000000000000000000000';
    try {
      const svc = testServices({ env: { PATH: process.env['PATH'] ?? '', WOKWI_CLI_TOKEN: 'wok_should_not_leak_000000000000000000000' } });
      expect((await svc.call('settings.get')).wokwi.hasToken).toBe(true);
      svc.services.settings.update({ toolPaths: { 'arduino-cli': FAKE_WOKWI } });
      svc.services.resolver.clearCache();
      appendFileSync(process.env['FAKE_WOKWI_LOG']!, '');
      await svc.services.runner.run({ tool: 'arduino-cli', args: ['--version'], timeoutMs: 10_000, purpose: 'leak check' });
      const last = JSON.parse(readFileSync(process.env['FAKE_WOKWI_LOG']!, 'utf8').trim().split('\n').at(-1)!) as { token: string | null };
      expect(last.token).toBeNull();
      await svc.dispose();
    } finally {
      delete process.env['WOKWI_CLI_TOKEN'];
    }
  });

  it('reports boards without a Wokwi mapping', async () => {
    await t.call('project.create', { name: 'Uno', boardId: 'arduino-uno-r3', language: 'arduino-cpp', template: 'infra-monitor' });
    const st = await t.call('wokwi.status');
    expect(st.board.supported).toBe(false);
    await expect(t.call('wokwi.generate')).rejects.toThrow(/ESP32 DevKit V1 only/);
  });
});
