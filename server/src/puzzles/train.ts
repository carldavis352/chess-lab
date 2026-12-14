import { INITIAL_RATING, PROVISIONAL_RD, rate, type Rating } from './rating.js';
import type { Attempt, Puzzle, PuzzleSource } from './files.js';

/**
 * Training: which puzzle comes next, the rating, and the review schedule —
 * all worked out from the attempts log on every request, never stored.
 */

/** What selection needs to know about a puzzle, without building the whole thing. */
export interface PuzzleRef {
  id: string;
  source: PuzzleSource;
  rating: number | null;
  themes: string[];
  /** Games only: whose chance it was. */
  you: 'solver' | 'opponent' | null;
  /** Games only: you were the solver and missed it in the game. */
  missed: boolean;
}

// ---------------------------------------------------------------------------
// rating

export interface RatingState extends Rating {
  provisional: boolean;
  /** Rated attempts so far. */
  games: number;
}

export function replayRating(attempts: Attempt[]): RatingState {
  let r: Rating = INITIAL_RATING;
  let games = 0;
  for (const a of attempts) {
    if (!a.rated || a.puzzleRating === null) continue;
    r = rate(r, a.puzzleRating, a.puzzleRd ?? 80, a.solved ? 1 : 0);
    games++;
  }
  return { ...r, rating: Math.round(r.rating), rd: Math.round(r.rd), provisional: r.rd > PROVISIONAL_RD, games };
}

// ---------------------------------------------------------------------------
// review schedule: a puzzle you missed comes back, at growing gaps, until
// you have solved it four times running

const REVIEW_GAPS_MS = [5 * 60_000, 24 * 3_600_000, 4 * 24 * 3_600_000, 10 * 24 * 3_600_000];

export interface ReviewState {
  /** Solves in a row since the last miss. */
  box: number;
  due: Date | null;
}

export function reviewState(history: Attempt[]): ReviewState | null {
  if (!history.some((a) => !a.solved)) return null;
  let box = 0;
  for (const a of history) box = a.solved ? box + 1 : 0;
  if (box >= REVIEW_GAPS_MS.length) return { box, due: null };
  const last = new Date(history[history.length - 1]!.at).getTime();
  return { box, due: new Date(last + REVIEW_GAPS_MS[box]!) };
}

function byPuzzle(attempts: Attempt[]): Map<string, Attempt[]> {
  const out = new Map<string, Attempt[]>();
  for (const a of attempts) {
    const list = out.get(a.puzzle) ?? [];
    list.push(a);
    out.set(a.puzzle, list);
  }
  return out;
}

// ---------------------------------------------------------------------------
// choosing the next puzzle

export interface PickOptions {
  source: 'all' | 'games' | 'lichess';
  /** Games only: your chances, your opponents', or both. */
  side: 'any' | 'you' | 'opponent' | 'missed';
  theme: string | null;
  mode: 'new' | 'review';
  /** Not this one (the puzzle on screen). */
  exclude: string | null;
}

export function parsePick(q: (name: string) => string | undefined): PickOptions {
  const source = q('source');
  const side = q('side');
  return {
    source: source === 'games' || source === 'lichess' ? source : 'all',
    side: side === 'you' || side === 'opponent' || side === 'missed' ? side : 'any',
    theme: q('theme') ?? null,
    mode: q('mode') === 'review' ? 'review' : 'new',
    exclude: q('exclude') ?? null,
  };
}

export function inPool(p: PuzzleRef, o: Pick<PickOptions, 'source' | 'side' | 'theme'>): boolean {
  if (o.source === 'games' && p.source !== 'game') return false;
  if (o.source === 'lichess' && p.source !== 'lichess') return false;
  if (p.source === 'game' && o.side !== 'any') {
    if (o.side === 'missed' ? !p.missed : p.you !== (o.side === 'you' ? 'solver' : 'opponent')) return false;
  }
  return !o.theme || p.themes.includes(o.theme);
}

export interface NextPick {
  id: string | null;
  reason: 'new' | 'review' | null;
  /** Missed puzzles in this pool due again now. */
  due: number;
  /** Puzzles in this pool you haven't tried. */
  unseen: number;
}

/**
 * The next puzzle. New: one you haven't tried — from your games at random,
 * or from Lichess close to your rating; with both sources, either one at
 * even odds. Review: the missed puzzle that has been due longest.
 */
export function pickNext(refs: PuzzleRef[], attempts: Attempt[], rating: number, o: PickOptions, now = new Date(), random = Math.random): NextPick {
  const history = byPuzzle(attempts);
  const pool = refs.filter((p) => inPool(p, o));
  const due = pool
    .map((p) => ({ p, s: reviewState(history.get(p.id) ?? []) }))
    .filter((x) => x.s?.due && x.s.due <= now)
    .sort((a, b) => a.s!.due!.getTime() - b.s!.due!.getTime());
  const unseen = pool.filter((p) => !history.has(p.id) && p.id !== o.exclude);
  const counts = { due: due.length, unseen: unseen.length };

  if (o.mode === 'review') {
    const next = due.find((x) => x.p.id !== o.exclude) ?? due[0];
    return { id: next?.p.id ?? null, reason: next ? 'review' : null, ...counts };
  }
  const games = unseen.filter((p) => p.source === 'game');
  const lichess = unseen.filter((p) => p.source === 'lichess');
  if (games.length === 0 && lichess.length === 0) return { id: null, reason: null, ...counts };
  const useGames = lichess.length === 0 || (games.length > 0 && random() < 0.5);
  if (useGames) return { id: games[Math.floor(random() * games.length)]!.id, reason: 'new', ...counts };
  const near = [...lichess].sort((a, b) => Math.abs((a.rating ?? 1500) - rating) - Math.abs((b.rating ?? 1500) - rating)).slice(0, 30);
  return { id: near[Math.floor(random() * near.length)]!.id, reason: 'new', ...counts };
}

// ---------------------------------------------------------------------------
// stats

export interface ThemeStat {
  theme: string;
  /** Puzzles with this theme, in both sources. */
  puzzles: number;
  attempts: number;
  solved: number;
}

export interface PuzzleStats {
  rating: RatingState;
  attempts: { total: number; solved: number; today: number; todaySolved: number; streak: number };
  due: number;
  pools: {
    games: { total: number; unseen: number; yours: number; theirs: number; missed: number };
    lichess: { total: number; unseen: number };
  };
  themes: ThemeStat[];
  recent: { puzzle: string; at: string; solved: boolean; rated: boolean; ratingAfter: number | null }[];
  endgames: Record<string, { attempts: number; solved: number; last: string | null }>;
}

export function puzzleStats(refs: PuzzleRef[], attempts: Attempt[], now = new Date()): PuzzleStats {
  const history = byPuzzle(attempts);
  const puzzleAttempts = attempts.filter((a) => !a.puzzle.startsWith('endgame:'));
  const today = now.toISOString().slice(0, 10);
  const todays = puzzleAttempts.filter((a) => new Date(a.at).toDateString() === now.toDateString() || a.at.startsWith(today));
  let streak = 0;
  for (let i = puzzleAttempts.length - 1; i >= 0 && puzzleAttempts[i]!.solved; i--) streak++;

  const themes = new Map<string, ThemeStat>();
  const refById = new Map(refs.map((r) => [r.id, r]));
  for (const r of refs) {
    for (const t of r.themes) {
      const s = themes.get(t) ?? { theme: t, puzzles: 0, attempts: 0, solved: 0 };
      s.puzzles++;
      themes.set(t, s);
    }
  }
  for (const a of puzzleAttempts) {
    for (const t of refById.get(a.puzzle)?.themes ?? []) {
      const s = themes.get(t)!;
      s.attempts++;
      if (a.solved) s.solved++;
    }
  }

  // The rating after each rated attempt, for the recent list.
  let r: Rating = INITIAL_RATING;
  const after = new Map<Attempt, number>();
  for (const a of attempts) {
    if (!a.rated || a.puzzleRating === null) continue;
    r = rate(r, a.puzzleRating, a.puzzleRd ?? 80, a.solved ? 1 : 0);
    after.set(a, Math.round(r.rating));
  }

  const games = refs.filter((p) => p.source === 'game');
  const lichess = refs.filter((p) => p.source === 'lichess');
  const endgames: PuzzleStats['endgames'] = {};
  for (const a of attempts) {
    if (!a.puzzle.startsWith('endgame:')) continue;
    const id = a.puzzle.slice('endgame:'.length);
    const e = (endgames[id] ??= { attempts: 0, solved: 0, last: null });
    e.attempts++;
    if (a.solved) e.solved++;
    e.last = a.at;
  }
  return {
    rating: replayRating(attempts),
    attempts: {
      total: puzzleAttempts.length,
      solved: puzzleAttempts.filter((a) => a.solved).length,
      today: todays.length,
      todaySolved: todays.filter((a) => a.solved).length,
      streak,
    },
    due: refs.filter((p) => {
      const s = reviewState(history.get(p.id) ?? []);
      return s?.due && s.due <= now;
    }).length,
    pools: {
      games: {
        total: games.length,
        unseen: games.filter((p) => !history.has(p.id)).length,
        yours: games.filter((p) => p.you === 'solver').length,
        theirs: games.filter((p) => p.you === 'opponent').length,
        missed: games.filter((p) => p.missed).length,
      },
      lichess: { total: lichess.length, unseen: lichess.filter((p) => !history.has(p.id)).length },
    },
    themes: [...themes.values()].sort((a, b) => b.puzzles - a.puzzles || a.theme.localeCompare(b.theme)),
    recent: puzzleAttempts
      .slice(-15)
      .reverse()
      .map((a) => ({ puzzle: a.puzzle, at: a.at, solved: a.solved, rated: a.rated, ratingAfter: after.get(a) ?? null })),
    endgames,
  };
}

/** Whether an attempt at this puzzle counts toward the rating: Lichess puzzles, first try only. */
export function isRated(puzzle: Pick<Puzzle, 'id' | 'source' | 'rating'>, attempts: Attempt[]): boolean {
  return puzzle.source === 'lichess' && puzzle.rating !== null && !attempts.some((a) => a.puzzle === puzzle.id);
}

