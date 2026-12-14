import { analyseGame, type GameAnalysis } from './engine/analyse.js';
import type { EngineRegistry } from './engine/registry.js';
import { readAnalysis, readGame, writeAnalysis } from './store.js';

/**
 * Full-game analysis runs in the background: a long game at depth 18 takes a
 * minute or more, far past what an HTTP request should hold open. The job's
 * progress lives here in memory while it runs; the result lives in the data folder
 * (`analysis/<game-id>.json`) once written, and is read back from there.
 */

export interface JobStatus {
  status: 'running' | 'error';
  engine: string;
  depth: number;
  done: number;
  total: number;
  startedAt: string;
  error: string | null;
}

export interface AnalysisState {
  /** `none` = never analysed; `stale` = analysed, but the moves changed since. */
  status: 'none' | 'running' | 'error' | 'done' | 'stale';
  job: JobStatus | null;
  analysis: GameAnalysis | null;
}

export class AnalysisJobs {
  private readonly jobs = new Map<string, JobStatus>();

  constructor(
    private readonly root: string,
    private readonly registry: EngineRegistry,
  ) {}

  /** Start analysing a game (no-op while one is already running for it). */
  start(gameId: string, opts: { engine?: string; depth?: number } = {}): AnalysisState {
    const running = this.jobs.get(gameId);
    if (running?.status === 'running') return this.state(gameId);

    const game = readGame(this.root, gameId);
    const engine = opts.engine ?? this.registry.defaultAnalysisEngine();
    const depth = Math.min(Math.max(Math.round(opts.depth ?? this.registry.analysisDepth), 4), 30);
    const job: JobStatus = {
      status: 'running',
      engine,
      depth,
      done: 0,
      total: game.moves.length + 1,
      startedAt: new Date().toISOString(),
      error: null,
    };
    this.jobs.set(gameId, job);

    analyseGame(game, {
      registry: this.registry,
      engineId: engine,
      depth,
      onProgress: (done, total) => {
        job.done = done;
        job.total = total;
      },
    })
      .then((analysis) => {
        writeAnalysis(this.root, gameId, analysis);
        this.jobs.delete(gameId);
      })
      .catch((err: unknown) => {
        job.status = 'error';
        job.error = err instanceof Error ? err.message : String(err);
      });

    return this.state(gameId);
  }

  /** Where a game's analysis stands: running, failed, on disk, or absent. */
  state(gameId: string): AnalysisState {
    const job = this.jobs.get(gameId) ?? null;
    if (job?.status === 'running') return { status: 'running', job, analysis: null };
    const analysis = readAnalysis<GameAnalysis>(this.root, gameId);
    if (job?.status === 'error') return { status: 'error', job, analysis };
    if (!analysis) return { status: 'none', job: null, analysis: null };
    const current = readGame(this.root, gameId).movesKey;
    return { status: analysis.movesKey === current ? 'done' : 'stale', job: null, analysis };
  }
}
