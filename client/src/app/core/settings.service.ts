import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { catchError, map, of, tap, type Observable } from 'rxjs';

/** `GET /api/settings`. Only `configured` and `canEdit` come to other devices. */
export interface Settings {
  configured: boolean;
  canEdit: boolean;
  dataDir?: string | null;
  missing?: boolean;
  suggestedDataDir?: string;
  configPath?: string | null;
  local?: boolean;
  api?: { name: string; baseUrl: string; model: string | null; apiKeyEnv: string | null; hasKey: boolean } | null;
}

export interface SettingsChange {
  dataDir?: string;
  local?: boolean;
  /** A coach's saved model and effort; null = its default. */
  coach?: { id: string; model: string | null; effort: string | null };
  api?: { baseUrl: string; model: string | null; apiKeyEnv: string | null } | null;
}

@Injectable({ providedIn: 'root' })
export class SettingsService {
  private readonly http = inject(HttpClient);
  readonly settings = signal<Settings | null>(null);

  load(): Observable<Settings> {
    return this.http.get<Settings>('/api/settings').pipe(tap((s) => this.settings.set(s)));
  }

  save(change: SettingsChange): Observable<Settings> {
    return this.http.put<Settings>('/api/settings', change).pipe(tap((s) => this.settings.set(s)));
  }
}

/** Until a data folder is chosen, every page that needs one leads to Settings. */
export const needsDataFolder: CanActivateFn = () => {
  const store = inject(SettingsService);
  const router = inject(Router);
  const decide = (s: Settings) => s.configured || router.createUrlTree(['/settings']);
  const known = store.settings();
  // If the server can't be asked, the page itself says so.
  return known ? decide(known) : store.load().pipe(map(decide), catchError(() => of(true)));
};
