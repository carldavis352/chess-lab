import type { Position } from 'chessops/chess';
import { makeSanAndPlay } from 'chessops/san';
import {
  fenOf,
  formatEval,
  fromEngineUci,
  looksLike960,
  numberedLine,
  parseMove,
  positionFromFen,
  pvToSan,
  toEngineUci,
  uciOf,
  type Evaluation,
} from '../chess/position.js';
import { BadRequest } from '../errors.js';
import type { Level } from './levels.js';
import type { EngineRegistry } from './registry.js';
import type { InfoLine, UciPosition, UciScore } from './uci.js';

/**
 * Position searches on top of the registry: "what are the best lines here"
 * and "what would this level play here". Inputs are a start FEN plus moves
 * (SAN or UCI), so a caller can ask about any point of any line; outputs are
 * SAN with white-relative evaluations — the form a person (or a model) reads.
 */

export interface PreparedLine {
  /** The position after the moves. */
  pos: Position;
  /** The start position + moves, in the engine's notation for this variant. */
  uci: UciPosition;
  chess960: boolean;
  /** The moves as played, SAN. */
  sans: string[];
  /** The moves in chessops UCI form. */
  ucis: string[];
}

/** Replay `moves` (SAN or UCI) from `fen`, refusing the first illegal one. */
export function prepareLine(fen: string, moves: string[] = [], variant?: string): PreparedLine {
  const start = positionFromFen(fen);
  const chess960 = variant === 'chess960' || looksLike960(fen);
  const pos = start.clone();
  const engineMoves: string[] = [];
  const sans: string[] = [];
  const ucis: string[] = [];
  for (const text of moves) {
    const move = parseMove(pos, text);
    if (!move) throw new BadRequest(`Illegal move "${text}" after ${sans.length === 0 ? 'the start' : sans.join(' ')}`);
    engineMoves.push(toEngineUci(pos, move, chess960));
    ucis.push(uciOf(move));
    sans.push(makeSanAndPlay(pos, move));
  }
  return { pos, uci: { fen: fenOf(start), moves: engineMoves }, chess960, sans, ucis };
}

/** Flip a side-to-move score into white's frame. */
export function whiteScore(score: UciScore, turn: 'white' | 'black'): Evaluation {
  const sign = turn === 'white' ? 1 : -1;
  return {
    cp: score.cp === null ? null : score.cp * sign,
    mate: score.mate === null ? null : score.mate * sign,
  };
}

export interface EngineLine {
  rank: number;
  eval: Evaluation;
  evalText: string;
  depth: number;
  /** SAN moves of the line. */
  san: string[];
  /** The same line, numbered: "23. Nf5 exf5 24. Qxd5". */
  text: string;
  /** chessops UCI of the line (castling = king takes rook). */
  uci: string[];
}

export function toEngineLine(pos: Position, info: InfoLine, maxPlies = 12): EngineLine {
  const ev = whiteScore(info.score, pos.turn);
  const san = pvToSan(pos, info.pv, maxPlies);
  const uci: string[] = [];
  const walk = pos.clone();
  for (const s of san) {
    const m = parseMove(walk, s)!;
    uci.push(uciOf(m));
    walk.play(m);
  }
  return {
    rank: info.multipv,
    eval: ev,
    evalText: formatEval(ev),
    depth: info.depth,
    san,
    text: numberedLine(pos, san),
    uci,
  };
}

export interface PositionAnalysis {
  engine: string;
  version: string | null;
  fen: string;
  depth: number;
  lines: EngineLine[];
}

/** Best `multiPv` lines in a position at full strength. */
export async function analysePosition(
  registry: EngineRegistry,
  line: PreparedLine,
  opts: { engine?: string; multiPv?: number; depth?: number; moveTimeMs?: number; capMs?: number },
): Promise<PositionAnalysis> {
  const engineId = opts.engine ?? registry.defaultAnalysisEngine();
  const info = await registry.info(engineId);
  const multiPv = Math.min(Math.max(opts.multiPv ?? 3, 1), 8);
  const fen = fenOf(line.pos);
  if (line.pos.isEnd()) {
    return { engine: engineId, version: info.version, fen, depth: 0, lines: [] };
  }
  const result = await registry.run(engineId, 'query', async (engine) => {
    engine.setOptions(registry.baseline(engine, { chess960: line.chess960, multiPv }));
    await engine.isReady();
    // A fixed time, or a depth — optionally capped by time (`capMs`).
    const limit = opts.moveTimeMs
      ? { moveTimeMs: Math.min(opts.moveTimeMs, 60_000) }
      : { depth: Math.min(opts.depth ?? registry.analysisDepth, 40), moveTimeMs: opts.capMs ? Math.min(opts.capMs, 60_000) : undefined };
    return engine.search(line.uci, limit);
  });
  return {
    engine: engineId,
    version: info.version,
    fen,
    depth: result.depth,
    lines: result.lines.map((l) => toEngineLine(line.pos, l)),
  };
}

export interface EngineMove {
  engine: string;
  level: string;
  /** chessops UCI (castling = king takes rook). */
  uci: string;
  san: string;
  eval: Evaluation | null;
}

/** The engine's clock in a timed game: time left and the increment, milliseconds. */
export interface EngineClock {
  ms: number;
  incMs: number;
}

/**
 * How long the engine may think on its clock: about a thirtieth of what is
 * left plus most of the increment, and never more than half of it, so a
 * level that normally thinks for a second still can't lose on time.
 */
export function clockBudgetMs(clock: EngineClock): number {
  return Math.max(20, Math.floor(Math.min(clock.ms / 2, clock.ms / 30 + clock.incMs * 0.75)));
}

/** What `level` plays in this position (thinking no longer than its clock allows, in a timed game). */
export async function engineMove(
  registry: EngineRegistry,
  line: PreparedLine,
  engineId: string,
  level: Level,
  clock?: EngineClock,
): Promise<EngineMove> {
  if (line.pos.isEnd()) throw new BadRequest('The game is over — there is no move to play.');
  const moveTimeMs = clock ? Math.min(level.moveTimeMs ?? Infinity, clockBudgetMs(clock)) : level.moveTimeMs;
  const result = await registry.run(engineId, 'play', async (engine) => {
    engine.setOptions({ ...registry.baseline(engine, { chess960: line.chess960 }), ...level.options });
    await engine.isReady();
    return engine.search(line.uci, { moveTimeMs, depth: level.depth, nodes: level.nodes });
  });
  const move = result.bestMove ? fromEngineUci(line.pos, result.bestMove) : undefined;
  if (!move) throw new BadRequest(`The engine answered "${result.bestMove ?? '(none)'}", which is not a legal move here.`);
  const top = result.lines[0];
  return {
    engine: engineId,
    level: level.id,
    uci: uciOf(move),
    san: makeSanAndPlay(line.pos.clone(), move),
    eval: top ? whiteScore(top.score, line.pos.turn) : null,
  };
}
