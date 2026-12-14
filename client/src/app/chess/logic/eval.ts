/**
 * Evaluation display. Evaluations are always from White's point of view
 * (+ = White better), as on Lichess and in the server's API.
 */

export interface Evaluation {
  cp: number | null;
  mate: number | null;
}

/** Win % for White, 0–100, by Lichess's logistic fit (cp clamped to ±1000). */
export function whiteWinPercent(ev: Evaluation | null | undefined): number {
  if (!ev) return 50;
  if (ev.mate !== null) return ev.mate > 0 ? 100 : ev.mate < 0 ? 0 : 50;
  const cp = Math.max(-1000, Math.min(1000, ev.cp ?? 0));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

/** Win % the analysis lets a move give away before marking it ?! (its inaccuracy threshold). */
export const INACCURACY_WIN_LOSS = 5;

/**
 * Arrow widths for the engine's lines, best first (null = no arrow). The best
 * line always gets a full-width one (10, chessground's arrow width). Another
 * line gets one only while it gives the side to move less than an inaccuracy's
 * worth of win chance against the best, thinner the more it gives: so the
 * board never points at a move the analysis would mark ?!. The lines' text
 * still lists every line.
 */
export function lineArrowWidths(evals: Evaluation[], turn: 'white' | 'black'): (number | null)[] {
  const mover = (ev: Evaluation) => (turn === 'white' ? whiteWinPercent(ev) : 100 - whiteWinPercent(ev));
  const best = evals[0] ? mover(evals[0]) : 0;
  return evals.map((ev, i) => {
    if (i === 0) return 10;
    const lost = Math.max(0, best - mover(ev));
    return lost < INACCURACY_WIN_LOSS ? Math.max(3, Math.round(10 - lost * 1.4)) : null;
  });
}

export function formatEval(ev: Evaluation | null | undefined): string {
  if (!ev) return '—';
  if (ev.mate !== null) return ev.mate === 0 ? '#' : `#${ev.mate}`;
  const pawns = (ev.cp ?? 0) / 100;
  return `${pawns > 0 ? '+' : ''}${pawns.toFixed(Math.abs(pawns) >= 10 ? 0 : 1)}`;
}

export type Judgement = 'best' | 'good' | 'inaccuracy' | 'mistake' | 'blunder';

export const GLYPH: Record<Judgement, string> = {
  best: '',
  good: '',
  inaccuracy: '?!',
  mistake: '?',
  blunder: '??',
};

/** NAG numbers a PGN may carry, as glyphs. */
export function nagGlyph(nag: number): string {
  return ({ 1: '!', 2: '?', 3: '!!', 4: '??', 5: '!?', 6: '?!', 10: '=', 13: '∞', 14: '⩲', 15: '⩱', 16: '±', 17: '∓', 18: '+−', 19: '−+' } as Record<number, string>)[nag] ?? '';
}

/** "12." / "12…" — the move-number prefix for a move by `color`. */
export function moveNumberLabel(moveNumber: number, color: 'white' | 'black'): string {
  return color === 'white' ? `${moveNumber}.` : `${moveNumber}…`;
}
