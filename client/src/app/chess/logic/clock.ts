/**
 * Chess clocks for games against the engine: time controls, the two clocks,
 * and their PGN form. Pure functions over a small state object; the page
 * passes in the time (`now`), so everything here is testable without timers.
 */

export type Side = 'white' | 'black';

export interface TimeControl {
  /** "3+2": minutes + increment seconds, as chess sites write it. */
  id: string;
  initialMs: number;
  incrementMs: number;
}

/** Presets, by speed. */
export const TIME_PRESETS: { group: string; ids: string[] }[] = [
  { group: 'Bullet', ids: ['1+0', '2+1'] },
  { group: 'Blitz', ids: ['3+0', '3+2', '5+0', '5+3'] },
  { group: 'Rapid', ids: ['10+0', '10+5', '15+10', '30+0'] },
];

/** "3+2" → 3 minutes, 2 seconds a move. Minutes may be a fraction (0.5 = 30 s). Null for "none" or nonsense. */
export function parseTimeControl(id: string | null | undefined): TimeControl | null {
  const m = /^(\d+(?:\.\d+)?)\+(\d+)$/.exec(id?.trim() ?? '');
  if (!m) return null;
  const minutes = Number(m[1]);
  const inc = Number(m[2]);
  if (!(minutes >= 0.25 && minutes <= 180) || inc > 60) return null;
  return { id: `${minutes}+${inc}`, initialMs: Math.round(minutes * 60_000), incrementMs: inc * 1000 };
}

/** "3 min + 2 s", "30 s", "10 min". */
export function describeTimeControl(tc: TimeControl): string {
  const s = tc.initialMs / 1000;
  const base = s < 60 ? `${s} s` : `${s / 60} min`;
  return tc.incrementMs ? `${base} + ${tc.incrementMs / 1000} s` : base;
}

/** The PGN `TimeControl` header: seconds + increment ("180+2"). */
export function timeControlHeader(tc: TimeControl): string {
  return `${Math.round(tc.initialMs / 1000)}+${Math.round(tc.incrementMs / 1000)}`;
}

export interface ClockState {
  /** Time left, as of `since` for the running side. */
  white: number;
  black: number;
  running: Side | null;
  since: number;
}

export function newClock(tc: TimeControl, now: number): ClockState {
  return { white: tc.initialMs, black: tc.initialMs, running: null, since: now };
}

export function remaining(s: ClockState, side: Side, now: number): number {
  return s[side] - (s.running === side ? Math.max(0, now - s.since) : 0);
}

/** Stop whichever clock is running, then start `side`'s (null = both stopped). */
export function run(s: ClockState, side: Side | null, now: number): ClockState {
  if (s.running === side) return s;
  const settled = s.running ? { ...s, [s.running]: remaining(s, s.running, now) } : { ...s };
  return { ...settled, running: side, since: now };
}

/** `side` has moved: its clock stops and gains the increment. */
export function moved(s: ClockState, side: Side, incrementMs: number, now: number): ClockState {
  const stopped = run(s, null, now);
  return { ...stopped, [side]: stopped[side] + incrementMs };
}

/** The side whose time has run out, if any. */
export function flagged(s: ClockState, now: number): Side | null {
  return s.running && remaining(s, s.running, now) <= 0 ? s.running : null;
}

/** As a clock shows it: "3:00", "1:02:05", and tenths under ten seconds ("0:09.4"). */
export function formatClock(ms: number): string {
  const t = Math.max(0, ms);
  if (t < 10_000) {
    const tenths = Math.floor(t / 100);
    return `0:0${Math.floor(tenths / 10)}.${tenths % 10}`;
  }
  const total = Math.floor(t / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** A move's PGN clock comment, as Lichess and chess.com write it: `[%clk 0:02:58.4]`. */
export function clockComment(ms: number): string {
  const tenths = Math.floor(Math.max(0, ms) / 100);
  const total = Math.floor(tenths / 10);
  const p = (n: number) => String(n).padStart(2, '0');
  const frac = tenths % 10 ? `.${tenths % 10}` : '';
  return `[%clk ${Math.floor(total / 3600)}:${p(Math.floor((total % 3600) / 60))}:${p(total % 60)}${frac}]`;
}

/** The clock a move's comments record (`[%clk 0:02:58.4]`), in ms; null when there is none. */
export function clockOf(comments: string[]): number | null {
  for (const c of comments) {
    const m = /\[%clk\s+(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)\]/.exec(c);
    if (m) return Math.round((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000);
  }
  return null;
}

/** A comment as people read it: `[%clk …]`, `[%eval …]` and other embedded commands taken out. */
export function commentText(comment: string): string {
  return comment
    .replace(/\[%[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
