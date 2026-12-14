import type { Board } from 'chessops/board';
import { parseFen } from 'chessops/fen';
import type { Color, Role } from 'chessops/types';

/**
 * Material for the strips beside the board: the pieces each side has taken
 * and who is ahead on points. Kept free of Angular and the DOM.
 */

/** Taken pieces are listed cheapest first, the way chess.com shows them. */
const ORDER: Role[] = ['pawn', 'knight', 'bishop', 'rook', 'queen'];
const VALUE: Record<Role, number> = { pawn: 1, knight: 3, bishop: 3, rook: 5, queen: 9, king: 0 };
const FULL_SET: Record<Role, number> = { pawn: 8, knight: 2, bishop: 2, rook: 2, queen: 1, king: 1 };

export interface Material {
  /** The opponent's pieces each side has taken, cheapest first. */
  taken: Record<Color, Role[]>;
  /** White's points on the board minus Black's (pawn 1, knight and bishop 3, rook 5, queen 9). */
  balance: number;
}

const opposite = (c: Color): Color => (c === 'white' ? 'black' : 'white');

function points(board: Board, color: Color): number {
  return ORDER.reduce((sum, role) => sum + VALUE[role] * board.pieces(color, role).size(), 0);
}

/**
 * Material along a line of positions: the FENs from the start of the game to
 * the current move. A piece is taken when one of the opponent's pieces
 * disappears on a move, so a promotion (the mover's own pawn becoming a piece)
 * takes nothing. Pieces already missing from the starting position (a game
 * started from the middle of another) count as taken before the first move.
 */
export function material(fens: string[]): Material {
  const setups = fens.map((fen) => parseFen(fen).unwrap());
  const taken: Record<Color, Role[]> = { white: [], black: [] };
  const first = setups[0];
  if (!first) return { taken, balance: 0 };

  for (const color of ['white', 'black'] as const) {
    for (const role of ORDER) {
      const missing = FULL_SET[role] - first.board.pieces(opposite(color), role).size();
      for (let i = 0; i < missing; i++) taken[color].push(role);
    }
  }
  for (let i = 1; i < setups.length; i++) {
    const before = setups[i - 1]!;
    const after = setups[i]!;
    const victim = opposite(before.turn);
    for (const role of ORDER) {
      const lost = before.board.pieces(victim, role).size() - after.board.pieces(victim, role).size();
      for (let n = 0; n < lost; n++) taken[before.turn].push(role);
    }
  }
  for (const color of ['white', 'black'] as const) taken[color].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));

  const board = setups[setups.length - 1]!.board;
  return { taken, balance: points(board, 'white') - points(board, 'black') };
}
