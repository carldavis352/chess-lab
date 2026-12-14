import { Injectable, signal } from '@angular/core';

export type Theme = 'light' | 'dark';

const STORAGE_KEY = 'theme';

/**
 * Light/dark theme state. The data folder never touches the browser — but a
 * cosmetic UI preference is fine to keep client-side, so the chosen theme is
 * persisted in localStorage. With no stored choice we follow the OS
 * `prefers-color-scheme`. The active theme is reflected onto
 * `<html data-theme>`, which drives the CSS custom properties in styles.css.
 */
@Injectable({ providedIn: 'root' })
export class ThemeService {
  readonly theme = signal<Theme>(this.initial());

  constructor() {
    // Reflect the initial theme without persisting it (a system default
    // shouldn't get "frozen" into storage until the user explicitly chooses).
    this.reflect(this.theme());
  }

  /** Flip between light and dark, persisting the explicit choice. */
  toggle(): void {
    this.set(this.theme() === 'dark' ? 'light' : 'dark');
  }

  /** Set an explicit theme and remember it. */
  set(theme: Theme): void {
    this.theme.set(theme);
    this.reflect(theme);
    try {
      localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      /* storage unavailable (private mode) — theme still applies for the session */
    }
  }

  private initial(): Theme {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(STORAGE_KEY);
    } catch {
      /* ignore */
    }
    if (stored === 'light' || stored === 'dark') return stored;
    const prefersDark =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;
    return prefersDark ? 'dark' : 'light';
  }

  private reflect(theme: Theme): void {
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', theme);
    }
  }
}
