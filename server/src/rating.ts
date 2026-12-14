import { header } from './chess/pgn.js';
import { INITIAL_RATING, PROVISIONAL_RD, rate, type Rating } from './puzzles/rating.js';

/**
 * The player's rating from games against the engine on the Play page, without
 * help. Like the puzzle rating it is Glicko-2 on the Elo scale (the system
 * Lichess uses: 1500 to start, a "?" while it is provisional), never stored,
 * and replayed from the data folder's games on every request.
 *
 * A game counts when all of these hold:
 *   - it was played on the Play page against an engine level with a rating
 *     (Stockfish's own limiter, "Rated ~1320" and up — the levels below that
 *     make no Elo claim, so they can't move a rating);
 *   - it finished (1-0, 0-1 or ½-½; an unfinished game counts once resumed
 *     and finished);
 *   - its `Assistance` header is "none": no coach, no evaluation bar, no
 *     takeback and no coach-chat question at any point in the game. The Play
 *     page writes that header; games from before it did are not counted,
 *     since nothing says how they were played;
 *   - it started from the normal position, or a Chess960 one — not from a
 *     position set up on the board.
 *
 * The engine's rating is taken as fixed, with a small deviation: its level is
 * a setting, not a player whose strength is being estimated.
 */

export const ENGINE_RD = 50;
export const NO_ASSISTANCE = 'none';

export type UnratedReason = 'assisted' | 'untracked' | 'unrated-level' | 'set-up-position';

export interface RatedGame {
  id: string;
  /** "2026-11-14" and "21:05:09" (UTC), when the game says. */
  date: string | null;
  time: string | null;
  side: 'white' | 'black';
  opponent: string | null;
  opponentElo: number;
  result: string;
  /** 1 won, 0.5 drew, 0 lost. */
  score: number;
  before: number;
  after: number;
  change: number;
  /** The rating was still provisional after this game. */
  provisional: boolean;
}

export interface PlayerRating {
  rating: number;
  rd: number;
  provisional: boolean;
  games: number;
  wins: number;
  draws: number;
  losses: number;
  /** Highest rating reached once no longer provisional; null before then. */
  peak: number | null;
  /** Every rated game, newest first. */
  history: RatedGame[];
  /** Finished Play-page games that did not count, by why. */
  unrated: Record<UnratedReason, number>;
}

interface Candidate {
  id: string;
  headers: Record<string, string>;
}

type Verdict = { rated: Omit<RatedGame, 'before' | 'after' | 'change' | 'provisional'>; sortKey: string } | { unrated: UnratedReason } | null;

const SCORE: Record<string, [number, number]> = { '1-0': [1, 0], '0-1': [0, 1], '1/2-1/2': [0.5, 0.5] };

/** Whether one game counts, and how; null for a game that isn't a finished Play-page game at all. */
export function judgeGame(id: string, h: Record<string, string>): Verdict {
  const side = header(h, 'PlayerSide');
  if (!header(h, 'EngineId') || (side !== 'white' && side !== 'black')) return null;
  const result = header(h, 'Result') ?? '*';
  const scores = SCORE[result];
  if (!scores) return null;
  const assistance = header(h, 'Assistance');
  if (assistance === null) return { unrated: 'untracked' };
  if (assistance.toLowerCase() !== NO_ASSISTANCE) return { unrated: 'assisted' };
  const elo = Number(header(h, side === 'white' ? 'BlackElo' : 'WhiteElo'));
  if (!Number.isFinite(elo) || elo <= 0) return { unrated: 'unrated-level' };
  const variant = (header(h, 'Variant') ?? '').toLowerCase();
  if (header(h, 'FEN') && !/960|freestyle|fischer/.test(variant)) return { unrated: 'set-up-position' };
  const date = (header(h, 'UTCDate') ?? header(h, 'Date'))?.replace(/\./g, '-') ?? null;
  const time = header(h, 'UTCTime');
  return {
    rated: {
      id,
      date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
      time: time && /^\d{2}:\d{2}:\d{2}$/.test(time) ? time : null,
      side,
      opponent: header(h, side === 'white' ? 'Black' : 'White'),
      opponentElo: elo,
      result,
      score: scores[side === 'white' ? 0 : 1],
    },
    sortKey: `${date ?? '0000-00-00'} ${time ?? '00:00:00'} ${id}`,
  };
}

const round = (r: Rating) => Math.round(r.rating);

/** Replay every counted game, oldest first. */
export function playerRating(games: Candidate[]): PlayerRating {
  const unrated: Record<UnratedReason, number> = { assisted: 0, untracked: 0, 'unrated-level': 0, 'set-up-position': 0 };
  const counted: { game: Omit<RatedGame, 'before' | 'after' | 'change' | 'provisional'>; sortKey: string }[] = [];
  for (const { id, headers } of games) {
    const v = judgeGame(id, headers);
    if (!v) continue;
    if ('unrated' in v) unrated[v.unrated]++;
    else counted.push({ game: v.rated, sortKey: v.sortKey });
  }
  counted.sort((a, b) => a.sortKey.localeCompare(b.sortKey));

  let r: Rating = INITIAL_RATING;
  let peak: number | null = null;
  const history: RatedGame[] = [];
  for (const { game } of counted) {
    const next = rate(r, game.opponentElo, ENGINE_RD, game.score);
    const provisional = next.rd > PROVISIONAL_RD;
    history.push({ ...game, before: round(r), after: round(next), change: round(next) - round(r), provisional });
    if (!provisional) peak = Math.max(peak ?? 0, round(next));
    r = next;
  }
  return {
    rating: round(r),
    rd: Math.round(r.rd),
    provisional: r.rd > PROVISIONAL_RD,
    games: history.length,
    wins: history.filter((g) => g.score === 1).length,
    draws: history.filter((g) => g.score === 0.5).length,
    losses: history.filter((g) => g.score === 0).length,
    peak,
    history: history.reverse(),
    unrated,
  };
}
