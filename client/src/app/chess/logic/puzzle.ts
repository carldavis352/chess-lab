import type { Position } from 'chessops/chess';
import { makeFen } from 'chessops/fen';
import { makeSanAndPlay } from 'chessops/san';
import type { Move } from 'chessops/types';
import { makeUci, parseUci } from 'chessops/util';
import { normalizeMove } from 'chessops/chess';
import { positionFromFen } from './tree';

/**
 * Puzzles and endgame drills, client side: replaying a puzzle's line,
 * checking a move against it, and deciding when a drill is won or lost.
 * Free of Angular, so it is unit-tested directly.
 */

/** A move in chessops UCI (castling as king takes rook), legal here, or null. */
export function legalUci(pos: Position, uci: string): Move | null {
  const parsed = parseUci(uci);
  if (!parsed) return null;
  const move = normalizeMove(pos, parsed);
  return pos.isLegal(move) ? move : null;
}

/** The position after the first `n` moves of a line. */
export function positionAfter(fen: string, moves: string[], n: number): Position {
  const pos = positionFromFen(fen);
  for (const uci of moves.slice(0, n)) {
    const move = legalUci(pos, uci);
    if (!move) break;
    pos.play(move);
  }
  return pos;
}

export function fenAfter(fen: string, moves: string[], n: number): string {
  return makeFen(positionAfter(fen, moves, n).toSetup());
}

/**
 * SAN of every move of a line, numbered: ["23... Bxe5", "24. Nf5", "exf5", …].
 * A black move at index `from` (where a shown line starts) keeps its number too.
 */
export function numberedSans(fen: string, moves: string[], from = 0): string[] {
  const pos = positionFromFen(fen);
  const out: string[] = [];
  moves.forEach((uci, i) => {
    const move = legalUci(pos, uci);
    if (!move) return;
    const white = pos.turn === 'white';
    const number = pos.fullmoves;
    const san = makeSanAndPlay(pos, move);
    out.push(white ? `${number}. ${san}` : i === 0 || i === from ? `${number}... ${san}` : san);
  });
  return out;
}

export type MoveCheck = 'correct' | 'solved' | 'wrong';

/**
 * Judge the solver's move after `played` moves of the line. The puzzle's
 * move is right; so is any move that mates on the spot (Lichess accepts an
 * alternative mate too). The last solver move of the line solves it.
 */
export function checkMove(fen: string, moves: string[], played: number, uci: string): MoveCheck {
  const pos = positionAfter(fen, moves, played);
  const move = legalUci(pos, uci);
  if (!move) return 'wrong';
  const expected = moves[played] ? legalUci(pos, moves[played]!) : null;
  const same = expected !== null && makeUci(expected) === makeUci(move);
  const after = pos.clone();
  after.play(move);
  if (after.isCheckmate()) return 'solved';
  if (!same) return 'wrong';
  return played + 1 >= moves.length ? 'solved' : 'correct';
}

/** Lichess theme ids → words: "mateIn2" → "Mate in 2", "hangingPiece" → "Hanging piece". */
const THEME_NAMES: Record<string, string> = {
  advancedPawn: 'Advanced pawn',
  anastasiaMate: "Anastasia's mate",
  arabianMate: 'Arabian mate',
  attackingF2F7: 'Attacking f2/f7',
  backRankMate: 'Back-rank mate',
  bodenMate: "Boden's mate",
  capturingDefender: 'Capture the defender',
  crushing: 'Crushing',
  defensiveMove: 'Defensive move',
  discoveredAttack: 'Discovered attack',
  doubleBishopMate: 'Double bishop mate',
  doubleCheck: 'Double check',
  dovetailMate: 'Dovetail mate',
  enPassant: 'En passant',
  exposedKing: 'Exposed king',
  hangingPiece: 'Hanging piece',
  hookMate: 'Hook mate',
  interference: 'Interference',
  intermezzo: 'Intermezzo',
  killBoxMate: 'Kill box mate',
  kingsideAttack: 'Kingside attack',
  knightEndgame: 'Knight endgame',
  long: 'Long (3 moves)',
  morphysMate: "Morphy's mate",
  pillsburysMate: "Pillsbury's mate",
  swallowstailMate: "Swallow's tail mate",
  oneMove: 'One move',
  queenRookEndgame: 'Queen and rook endgame',
  queensideAttack: 'Queenside attack',
  quietMove: 'Quiet move',
  rookEndgame: 'Rook endgame',
  short: 'Short (2 moves)',
  smotheredMate: 'Smothered mate',
  superGM: 'Super GM game',
  trappedPiece: 'Trapped piece',
  underPromotion: 'Underpromotion',
  veryLong: 'Very long (4+ moves)',
  xRayAttack: 'X-ray attack',
};

export function themeLabel(theme: string): string {
  if (THEME_NAMES[theme]) return THEME_NAMES[theme]!;
  const mateIn = /^mateIn(\d)$/.exec(theme);
  if (mateIn) return `Mate in ${mateIn[1]}`;
  const words = theme.replace(/([a-z])([A-Z0-9])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Themes offered when importing from Lichess (the database has many more; any can be typed). */
export const IMPORT_THEMES = [
  'fork',
  'pin',
  'skewer',
  'discoveredAttack',
  'doubleCheck',
  'hangingPiece',
  'trappedPiece',
  'sacrifice',
  'deflection',
  'attraction',
  'clearance',
  'intermezzo',
  'quietMove',
  'defensiveMove',
  'mateIn1',
  'mateIn2',
  'mateIn3',
  'backRankMate',
  'smotheredMate',
  'endgame',
  'rookEndgame',
  'pawnEndgame',
  'promotion',
  'zugzwang',
] as const;

// ---------------------------------------------------------------------------
// endgame drills

export type EndgameGoal = 'mate' | 'promote' | 'draw';

export interface DrillOutcome {
  result: 'success' | 'fail';
  reason: string;
}

/** A white-view eval as `side` sees it: positive is good for `side`; mates count as ±10000. */
export function evalFor(ev: { cp: number | null; mate: number | null }, side: 'white' | 'black'): number {
  const sign = side === 'white' ? 1 : -1;
  if (ev.mate !== null) return sign * (ev.mate > 0 ? 10_000 - ev.mate : ev.mate < 0 ? -10_000 - ev.mate : 0);
  return sign * (ev.cp ?? 0);
}

/**
 * Whether a drill is over after a move. `over` is the game-over check of the
 * position (checkmate, stalemate, insufficient material, fifty moves,
 * threefold), `youMoved` says whose move it was, `promoted` that your move
 * just promoted, `evalForYou` the engine's eval of the position for your side
 * (when it has one), `yourMoves` how many moves you've made.
 */
export function drillOutcome(
  goal: EndgameGoal,
  input: {
    over: { result: string; reason: string } | null;
    side: 'white' | 'black';
    youMoved: boolean;
    promoted: boolean;
    evalForYou: number | null;
    yourMoves: number;
    holdMoves: number;
  },
): DrillOutcome | null {
  const { over, side } = input;
  if (over) {
    const won = over.result === (side === 'white' ? '1-0' : '0-1');
    const drawn = over.result === '1/2-1/2';
    if (goal === 'draw') {
      return drawn ? { result: 'success', reason: `Drawn by ${over.reason} — you held it.` } : { result: 'fail', reason: 'Checkmate — the engine broke through.' };
    }
    if (won) return { result: 'success', reason: 'Checkmate!' };
    return { result: 'fail', reason: drawn ? `Drawn by ${over.reason} — the win got away.` : 'You were checkmated.' };
  }
  if (goal === 'promote' && input.youMoved && input.promoted && input.evalForYou !== null && input.evalForYou >= 400) {
    return { result: 'success', reason: 'Promoted, with a won position — the rest is a queen mate.' };
  }
  if (goal === 'draw') {
    if (!input.youMoved && input.evalForYou !== null && input.evalForYou <= -500) {
      return { result: 'fail', reason: 'The engine is winning now — the draw got away.' };
    }
    if (input.holdMoves > 0 && input.yourMoves >= input.holdMoves && (input.evalForYou === null || input.evalForYou > -200)) {
      return { result: 'success', reason: `You held for ${input.holdMoves} moves — that's a draw.` };
    }
  }
  return null;
}
