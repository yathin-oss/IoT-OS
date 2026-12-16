import { useEffect, useState } from 'react';
import type { ThemePreference } from '../core/ipc/contract';
import { monaco } from './components/editor/monacoSetup';
import { useApp } from './state/runtime';

/**
 * Light / dark theme. The preference lives in settings (appearance.theme) and is
 * mirrored to localStorage so the right theme is applied before settings load
 * (no flash of the wrong theme at startup). Colours are CSS variables in
 * styles/app.css; [data-theme="light"] on <html> switches them.
 */

export type ResolvedTheme = 'dark' | 'light';
const CACHE_KEY = 'iotos.theme';
const media = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;

export function resolveTheme(pref: ThemePreference): ResolvedTheme {
  if (pref === 'system') return media?.matches ? 'light' : 'dark';
  return pref;
}

export function monacoTheme(theme: ResolvedTheme): string {
  return theme === 'light' ? 'iotos-light' : 'iotos-dark';
}

let current: ResolvedTheme = 'dark';
const listeners = new Set<(t: ResolvedTheme) => void>();

export function applyTheme(pref: ThemePreference): void {
  const resolved = resolveTheme(pref);
  const root = document.documentElement;
  root.dataset['theme'] = resolved;
  root.style.colorScheme = resolved;
  try {
    localStorage.setItem(CACHE_KEY, pref);
  } catch {
    /* per-viewer convenience only */
  }
  if (resolved !== current) {
    current = resolved;
    monaco.editor.setTheme(monacoTheme(resolved));
    for (const l of listeners) l(resolved);
  }
}

function cachedPreference(): ThemePreference {
  try {
    const v = localStorage.getItem(CACHE_KEY);
    return v === 'light' || v === 'dark' || v === 'system' ? v : 'dark';
  } catch {
    return 'dark';
  }
}

function preference(): ThemePreference {
  return useApp.getState().settings?.appearance.theme ?? cachedPreference();
}

/** Applies the cached theme immediately, then follows settings and the OS setting. */
export function initTheme(): void {
  applyTheme(cachedPreference());
  useApp.subscribe((s, prev) => {
    const pref = s.settings?.appearance.theme;
    if (pref && pref !== prev.settings?.appearance.theme) applyTheme(pref);
  });
  media?.addEventListener('change', () => {
    if (preference() === 'system') applyTheme('system');
  });
}

export function currentTheme(): ResolvedTheme {
  return current;
}

/** Switches between light and dark (an explicit choice, leaving "system"). */
export function toggleTheme(): void {
  const next: ThemePreference = current === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  void useApp.getState().updateSettings({ appearance: { theme: next } });
}

export function setThemePreference(pref: ThemePreference): void {
  applyTheme(pref);
  void useApp.getState().updateSettings({ appearance: { theme: pref } });
}

/** Re-renders when the resolved theme changes (canvas drawing, Monaco prop). */
export function useResolvedTheme(): ResolvedTheme {
  const [t, setT] = useState(current);
  useEffect(() => {
    listeners.add(setT);
    setT(current);
    return () => {
      listeners.delete(setT);
    };
  }, []);
  return t;
}

/** Reads a CSS variable for canvas-based drawing. */
export function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}
