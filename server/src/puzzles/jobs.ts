import type { PuzzlesConfig } from '../config.js';
import { fromEngineUci, uciOf, type Color } from '../chess/position.js';
import type { GameAnalysis } from '../engine/analyse.js';
import type { EngineRegistry } from '../engine/registry.js';
import { prepareLine, whiteScore } from '../engine/search.js';
import type { UciEngine } from '../engine/uci.js';
import { TooBusy } from '../errors.js';
import { listGames, readAnalysis, readGame, type GameDetail } from '../store.js';
import { findPuzzles, RULES_VERSION, type EvalPoint, type PuzzleSearch } from './find.js';
import { matches, parseFilter, streamLichess, type ImportFilter, type LichessPuzzle } from './lichess.js';
import { addLichess, allGamePuzzles, readLichess, writeGamePuzzles, type GamePuzzleFile } from './files.js';

/**
 * The two long-running puzzle jobs. Their progress lives here in memory while
 * they run; what they produce lives in the data folder.
 *
 *   scan     finds puzzles in your games, several games at once — each worker
 *            is its own engine process, sized by `puzzles` in config.json
 *   lichess  imports puzzles from the Lichess database
 */

// ---------------------------------------------------------------------------
// which games need scanning

export interface ScanPlan {
  /** Games that can have puzzles (a supported variant, at least two moves). */
  eligible: number;
  scanned: number;
  /** Not scanned yet, scanned under older rules, continued since, or analysed in full since a quick scan. */
  due: string[];
}

export async function scanPlan(root: string): Promise<ScanPlan> {
  const games = (await listGames(root)).filter((g) => g.variant !== 'unsupported' && g.plies >= 2);
  const files = new Map((await allGamePuzzles(root)).map((f) => [f.game, f]));
  const due: string[] = [];
  let scanned = 0;
  for (const g of games) {
    const file = files.get(g.id);
    if (!file) {
      due.push(g.id);
      continue;
    }
    if (file.rules !== RULES_VERSION) {
      due.push(g.id);
      continue;
    }
    scanned++;
    // Only unfinished games are ever rewritten (by Resume): check those for new moves.
    if (g.result === '*') {
      try {
        if (readGame(root, g.id).movesKey !== file.movesKey) {
          due.push(g.id);
          continue;
        }
      } catch {
        continue;
      }
    }
    // A full analysis made after a quick scan finds more, and more surely.
    if (file.basis === 'screen' && g.analysed) {
      const analysis = readAnalysis<GameAnalysis>(root, g.id);
      if (analysis && analysis.movesKey === file.movesKey && analysis.analysedAt > file.scannedAt) due.push(g.id);
    }
  }
  // Newest games first: the ones you remember are the ones worth drilling.
  return { eligible: games.length, scanned, due };
}

// ---------------------------------------------------------------------------
// the scan

export interface ScanStatus {
  status: 'idle' | 'running' | 'stopping' | 'done' | 'stopped' | 'error';
  total: number;
  done: number;
  /** Puzzles found so far in this run. */
  found: number;
  failed: number;
  /** Games being searched right now. */
  current: string[];
  workers: number;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

class Stopped extends Error {}

/** Puzzle searches on one worker's engine. */
function workerSearch(registry: EngineRegistry, engine: UciEngine, cfg: PuzzlesConfig, stopped: () => boolean) {
  const run = async (line: ReturnType<typeof prepareLine>, multiPv: number, depth: number) => {
    if (stopped()) throw new Stopped();
    engine.setOptions(registry.baseline(engine, { chess960: line.chess960, multiPv }));
    await engine.isReady();
    // Depth-limited, with a time cap so one tangled position can't hold a worker.
    return engine.search(line.uci, { depth, moveTimeMs: 15_000 });
  };
  const search: PuzzleSearch = {
    async top(line, n) {
      if (line.pos.isEnd()) return [];
      const result = await run(line, n, cfg.verifyDepth);
      const out: { uci: string; score: { cp: number | null; mate: number | null } }[] = [];
      for (const l of result.lines.slice(0, n)) {
        const move = l.pv[0] ? fromEngineUci(line.pos, l.pv[0]) : undefined;
        if (move && !out.some((o) => o.uci === uciOf(move))) out.push({ uci: uciOf(move), score: l.score });
      }
      return out;
    },
  };
  /** The quick pass: one shallow search per position, for games with no full analysis. */
  const screen = async (game: GameDetail): Promise<EvalPoint[]> => {
    const out: EvalPoint[] = [];
    for (let ply = 0; ply <= game.moves.length; ply++) {
      const line = prepareLine(game.startFen, game.moves.slice(0, ply).map((m) => m.uci), game.variant);
      const turn: Color = line.pos.turn;
      if (line.pos.isEnd()) {
        out.push({ eval: line.pos.isCheckmate() ? { cp: null, mate: 0 } : { cp: 0, mate: null }, turn });
        continue;
      }
      const result = await run(line, 1, cfg.screenDepth);
      const top = result.lines[0];
      out.push({ eval: top ? whiteScore(top.score, turn) : { cp: 0, mate: null }, turn });
    }
    return out;
  };
  return { search, screen };
}

export class PuzzleScan {
  private job: ScanStatus = idleScan();
  private stopRequested = false;

  constructor(
    private readonly root: string,
    private readonly registry: EngineRegistry,
    private readonly cfg: PuzzlesConfig,
  ) {}

  status(): ScanStatus {
    return { ...this.job, current: [...this.job.current] };
  }

  /** Scan every game that needs it. Returns at once; poll `status()`. */
  async start(): Promise<ScanStatus> {
    if (this.job.status === 'running' || this.job.status === 'stopping') throw new TooBusy('A scan is already running.');
    const engineId = this.registry.defaultAnalysisEngine();
    const info = await this.registry.info(engineId);
    const plan = await scanPlan(this.root);
    this.stopRequested = false;
    const workers = Math.max(1, Math.min(this.cfg.workers, plan.due.length));
    this.job = {
      ...idleScan(),
      status: plan.due.length ? 'running' : 'done',
      total: plan.due.length,
      workers: plan.due.length ? workers : 0,
      startedAt: new Date().toISOString(),
      finishedAt: plan.due.length ? null : new Date().toISOString(),
    };
    if (plan.due.length === 0) return this.status();

    const queue = [...plan.due];
    const job = this.job;
    const worker = async () => {
      const engine = await this.registry.spawnDedicated(engineId, { threads: this.cfg.threads, hashMb: this.cfg.hashMb });
      const { search, screen } = workerSearch(this.registry, engine, this.cfg, () => this.stopRequested);
      try {
        for (let id = queue.shift(); id !== undefined && !this.stopRequested; id = queue.shift()) {
          job.current.push(id);
          try {
            // Await first, then add: `job.found += await …` would read the total before the
            // await and overwrite what the other workers added meanwhile.
            const found = await this.scanOne(id, engine, engineId, info.version, search, screen);
            job.found += found;
          } catch (err) {
            if (err instanceof Stopped) break;
            job.failed++;
            job.error = `${id}: ${err instanceof Error ? err.message : String(err)}`;
          } finally {
            job.current = job.current.filter((c) => c !== id);
          }
          job.done++;
        }
      } finally {
        await this.registry.releaseDedicated(engine);
      }
    };
    void Promise.all(Array.from({ length: workers }, () => worker()))
      .then(() => {
        job.status = this.stopRequested ? 'stopped' : 'done';
      })
      .catch((err: unknown) => {
        job.status = 'error';
        job.error = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        job.finishedAt = new Date().toISOString();
        job.current = [];
      });
    return this.status();
  }

  /** Stop after the positions being searched now; finished games keep their puzzles. */
  stop(): ScanStatus {
    if (this.job.status === 'running') {
      this.stopRequested = true;
      this.job.status = 'stopping';
    }
    return this.status();
  }

  private async scanOne(
    id: string,
    engine: UciEngine,
    engineId: string,
    engineVersion: string | null,
    search: PuzzleSearch,
    screen: (game: GameDetail) => Promise<EvalPoint[]>,
  ): Promise<number> {
    const game = readGame(this.root, id);
    const analysis = readAnalysis<GameAnalysis>(this.root, id);
    const base: Omit<GamePuzzleFile, 'basis' | 'depth' | 'puzzles'> = {
      version: 1,
      rules: RULES_VERSION,
      game: id,
      movesKey: game.movesKey,
      scannedAt: new Date().toISOString(),
      engine: engineId,
      engineVersion,
      verifyDepth: this.cfg.verifyDepth,
      white: game.white,
      black: game.black,
      date: game.date,
      variant: game.variant === 'chess960' ? 'chess960' : 'standard',
      playerSide: game.headers['PlayerSide'] === 'white' || game.headers['PlayerSide'] === 'black' ? game.headers['PlayerSide'] : null,
    };
    if (game.variant === 'unsupported' || game.moves.length < 2) {
      writeGamePuzzles(this.root, { ...base, basis: 'skipped', depth: 0, puzzles: [] });
      return 0;
    }
    await engine.newGame();
    const useAnalysis = analysis !== null && analysis.movesKey === game.movesKey && analysis.positions.length === game.moves.length + 1;
    const evals = useAnalysis ? analysis.positions.map((p) => ({ eval: p.eval, turn: p.turn })) : await screen(game);
    const puzzles = await findPuzzles({ startFen: game.startFen, variant: base.variant, moves: game.moves }, evals, search);
    writeGamePuzzles(this.root, {
      ...base,
      scannedAt: new Date().toISOString(),
      basis: useAnalysis ? 'analysis' : 'screen',
      depth: useAnalysis ? analysis.depth : this.cfg.screenDepth,
      puzzles,
    });
    return puzzles.length;
  }
}

function idleScan(): ScanStatus {
  return { status: 'idle', total: 0, done: 0, found: 0, failed: 0, current: [], workers: 0, startedAt: null, finishedAt: null, error: null };
}

// ---------------------------------------------------------------------------
// the Lichess import

export interface ImportStatus {
  status: 'idle' | 'running' | 'stopping' | 'done' | 'stopped' | 'error';
  filter: ImportFilter | null;
  /** Rows of the database read, and how far into the file (compressed bytes). */
  rows: number;
  bytes: number;
  totalBytes: number | null;
  /** New puzzles that matched so far (added to the data folder when the run ends). */
  matched: number;
  added: number;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

export class LichessImport {
  private job: ImportStatus = idleImport();
  private abort: AbortController | null = null;

  constructor(
    private readonly root: string,
    private readonly cfg: PuzzlesConfig,
  ) {}

  status(): ImportStatus {
    return { ...this.job };
  }

  start(raw: Record<string, unknown>): ImportStatus {
    if (this.job.status === 'running' || this.job.status === 'stopping') throw new TooBusy('An import is already running.');
    const filter = parseFilter(raw);
    const known = new Set(readLichess(this.root).map((r) => r.id));
    const picked: LichessPuzzle[] = [];
    const abort = new AbortController();
    this.abort = abort;
    const job: ImportStatus = { ...idleImport(), status: 'running', filter, startedAt: new Date().toISOString() };
    this.job = job;

    void streamLichess(
      this.cfg.lichessDatabase,
      (row) => {
        if (!known.has(row.id) && matches(row, filter)) {
          picked.push(row);
          job.matched = picked.length;
        }
        return picked.length < filter.count;
      },
      {
        signal: abort.signal,
        onProgress: (p) => {
          job.rows = p.rows;
          job.bytes = p.bytes;
          job.totalBytes = p.totalBytes;
        },
      },
    )
      .then(() => {
        job.added = addLichess(this.root, picked);
        job.status = abort.signal.aborted ? 'stopped' : 'done';
      })
      .catch((err: unknown) => {
        // Keep what was found before the failure.
        try {
          job.added = addLichess(this.root, picked);
        } catch {
          /* the error below is the one worth showing */
        }
        job.status = 'error';
        job.error = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        job.finishedAt = new Date().toISOString();
        this.abort = null;
      });
    return this.status();
  }

  /** Stop reading; the puzzles matched so far are still added. */
  stop(): ImportStatus {
    if (this.job.status === 'running' && this.abort) {
      this.job.status = 'stopping';
      this.abort.abort();
    }
    return this.status();
  }
}

function idleImport(): ImportStatus {
  return { status: 'idle', filter: null, rows: 0, bytes: 0, totalBytes: null, matched: 0, added: 0, startedAt: null, finishedAt: null, error: null };
}

