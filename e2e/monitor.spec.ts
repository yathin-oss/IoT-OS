import { expect, test, type Page } from '@playwright/test';
import { E2E } from './constants';

async function api(page: Page, method: string, args?: unknown) {
  const r = await page.request.post('/api/rpc', { headers: { 'x-iotos-token': E2E.token }, data: { method, args: args ?? null } });
  const j = (await r.json()) as { ok: boolean; result?: unknown; error?: { message: string } };
  if (!j.ok) throw new Error(j.error?.message);
  return j.result as Record<string, unknown>;
}

/**
 * Smart Infrastructure Monitor end to end, in the real UI:
 * template → build (arduino-cli TEST DOUBLE returning the REAL firmware compiled from
 * the template, tests/fixtures/infra-monitor-uno.hex) → in-app AVR simulation with the
 * DHT22 emulated → Monitor shows simulated telemetry → leak stimulus → firmware alert and
 * confirmed valve response → threshold sent to the device and acknowledged → Copilot
 * receives the monitoring context.
 */
test('infrastructure monitoring: telemetry, alerts, automated responses, thresholds, AI', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await api(page, 'settings.update', { toolPaths: { 'arduino-cli': E2E.fakeCli } });
  await page.goto(`/#token=${E2E.token}`);
  await expect(page.getByTestId('home')).toBeVisible();

  await page.getByTestId('home-create').click();
  await page.getByTestId('project-name').fill('E2E Infra');
  await page.getByTestId('board-select').selectOption('arduino-uno-r3');
  await page.getByText('Smart Infrastructure Monitor', { exact: true }).click();
  await page.getByTestId('create-project-submit').click();
  await expect(page.locator('[data-testid="code-editor"] .monaco-editor')).toBeVisible();
  await page.getByTestId('panel-problems').click();
  await expect(page.getByTestId('status-problems')).toHaveText(/0\s*0/);

  await page.getByTestId('build-button').click();
  await expect(page.getByText('Build succeeded', { exact: false }).first()).toBeVisible();

  // Run the firmware in the in-app simulator.
  await page.getByTestId('activity-simulator').click();
  await page.getByTestId('sim-run').click();
  await expect(page.getByTestId('sim-serial')).toContainText('EVT BOOT infra-monitor');

  // Monitor: simulated telemetry, clearly labelled.
  await page.getByTestId('activity-monitor').click();
  await expect(page.getByTestId('monitor-page')).toBeVisible();
  await expect(page.getByTestId('monitor-origin')).toHaveText(/SIMULATED · IoT-OS simulator/);
  await expect(page.getByTestId('monitor-connection')).toHaveText('live');
  await expect(page.getByTestId('metric-temp')).toContainText('24.0');
  await expect(page.getByTestId('metric-hum')).toContainText('55.0');
  await expect(page.getByTestId('actuator-VALVE')).toHaveAttribute('data-on', '0');

  // Water leak in the simulator → firmware alert + confirmed valve/buzzer response.
  await page.getByRole('tab', { name: /Simulator/ }).click();
  await page.locator('[data-drag="leak1"]').first().click();
  await page.getByLabel('Wetness (simulation)').fill('0.6');
  await page.getByRole('tab', { name: /Monitor/ }).click();
  await expect(page.getByTestId('monitor-conditions')).toContainText('LEAK');
  await expect(page.getByTestId('monitor-alerts')).toContainText('LEAK');
  await expect(page.getByTestId('actuator-VALVE')).toHaveAttribute('data-on', '1');
  await expect(page.getByTestId('actuator-VALVE')).toContainText('confirmed');
  await expect(page.getByTestId('monitor-alert-count')).toHaveText('1');

  // Lower the temperature threshold on the device → ACK → fan switches on.
  await page.getByTestId('threshold-temp-warn').fill('20');
  await page.getByTestId('threshold-apply-temp').click();
  await expect(page.getByTestId('monitor-commands')).toContainText('SET TEMP_WARN 20');
  await expect(page.getByTestId('monitor-commands')).toContainText('acked');
  await expect(page.getByTestId('metric-temp')).toHaveAttribute('data-level', 'warning');
  await expect(page.getByTestId('actuator-FAN')).toHaveAttribute('data-on', '1');
  await page.screenshot({ path: 'test-results/e2e-monitor.png', fullPage: true });

  // Copilot gets the monitoring summary (fake Anthropic-compatible server echoes it).
  await page.getByRole('button', { name: 'Explain telemetry' }).click();
  await expect(page.getByTestId('copilot-chat')).toContainText('Monitoring context received');
  await expect(page.getByTestId('copilot-chat')).toContainText('SIMULATED (IoT-OS simulator)');
  await expect(page.getByTestId('copilot-chat')).toContainText('LEAK critical');

  // Wokwi panel explains why this board is not exported.
  await expect(page.getByTestId('wokwi-panel')).toContainText('ESP32 DevKit V1 only');
  expect(errors).toEqual([]);
});
