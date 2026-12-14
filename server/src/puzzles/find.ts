import { attacks } from 'chessops/attacks';
import type { Position } from 'chessops/chess';
import { makeSanAndPlay } from 'chessops/san';
import { SquareSet } from 'chessops/squareSet';
import type { Role, Square } from 'chessops/types';
import { opposite, parseUci } from 'chessops/util';
import type { MoveRecord } from '../chess/pgn.js';
import { moveFromUci, type Color, type Evaluation } from '../chess/position.js';
import { winningChances } from '../engine/analyse.js';
import { prepareLine, type PreparedLine } from '../engine/search.js';

/**
 * Finding puzzles in a game: positions where one move — and only one — wins.
 *
 * The rules are Lichess's puzzle generator's (github.com/ornicar/lichess-puzzler,
 * generator/generator.py), so a puzzle found here is the kind Lichess would
 * have made from the same game:
 *
 *   1. A candidate is the moment a move hands the other side a chance: after
 *      it, the side to move (the solver) is at least +2 and its winning
 *      chances jumped by 0.6 on Lichess's [-1, 1] scale — or it has a forced
 *      mate. Positions the solver was already winning, and advantages that
 *      are only being up material already, are skipped.
 *   2. The engine then plays the line out. Every solver move must be the only
 *      good one: the best move's winning chances beat the second best's by
 *      0.7 (or it is the only mate in one). The defender plays the engine's
 *      best reply. An advantage line stops at the first solver move that isn't
 *      unique and ends on a solver move; a mate line must reach checkmate.
 *
 * Unlike Lichess, one-move puzzles are kept: missing a hanging piece in your
 * own game is exactly what is worth drilling. The search is injected
 * (`PuzzleSearch`), so the rules are tested without an engine.
 */

/** A score from one side's point of view: positive is good for that side. */
export interface Score {
  cp: number | null;
  /** Mate in N; negative = that side is mated. */
  mate: number | null;
}

/** An engine's move (chessops UCI) and its score from the side to move's view. */
export interface EngineChoice {
  uci: string;
  score: Score;
}

export interface PuzzleSearch {
  /** Up to `n` best moves, best first (fewer when fewer are legal; none in a finished position). */
  top(line: PreparedLine, n: number): Promise<EngineChoice[]>;
}

/** A game's position evals, as the analysis stores them: white's view, plus whose turn it was. */
export interface EvalPoint {
  eval: Evaluation;
  turn: Color;
}

export type PuzzleKind = 'mate' | 'advantage';

/** A puzzle found in a game, as stored in `puzzles/games/<game-id>.json`. */
export interface FoundPuzzle {
  /** Ply of the move that set the puzzle (1 = white's first move). */
  ply: number;
  /** Position before that move. */
  fen: string;
  /** chessops UCI: the setting move, then the solution, ending on a solver move. */
  moves: string[];
  solver: Color;
  kind: PuzzleKind;
  themes: string[];
  /** The setting move as written: "23... Bxe5". */
  setup: string;
  /** What the solver played in the game (SAN), or null when the game stopped there. */
  played: string | null;
  /** Whether that was the solution (or another mate in one). */
  found: boolean;
  /** The engine's score at the end of the solution, from the solver's view. */
  finalScore: Score;
}

/** Python-chess's Mate(15): mates further off are left alone. */
const MATE_SOON = 15;
/** Longest lines followed, in plies after the setting move. */
const MAX_ADVANTAGE_PLIES = 12;
const MAX_MATE_PLIES = 2 * MATE_SOON;

const VALUE: Record<Role, number> = { pawn: 1, knight: 3, bishop: 3, rook: 5, queen: 9, king: 99 };

// ---------------------------------------------------------------------------
// scores

function flip(s: Score): Score {
  return { cp: s.cp === null ? null : -s.cp, mate: s.mate === null ? null : -s.mate };
}

/** A white-view eval (mate 0 = the side to move is mated) from `color`'s view. */
export function evalFor(p: EvalPoint, color: Color): Score {
  if (p.eval.mate === 0) return { cp: null, mate: p.turn === color ? -0.5 : 0.5 };
  const s: Score = { cp: p.eval.cp, mate: p.eval.mate };
  return color === 'white' ? s : flip(s);
}

/** Winning chances on Lichess's [-1, 1] scale; a mate counts as ±1. */
export function chances(s: Score): number {
  if (s.mate !== null) return s.mate > 0 ? 1 : -1;
  return winningChances(s.cp ?? 0);
}

/** `s >= Cp(cp)` as python-chess orders scores: any mate for the side beats every centipawn score. */
function atLeast(s: Score, cp: number): boolean {
  if (s.mate !== null) return s.mate > 0;
  return (s.cp ?? 0) >= cp;
}

function mateSoon(s: Score): boolean {
  return s.mate !== null && s.mate > 0 && s.mate <= MATE_SOON;
}

/**
 * The thresholds, on Lichess's [-1, 1] winning-chances scale. Lichess's own
 * (`LICHESS_RULES`) are tuned for a database of millions of games, where it
 * can afford to keep only crushing tactics: a move must swing the game by
 * 0.6 (about +3.8 from level) and beat every other move by 0.7. In club and
 * beginner games the commonest chance — a knight or bishop left hanging, about
 * +3 — falls short of both, so the app's default (`CLUB_RULES`) asks for a
 * swing of 0.4 and a margin of 0.5 (+3 against level still clears it), and
 * instead of Lichess's "positional?" guess it requires a line short of +4 to
 * win at least two points of material by its end.
 */
export interface PuzzleRules {
  /** Candidate: the move raised the solver's winning chances by more than this. */
  minJump: number;
  /** Only move: the best move's chances beat the second best's by more than this. */
  onlyMoveGap: number;
  /** Lichess's material rules on the candidate (skip when up material; positional below +4). */
  lichessMaterial: boolean;
  /** Below +4 at the end, the line must net this much material (0 = no check). */
  minGain: number;
}

export const LICHESS_RULES: PuzzleRules = { minJump: 0.6, onlyMoveGap: 0.7, lichessMaterial: true, minGain: 0 };
export const CLUB_RULES: PuzzleRules = { minJump: 0.4, onlyMoveGap: 0.5, lichessMaterial: false, minGain: 2 };
/** Bumped when the rules change, so games are searched again under the new ones. */
export const RULES_VERSION = 2;

/** Lichess's `is_valid_attack`: the best move is clearly the only one. */
export function isOnlyMove(top: EngineChoice[], gap = LICHESS_RULES.onlyMoveGap): boolean {
  const [best, second] = top;
  if (!best) return false;
  if (!second) return true;
  if (best.score.mate === 1 && second.score.mate !== 1) return true;
  return chances(best.score) > chances(second.score) + gap;
}

// ---------------------------------------------------------------------------
// material

function materialOf(pos: Position, color: Color): number {
  let sum = 0;
  for (const role of ['pawn', 'knight', 'bishop', 'rook', 'queen'] as const) sum += VALUE[role] * pos.board.pieces(color, role).size();
  return sum;
}

function materialDiff(pos: Position, color: Color): number {
  return materialOf(pos, color) - materialOf(pos, opposite(color));
}

// ---------------------------------------------------------------------------
// candidates

/**
 * Plies whose move hands the solver a chance worth checking, by Lichess's
 * first-pass rules (with `rules`' thresholds). `evals[k]` is the position
 * after `k` moves.
 */
export function candidatePlies(
  startFen: string,
  variant: string,
  moves: MoveRecord[],
  evals: EvalPoint[],
  rules: PuzzleRules = CLUB_RULES,
): { ply: number; kind: PuzzleKind }[] {
  const out: { ply: number; kind: PuzzleKind }[] = [];
  for (let k = 1; k <= moves.length && k < evals.length; k++) {
    const pos = prepareLine(startFen, moves.slice(0, k).map((m) => m.uci), variant).pos;
    if (pos.isEnd()) continue;
    let legal = 0;
    for (const [, dests] of pos.allDests()) legal += dests.size();
    if (legal < 2) continue;
    const solver = pos.turn;
    const score = evalFor(evals[k]!, solver);
    const prev = evalFor(evals[k - 1]!, solver);
    // Already winning before this move: the chance didn't come from it.
    if (atLeast(prev, 300) && !mateSoon(score)) continue;
    // The mate was already there (a mating attack in progress, not a new chance).
    if (mateSoon(prev) && mateSoon(score)) continue;
    if (mateSoon(score)) {
      out.push({ ply: k, kind: 'mate' });
      continue;
    }
    if (!atLeast(score, 200) || !(chances(score) > chances(prev) + rules.minJump)) continue;
    if (rules.lichessMaterial) {
      const diff = materialDiff(pos, solver);
      // Up material already: "keep winning" isn't a puzzle.
      if (diff > 0) continue;
      // Not clearly winning, and not from being down material: probably positional.
      if (!atLeast(score, 400) && diff > -1) continue;
    }
    out.push({ ply: k, kind: 'advantage' });
  }
  return out;
}

// ---------------------------------------------------------------------------
// cooking a candidate into a puzzle

interface Step {
  uci: string;
  /** The engine had a second move here (it wasn't the only legal one). */
  second: boolean;
  /** Best score after this step's search, from the solver's view. */
  score: Score;
}

interface Ctx {
  startFen: string;
  variant: string;
  solver: Color;
  search: PuzzleSearch;
  rules: PuzzleRules;
}

function lineAt(ctx: Ctx, moves: string[]): PreparedLine {
  return prepareLine(ctx.startFen, moves, ctx.variant);
}

async function cookMate(ctx: Ctx, moves: string[], plies: number): Promise<Step[] | null> {
  const line = lineAt(ctx, moves);
  if (line.pos.isEnd()) return line.pos.isCheckmate() && line.pos.turn !== ctx.solver ? [] : null;
  if (plies >= MAX_MATE_PLIES) return null;
  let step: Step;
  if (line.pos.turn === ctx.solver) {
    const top = await ctx.search.top(line, 2);
    if (!isOnlyMove(top, ctx.rules.onlyMoveGap) || !mateSoon(top[0]!.score)) return null;
    step = { uci: top[0]!.uci, second: top.length > 1, score: top[0]!.score };
  } else {
    const [best] = await ctx.search.top(line, 1);
    if (!best) return null;
    step = { uci: best.uci, second: true, score: flip(best.score) };
  }
  const rest = await cookMate(ctx, [...moves, step.uci], plies + 1);
  return rest === null ? null : [step, ...rest];
}

async function cookAdvantage(ctx: Ctx, moves: string[], plies: number): Promise<Step[] | null> {
  const line = lineAt(ctx, moves);
  if (line.pos.isEnd() || plies >= MAX_ADVANTAGE_PLIES) return [];
  const solverToMove = line.pos.turn === ctx.solver;
  const top = await ctx.search.top(line, 2);
  const best = top[0];
  if (!best) return [];
  if (solverToMove && !isOnlyMove(top, ctx.rules.onlyMoveGap)) return [];
  const score = solverToMove ? best.score : flip(best.score);
  // The line no longer wins: there was no real puzzle here.
  if (!atLeast(score, 200)) return null;
  const rest = await cookAdvantage(ctx, [...moves, best.uci], plies + 1);
  return rest === null ? null : [{ uci: best.uci, second: top.length > 1, score }, ...rest];
}

/** Lichess's trim: end on a solver move, and never on one that was the only legal move. */
function trimAdvantage(steps: Step[]): Step[] {
  const out = [...steps];
  while (out.length > 0 && (out.length % 2 === 0 || !out[out.length - 1]!.second)) out.pop();
  return out;
}

// ---------------------------------------------------------------------------
// themes (the easy-to-be-sure-of subset of Lichess's tagger)

function isDefended(pos: Position, square: Square, color: Color): boolean {
  return pos.kingAttackers(square, color, pos.board.occupied).nonEmpty();
}

/** Lichess's `is_in_bad_spot`: attacked, and either undefended or attacked by something cheaper. */
function inBadSpot(pos: Position, square: Square): boolean {
  const piece = pos.board.get(square);
  if (!piece) return false;
  const attackers = pos.kingAttackers(square, opposite(piece.color), pos.board.occupied);
  if (attackers.isEmpty()) return false;
  if (!isDefended(pos, square, piece.color)) return true;
  for (const a of attackers) if (VALUE[pos.board.get(a)!.role] < VALUE[piece.role]) return true;
  return false;
}

function isFork(pos: Position, to: Square, solver: Color): boolean {
  const piece = pos.board.get(to);
  if (!piece || piece.role === 'king' || inBadSpot(pos, to)) return false;
  let targets = 0;
  for (const sq of attacks(piece, to, pos.board.occupied).intersect(pos.board[opposite(solver)])) {
    const victim = pos.board.get(sq)!;
    if (victim.role === 'pawn') continue;
    const hangs = !isDefended(pos, sq, victim.color) && !pos.kingAttackers(to, victim.color, pos.board.occupied).has(sq);
    if (VALUE[victim.role] > VALUE[piece.role] || hangs) targets++;
  }
  return targets > 1;
}

/** Pieces giving check to the side to move. */
function checkers(pos: Position): SquareSet {
  const king = pos.board.kingOf(pos.turn);
  return king === undefined ? SquareSet.empty() : pos.kingAttackers(king, opposite(pos.turn), pos.board.occupied);
}

function isSmotheredMate(pos: Position): boolean {
  if (!pos.isCheckmate()) return false;
  const king = pos.board.kingOf(pos.turn);
  if (king === undefined) return false;
  const check = checkers(pos);
  if (check.size() !== 1 || pos.board.get(check.first()!)?.role !== 'knight') return false;
  for (const sq of attacks({ role: 'king', color: pos.turn }, king, pos.board.occupied)) {
    if (pos.board.get(sq)?.color !== pos.turn) return false;
  }
  return true;
}

/** Themes for a found puzzle, named as Lichess names them so filters work across both sources. */
export function themesFor(startFen: string, variant: string, moves: string[], kind: PuzzleKind, finalScore: Score): string[] {
  const themes = new Set<string>();
  const solverMoves = Math.floor(moves.length / 2);
  const start = prepareLine(startFen, moves.slice(0, 1), variant).pos;
  const solver = start.turn;
  if (kind === 'mate') {
    themes.add('mate');
    if (solverMoves <= 5) themes.add(`mateIn${solverMoves}`);
  } else {
    const cp = finalScore.mate !== null ? (finalScore.mate > 0 ? 1000 : -1000) : (finalScore.cp ?? 0);
    themes.add(cp > 600 ? 'crushing' : 'advantage');
  }
  themes.add(solverMoves === 1 ? 'oneMove' : solverMoves === 2 ? 'short' : solverMoves === 3 ? 'long' : 'veryLong');

  let pieces = 0;
  for (const role of ['knight', 'bishop', 'rook', 'queen'] as const) pieces += start.board[role].size();
  themes.add(pieces <= 6 ? 'endgame' : start.fullmoves <= 12 ? 'opening' : 'middlegame');

  // Was the setting move a capture? Then taking back on that square is just an exchange.
  const before = prepareLine(startFen, [], variant).pos;
  const setting = parseUci(moves[0]!);
  const settingTook = !!setting && 'to' in setting && before.board.get(setting.to)?.color === solver;
  const pos = start.clone();
  moves.slice(1).forEach((uci, i) => {
    const move = moveFromUci(pos, uci);
    if (!move || !('from' in move)) return;
    const solverMove = i % 2 === 0;
    const isLast = i === moves.length - 2;
    const captured = pos.board.get(move.to);
    if (solverMove && i === 0 && captured && captured.role !== 'pawn' && captured.color !== solver) {
      // Hanging: undefended, not just a recapture, and the puzzle is short.
      const recapture = settingTook && !!setting && 'to' in setting && setting.to === move.to;
      if (!isDefended(pos, move.to, captured.color) && !recapture && solverMoves <= 2) themes.add('hangingPiece');
    }
    if (solverMove && move.promotion) themes.add(move.promotion === 'queen' ? 'promotion' : 'underPromotion');
    pos.play(move);
    if (solverMove && checkers(pos).size() > 1) themes.add('doubleCheck');
    if (solverMove && !isLast && isFork(pos, move.to, solver)) themes.add('fork');
    if (isLast && isSmotheredMate(pos)) themes.add('smotheredMate');
  });
  return [...themes];
}

// ---------------------------------------------------------------------------

function moveLabel(m: MoveRecord): string {
  return `${m.moveNumber}${m.color === 'white' ? '.' : '...'} ${m.san}`;
}

/**
 * Every puzzle in a game's main line. `evals` are the game's position evals
 * (from a full analysis, or a quicker pass): they pick the candidates, and
 * `search` then checks each one properly. Overlapping finds are dropped.
 */
export async function findPuzzles(
  game: { startFen: string; variant: string; moves: MoveRecord[] },
  evals: EvalPoint[],
  search: PuzzleSearch,
  rules: PuzzleRules = CLUB_RULES,
): Promise<FoundPuzzle[]> {
  const found: FoundPuzzle[] = [];
  let coveredUntil = 0;
  for (const cand of candidatePlies(game.startFen, game.variant, game.moves, evals, rules)) {
    if (cand.ply <= coveredUntil) continue;
    const prefix = game.moves.slice(0, cand.ply).map((m) => m.uci);
    const start = prepareLine(game.startFen, prefix, game.variant).pos;
    const solver = start.turn;
    const ctx: Ctx = { startFen: game.startFen, variant: game.variant, solver, search, rules };
    const cooked = cand.kind === 'mate' ? await cookMate(ctx, prefix, 0) : await cookAdvantage(ctx, prefix, 0);
    const steps = cooked && cand.kind === 'advantage' ? trimAdvantage(cooked) : cooked;
    if (!steps || steps.length === 0) continue;
    if (cand.kind === 'advantage' && rules.minGain > 0) {
      const last = [...steps].reverse().find((_, i) => i % 2 === 0)!.score;
      if (!atLeast(last, 400)) {
        // Count the opponent's reply to the last solver move too, so a capture that is taken straight back doesn't count.
        const through = cooked!.slice(0, steps.length + 1).map((s) => s.uci);
        const end = prepareLine(game.startFen, [...prefix, ...through], game.variant).pos;
        if (materialDiff(end, solver) - materialDiff(start, solver) < rules.minGain) continue;
      }
    }

    const setting = game.moves[cand.ply - 1]!;
    const moves = [setting.uci, ...steps.map((s) => s.uci)];
    const next = game.moves[cand.ply];
    let foundIt = false;
    if (next) {
      foundIt = next.uci === steps[0]!.uci;
      if (!foundIt && steps.length === 1 && cand.kind === 'mate') {
        const after = prepareLine(game.startFen, [...prefix, next.uci], game.variant).pos;
        foundIt = after.isCheckmate();
      }
    }
    const finalScore = [...steps].reverse().find((_, i) => i % 2 === 0)?.score ?? steps[steps.length - 1]!.score;
    found.push({
      ply: cand.ply,
      fen: setting.fenBefore,
      moves,
      solver,
      kind: cand.kind,
      themes: themesFor(setting.fenBefore, game.variant, moves, cand.kind, finalScore),
      setup: moveLabel(setting),
      played: next?.san ?? null,
      found: foundIt,
      finalScore,
    });
    coveredUntil = cand.ply + steps.length;
  }
  return found;
}

/** SAN of a puzzle's moves from its FEN, for display and checks. */
export function puzzleSans(fen: string, moves: string[], variant = 'standard'): string[] {
  const line = prepareLine(fen, [], variant);
  const pos = line.pos;
  const out: string[] = [];
  for (const uci of moves) {
    const move = moveFromUci(pos, uci);
    if (!move) break;
    out.push(makeSanAndPlay(pos, move));
  }
  return out;
}
