#!/usr/bin/env node
// TEST DOUBLE for the Wokwi CLI (https://docs.wokwi.com/wokwi-ci/cli-usage).
// It does NOT simulate anything: it checks the invocation IoT-OS makes (project
// directory, wokwi.toml/diagram.json present, token passed only via the
// environment, scenario flag) and replays canned serial output so the IoT-OS
// side (process streaming → Monitor) can be tested without network access.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const env = process.env;
if (env.FAKE_WOKWI_LOG) appendFileSync(env.FAKE_WOKWI_LOG, JSON.stringify({ args, cwd: process.cwd(), token: env.WOKWI_CLI_TOKEN ?? null }) + '\n');
if (args[0] === '--version') {
  console.log('wokwi-cli 0.0.0-fake');
  process.exit(0);
}
if (!env.WOKWI_CLI_TOKEN) {
  console.error('Error: missing WOKWI_CLI_TOKEN environment variable');
  process.exit(1);
}
const dir = resolve(args.find((a) => !a.startsWith('-')) ?? '.');
for (const f of ['wokwi.toml', 'diagram.json']) {
  if (!existsSync(join(dir, f))) {
    console.error(`Error: ${f} not found in ${dir}`);
    process.exit(1);
  }
}
console.log('Wokwi CLI (test double)');
const lines = env.FAKE_WOKWI_SERIAL ? readFileSync(env.FAKE_WOKWI_SERIAL, 'utf8').split('\n') : ['EVT BOOT infra-monitor 1.0', 'temp:24.0 hum:55.0 water:0 amps:0.00 watts:0 kwh:0.0000 fan:0 valve:0 buzzer:0'];
let i = 0;
const timer = setInterval(() => {
  if (i < lines.length) {
    if (lines[i]) console.log(lines[i]);
    i++;
    return;
  }
  clearInterval(timer);
  if (args.includes('--scenario')) console.log('Scenario completed successfully');
  process.exit(0);
}, 5);
