/**
 * The player's rating, client side: which kinds of help a game on the Play
 * page used, written into the saved game as its `Assistance` header, and why
 * a game won't count. The server replays the rating from those headers (see
 * server/src/rating.ts); only a game with `Assistance "none"` moves it.
 */

/** A kind of help during a game. `not tracked`: a game resumed from before help was recorded. */
export type Aid = 'coach' | 'eval bar' | 'takeback' | 'coach chat' | 'not tracked';

const AIDS: readonly Aid[] = ['coach', 'eval bar', 'takeback', 'coach chat', 'not tracked'];

/** The `Assistance` header: "none", or the aids used ("eval bar, takeback"). */
export function assistanceHeader(aids: readonly Aid[]): string {
  return aids.length === 0 ? 'none' : AIDS.filter((a) => aids.includes(a)).join(', ');
}

/** Read a saved game's `Assistance` header back (resuming it). No header: the game predates tracking. */
export function parseAssistance(value: string | undefined | null): Aid[] {
  if (value === undefined || value === null || value.trim() === '') return ['not tracked'];
  if (value.trim().toLowerCase() === 'none') return [];
  const named = value.split(',').map((s) => s.trim().toLowerCase());
  const known = AIDS.filter((a) => named.includes(a));
  // Something unrecognised still means the game had help.
  return known.length > 0 ? known : ['not tracked'];
}

/** Add an aid (once). */
export function withAid(aids: readonly Aid[], aid: Aid): Aid[] {
  return aids.includes(aid) ? [...aids] : [...aids, aid];
}

const AID_TEXT: Record<Aid, string> = {
  coach: 'the coach was on',
  'eval bar': 'the eval bar was on',
  takeback: 'you took a move back',
  'coach chat': 'you asked the coach chat',
  'not tracked': 'it started before help was tracked',
};

const AID_TEXT_NOW: Partial<Record<Aid, string>> = {
  coach: 'the coach is on',
  'eval bar': 'the eval bar is on',
};

/**
 * Why a game won't move the rating; empty = it will.
 * `upcoming`: said of a game about to start ("the coach is on").
 */
export function unratedReasons(game: { aids: readonly Aid[]; levelElo: number | null; setUpPosition: boolean }, upcoming = false): string[] {
  const out: string[] = [];
  if (game.levelElo === null) out.push('this level has no rating (pick a "Rated ~" level)');
  if (game.setUpPosition) out.push('it starts from a set-up position');
  for (const a of AIDS) if (game.aids.includes(a)) out.push((upcoming ? AID_TEXT_NOW[a] : undefined) ?? AID_TEXT[a]);
  return out;
}

/** The help a game starts with, from the settings it starts under. */
export function aidsFromSettings(prefs: { coach: string; evalBar: boolean }): Aid[] {
  const out: Aid[] = [];
  if (prefs.coach !== 'off') out.push('coach');
  if (prefs.evalBar) out.push('eval bar');
  return out;
}

/** PGN's UTCDate ("2026.11.14") and UTCTime ("21:05:09") for a moment. */
export function utcStamp(at: Date): { date: string; time: string } {
  const p = (n: number) => String(n).padStart(2, '0');
  return {
    date: `${at.getUTCFullYear()}.${p(at.getUTCMonth() + 1)}.${p(at.getUTCDate())}`,
    time: `${p(at.getUTCHours())}:${p(at.getUTCMinutes())}:${p(at.getUTCSeconds())}`,
  };
}

/** "1523?" while provisional, "1523" after. */
export function ratingText(r: { rating: number; provisional: boolean }): string {
  return `${r.rating}${r.provisional ? '?' : ''}`;
}

/** "+12", "−8", "±0". */
export function changeText(change: number): string {
  return change > 0 ? `+${change}` : change < 0 ? `−${-change}` : '±0';
}
