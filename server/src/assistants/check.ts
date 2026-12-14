import type { Position } from 'chessops/chess';
import { fenOf, legalSans, parseMove, positionFromFen } from '../chess/position.js';
import { prepareLine } from '../engine/search.js';
import { falseClaims } from './board.js';
import type { ChatRequest, EngineNotes } from './chat.js';

/**
 * Checks an answer against the board and Stockfish before the player sees it.
 *
 * A small model writes fluent English and invents chess. Three kinds of
 * invention can be caught for certain: a move that isn't legal anywhere the
 * answer could be talking about, an evaluation the engine never gave, and a
 * plain statement about the board that is false ("the knight on c6 attacks the
 * bishop on b5"). An answer with any of them goes back once, then the engine's own explanation
 * replaces it (`answer.ts`).
 *
 * What this can't catch is a legal move praised for the wrong reason, so the
 * prompt still carries the rules, and the engine's lines are there to compare.
 */

/** Moves that can only be moves: a bare "e4" is as often a square, so it isn't judged. */
const MOVE_RE =
  /(?<![A-Za-z0-9])(?:O-O-O|O-O|0-0-0|0-0|[KQRBN][a-h]?[1-8]?x?[a-h][1-8]|[a-h]x[a-h][1-8](?:=?[QRBN])?|[a-h][18]=[QRBN])(?![A-Za-z0-9])/g;
/** "+1.25", "-0.80", "−3.1". */
const SCORE_RE = /(?<![\w.])[+\-−]\d{1,3}\.\d{1,2}(?!\d|\.\d)/g;
/** "#3", "#-2", "mate in 4". */
const MATE_RE = /#-?(\d{1,3})\b|\bmates? in (\d{1,3})\b/gi;
const PERCENT_RE = /(?<![\d.])(\d{1,3})(?:\.\d+)?\s?%/g;

const plain = (san: string) => san.replace(/[+#=]/g, '').replace(/0/g, 'O');
const score = (text: string) => Number(text.replace('−', '-'));
const mates = (text: string) => [...text.matchAll(MATE_RE)].map((m) => Number(m[1] ?? m[2]));

export interface Evidence {
  /** Positions an answer may talk about. */
  positions: Position[];
  /** Moves named in the prompt, or in the engine's replies to the assistant's own checks. */
  moves: Set<string>;
  scores: number[];
  mates: number[];
  percents: number[];
}

/** The position with the other side to move (what a side threatens); null when that isn't a legal position. */
export function passed(pos: Position): Position | null {
  if (pos.isCheck()) return null;
  const f = fenOf(pos).split(' ');
  f[1] = f[1] === 'w' ? 'b' : 'w';
  f[3] = '-';
  try {
    return positionFromFen(f.join(' '));
  } catch {
    return null;
  }
}

/** Everything the answer may rest on: the board, the lines, and the text the assistant was given. */
export function evidenceFor(req: ChatRequest, notes: EngineNotes, texts: string[]): Evidence {
  const here = prepareLine(req.fen, req.moves, req.variant);
  const before = req.moves.length > 0 ? prepareLine(req.fen, req.moves.slice(0, -1), req.variant).pos : null;
  const positions: Position[] = before ? [here.pos, before] : [here.pos];
  for (const pos of [...positions]) {
    const other = passed(pos);
    if (other) positions.push(other);
  }
  // Along each engine line, so "and after Nxd5 comes Bb5" can be followed.
  const follow = (from: Position | null, sans: string[]) => {
    if (!from) return;
    const walk = from.clone();
    for (const san of sans) {
      const move = parseMove(walk, san);
      if (!move) break;
      walk.play(move);
      positions.push(walk.clone());
    }
  };
  for (const line of notes.lines) follow(here.pos, line.san);
  for (const a of notes.asked) follow(a.from === 'here' ? here.pos : before, [...a.moves, ...(a.line?.san ?? [])]);
  const sansIn = (text: string) => text.split(/\s+/).filter((t) => !/^\d+\.+$/.test(t));
  if (req.verdict?.best) follow(before, sansIn(req.verdict.best.text));
  if (req.verdict?.reply) follow(here.pos, sansIn(req.verdict.reply.text));
  const text = texts.join('\n');
  return {
    positions,
    moves: new Set([...text.matchAll(MOVE_RE)].map((m) => plain(m[0]))),
    scores: [...text.matchAll(SCORE_RE)].map((m) => score(m[0])),
    mates: mates(text),
    percents: [...text.matchAll(PERCENT_RE)].map((m) => Number(m[1])),
  };
}

const ROLE: Record<string, string> = { K: 'king', Q: 'queen', R: 'rook', B: 'bishop', N: 'knight' };

/** "The Bg7 bishop" names a piece where it stands, not a move. */
function standsThere(pos: Position, token: string): boolean {
  const m = /^([KQRBN])([a-h])([1-8])$/.exec(token);
  if (!m) return false;
  const square = 'abcdefgh'.indexOf(m[2]!) + (Number(m[3]) - 1) * 8;
  return pos.board.get(square)?.role === ROLE[m[1]!];
}

/** What is wrong with an answer, one line each; empty when nothing is. */
export function checkAnswer(answer: string, ev: Evidence): string[] {
  const problems = new Set<string>();
  let legal: Set<string> | null = null;
  for (const [token] of answer.matchAll(MOVE_RE)) {
    const san = plain(token);
    if (ev.moves.has(san) || ev.positions.some((p) => standsThere(p, san))) continue;
    legal ??= new Set(ev.positions.flatMap((p) => legalSans(p).map(plain)));
    // "Ngf3" where "Nf3" is enough is still the same legal move.
    if (legal.has(san) || ev.positions.some((p) => parseMove(p, token))) continue;
    problems.add(`${token} is not a legal move here or in the engine's lines`);
  }
  for (const [token] of answer.matchAll(SCORE_RE)) {
    if (!ev.scores.some((s) => Math.abs(s - score(token)) < 0.051)) problems.add(`Stockfish did not give the evaluation ${token}`);
  }
  for (const n of mates(answer)) {
    // Partway down a mating line, the count is smaller.
    if (!ev.mates.some((m) => n <= m)) problems.add(`Stockfish did not find a mate in ${n}`);
  }
  for (const m of answer.matchAll(PERCENT_RE)) {
    const v = Number(m[1]);
    // A figure from the prompt, or the difference between two of them ("you lost 47%").
    const known = ev.percents.some((a) => Math.abs(a - v) <= 1 || ev.percents.some((b) => Math.abs(Math.abs(a - b) - v) <= 1));
    if (!known) problems.add(`Stockfish did not give the figure ${m[0]}`);
  }
  for (const claim of falseClaims(answer, ev.positions)) problems.add(claim);
  return [...problems].slice(0, 6);
}
