import { expect, test, type Page } from '@playwright/test';
import { E2E } from './constants';

async function api(page: Page, method: string, args?: unknown) {
  const r = await page.request.post('/api/rpc', { headers: { 'x-iotos-token': E2E.token }, data: { method, args: args ?? null } });
  const j = (await r.json()) as { ok: boolean; result?: unknown; error?: { message: string } };
  if (!j.ok) throw new Error(j.error?.message);
  return j.result as Record<string, unknown>;
}

test('light/dark theme: title-bar toggle, persistence, Settings → Appearance', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`/#token=${E2E.token}`);
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const darkBg = await bg();

  await page.getByTestId('theme-toggle').click();
  await expect(html).toHaveAttribute('data-theme', 'light');
  expect(await bg()).not.toBe(darkBg);
  await expect.poll(async () => ((await api(page, 'settings.get')).appearance as { theme: string }).theme).toBe('light');
  await page.screenshot({ path: 'test-results/e2e-theme-light-home.png' });

  // Persisted across reloads.
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'light');
  // Monaco follows the theme (creating a project opens src/main.cpp).
  await page.getByTestId('home-create').click();
  await page.getByTestId('project-name').fill('E2E Theme');
  await page.getByText('Blink LED', { exact: true }).click();
  await page.getByTestId('create-project-submit').click();
  await expect(page.locator('[data-testid="code-editor"] .monaco-editor.vs')).toBeVisible();
  await page.screenshot({ path: 'test-results/e2e-theme-light-editor.png' });
  await page.getByTestId('activity-simulator').click();
  await page.screenshot({ path: 'test-results/e2e-theme-light-sim.png' });
  await page.getByTestId('activity-monitor').click();
  await page.screenshot({ path: 'test-results/e2e-theme-light-monitor.png' });

  // Settings → Appearance select.
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,');
  await page.getByTestId('theme-select').selectOption('dark');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('tab', { name: /main\.cpp/ }).click();
  await expect(page.locator('[data-testid="code-editor"] .monaco-editor.vs-dark')).toBeVisible();
  await expect.poll(async () => ((await api(page, 'settings.get')).appearance as { theme: string }).theme).toBe('dark');
  expect(errors).toEqual([]);
});
