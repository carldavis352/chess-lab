import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import type { Position } from 'chessops/chess';
import { arrowFor } from './board';
import type { Evaluation, Judgement } from './eval';

/**
 * The play coach, client side: when to stop the game, what to draw on the
 * board, and the note a move carries into the saved PGN. The judgement and
 * the reasons come from the server (`POST /api/chess/coach/move`), which
 * reads them off Stockfish's lines — nothing here guesses.
 */

export type CoachSetting = 'off' | 'blunders' | 'mistakes' | 'inaccuracies';

export const COACH_SETTINGS: { id: CoachSetting; label: string; blurb: string }[] = [
  { id: 'off', label: 'Off', blurb: 'No coach — just the game.' },
  { id: 'blunders', label: 'Stop me on blunders', blurb: 'The game pauses only when a move throws away a lot.' },
  {
    id: 'mistakes',
    label: 'Stop me on mistakes and blunders',
    blurb: 'The game pauses when a move costs real winning chances. Smaller slips are noted, not stopped.',
  },
  { id: 'inaccuracies', label: 'Stop me on every inaccuracy', blurb: 'The strictest setting: the game pauses on anything the engine dislikes.' },
];

export interface CoachFact {
  kind: string;
  text: string;
  squares: string[];
}

export interface CoachLine {
  san: string[];
  uci: string[];
  text: string;
  eval: Evaluation;
  evalText: string;
}

export interface CoachVerdict {
  engine: string;
  version: string | null;
  depth: number;
  fen: string;
  fenAfter: string;
  moveNumber: number;
  color: 'white' | 'black';
  san: string;
  uci: string;
  judgement: Judgement;
  winBefore: number;
  winAfter: number;
  lost: number;
  evalBefore: string;
  evalAfter: string;
  note: string | null;
  best: CoachLine | null;
  reply: CoachLine | null;
  facts: CoachFact[];
  terminal: string | null;
}

const SEVERITY: Record<Judgement, number> = { best: 0, good: 0, inaccuracy: 1, mistake: 2, blunder: 3 };
const STOP_AT: Record<CoachSetting, number> = { off: Infinity, blunders: 3, mistakes: 2, inaccuracies: 1 };

/** Whether this verdict pauses the game under `setting`. */
export function shouldStop(v: CoachVerdict, setting: CoachSetting): boolean {
  return SEVERITY[v.judgement] >= STOP_AT[setting];
}

/** A judgement worth writing down: inaccuracy or worse. */
export function isSlip(v: Pick<CoachVerdict, 'judgement'>): boolean {
  return SEVERITY[v.judgement] > 0;
}

export const JUDGEMENT_LABEL: Record<Judgement, string> = {
  best: 'Best move',
  good: 'Good move',
  inaccuracy: 'Inaccuracy',
  mistake: 'Mistake',
  blunder: 'Blunder',
};

/** PGN NAGs: ?! = 6, ? = 2, ?? = 4. */
export const JUDGEMENT_NAG: Partial<Record<Judgement, number>> = { inaccuracy: 6, mistake: 2, blunder: 4 };

/** "winning chances 54% → 7%" — the mover's, before and after the move. */
export function winChange(v: Pick<CoachVerdict, 'winBefore' | 'winAfter'>): string {
  return `winning chances ${Math.round(v.winBefore)}% → ${Math.round(v.winAfter)}%`;
}

/** The first `plies` moves of a numbered line ("14. Nd5 Qd7 15. c4 …"). */
export function shortLine(text: string, plies: number): string {
  const out: string[] = [];
  let n = 0;
  for (const token of text.split(' ')) {
    if (n >= plies) return `${out.join(' ')} …`;
    out.push(token);
    if (!/^\d+\.(\.\.)?$/.test(token)) n++;
  }
  return out.join(' ');
}

/** "12." / "12…" + SAN. */
export function moveLabel(v: Pick<CoachVerdict, 'moveNumber' | 'color' | 'san'>): string {
  return `${v.moveNumber}${v.color === 'white' ? '.' : '…'} ${v.san}`;
}

/**
 * The note a move carries into the saved PGN — the coach's verdict in one
 * paragraph, so a later review (yours, or Claude's over MCP) sees what was
 * said at the board. Null for a good move.
 */
export function coachComment(v: CoachVerdict): string | null {
  if (!isSlip(v)) return null;
  const parts = [`Coach: ${JUDGEMENT_LABEL[v.judgement]} (${winChange(v)}).`];
  for (const f of v.facts) parts.push(f.text);
  if (v.best) parts.push(`Better: ${shortLine(v.best.text, 6)} (${v.best.evalText}).`);
  // A PGN comment ends at the first closing brace.
  return parts.join(' ').replace(/[{}]/g, '');
}

/**
 * Arrows and highlights. `threat`: on the position after the move, the
 * opponent's punishing reply (red) and the squares the facts are about.
 * `better`: on the position before it, the engine's choice (green).
 */
export function coachShapes(v: CoachVerdict, view: 'threat' | 'better', before: Position, after: Position): DrawShape[] {
  const shapes: DrawShape[] = [];
  if (view === 'better') {
    const arrow = v.best?.uci[0] ? arrowFor(before, v.best.uci[0]) : null;
    if (arrow) shapes.push({ orig: arrow.orig as Key, dest: arrow.dest as Key, brush: 'green' });
    return shapes;
  }
  const arrow = v.reply?.uci[0] ? arrowFor(after, v.reply.uci[0]) : null;
  if (arrow) shapes.push({ orig: arrow.orig as Key, dest: arrow.dest as Key, brush: 'red' });
  const marked = new Set<string>(arrow ? [arrow.orig, arrow.dest] : []);
  for (const f of v.facts.slice(0, 2)) {
    for (const sq of f.squares) {
      if (marked.has(sq)) continue;
      marked.add(sq);
      shapes.push({ orig: sq as Key, brush: 'red' });
    }
  }
  return shapes;
}
