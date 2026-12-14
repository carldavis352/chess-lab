import { normalizeMove, type Position } from 'chessops/chess';
import { chessgroundDests, chessgroundMove } from 'chessops/compat';
import { parseSan } from 'chessops/san';
import type { Move, Role, SquareName } from 'chessops/types';
import { parseSquare, parseUci, squareRank } from 'chessops/util';

/**
 * Glue between chessops positions and the chessground board: legal
 * destinations, the board's (orig, dest) back to a legal move, promotion, and
 * squares for highlights and arrows. Kept free of Angular and the DOM.
 */

export type Key = string;

/** Legal destinations in chessground's form (both castling notations unless Chess960). */
export function destsFor(pos: Position, chess960: boolean): Map<Key, Key[]> {
  return chessgroundDests(pos, { chess960 }) as Map<Key, Key[]>;
}

/** A pawn reaching the last rank needs a promotion piece before it is a move. */
export function isPromotion(pos: Position, orig: Key, dest: Key): boolean {
  const from = parseSquare(orig);
  const to = parseSquare(dest);
  if (from === undefined || to === undefined) return false;
  const piece = pos.board.get(from);
  return piece?.role === 'pawn' && (squareRank(to) === 7 || squareRank(to) === 0);
}

/** The board's drag/click → a legal chessops move, or null. */
export function moveFromBoard(pos: Position, orig: Key, dest: Key, promotion?: Role): Move | null {
  const from = parseSquare(orig);
  const to = parseSquare(dest);
  if (from === undefined || to === undefined) return null;
  const move = normalizeMove(pos, promotion ? { from, to, promotion } : { from, to });
  return pos.isLegal(move) ? move : null;
}

/** The two squares to highlight for a UCI move (king → rook square for castling). */
export function lastMoveKeys(uci: string | null | undefined): Key[] | undefined {
  if (!uci) return undefined;
  const move = parseUci(uci);
  return move ? (chessgroundMove(move) as Key[]) : undefined;
}

/** Arrow endpoints for a move given in SAN or UCI, if it is legal here. */
export function arrowFor(pos: Position, move: string): { orig: SquareName; dest: SquareName } | null {
  const parsed = parseSan(pos, move) ?? parseUci(move);
  if (!parsed || !('from' in parsed)) return null;
  const legal = normalizeMove(pos, parsed);
  if (!pos.isLegal(legal)) return null;
  const [orig, dest] = chessgroundMove(legal);
  return orig && dest ? { orig, dest } : null;
}

/** For chessground's `check` option: the side in check, or false. */
export function checkColor(pos: Position): 'white' | 'black' | false {
  return pos.isCheck() ? pos.turn : false;
}

/**
 * Why the game is over in this position, or null. Repetition needs the history,
 * so the caller passes the FENs of the earlier positions in the game.
 */
export function gameOver(pos: Position, history: string[] = []): { result: '1-0' | '0-1' | '1/2-1/2'; reason: string } | null {
  if (pos.isCheckmate()) return { result: pos.turn === 'white' ? '0-1' : '1-0', reason: 'checkmate' };
  if (pos.isStalemate()) return { result: '1/2-1/2', reason: 'stalemate' };
  if (pos.isInsufficientMaterial()) return { result: '1/2-1/2', reason: 'insufficient material' };
  if (pos.halfmoves >= 100) return { result: '1/2-1/2', reason: 'fifty-move rule' };
  if (history.length) {
    const key = (fen: string) => fen.split(' ').slice(0, 4).join(' ');
    const current = key(history[history.length - 1]!);
    if (history.filter((f) => key(f) === current).length >= 3) return { result: '1/2-1/2', reason: 'threefold repetition' };
  }
  return null;
}
