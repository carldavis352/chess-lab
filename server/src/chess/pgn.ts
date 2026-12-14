import { createHash } from 'node:crypto';
import { Chess, type Position } from 'chessops/chess';
import { makePgn, parsePgn, type Game, type PgnNodeData } from 'chessops/pgn';
import { makeSanAndPlay, parseSan } from 'chessops/san';
import {
  fenOf,
  looksLike960,
  positionFromFen,
  uciOf,
  variantFromHeader,
  type Color,
  type Variant,
} from './position.js';

/**
 * PGN in, structured games out. Parsing is chessops' (the parser Lichess runs),
 * so anything Lichess or chess.com exports — comments, `[%clk]` tags, NAGs,
 * variations — survives a round trip.
 */

export type PgnGame = Game<PgnNodeData>;

export interface MoveRecord {
  /** 1-based: ply 1 is white's first move (or black's, from a FEN start). */
  ply: number;
  moveNumber: number;
  color: Color;
  san: string;
  /** chessops form: castling is king-takes-rook (e1h1). */
  uci: string;
  fenBefore: string;
  fenAfter: string;
  comments: string[];
  nags: number[];
}

export interface ReplayedGame {
  headers: Record<string, string>;
  variant: Variant;
  startFen: string;
  /** The main line, legal moves only. */
  moves: MoveRecord[];
  /** Set when the movetext stops being legal partway; `moves` is the legal prefix. */
  error: string | null;
}

/** Every game in a PGN text, skipping empty fragments (blank lines, stray text). */
export function parseGames(text: string): PgnGame[] {
  return parsePgn(text.replace(/^﻿/, '')).filter((g) => {
    const hasMoves = g.moves.children.length > 0;
    const hasRealHeaders = [...g.headers.entries()].some(
      ([k, v]) => v !== '?' && v !== '????.??.??' && !(k === 'Result' && v === '*'),
    );
    return hasMoves || hasRealHeaders;
  });
}

export function headerRecord(game: PgnGame): Record<string, string> {
  return Object.fromEntries(game.headers.entries());
}

/** The variant a game is played in, or null for one we cannot play (crazyhouse…). */
export function variantOf(game: PgnGame): Variant | null {
  const declared = variantFromHeader(game.headers.get('Variant'));
  if (declared !== 'standard') return declared;
  const fen = game.headers.get('FEN');
  if (fen) {
    try {
      if (looksLike960(fen)) return 'chess960';
    } catch {
      /* an unreadable FEN is reported by replay() */
    }
  }
  return 'standard';
}

export function startPosition(game: PgnGame): Position {
  const fen = game.headers.get('FEN');
  return fen ? positionFromFen(fen) : Chess.default();
}

/** The main line as written, without checking legality (cheap: for listing). */
export function mainlineSans(game: PgnGame): string[] {
  return [...game.moves.mainline()].map((d) => d.san);
}

/** Replay the main line, recording every position. Stops at the first illegal move. */
export function replay(game: PgnGame): ReplayedGame {
  const headers = headerRecord(game);
  const variant = variantOf(game);
  if (variant === null) {
    return {
      headers,
      variant: 'standard',
      startFen: '',
      moves: [],
      error: `Variant "${headers.Variant}" is not supported (standard chess and Chess960/Freestyle only).`,
    };
  }
  let pos: Position;
  try {
    pos = startPosition(game);
  } catch (err) {
    return { headers, variant, startFen: '', moves: [], error: (err as Error).message };
  }
  const startFen = fenOf(pos);
  const moves: MoveRecord[] = [];
  let error: string | null = null;
  let ply = 0;
  for (const data of game.moves.mainline()) {
    const move = parseSan(pos, data.san);
    if (!move) {
      const no = pos.fullmoves;
      error = `Illegal or unreadable move "${data.san}" at ${no}${pos.turn === 'white' ? '.' : '...'}`;
      break;
    }
    const fenBefore = fenOf(pos);
    const color = pos.turn;
    const moveNumber = pos.fullmoves;
    const uci = uciOf(move);
    const san = makeSanAndPlay(pos, move);
    ply++;
    moves.push({
      ply,
      moveNumber,
      color,
      san,
      uci,
      fenBefore,
      fenAfter: fenOf(pos),
      comments: data.comments ?? [],
      nags: data.nags ?? [],
    });
  }
  return { headers, variant, startFen, moves, error };
}

/** One game back to PGN text (chessops' writer: standard tag order, 80 columns). */
export function writePgn(game: PgnGame): string {
  return makePgn(game);
}

/**
 * Identity of a game for de-duplication: the same players, date, result, start
 * and moves. Re-importing a month's archive from chess.com must not double up.
 */
export function gameKey(game: PgnGame): string {
  const h = game.headers;
  const parts = [
    h.get('White') ?? '',
    h.get('Black') ?? '',
    h.get('Date') ?? h.get('UTCDate') ?? '',
    h.get('Result') ?? '',
    h.get('FEN') ?? '',
    mainlineSans(game).join(' '),
  ];
  return createHash('sha1').update(parts.join('|')).digest('hex');
}

/** The main line's fingerprint, stored with an analysis so a later edit marks it stale. */
export function movesKey(startFen: string, moves: { uci: string }[]): string {
  return createHash('sha1')
    .update(`${startFen}|${moves.map((m) => m.uci).join(' ')}`)
    .digest('hex');
}

/** `2026.10.27` → `2026-10-27`; null for a missing or partial date. */
export function isoDate(headers: Record<string, string>): string | null {
  const raw = headers.Date ?? headers.UTCDate ?? '';
  const m = /^(\d{4})\.(\d{2})\.(\d{2})$/.exec(raw.trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/**
 * The opening's name: Lichess writes `Opening`; chess.com writes an `ECOUrl`
 * whose last path segment is the name with dashes.
 */
export function openingName(headers: Record<string, string>): string | null {
  if (headers.Opening && headers.Opening !== '?') return headers.Opening;
  const url = headers.ECOUrl;
  if (url) {
    const last = decodeURIComponent(url.split('/').pop() ?? '').replace(/-/g, ' ').trim();
    if (last) return last.replace(/\s+\d+\s*\.{0,3}.*$/, '').trim() || last;
  }
  return null;
}

/** A link back to the game on the site it came from, when the PGN carries one. */
export function gameLink(headers: Record<string, string>): string | null {
  for (const key of ['Link', 'Site', 'GameURL']) {
    const v = headers[key];
    if (v && /^https?:\/\//.test(v)) return v;
  }
  return null;
}

/** Real header value, or null for PGN's `?` placeholders. */
export function header(headers: Record<string, string>, key: string): string | null {
  const v = headers[key];
  if (v === undefined) return null;
  const t = v.trim();
  return t === '' || t === '?' || t === '-' ? null : t;
}
