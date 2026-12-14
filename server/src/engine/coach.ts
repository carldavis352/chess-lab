import { attacks, between } from 'chessops/attacks';
import { castlingSide, type Position } from 'chessops/chess';
import { makeSan } from 'chessops/san';
import type { Move, Role, Square } from 'chessops/types';
import { makeSquare, opposite } from 'chessops/util';
import {
  formatEval,
  fenOf,
  numberedLine,
  parseMove,
  terminalStatus,
  uciOf,
  type Color,
  type Evaluation,
} from '../chess/position.js';
import { BadRequest } from '../errors.js';
import { judgeMove, mateFor, type Judgement } from './analyse.js';
import type { EngineRegistry } from './registry.js';
import { analysePosition, prepareLine, type EngineLine } from './search.js';

/**
 * The play coach: judge one move the moment it is played, and say in plain
 * words WHY it was a mistake.
 *
 * The judgement is the same Lichess rule set as full-game analysis
 * (`judgeMove`). The "why" is not guessed: every fact below is read off the
 * board and the engine's own lines — the reply that punishes the move, and the
 * line the engine preferred. A fact that cannot be shown from those is not
 * stated, so the explanation never claims more than Stockfish found.
 */

export type FactKind =
  | 'checkmate'
  | 'stalemate'
  | 'draw'
  | 'allows-mate'
  | 'missed-mate'
  | 'unsafe-square'
  | 'removed-defender'
  | 'removed-guard'
  | 'opened-line'
  | 'ignored-attack'
  | 'loses-piece'
  | 'loses-pawn'
  | 'fork'
  | 'skewer'
  | 'check'
  | 'line-material'
  | 'missed-capture'
  | 'positional';

export interface CoachFact {
  kind: FactKind;
  /** One plain sentence. */
  text: string;
  /** Squares the fact is about, for highlights. */
  squares: string[];
}

export interface CoachLine {
  /** SAN, from the position the line starts in. */
  san: string[];
  /** chessops UCI (castling = king takes rook). */
  uci: string[];
  /** Numbered: "14. Nd5 Qd7 15. c4". */
  text: string;
  /** White's point of view. */
  eval: Evaluation;
  evalText: string;
}

export interface CoachVerdict {
  engine: string;
  version: string | null;
  depth: number;
  /** The position before the move, and after it. */
  fen: string;
  fenAfter: string;
  moveNumber: number;
  color: Color;
  san: string;
  uci: string;
  judgement: Judgement;
  /** Win % for the mover before and after; `lost` = what the move gave away. */
  winBefore: number;
  winAfter: number;
  lost: number;
  evalBefore: string;
  evalAfter: string;
  /** "Checkmate is now unavoidable" and the like, when mate decided the judgement. */
  note: string | null;
  /** The engine's line instead of the move. Null when the move was its choice. */
  best: CoachLine | null;
  /** The opponent's best answer to the move — the punishment. Null once the game is over. */
  reply: CoachLine | null;
  /** Why, in words. Empty for a good move. */
  facts: CoachFact[];
  /** Checkmate / stalemate / insufficient material, when the move ended the game. */
  terminal: string | null;
}

const VALUE: Record<Role, number> = { pawn: 1, knight: 3, bishop: 3, rook: 5, queen: 9, king: 0 };

/** A line from `pos`, from SAN or UCI moves, stopping at the first illegal one. */
export function coachLine(pos: Position, moves: string[], ev: Evaluation): CoachLine {
  const walk = pos.clone();
  const san: string[] = [];
  const uci: string[] = [];
  for (const text of moves) {
    const move = parseMove(walk, text);
    if (!move) break;
    san.push(makeSan(walk, move));
    uci.push(uciOf(move));
    walk.play(move);
  }
  return { san, uci, text: numberedLine(pos, san), eval: ev, evalText: formatEval(ev) };
}

function fromEngineLine(l: EngineLine): CoachLine {
  return { san: l.san, uci: l.uci, text: l.text, eval: l.eval, evalText: l.evalText };
}

function article(role: Role): string {
  return role === 'pawn' ? 'a pawn' : `a ${role}`;
}

/** "a knight and a pawn", "two pawns", "a rook, a bishop and a pawn". */
function pieceList(roles: Role[]): string {
  const order: Role[] = ['queen', 'rook', 'bishop', 'knight', 'pawn'];
  const words = { 2: 'two', 3: 'three', 4: 'four', 5: 'five', 6: 'six', 7: 'seven', 8: 'eight' } as Record<number, string>;
  const parts = order
    .map((role) => ({ role, n: roles.filter((r) => r === role).length }))
    .filter((x) => x.n > 0)
    .map((x) => (x.n === 1 ? article(x.role) : `${words[x.n] ?? x.n} ${x.role}s`));
  if (parts.length <= 1) return parts[0] ?? '';
  return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

function attackedBy(pos: Position, square: Square, color: Color): boolean {
  return pos.kingAttackers(square, color, pos.board.occupied).nonEmpty();
}

/**
 * Why a capture wins material by plain count, or null when it is only an
 * exchange: nothing can take back on the square the taker lands on (pieces
 * lined up behind the taker count), or the taker is worth less than what it
 * takes. A defended capture by an equal or bigger piece is not called a loss
 * here — the line's totals speak for it.
 */
function captureCost(after: Position, capture: { from: Square; to: Square }, victimSq: Square, taker: Role, victim: Role): string | null {
  const mover = opposite(after.turn);
  const occupied = after.board.occupied.without(capture.from).without(victimSq);
  if (after.kingAttackers(capture.to, mover, occupied).isEmpty()) {
    return ` for free — nothing can take back on ${makeSquare(capture.to)}`;
  }
  if (VALUE[taker] < VALUE[victim]) return ` — you can take back, but their ${taker} is worth less than your ${victim}`;
  return null;
}

export interface ExplainInput {
  /** The position before the move. */
  before: Position;
  /** The move played; legal in `before`. */
  move: Move;
  /** The engine's line from `before`. */
  best: CoachLine | null;
  /** The engine's line after the move: the opponent's best answer. Null once the game is over. */
  reply: CoachLine | null;
  /** Win % the move gave away. */
  lost: number;
}

/**
 * The facts behind a move's judgement, most important first. Empty for a move
 * that lost less than 5 % (and was not a mate decision).
 */
export function explainMove(input: ExplainInput): CoachFact[] {
  const { before, move, best, reply, lost } = input;
  const mover = before.turn;
  const them = opposite(mover);
  const after = before.clone();
  after.play(move);
  const facts: CoachFact[] = [];
  const themKing = after.board.kingOf(them);
  const myKing = after.board.kingOf(mover);
  const mateBefore = best ? mateFor({ eval: best.eval, turn: mover }, mover) : null;
  const missedMate = (): CoachFact | null =>
    best && mateBefore !== null && mateBefore > 0
      ? {
          kind: 'missed-mate',
          text: mateBefore === 1 ? `You had checkmate in one: ${best.san[0]}.` : `You had a forced checkmate in ${mateBefore}${mateLine(best)}.`,
          squares: [],
        }
      : null;

  // The move ended the game.
  if (after.isCheckmate()) return [{ kind: 'checkmate', text: 'Checkmate.', squares: [] }];
  if (after.isStalemate()) {
    facts.push({
      kind: 'stalemate',
      text: `This is stalemate: ${them} has no legal move and is not in check, so the game ends in a draw.`,
      squares: themKing === undefined ? [] : [makeSquare(themKing)],
    });
    const mate = missedMate();
    if (mate) facts.push(mate);
    return facts;
  }
  if (after.isInsufficientMaterial()) {
    facts.push({ kind: 'draw', text: 'This leaves too little material for either side to checkmate — the game is drawn.', squares: [] });
    return facts;
  }

  // Mate decisions come first: nothing else matters as much.
  const mateAfter = reply ? mateFor({ eval: reply.eval, turn: them }, mover) : null;
  if (reply && mateAfter !== null && mateAfter < 0 && (mateBefore === null || mateBefore > 0)) {
    const n = -mateAfter;
    facts.push({
      kind: 'allows-mate',
      text: n === 1 ? `This allows checkmate in one: ${reply.san[0]}.` : `This allows a forced checkmate in ${n}${mateLine(reply)}.`,
      squares: myKing === undefined ? [] : [makeSquare(myKing)],
    });
  }
  if (mateAfter === null || mateAfter < 0) {
    const mate = missedMate();
    if (mate) facts.push(mate);
  }
  if (facts.length > 0 || lost < 5) return facts;

  const played = makeSan(before, move);
  const from = 'from' in move ? move.from : undefined;
  const moved = from === undefined ? undefined : before.board.get(from);
  const castled = 'from' in move && castlingSide(before, move) !== undefined;
  const landed = castled ? myKing : move.to;
  /** The piece as it stands after the move — a promoted pawn is its new piece. */
  const movedNow = landed === undefined ? undefined : after.board.get(landed);
  /** A square the moved piece covered before the move and no longer covers. */
  const guardedBefore = (sq: Square): boolean =>
    moved !== undefined &&
    movedNow !== undefined &&
    from !== undefined &&
    landed !== undefined &&
    sq !== landed &&
    attacks(moved, from, before.board.occupied).has(sq) &&
    !attacks(movedNow, landed, after.board.occupied).has(sq);
  /** What the move itself took, if anything. */
  const gained = capturedRole(before, move);

  // The better move, and the opponent's answer to it: a loss that also
  // happens after the better move is not what this move did wrong.
  const b = best?.uci[0] && best.uci[0] !== uciOf(move) ? parseMove(before, best.uci[0]) : undefined;
  let bestAnswer: Move | undefined;
  let afterBest: Position | undefined;
  if (best && b && best.uci[1]) {
    afterBest = before.clone();
    afterBest.play(b);
    bestAnswer = parseMove(afterBest, best.uci[1]);
  }

  let material = false; // a fact that says what is lost
  // How the reply works, without a loss of its own: worth saying only when
  // the reply is what does the damage (or when nothing else explains the move).
  let guard: CoachFact | null = null;
  let check: CoachFact | null = null;
  let firstCapture = false;
  const r = reply?.uci[0] ? parseMove(after, reply.uci[0]) : undefined;
  if (reply && r && 'from' in r) {
    const rSan = reply.san[0]!;
    const taker = after.board.get(r.from)!;
    const ep = taker.role === 'pawn' && r.to === after.epSquare;
    const victimSq = ep ? r.to + (them === 'white' ? -8 : 8) : r.to;
    const victim = after.board.get(victimSq);
    // The same piece taken on the same square after the better move too.
    const taken = capturedRole(after, r);
    const anyway =
      taken !== null &&
      bestAnswer !== undefined &&
      afterBest !== undefined &&
      'from' in bestAnswer &&
      bestAnswer.to === r.to &&
      capturedRole(afterBest, bestAnswer) === taken;
    // A recapture of what the move itself took is a trade, not a loss.
    const trade = victimSq === landed && gained !== null && victim !== undefined && VALUE[gained] >= VALUE[victim.role];
    const cost = victim ? captureCost(after, r, victimSq, taker.role, victim.role) : null;
    let captureLoss = 0;
    if (victim && victim.color === mover && victim.role !== 'king' && !anyway && !trade && cost !== null) {
      const sq = makeSquare(victimSq);
      const wasThere = before.board.get(victimSq);
      const sameBefore = wasThere?.color === mover && wasThere.role === victim.role && victimSq !== landed;
      const blocked = from !== undefined && between(r.from, victimSq).has(from);
      const squares = [sq, makeSquare(r.from)];
      let fact: CoachFact;
      if (victimSq === landed) {
        fact = {
          kind: 'unsafe-square',
          text: gained
            ? `${played} takes ${article(gained)}, but ${rSan} takes your ${victim.role} back${cost}.`
            : `${played} puts your ${victim.role} on ${sq}, where ${rSan} takes it${cost}.`,
          squares,
        };
      } else if (sameBefore && guardedBefore(victimSq)) {
        fact = {
          kind: 'removed-defender',
          text: `Your ${moved!.role} on ${makeSquare(from!)} was defending the ${victim.role} on ${sq}; once it moved, ${rSan} takes it${cost}.`,
          squares: [sq, makeSquare(from!)],
        };
      } else if (sameBefore && blocked && !attacks(taker, r.from, before.board.occupied).has(victimSq)) {
        fact = {
          kind: 'opened-line',
          text: `Moving your ${moved?.role ?? 'piece'} off ${makeSquare(from!)} opened the line: ${rSan} takes your ${victim.role} on ${sq}${cost}.`,
          squares,
        };
      } else if (sameBefore && attackedBy(before, victimSq, them)) {
        fact = {
          kind: 'ignored-attack',
          text: `Your ${victim.role} on ${sq} was already under attack, and this move does not save it: ${rSan} takes it${cost}.`,
          squares,
        };
      } else {
        fact = { kind: victim.role === 'pawn' ? 'loses-pawn' : 'loses-piece', text: `${rSan} takes your ${victim.role} on ${sq}${cost}.`, squares };
      }
      facts.push(fact);
      captureLoss = VALUE[victim.role];
      material = true;
      firstCapture = true;
    } else if (!anyway && guardedBefore(r.to)) {
      guard = {
        kind: 'removed-guard',
        text: `Your ${moved!.role} on ${makeSquare(from!)} was guarding ${makeSquare(r.to)}; once it moved, ${rSan} lands there.`,
        squares: [makeSquare(r.to), makeSquare(from!)],
      };
    }

    // After the reply: a fork, a skewer, or at least a check.
    const next = after.clone();
    next.play(r);
    const piece = next.board.get(r.to);
    if (piece) {
      const hits = attacks(piece, r.to, next.board.occupied);
      const targets: { square: Square; role: Role }[] = [];
      for (const sq of hits.intersect(next.board[mover])) {
        const p = next.board.get(sq)!;
        if (p.role === 'pawn') continue;
        const loose = !attackedBy(next, sq, mover);
        // A king can only take what nothing defends; anything else hits a
        // bigger piece, or a loose one.
        const hit =
          p.role === 'king' ||
          (piece.role === 'king' ? loose : VALUE[p.role] > VALUE[piece.role] || (loose && VALUE[p.role] >= 3));
        if (hit) {
          targets.push({ square: sq, role: p.role });
        }
      }
      const king = next.board.kingOf(mover);
      const behind: { square: Square; role: Role }[] = [];
      if (king !== undefined && hits.has(king) && ['bishop', 'rook', 'queen'].includes(piece.role)) {
        const xray = attacks(piece, r.to, next.board.occupied.without(king)).diff(hits);
        for (const sq of xray.intersect(next.board[mover])) {
          const p = next.board.get(sq)!;
          if (between(r.to, sq).has(king) && p.role !== 'pawn') behind.push({ square: sq, role: p.role });
        }
      }
      if (targets.length >= 2) {
        const others = targets.filter((t) => t.role !== 'king').map((t) => `${t.role} on ${makeSquare(t.square)}`);
        facts.push({
          kind: 'fork',
          text: targets.some((t) => t.role === 'king')
            ? `${rSan} gives check and attacks your ${others.join(' and ')} at the same time.`
            : `${rSan} attacks your ${others.join(' and ')} at the same time.`,
          squares: [makeSquare(r.to), ...targets.map((t) => makeSquare(t.square))],
        });
        material = true;
      } else if (behind.length > 0) {
        const t = behind[0]!;
        facts.push({
          kind: 'skewer',
          text: `${rSan} is a skewer: it checks your king, and your ${t.role} on ${makeSquare(t.square)} stands behind it on the same line.`,
          squares: [makeSquare(r.to), makeSquare(king!), makeSquare(t.square)],
        });
        material = true;
      } else if (next.isCheck()) {
        check = { kind: 'check', text: `${rSan} comes with check.`, squares: [makeSquare(r.to)] };
      }
    }

    // What changes hands over the engine's line, against what the better
    // move keeps. Trailing captures of yours are left out of both: the
    // recapture may lie just past the end of the line.
    const tally = lineMaterial(after, reply.uci.slice(0, 10), mover);
    const bestNet = best ? (lineMaterial(before, best.uci.slice(0, 10), mover)?.net ?? 0) : 0;
    const total = (gained ? VALUE[gained] : 0) + (tally?.net ?? 0);
    if (tally && tally.net < 0 && total < bestNet && tally.net !== -captureLoss) {
      const won = tally.won.length ? ` and win ${pieceList(tally.won)}` : '';
      facts.push({
        kind: 'line-material',
        text: `In the engine's line (${numberedLine(after, reply.san.slice(0, tally.plies))}) you lose ${pieceList(tally.lost)}${won}.`,
        squares: [],
      });
      material = true;
    }
  }
  // How the reply works goes after what it does, before the line's totals.
  const how = (material ? [guard, firstCapture ? null : check] : [guard]).filter((f): f is CoachFact => f !== null);
  const totals = facts.findIndex((f) => f.kind === 'line-material');
  facts.splice(totals === -1 ? facts.length : totals, 0, ...how);

  // A capture the engine wanted and the move passed up.
  if (best && b && 'from' in b && !('from' in move && move.to === b.to)) {
    const taker = before.board.get(b.from)!;
    const target = before.board.get(b.to);
    if (target && target.color === them) {
      const sq = makeSquare(b.to);
      const loose = before.kingAttackers(b.to, them, before.board.occupied.without(b.from)).isEmpty();
      const why = loose ? ' — nothing defended it' : VALUE[taker.role] < VALUE[target.role] ? `, ${article(taker.role)} for ${article(target.role)}` : '';
      facts.push({ kind: 'missed-capture', text: `You could have taken the ${target.role} on ${sq} with ${best.san[0]}${why}.`, squares: [sq] });
      material = true;
    }
  }

  if (!material) {
    facts.push({
      kind: 'positional',
      text: best
        ? `The engine's lines don't show you losing more material than after ${best.san[0]} — the cost is in the position. Compare its line for ${best.san[0]} with its reply to your move.`
        : "The engine's line doesn't show you losing material — the cost is in the position.",
      squares: [],
    });
  }
  return facts;
}

/** ": <the whole line>" when it reaches the mate, else ", starting with <move>" — never a line cut off short of the mate it promises. */
function mateLine(line: CoachLine): string {
  return line.san.at(-1)?.endsWith('#') ? `: ${line.text}` : `, starting with ${line.san[0]}`;
}

/** The piece `move` captures in `pos` (en passant included), or null. */
function capturedRole(pos: Position, move: Move): Role | null {
  if (!('from' in move)) return null;
  const target = pos.board.get(move.to);
  if (target && target.color !== pos.turn) return target.role;
  if (pos.board.get(move.from)?.role === 'pawn' && move.to === pos.epSquare) return 'pawn';
  return null;
}

/** Pieces each side loses over `uci` from `pos`, `mover`'s view. */
function lineMaterial(pos: Position, uci: string[], mover: Color): { lost: Role[]; won: Role[]; net: number; plies: number } | null {
  const walk = pos.clone();
  const steps: { by: Color; role: Role | null }[] = [];
  for (const text of uci) {
    const m = parseMove(walk, text);
    if (!m) break;
    steps.push({ by: walk.turn, role: capturedRole(walk, m) });
    walk.play(m);
  }
  while (steps.length > 0 && steps.at(-1)!.role !== null && steps.at(-1)!.by !== mover) steps.pop();
  if (steps.length === 0) return null;
  const lost = steps.filter((s) => s.by !== mover && s.role).map((s) => s.role!);
  const won = steps.filter((s) => s.by === mover && s.role).map((s) => s.role!);
  const net = won.reduce((a, r) => a + VALUE[r], 0) - lost.reduce((a, r) => a + VALUE[r], 0);
  return { lost, won, net, plies: steps.length };
}

// ---------------------------------------------------------------------------

export interface CoachInput {
  /** Start position of the game. */
  fen: string;
  /** Moves from the start up to the position the move was played in, SAN or UCI. */
  moves: string[];
  /** The move to judge, SAN or UCI. */
  move: string;
  variant?: string;
  engine?: string;
  /** Search depth; defaults to the analysis depth. */
  depth?: number;
  /** Time cap per search, ms. */
  moveTimeMs?: number;
}

/** Per search. Two searches a move, so the coach answers in about three seconds at worst. */
export const COACH_TIME_CAP_MS = 1500;

/**
 * Judge one move at full strength: a search before it and, unless it was the
 * engine's own choice, a search after it. Each search stops at the analysis
 * depth or the time cap, whichever comes first — the coach runs between moves
 * of a live game, so a slow answer is a broken one.
 */
export async function coachMove(registry: EngineRegistry, input: CoachInput): Promise<CoachVerdict> {
  const line = prepareLine(input.fen, input.moves, input.variant);
  const before = line.pos;
  if (before.isEnd()) throw new BadRequest('The game is already over — there is no move to judge.');
  const move = parseMove(before, input.move);
  if (!move) throw new BadRequest(`Illegal move "${input.move}" in this position`);
  const uci = uciOf(move);
  const san = makeSan(before, move);
  const afterLine = prepareLine(input.fen, [...line.ucis, uci], input.variant);
  const after = afterLine.pos;
  const mover = before.turn;
  const opts = { engine: input.engine, multiPv: 1, depth: input.depth, capMs: input.moveTimeMs ?? COACH_TIME_CAP_MS };

  const first = await analysePosition(registry, line, opts);
  const top = first.lines[0];
  const bestLine = top ? fromEngineLine(top) : null;
  const evalBefore: Evaluation = top?.eval ?? { cp: 0, mate: null };
  const playedBest = bestLine?.uci[0] === uci;
  let depth = first.depth;
  let evalAfter: Evaluation;
  let reply: CoachLine | null = null;
  if (after.isEnd()) {
    evalAfter = after.isCheckmate() ? { cp: null, mate: 0 } : { cp: 0, mate: null };
  } else if (playedBest && bestLine) {
    // The engine's own move: its line already says what follows.
    evalAfter = bestLine.eval;
    reply = coachLine(after, bestLine.uci.slice(1), bestLine.eval);
  } else {
    const second = await analysePosition(registry, afterLine, opts);
    const t = second.lines[0];
    evalAfter = t?.eval ?? { cp: 0, mate: null };
    reply = t ? fromEngineLine(t) : null;
    depth = Math.min(depth, second.depth);
  }

  const judged = judgeMove({ eval: evalBefore, turn: mover }, { eval: evalAfter, turn: after.turn }, mover, playedBest);
  return {
    engine: first.engine,
    version: first.version,
    depth,
    fen: fenOf(before),
    fenAfter: fenOf(after),
    moveNumber: before.fullmoves,
    color: mover,
    san,
    uci,
    judgement: judged.judgement,
    winBefore: judged.winBefore,
    winAfter: judged.winAfter,
    lost: judged.lost,
    evalBefore: formatEval(evalBefore),
    evalAfter: formatEval(evalAfter),
    note: judged.note,
    best: playedBest ? null : bestLine,
    reply,
    facts: explainMove({ before, move, best: bestLine, reply, lost: judged.lost }),
    terminal: terminalStatus(after),
  };
}
