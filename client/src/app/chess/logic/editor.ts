import { Chess, IllegalSetup } from 'chessops/chess';
import { makeBoardFen, parseBoardFen, parseFen } from 'chessops/fen';
import type { Color } from 'chessops/types';
import { parseSquare } from 'chessops/util';

/**
 * The position editor's state and the FEN it makes. Kept free of Angular and
 * the DOM: the editor component only moves pieces around and asks these
 * functions what the result means.
 */
export interface EditorSetup {
  /** The board part of a FEN: "rnbqkbnr/pppppppp/8/…". */
  placement: string;
  turn: Color;
  /** Castling rights asked for, letters from "KQkq". Only those the placement allows are used. */
  castling: string;
}

export const START_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
export const EMPTY_PLACEMENT = '8/8/8/8/8/8/8/8';

export const CASTLING_RIGHTS = [
  { right: 'K', label: 'White O-O', king: 'e1', rook: 'h1', color: 'white' },
  { right: 'Q', label: 'White O-O-O', king: 'e1', rook: 'a1', color: 'white' },
  { right: 'k', label: 'Black O-O', king: 'e8', rook: 'h8', color: 'black' },
  { right: 'q', label: 'Black O-O-O', king: 'e8', rook: 'a8', color: 'black' },
] as const;

/** The castling rights whose king and rook stand on their starting squares, as letters from "KQkq". */
export function castlingAllowed(placement: string): string {
  const board = parseBoardFen(placement);
  if (board.isErr) return '';
  const b = board.value;
  return CASTLING_RIGHTS.filter(({ king, rook, color }) => {
    const k = b.get(parseSquare(king)!);
    const r = b.get(parseSquare(rook)!);
    return k?.role === 'king' && k.color === color && r?.role === 'rook' && r.color === color;
  })
    .map((c) => c.right)
    .join('');
}

/** The full FEN: the rights asked for that the placement allows, no en passant, move 1. */
export function setupFen(s: EditorSetup): string {
  const allowed = castlingAllowed(s.placement);
  const rights = [...'KQkq'].filter((c) => s.castling.includes(c) && allowed.includes(c)).join('');
  return `${s.placement} ${s.turn === 'white' ? 'w' : 'b'} ${rights || '-'} - 0 1`;
}

/** The editor's state from a FEN or just its board part; null when the board can't be read. */
export function setupFromFen(fen: string): EditorSetup | null {
  const parts = fen.trim().split(/\s+/);
  const board = parseBoardFen(parts[0] ?? '');
  if (board.isErr) return null;
  return {
    placement: makeBoardFen(board.value),
    turn: parts[1] === 'b' ? 'black' : 'white',
    castling: [...(parts[2] ?? '')].filter((c) => 'KQkq'.includes(c)).join(''),
  };
}

/** Why the position can't be analysed or played, in words; null when it can. */
export function setupProblem(s: EditorSetup): string | null {
  const setup = parseFen(setupFen(s));
  if (setup.isErr) return 'That is not a readable position.';
  const pos = Chess.fromSetup(setup.value);
  if (pos.isOk) return null;
  const mover = s.turn === 'white' ? 'White' : 'Black';
  const other = s.turn === 'white' ? 'Black' : 'White';
  switch (pos.error.message) {
    case IllegalSetup.Empty:
      return 'The board is empty.';
    case IllegalSetup.Kings:
      return 'Each side needs exactly one king.';
    case IllegalSetup.PawnsOnBackrank:
      return 'Pawns can’t stand on the first or last rank.';
    case IllegalSetup.OppositeCheck:
      return `${other} is in check, but it’s ${mover}’s turn. Switch who is to move, or block or remove the check.`;
    default:
      return 'That position isn’t legal.';
  }
}
