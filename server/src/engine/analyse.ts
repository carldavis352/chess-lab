import { formatEval, pvToSan, terminalStatus, type Color, type Evaluation } from '../chess/position.js';
import type { MoveRecord } from '../chess/pgn.js';
import { prepareLine, whiteScore } from './search.js';
import type { EngineRegistry } from './registry.js';

/**
 * Post-game analysis: what each move cost, and where the game turned.
 *
 * The measurement is **win probability, not centipawns**. Losing 200cp matters
 * enormously at 0.00 and not at all when you are already up a rook; a
 * centipawn threshold cannot tell those apart. Everything below follows
 * Lichess's published code, so a review here and a review there agree about
 * what a blunder is:
 *
 *   judgements  lila modules/analyse/src/main/Advice.scala
 *               (winning-chance drop of .1 / .2 / .3 on Lichess's [-1, 1]
 *               scale = 5 / 10 / 15 points of win %; mate sequences judged
 *               separately, by the eval on the other side of them)
 *   accuracy    lila modules/analyse/src/main/AccuracyPercent.scala
 *               (per-move curve; game figure = mean of a volatility-weighted
 *               mean and a harmonic mean)
 *
 * One search per position, not per move: the eval after a move is the eval of
 * the next position. An N-move game costs N+1 searches, and both players are
 * measured on the same numbers.
 */

export type Judgement = 'best' | 'good' | 'inaccuracy' | 'mistake' | 'blunder';

export interface PositionEval {
  /** 0 = the start position. */
  ply: number;
  fen: string;
  turn: Color;
  /** White's point of view. `mate: 0` means the side to move is checkmated. */
  eval: Evaluation;
  evalText: string;
  /** White's winning chances, 0–100. */
  whiteWin: number;
  depth: number;
  /** Engine's choice here, SAN. Null in a finished position. */
  best: string | null;
  /** Engine's line from here, SAN, up to 10 plies. */
  pv: string[];
  /** Checkmate / stalemate / insufficient material, when the game ended here. */
  terminal: string | null;
}

export interface MoveAnalysis {
  ply: number;
  moveNumber: number;
  color: Color;
  san: string;
  /** Win % for the mover before and after the move. */
  winBefore: number;
  winAfter: number;
  /** Win % the mover gave away. Never negative. */
  lost: number;
  /** Centipawns given away (mates count as 1000), for average centipawn loss. */
  cpLoss: number;
  /** Lichess per-move accuracy, 0–100. */
  accuracy: number;
  judgement: Judgement;
  /** What the engine preferred, SAN. Null when the move played was its choice. */
  best: string | null;
  /** The engine's line instead of the move played, SAN. Empty when it agreed. */
  bestLine: string[];
  /** "Lost forced checkmate sequence" and the like, when mate decided the judgement. */
  note: string | null;
}

export interface SideSummary {
  accuracy: number;
  /** Average centipawn loss per move. */
  acpl: number;
  best: number;
  inaccuracies: number;
  mistakes: number;
  blunders: number;
}

export interface GameAnalysis {
  version: 1;
  gameId: string;
  analysedAt: string;
  engine: string;
  engineVersion: string | null;
  depth: number;
  /** Fingerprint of the moves analysed; differs from the game's when it was edited since. */
  movesKey: string;
  positions: PositionEval[];
  moves: MoveAnalysis[];
  summary: Record<Color, SideSummary>;
  /** Ply of the most costly mistake or blunder, or null in a clean game. */
  turningPoint: number | null;
}

// ---------------------------------------------------------------------------
// Lichess's conversions

const CP_CEILING = 1000;

/** An evaluation and whose turn it was — all the judgement code needs of a position. */
export type EvalAt = Pick<PositionEval, 'eval' | 'turn'>;

/** Position eval as centipawns from `color`'s side, mates folded to ±1000. */
export function cpFor(p: EvalAt, color: Color): number {
  const sign = color === 'white' ? 1 : -1;
  if (p.eval.mate !== null) {
    if (p.eval.mate === 0) return p.turn === color ? -CP_CEILING : CP_CEILING;
    return Math.sign(p.eval.mate) * sign * CP_CEILING;
  }
  return Math.max(-CP_CEILING, Math.min(CP_CEILING, (p.eval.cp ?? 0) * sign));
}

/** Mate from `color`'s side: positive = `color` mates. Null when no mate is on the board. */
export function mateFor(p: EvalAt, color: Color): number | null {
  if (p.eval.mate === null) return null;
  if (p.eval.mate === 0) return p.turn === color ? -1 : 1;
  return color === 'white' ? p.eval.mate : -p.eval.mate;
}

/** Winning chances on Lichess's [-1, 1] scale. */
export function winningChances(cp: number): number {
  const clamped = Math.max(-CP_CEILING, Math.min(CP_CEILING, cp));
  return 2 / (1 + Math.exp(-0.00368208 * clamped)) - 1;
}

/** Win %, 0–100. */
export function winPercent(cp: number): number {
  return 50 + 50 * winningChances(cp);
}

/** Lichess's per-move accuracy from the mover's win % before and after. */
export function moveAccuracy(before: number, after: number): number {
  if (after >= before) return 100;
  const raw = 103.1668100711649 * Math.exp(-0.04354415386753951 * (before - after)) - 3.166924740191411;
  return Math.min(100, Math.max(0, raw + 1));
}

function stdDev(xs: number[]): number {
  if (xs.length === 0) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / xs.length);
}

/**
 * Game accuracy per side: the mean of a volatility-weighted mean and a
 * harmonic mean of move accuracies. Weights are the standard deviation of
 * white's win % over a sliding window — a mistake in a calm position costs
 * more accuracy than one in a position that was swinging anyway.
 */
export function gameAccuracy(whiteWins: number[], moves: { color: Color; accuracy: number }[]): Record<Color, number> {
  const windowSize = Math.min(8, Math.max(2, Math.floor(moves.length / 10)));
  const windows: number[][] = [];
  for (let i = 0; i < windowSize - 2; i++) windows.push(whiteWins.slice(0, windowSize));
  for (let i = 0; i + windowSize <= whiteWins.length; i++) windows.push(whiteWins.slice(i, i + windowSize));
  const weights = windows.map((w) => Math.min(12, Math.max(0.5, stdDev(w))));

  const out = {} as Record<Color, number>;
  for (const color of ['white', 'black'] as const) {
    const own = moves.map((m, i) => ({ ...m, weight: weights[i] ?? 0.5 })).filter((m) => m.color === color);
    if (own.length === 0) {
      out[color] = 100;
      continue;
    }
    const weighted = own.reduce((a, m) => a + m.accuracy * m.weight, 0) / own.reduce((a, m) => a + m.weight, 0);
    const harmonic = own.length / own.reduce((a, m) => a + 1 / Math.max(1, m.accuracy), 0);
    out[color] = round((weighted + harmonic) / 2);
  }
  return out;
}

function judgeByWin(lost: number, playedBest: boolean): Judgement {
  if (lost >= 15) return 'blunder';
  if (lost >= 10) return 'mistake';
  if (lost >= 5) return 'inaccuracy';
  return playedBest ? 'best' : 'good';
}

/**
 * Lichess's mate rules: creating a forced mate against yourself, or letting go
 * of one you had, is judged by the eval on the other side of it — dropping a
 * mate while still +12 is an inaccuracy; dropping it into equality is a blunder.
 */
function judgeByMate(
  before: EvalAt,
  after: EvalAt,
  mover: Color,
): { judgement: Judgement; note: string } | null {
  const prev = mateFor(before, mover);
  const next = mateFor(after, mover);
  const prevCp = before.eval.mate === null ? cpFor(before, mover) : 0;
  const nextCp = after.eval.mate === null ? cpFor(after, mover) : 0;
  if (prev === null && next !== null && next < 0) {
    const judgement: Judgement = prevCp < -999 ? 'inaccuracy' : prevCp < -700 ? 'mistake' : 'blunder';
    return { judgement, note: 'Checkmate is now unavoidable' };
  }
  if (prev !== null && prev > 0 && (next === null || next < 0)) {
    const judgement: Judgement = nextCp > 999 ? 'inaccuracy' : nextCp > 700 ? 'mistake' : 'blunder';
    return { judgement, note: 'Lost forced checkmate sequence' };
  }
  return null;
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

export interface MoveJudgement {
  winBefore: number;
  winAfter: number;
  lost: number;
  cpLoss: number;
  accuracy: number;
  judgement: Judgement;
  note: string | null;
}

/**
 * One move, judged from the evals either side of it — the single place the
 * Lichess rules are applied, shared by full-game analysis and the play coach.
 * `playedBest`: the move was the engine's own choice in the position before.
 */
export function judgeMove(before: EvalAt, after: EvalAt, mover: Color, playedBest: boolean): MoveJudgement {
  const winBefore = winPercent(cpFor(before, mover));
  const winAfter = winPercent(cpFor(after, mover));
  const lost = round(Math.max(0, winBefore - winAfter));
  const byMate = judgeByMate(before, after, mover);
  const judgement = byMate?.judgement ?? judgeByWin(lost, playedBest);
  return {
    winBefore: round(winBefore),
    winAfter: round(winAfter),
    lost,
    cpLoss: Math.max(0, cpFor(before, mover) - cpFor(after, mover)),
    accuracy: round(moveAccuracy(winBefore, winAfter)),
    judgement: playedBest && !byMate ? 'best' : judgement,
    note: byMate?.note ?? null,
  };
}

// ---------------------------------------------------------------------------

export interface AnalyseOptions {
  registry: EngineRegistry;
  engineId: string;
  depth: number;
  onProgress?: (done: number, total: number) => void;
}

/**
 * Analyse every move of a game's main line at full engine strength —
 * regardless of who played it: a review by a 1320-rated engine is no review.
 */
export async function analyseGame(
  game: { id: string; startFen: string; variant: string; moves: MoveRecord[]; movesKey: string },
  options: AnalyseOptions,
): Promise<GameAnalysis> {
  const { registry, engineId, depth } = options;
  const info = await registry.info(engineId);
  const total = game.moves.length + 1;

  const positions = await registry.run(engineId, 'analysis', async (engine) => {
    await engine.newGame();
    const out: PositionEval[] = [];
    for (let ply = 0; ply < total; ply++) {
      const line = prepareLine(game.startFen, game.moves.slice(0, ply).map((m) => m.uci), game.variant);
      const pos = line.pos;
      const fen = ply === 0 ? game.startFen : game.moves[ply - 1]!.fenAfter;
      const terminal = terminalStatus(pos);
      if (terminal || pos.isEnd()) {
        const ev: Evaluation = pos.isCheckmate() ? { cp: null, mate: 0 } : { cp: 0, mate: null };
        const p = { eval: ev, turn: pos.turn };
        out.push({
          ply,
          fen,
          turn: pos.turn,
          eval: ev,
          evalText: pos.isCheckmate() ? (pos.turn === 'white' ? '0-1' : '1-0') : '½-½',
          whiteWin: round(winPercent(cpFor(p, 'white'))),
          depth: 0,
          best: null,
          pv: [],
          terminal: terminal ?? 'game over',
        });
      } else {
        engine.setOptions(registry.baseline(engine, { chess960: line.chess960 }));
        await engine.isReady();
        const result = await engine.search(line.uci, { depth });
        const top = result.lines[0];
        const ev = top ? whiteScore(top.score, pos.turn) : { cp: 0, mate: null };
        const pv = pvToSan(pos, top?.pv ?? (result.bestMove ? [result.bestMove] : []), 10);
        out.push({
          ply,
          fen,
          turn: pos.turn,
          eval: ev,
          evalText: formatEval(ev),
          whiteWin: round(winPercent(cpFor({ eval: ev, turn: pos.turn }, 'white'))),
          depth: result.depth,
          best: pv[0] ?? null,
          pv,
          terminal: null,
        });
      }
      options.onProgress?.(ply + 1, total);
    }
    return out;
  });

  const moves: MoveAnalysis[] = game.moves.map((move, i) => {
    const before = positions[i]!;
    const after = positions[i + 1]!;
    const playedBest = before.best === move.san;
    const j = judgeMove(before, after, move.color, playedBest);
    // Key order as stored before the refactor, so analysis files don't churn.
    return {
      ply: move.ply,
      moveNumber: move.moveNumber,
      color: move.color,
      san: move.san,
      winBefore: j.winBefore,
      winAfter: j.winAfter,
      lost: j.lost,
      cpLoss: j.cpLoss,
      accuracy: j.accuracy,
      judgement: j.judgement,
      best: playedBest ? null : before.best,
      bestLine: playedBest ? [] : before.pv,
      note: j.note,
    };
  });

  const accuracy = gameAccuracy(
    positions.map((p) => winPercent(cpFor(p, 'white'))),
    moves,
  );
  const summary = {} as Record<Color, SideSummary>;
  for (const color of ['white', 'black'] as const) {
    const own = moves.filter((m) => m.color === color);
    summary[color] = {
      accuracy: accuracy[color],
      acpl: own.length ? Math.round(own.reduce((a, m) => a + m.cpLoss, 0) / own.length) : 0,
      best: own.filter((m) => m.judgement === 'best').length,
      inaccuracies: own.filter((m) => m.judgement === 'inaccuracy').length,
      mistakes: own.filter((m) => m.judgement === 'mistake').length,
      blunders: own.filter((m) => m.judgement === 'blunder').length,
    };
  }
  const costly = moves.filter((m) => m.judgement === 'mistake' || m.judgement === 'blunder');
  const turningPoint = costly.reduce<MoveAnalysis | null>((worst, m) => (!worst || m.lost > worst.lost ? m : worst), null);

  return {
    version: 1,
    gameId: game.id,
    analysedAt: new Date().toISOString(),
    engine: engineId,
    engineVersion: info.version,
    depth,
    movesKey: game.movesKey,
    positions,
    moves,
    summary,
    turningPoint: turningPoint?.ply ?? null,
  };
}
