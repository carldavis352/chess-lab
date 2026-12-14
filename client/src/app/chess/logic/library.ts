import type { GameSummary } from '../models';

/**
 * Sorting the games list by a column. Kept free of Angular so the rules are
 * tested: games missing the sorted value (no date, no opening) always go
 * last, whichever direction; ties fall back to newest first.
 */
export type SortKey = 'date' | 'white' | 'black' | 'result' | 'opening' | 'moves';
export type SortDir = 'asc' | 'desc';
export interface GameSort {
  key: SortKey;
  dir: SortDir;
}

export const DEFAULT_SORT: GameSort = { key: 'date', dir: 'desc' };

/** The direction a column sorts in on its first click: newest and longest first, names A–Z. */
export function firstDir(key: SortKey): SortDir {
  return key === 'date' || key === 'moves' ? 'desc' : 'asc';
}

/** Clicking a header: the same column flips direction; a new one starts in its first direction. */
export function nextSort(current: GameSort, key: SortKey): GameSort {
  return current.key === key ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: firstDir(key) };
}

/** White wins, draws, Black wins, unfinished. */
const RESULT_ORDER: Record<string, number> = { '1-0': 0, '1/2-1/2': 1, '0-1': 2, '*': 3 };

function value(g: GameSummary, key: SortKey): string | number | null {
  switch (key) {
    case 'date':
      return g.date ? `${g.date} ${g.time ?? ''}` : null;
    case 'white':
      return g.white?.trim() || null;
    case 'black':
      return g.black?.trim() || null;
    case 'result':
      return RESULT_ORDER[g.result] ?? 3;
    case 'opening': {
      const text = [g.eco, g.opening].filter(Boolean).join(' ').trim();
      return text || null;
    }
    case 'moves':
      return g.plies;
  }
}

function compare(a: string | number, b: string | number): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { sensitivity: 'base', numeric: true });
}

function newestFirst(a: GameSummary, b: GameSummary): number {
  const da = a.date ? `${a.date} ${a.time ?? ''}` : '';
  const db = b.date ? `${b.date} ${b.time ?? ''}` : '';
  return db.localeCompare(da) || a.id.localeCompare(b.id);
}

/** A sorted copy of the games. */
export function sortGames(games: GameSummary[], sort: GameSort): GameSummary[] {
  const sign = sort.dir === 'asc' ? 1 : -1;
  return [...games].sort((a, b) => {
    const va = value(a, sort.key);
    const vb = value(b, sort.key);
    if (va === null || vb === null) {
      if (va !== vb) return va === null ? 1 : -1;
      return newestFirst(a, b);
    }
    return sign * compare(va, vb) || newestFirst(a, b);
  });
}

/** A stored sort if it is a real one, else the default. */
export function readSort(raw: unknown): GameSort {
  const s = raw as Partial<GameSort> | null;
  const keys: SortKey[] = ['date', 'white', 'black', 'result', 'opening', 'moves'];
  return s && keys.includes(s.key as SortKey) && (s.dir === 'asc' || s.dir === 'desc') ? { key: s.key as SortKey, dir: s.dir } : DEFAULT_SORT;
}
