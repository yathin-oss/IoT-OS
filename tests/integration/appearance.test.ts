import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testServices } from './helpers';

let t: ReturnType<typeof testServices>;
beforeEach(() => {
  t = testServices();
});
afterEach(async () => {
  await t.dispose();
});

describe('appearance setting', () => {
  it('defaults to the dark theme, persists light/system, and rejects unknown themes', async () => {
    expect((await t.call('settings.get')).appearance).toEqual({ theme: 'dark' });
    expect((await t.call('settings.update', { appearance: { theme: 'light' } })).appearance.theme).toBe('light');
    // Other settings are untouched by an appearance update.
    expect((await t.call('settings.get')).editor).toEqual({ fontSize: 13, wordWrap: false });
    expect((await t.call('settings.update', { appearance: { theme: 'system' } })).appearance.theme).toBe('system');
    await expect(t.call('settings.update', { appearance: { theme: 'neon' as never } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect((await t.call('settings.get')).appearance.theme).toBe('system');
  });
});
