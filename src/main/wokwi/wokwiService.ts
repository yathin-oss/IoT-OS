import { existsSync } from 'node:fs';
import { IotosError } from '../../core/errors';
import type { WokwiStatus } from '../../core/ipc/contract';
import type { Proposal } from '../../core/proposals/proposal';
import { exportWokwiDiagram, infraMonitorScenario, wokwiToml } from '../../core/wokwi/export';
import type { BuildPipeline } from '../build/buildPipeline';
import type { ScopedLogger } from '../logging/logger';
import type { ProcessRunner } from '../process/runner';
import { TOOL_SPECS, type ToolResolver } from '../process/tools';
import type { ProjectService } from '../project/projectService';
import type { ProposalStore } from '../proposals/proposalStore';
import type { SettingsService } from '../settings/settings';

export const WOKWI_FILES = { diagram: 'diagram.json', toml: 'wokwi.toml', scenario: 'wokwi/infra-monitor.scenario.yaml' } as const;

/**
 * Wokwi workflow for ESP32 projects (docs/WOKWI.md):
 *  1. generate diagram.json / wokwi.toml / scenario from the circuit (as a reviewable proposal);
 *  2. open the project folder with the Wokwi VS Code extension, or
 *  3. run it headless with the official wokwi-cli, streaming the simulated serial
 *     output into IoT-OS (process.output events → Monitor, source "Wokwi").
 * IoT-OS never claims a Wokwi run it did not start: everything here goes through
 * the real wokwi-cli executable and the user's own WOKWI_CLI_TOKEN.
 */
export class WokwiService {
  private current: { processId: string; scenario: boolean; startedAt: string; abort: AbortController } | null = null;

  constructor(
    private readonly projects: ProjectService,
    private readonly proposals: ProposalStore,
    private readonly build: BuildPipeline,
    private readonly runner: ProcessRunner,
    private readonly resolver: ToolResolver,
    private readonly settings: SettingsService,
    private readonly log: ScopedLogger,
  ) {}

  private async firmware(): Promise<WokwiStatus['firmware']> {
    const ok = await this.build.lastSuccessful().catch(() => null);
    if (!ok) return null;
    const arts = ok.result.artifacts;
    // Prefer the full flash image (bootloader + partitions + app) when the ESP32 core produced one.
    const bin = arts.find((a) => a.path.endsWith('.merged.bin')) ?? arts.find((a) => a.kind === 'bin' && !/bootloader|partitions/.test(a.path));
    if (!bin) return null;
    const elf = arts.find((a) => a.kind === 'elf');
    return { path: bin.path, elf: elf?.path ?? null, builtAt: ok.result.startedAt, stale: ok.stale };
  }

  async status(): Promise<WokwiStatus> {
    const { fs, model } = this.projects.require();
    const exp = exportWokwiDiagram(model.hardware, model.circuit);
    const resolved = this.resolver.resolve('wokwi-cli');
    const spec = TOOL_SPECS['wokwi-cli'];
    const exists = async (p: string) => (await fs.readOrNull(p)) !== null;
    return {
      cli: { installed: resolved !== null, path: resolved?.exe ?? null, install: spec.install ?? '', docsUrl: spec.docsUrl ?? '' },
      tokenConfigured: this.settings.wokwiToken() !== null,
      board: { supported: exp.supported, reason: exp.reason },
      firmware: await this.firmware(),
      files: { diagram: await exists(WOKWI_FILES.diagram), toml: await exists(WOKWI_FILES.toml), scenario: await exists(WOKWI_FILES.scenario) },
      mapping: exp.mapping,
      skippedWires: exp.skippedWires,
      running: this.current ? { processId: this.current.processId, scenario: this.current.scenario, startedAt: this.current.startedAt } : null,
    };
  }

  /** Proposes diagram.json, wokwi.toml and (for the monitoring template) an automation scenario. */
  async generate(): Promise<Proposal | null> {
    const { model } = this.projects.require();
    const exp = exportWokwiDiagram(model.hardware, model.circuit);
    if (!exp.supported || !exp.diagram) throw new IotosError('INVALID_ARGUMENT', exp.reason ?? 'This board cannot be exported to Wokwi');
    const fw = await this.firmware();
    // arduino-cli output paths used by the IoT-OS build (see docs/WOKWI.md). ESP32 core 3.x
    // writes sketch.ino.merged.bin; older cores only the app image sketch.ino.bin.
    const firmwarePath = fw?.path ?? '.iotos/build/out/sketch.ino.merged.bin';
    const elf = fw?.elf ?? '.iotos/build/out/sketch.ino.elf';
    const files: Record<string, string> = {
      [WOKWI_FILES.diagram]: `${JSON.stringify(exp.diagram, null, 2)}\n`,
      [WOKWI_FILES.toml]: wokwiToml(firmwarePath, elf),
    };
    const scenario = infraMonitorScenario(exp);
    if (scenario) files[WOKWI_FILES.scenario] = scenario;
    const standIns = exp.mapping.filter((m) => m.mode !== 'native');
    return this.proposals.create({
      title: 'Generate Wokwi simulation files',
      description: `Wokwi project for ${model.manifest.name}: ${exp.diagram.parts.length - 1} parts, ${exp.diagram.connections.length} connections.${fw ? '' : ' No successful build yet — build the project before running it in Wokwi.'}`,
      origin: 'generator',
      files,
      notes: [...standIns.map((m) => `${m.label}: ${m.note}`), ...exp.skippedWires.map((w) => `Wire not exported: ${w}`)],
    });
  }

  async run(opts: { scenario?: boolean; timeoutMs?: number }): Promise<{ processId: string }> {
    if (this.current) throw new IotosError('INVALID_ARGUMENT', 'A Wokwi simulation is already running; stop it first');
    const { fs, model } = this.projects.require();
    const root = fs.root;
    const exp = exportWokwiDiagram(model.hardware, model.circuit);
    if (!exp.supported) throw new IotosError('INVALID_ARGUMENT', exp.reason ?? 'Board not supported by the Wokwi export');
    if (!this.resolver.resolve('wokwi-cli')) {
      const spec = TOOL_SPECS['wokwi-cli'];
      throw new IotosError('TOOL_MISSING', 'Wokwi CLI is not installed', { hint: `${spec.install} — see ${spec.docsUrl}. Or open this folder with the Wokwi VS Code extension.` });
    }
    const token = this.settings.wokwiToken();
    if (!token) throw new IotosError('INVALID_ARGUMENT', 'No Wokwi CLI token configured', { hint: 'Create a token in the Wokwi CI dashboard (https://wokwi.com/dashboard/ci) and add it in Monitor → Wokwi, or set WOKWI_CLI_TOKEN.' });
    const toml = await fs.readOrNull(WOKWI_FILES.toml);
    if (!toml || (await fs.readOrNull(WOKWI_FILES.diagram)) === null) throw new IotosError('INVALID_ARGUMENT', 'Wokwi files are missing', { hint: 'Click "Generate Wokwi files" and accept the proposal first.' });
    const fwPath = /^\s*firmware\s*=\s*'([^']+)'/m.exec(toml)?.[1];
    if (!fwPath || !existsSync(fs.resolve(fwPath))) throw new IotosError('INVALID_ARGUMENT', `wokwi.toml points to ${fwPath ?? '(nothing)'}, which does not exist`, { hint: 'Build the project for the ESP32, then regenerate the Wokwi files.' });
    if (opts.scenario && (await fs.readOrNull(WOKWI_FILES.scenario)) === null) throw new IotosError('INVALID_ARGUMENT', 'No automation scenario in this project', { hint: 'Scenarios are generated for the Smart Infrastructure Monitor circuit.' });

    const timeoutMs = Math.max(5_000, Math.min(opts.timeoutMs ?? 120_000, 600_000));
    const abort = new AbortController();
    const args = ['.', '--timeout', String(timeoutMs), ...(opts.scenario ? ['--scenario', WOKWI_FILES.scenario] : [])];
    const started = new Promise<string>((resolve, reject) => {
      this.runner
        .run({
          tool: 'wokwi-cli',
          args,
          cwd: root,
          timeoutMs: timeoutMs + 60_000,
          purpose: opts.scenario ? 'Wokwi automation scenario' : 'Wokwi simulation',
          env: { WOKWI_CLI_TOKEN: token },
          signal: abort.signal,
          onStart: (rec) => {
            this.current = { processId: rec.id, scenario: !!opts.scenario, startedAt: rec.startedAt, abort };
            resolve(rec.id);
          },
        })
        .then((r) => this.log.info('wokwi-cli finished', { exitCode: r.exitCode }))
        .catch((err: unknown) => {
          this.log.warn('wokwi-cli failed', { error: err });
          reject(err);
        })
        .finally(() => {
          if (this.current?.abort === abort) this.current = null;
        });
    });
    return { processId: await started };
  }

  stop(): void {
    this.current?.abort.abort();
  }
}
