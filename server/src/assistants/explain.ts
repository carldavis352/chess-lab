import type { ChatRequest, EngineNotes } from './chat.js';

/**
 * The coach without an AI: Stockfish's findings in plain sentences. It answers
 * when no AI is set up, when the player picks it, and in place of an AI answer
 * that failed its check. Everything here is read off the engine's lines.
 */

const WORD: Record<string, string> = {
  inaccuracy: 'an inaccuracy',
  mistake: 'a mistake',
  blunder: 'a blunder',
  good: 'a good move',
  best: 'the best move',
};

/** "White is winning", from an evaluation (White's point of view). */
export function standing(ev: { cp: number | null; mate: number | null }): string {
  if (ev.mate !== null) return ev.mate > 0 ? `White has a forced mate in ${ev.mate}` : `Black has a forced mate in ${-ev.mate}`;
  const cp = ev.cp ?? 0;
  const side = cp > 0 ? 'White' : 'Black';
  const size = Math.abs(cp);
  if (size < 30) return 'the position is about even';
  if (size < 90) return `${side} is slightly better`;
  if (size < 250) return `${side} is clearly better`;
  return `${side} is winning`;
}

export function explain(req: ChatRequest, notes: EngineNotes): string {
  const out: string[] = [];
  const v = req.verdict;
  if (v) {
    const slip = v.judgement !== 'best' && v.judgement !== 'good';
    const from = Math.round(v.winBefore);
    const to = Math.round(v.winAfter);
    const side = v.color === 'white' ? 'White' : 'Black';
    const drop = from > to && slip ? ` ${side}'s winning chances went from ${from}% to ${to}%.` : '';
    out.push(
      `**${v.moveNumber}${v.color === 'white' ? '.' : '...'} ${v.san}** was ${WORD[v.judgement] ?? v.judgement}.${drop}${v.note ? ` ${v.note}.` : ''}`,
    );
    if (v.facts.length > 0) out.push(v.facts.map((f) => `- ${f}`).join('\n'));
    if (v.reply && slip) out.push(`The strongest answer to it is **${v.reply.text}** (${v.reply.evalText}).`);
    if (v.best && slip) out.push(`Better was **${v.best.text}** (${v.best.evalText}).`);
  }
  for (const a of notes.asked) {
    const where = a.from === 'before' ? ' instead' : '';
    if (a.terminal) out.push(`**${a.label}**${where} ends the game: ${a.terminal}.`);
    else if (a.line) out.push(`After **${a.label}**${where}, ${standing(a.line.eval)} (${a.line.evalText}). The engine continues ${a.line.text}.`);
  }
  if (notes.threat) out.push(`If the other side could move now, it would play **${notes.threat.text}** (${notes.threat.evalText}).`);
  const best = notes.lines[0];
  if (notes.terminal) out.push(`The game is over: ${notes.terminal}.`);
  else if (best) {
    out.push(`Now ${standing(best.eval)} (${best.evalText}). The best line is **${best.text}**.`);
    const others = notes.lines.slice(1).map((l) => `${l.san[0]} (${l.evalText})`);
    if (others.length > 0) out.push(`Also possible: ${others.join(', ')}.`);
  }
  return out.length > 0 ? out.join('\n\n') : 'Stockfish found no line to show in this position.';
}
