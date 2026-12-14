import { Chess, castlingSide, normalizeMove, type Position } from 'chessops/chess';
import { INITIAL_FEN, makeFen, parseFen } from 'chessops/fen';
import { makeSan, makeSanAndPlay, parseSan } from 'chessops/san';
import { makeSquare, makeUci, parseUci, squareFromCoords, squareRank } from 'chessops/util';
import type { Move, Role } from 'chessops/types';
import { BadRequest } from '../errors.js';

/**
 * Chess rules, via chessops (the rules library behind Lichess). Everything that
 * touches a position goes through here, so the server has one notion of what a
 * legal move is, and one place that knows about the two castling notations:
 *
 *   - chessops (and UCI engines in Chess960 mode) castle as "king takes own
 *     rook": e1h1. That is the only form that is unambiguous in Chess960.
 *   - UCI engines in standard mode castle as a two-square king move: e1g1.
 *
 * `toEngineUci` / `fromEngineUci` convert at the engine boundary; everything
 * else — the API, stored analysis, the client — uses chessops' form.
 */

export type Variant = 'standard' | 'chess960';
export type Color = 'white' | 'black';

/** One evaluation, always from WHITE's point of view. */
export interface Evaluation {
  /** Centipawns. Null when the line is a forced mate. */
  cp: number | null;
  /** Moves to mate, positive when white mates. 0 = the side to move is mated. */
  mate: number | null;
}

export function positionFromFen(fen: string): Chess {
  const setup = parseFen(fen.trim());
  if (setup.isErr) throw new BadRequest(`Invalid FEN "${fen}": ${setup.error.message}`);
  const pos = Chess.fromSetup(setup.value);
  if (pos.isErr) throw new BadRequest(`Illegal position "${fen}": ${pos.error.message}`);
  return pos.value;
}

export function fenOf(pos: Position): string {
  return makeFen(pos.toSetup());
}

export { INITIAL_FEN };

/**
 * Whether a start position needs Chess960 castling rules: any position whose
 * castling rook or king is not on its standard square.
 */
export function looksLike960(fen: string): boolean {
  const pos = positionFromFen(fen);
  for (const color of ['white', 'black'] as const) {
    const back = color === 'white' ? 0 : 7;
    const rooks = pos.castles.rook[color];
    if (rooks.a === undefined && rooks.h === undefined) continue;
    if (pos.board.kingOf(color) !== squareFromCoords(4, back)) return true;
    if (rooks.a !== undefined && rooks.a !== squareFromCoords(0, back)) return true;
    if (rooks.h !== undefined && rooks.h !== squareFromCoords(7, back)) return true;
  }
  return false;
}

/** A PGN `Variant` header value → our variant, or null when it is not one we play. */
export function variantFromHeader(value: string | undefined): Variant | null {
  const v = (value ?? '').trim().toLowerCase();
  if (v === '' || ['standard', 'chess', 'normal', 'classical', 'from position', 'fromposition'].includes(v)) {
    return 'standard';
  }
  // Freestyle chess is the current name for Chess960 (Fischer random).
  if (/960|fischer|freestyle|frc/.test(v)) return 'chess960';
  return null;
}

export function sideToMove(pos: Position): Color {
  return pos.turn;
}

/** Play a UCI move (chessops form, or a standard two-square castle). */
export function moveFromUci(pos: Position, uci: string): Move | undefined {
  const parsed = parseUci(uci.trim());
  if (!parsed) return undefined;
  const move = normalizeMove(pos, parsed);
  return pos.isLegal(move) ? move : undefined;
}

/** Parse a move given as SAN or UCI. */
export function parseMove(pos: Position, text: string): Move | undefined {
  const trimmed = text.trim().replace(/[!?]+$/, '');
  return parseSan(pos, trimmed) ?? moveFromUci(pos, trimmed);
}

/** A move in the notation an engine expects for this variant. */
export function toEngineUci(pos: Position, move: Move, chess960: boolean): string {
  if (chess960 || !('from' in move)) return makeUci(move);
  const side = castlingSide(pos, move);
  if (!side) return makeUci(move);
  const to = squareFromCoords(side === 'h' ? 6 : 2, squareRank(move.from))!;
  return `${makeSquare(move.from)}${makeSquare(to)}`;
}

/** An engine's move string → a legal move in `pos`, or undefined. */
export function fromEngineUci(pos: Position, uci: string): Move | undefined {
  return moveFromUci(pos, uci);
}

/** UCI string in chessops form (castling = king takes rook). */
export function uciOf(move: Move): string {
  return makeUci(move);
}

export function sanOf(pos: Position, move: Move): string {
  return makeSan(pos, move);
}

/**
 * Turn an engine principal variation into SAN, stopping at the first move that
 * is not legal (an engine line can run past a position we consider over).
 */
export function pvToSan(start: Position, pv: string[], limit = pv.length): string[] {
  const pos = start.clone();
  const out: string[] = [];
  for (const uci of pv.slice(0, limit)) {
    const move = fromEngineUci(pos, uci);
    if (!move) break;
    out.push(makeSanAndPlay(pos, move));
  }
  return out;
}

/** "12. Nf3 Nc6 13. Bb5" — SAN moves numbered from `pos`. */
export function numberedLine(start: Position, sans: string[]): string {
  let moveNo = start.fullmoves;
  let white = start.turn === 'white';
  const parts: string[] = [];
  sans.forEach((san, i) => {
    if (white) parts.push(`${moveNo}. ${san}`);
    else parts.push(i === 0 ? `${moveNo}... ${san}` : san);
    if (!white) moveNo++;
    white = !white;
  });
  return parts.join(' ');
}

const PIECE_CHAR: Record<Role, string> = { pawn: 'p', knight: 'n', bishop: 'b', rook: 'r', queen: 'q', king: 'k' };

/**
 * A plain-text board, white at the bottom. Models misread FEN strings; a drawn
 * board cuts positional mistakes, so the MCP tools return one with every FEN.
 */
export function textBoard(pos: Position, orientation: Color = 'white'): string {
  const ranks = orientation === 'white' ? [7, 6, 5, 4, 3, 2, 1, 0] : [0, 1, 2, 3, 4, 5, 6, 7];
  const files = orientation === 'white' ? [0, 1, 2, 3, 4, 5, 6, 7] : [7, 6, 5, 4, 3, 2, 1, 0];
  const lines = ['  +-----------------+'];
  for (const rank of ranks) {
    const cells = files.map((file) => {
      const piece = pos.board.get(squareFromCoords(file, rank)!);
      if (!piece) return '.';
      const ch = PIECE_CHAR[piece.role];
      return piece.color === 'white' ? ch.toUpperCase() : ch;
    });
    lines.push(`${rank + 1} | ${cells.join(' ')} |`);
  }
  lines.push('  +-----------------+');
  lines.push(`    ${files.map((f) => 'abcdefgh'[f]).join(' ')}`);
  lines.push(`${pos.turn === 'white' ? 'White' : 'Black'} to move.`);
  return lines.join('\n');
}

/** Human status of a position: checkmate, stalemate, draw reason, or null while play goes on. */
export function terminalStatus(pos: Position): string | null {
  if (pos.isCheckmate()) return `checkmate — ${pos.turn === 'white' ? 'black' : 'white'} wins`;
  if (pos.isStalemate()) return 'stalemate — draw';
  if (pos.isInsufficientMaterial()) return 'insufficient material — draw';
  return null;
}

/** "+0.35", "-1.20", "#3", "#-2", "#" (mated). White's point of view. */
export function formatEval(ev: Evaluation): string {
  if (ev.mate !== null) return ev.mate === 0 ? '#' : `#${ev.mate}`;
  const pawns = (ev.cp ?? 0) / 100;
  return `${pawns > 0 ? '+' : ''}${pawns.toFixed(2)}`;
}

export function legalSans(pos: Position): string[] {
  const out: string[] = [];
  for (const [from, dests] of pos.allDests()) {
    for (const to of dests) {
      const piece = pos.board.get(from);
      const promotes =
        piece?.role === 'pawn' && (squareRank(to) === 7 || squareRank(to) === 0);
      if (promotes) {
        for (const promotion of ['queen', 'rook', 'bishop', 'knight'] as const) {
          out.push(makeSan(pos, { from, to, promotion }));
        }
      } else {
        out.push(makeSan(pos, { from, to }));
      }
    }
  }
  return [...new Set(out)].sort();
}
