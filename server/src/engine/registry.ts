import { accessSync, constants, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { AnalysisConfig, EngineConfig, UciOptionValue } from '../config.js';
import { BadRequest, EngineUnavailable } from '../errors.js';
import { downloadedStockfish } from './install.js';
import { levelsFor, type Level } from './levels.js';
import { UciEngine } from './uci.js';

/**
 * The engines this server can run, and the one place a process is spawned.
 *
 * Processes are pooled — one long-lived child per (engine, purpose) — because
 * analysing a 60-move game is 61 searches and a fresh handshake each time is
 * pure latency. Purposes get separate processes so their settings never mix:
 *
 *   play      one thread, small hash: reproducible strength, machine stays usable
 *   analysis  full-game analysis jobs: more threads and hash
 *   query     one-off position searches (MCP, the "analyse this" button)
 *
 * Every pooled search holds a per-slot mutex: UCI is a single-conversation
 * protocol, and two overlapping searches on one process would interleave into
 * nonsense. A search that fails kills its process, so the next caller gets a
 * clean engine instead of inheriting a wedged one. Live analysis streams get a
 * dedicated process of their own (`spawnDedicated`) — an infinite search
 * cannot hold a shared slot.
 */

export type Purpose = 'play' | 'analysis' | 'query';

export interface EngineDefinition extends EngineConfig {
  /** Found on this machine rather than listed in config. */
  detected: boolean;
}

export interface EngineInfo {
  id: string;
  name: string;
  path: string;
  detected: boolean;
  available: boolean;
  /** Why the engine could not be started, when it could not. */
  error: string | null;
  /** The engine's own `id name`, e.g. `Stockfish 18`. */
  version: string | null;
  chess960: boolean;
  multiPv: boolean;
  levels: Level[];
}

/** Known install locations for Stockfish, in the order they are preferred. */
function stockfishCandidates(): string[] {
  const candidates: string[] = [];
  // winget's package directory. The binary name carries the CPU variant, so the
  // directory is scanned rather than guessed.
  const wingetPackages = join(homedir(), 'AppData', 'Local', 'Microsoft', 'WinGet', 'Packages');
  if (existsSync(wingetPackages)) {
    for (const entry of readdirSync(wingetPackages, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('Stockfish.Stockfish')) continue;
      const inner = join(wingetPackages, entry.name, 'stockfish');
      if (!existsSync(inner)) continue;
      for (const file of readdirSync(inner)) {
        if (/^stockfish.*\.exe$/i.test(file)) candidates.push(join(inner, file));
      }
    }
  }
  candidates.push(...(process.platform === 'win32' ? downloadedStockfish() : []));
  const names = process.platform === 'win32' ? ['stockfish.exe', 'stockfish'] : ['stockfish'];
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const name of names) candidates.push(join(dir, name));
  }
  candidates.push('/usr/games/stockfish', '/usr/local/bin/stockfish', '/opt/homebrew/bin/stockfish');
  return candidates;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Configured engines, plus Stockfish found on this machine when config does not
 * name one `stockfish` — so a fresh `winget install Stockfish.Stockfish` just works.
 */
export function resolveEngines(configured: EngineConfig[]): EngineDefinition[] {
  const defs: EngineDefinition[] = configured.map((e) => ({ ...e, detected: false }));
  if (!defs.some((d) => d.id === 'stockfish')) {
    const found = stockfishCandidates().find((path) => existsSync(path) && isExecutable(path));
    if (found) {
      defs.unshift({ id: 'stockfish', name: 'Stockfish', path: found, args: [], options: {}, levels: null, detected: true });
    }
  }
  return defs;
}

interface Slot {
  engine: UciEngine | null;
  queue: Promise<unknown>;
}

export class EngineRegistry {
  private readonly byId = new Map<string, EngineDefinition>();
  private readonly slots = new Map<string, Slot>();
  private readonly dedicated = new Set<UciEngine>();
  private readonly known = new Map<string, EngineInfo>();
  private closed = false;

  constructor(
    definitions: EngineDefinition[],
    private readonly analysis: AnalysisConfig,
  ) {
    for (const def of definitions) this.byId.set(def.id, def);
  }

  ids(): string[] {
    return [...this.byId.keys()];
  }

  /** The engine analysis uses: the configured one if present, else the first. */
  defaultAnalysisEngine(): string {
    if (this.byId.has(this.analysis.engine)) return this.analysis.engine;
    const first = this.ids()[0];
    if (!first) throw this.noEngines();
    return first;
  }

  get analysisDepth(): number {
    return this.analysis.depth;
  }

  private noEngines(): EngineUnavailable {
    return new EngineUnavailable(
      'No chess engine is installed. Install Stockfish (winget install Stockfish.Stockfish, ' +
        'apt install stockfish, brew install stockfish) or list one under "engines" in the settings file.',
    );
  }

  private definition(id: string): EngineDefinition {
    const def = this.byId.get(id);
    if (def) return def;
    if (this.byId.size === 0) throw this.noEngines();
    throw new BadRequest(`No engine "${id}". Engines: ${this.ids().join(', ')}.`);
  }

  private startupOptions(def: EngineDefinition, purpose: Purpose): Record<string, UciOptionValue> {
    if (purpose === 'play') return { Threads: 1, Hash: 64, ...def.options };
    return { ...def.options, Threads: this.analysis.threads, Hash: this.analysis.hashMb };
  }

  private async start(def: EngineDefinition, purpose: Purpose): Promise<UciEngine> {
    try {
      return await UciEngine.start(def.path, def.args, this.startupOptions(def, purpose));
    } catch (err) {
      throw new EngineUnavailable(`${def.name}: ${(err as Error).message}`);
    }
  }

  /**
   * Options sent before every search, so one caller's settings cannot leak into
   * the next. A `Skill Level` left at 0 by a game would silently cripple the
   * next analysis — and the symptom (a bad eval, no error) is nearly invisible.
   */
  baseline(engine: UciEngine, opts: { chess960: boolean; multiPv?: number }): Record<string, UciOptionValue> {
    const out: Record<string, UciOptionValue> = {};
    const skill = engine.options.get('Skill Level');
    if (skill) out['Skill Level'] = skill.max ?? 20;
    if (engine.supports('UCI_LimitStrength')) out.UCI_LimitStrength = false;
    if (engine.supports('MultiPV')) out.MultiPV = opts.multiPv ?? 1;
    if (engine.supports('UCI_Chess960')) out.UCI_Chess960 = opts.chess960;
    if (engine.supports('UCI_AnalyseMode')) out.UCI_AnalyseMode = false;
    return out;
  }

  /** Run `fn` against a pooled engine, serialised per (engine, purpose). */
  async run<T>(id: string, purpose: Purpose, fn: (engine: UciEngine) => Promise<T>): Promise<T> {
    if (this.closed) throw new EngineUnavailable('The server is shutting down.');
    const def = this.definition(id);
    const key = `${id}:${purpose}`;
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { engine: null, queue: Promise.resolve() };
      this.slots.set(key, slot);
    }
    const s = slot;
    const task = s.queue.then(async () => {
      if (!s.engine || s.engine.isDead) s.engine = await this.start(def, purpose);
      const engine = s.engine;
      try {
        return await fn(engine);
      } catch (err) {
        // Never hand a possibly-wedged process to the next caller.
        engine.stop();
        s.engine = null;
        throw err;
      }
    });
    // Keep the chain alive even when this task rejects, or every later call on
    // this slot would inherit the same rejection.
    s.queue = task.catch(() => undefined);
    return task;
  }

  /**
   * A process for the caller alone (live analysis, the puzzle scan's
   * workers). `size` overrides the analysis threads and hash. The caller
   * must release it with `releaseDedicated`.
   */
  async spawnDedicated(id: string, size?: { threads: number; hashMb: number }): Promise<UciEngine> {
    if (this.closed) throw new EngineUnavailable('The server is shutting down.');
    const def = this.definition(id);
    let engine: UciEngine;
    if (size) {
      try {
        engine = await UciEngine.start(def.path, def.args, { ...def.options, Threads: size.threads, Hash: size.hashMb });
      } catch (err) {
        throw new EngineUnavailable(`${def.name}: ${(err as Error).message}`);
      }
    } else {
      engine = await this.start(def, 'analysis');
    }
    this.dedicated.add(engine);
    return engine;
  }

  async releaseDedicated(engine: UciEngine): Promise<void> {
    this.dedicated.delete(engine);
    await engine.quit();
  }

  /**
   * What an engine is and can do, from its handshake. Remembered once known —
   * it is a property of the binary, not of anything in the data folder — so a game
   * move never waits behind a long query search just to look up a level.
   */
  async info(id: string): Promise<EngineInfo> {
    const known = this.known.get(id);
    if (known) return known;
    const def = this.definition(id);
    const base = { id: def.id, name: def.name, path: def.path, detected: def.detected };
    try {
      const info = await this.run(id, 'query', async (engine) => ({
        ...base,
        available: true,
        error: null,
        version: engine.name,
        chess960: engine.supports('UCI_Chess960'),
        multiPv: engine.supports('MultiPV'),
        levels: levelsFor(engine.options, def.levels),
      }));
      this.known.set(id, info);
      return info;
    } catch (err) {
      return {
        ...base,
        available: false,
        error: (err as Error).message,
        version: null,
        chess960: false,
        multiPv: false,
        levels: [],
      };
    }
  }

  async list(): Promise<EngineInfo[]> {
    return Promise.all(this.ids().map((id) => this.info(id)));
  }

  async level(engineId: string, levelId: string): Promise<Level> {
    const info = await this.info(engineId);
    if (!info.available) throw new EngineUnavailable(info.error ?? `${info.name} is not available`);
    const level = info.levels.find((l) => l.id === levelId);
    if (!level) {
      throw new BadRequest(`No level "${levelId}" for ${info.name}. Levels: ${info.levels.map((l) => l.id).join(', ')}.`);
    }
    return level;
  }

  /** Stop every process. Called on shutdown. */
  async close(): Promise<void> {
    this.closed = true;
    const engines = [...this.slots.values()].map((s) => s.engine).filter((e): e is UciEngine => e !== null);
    this.slots.clear();
    const all = [...engines, ...this.dedicated];
    this.dedicated.clear();
    await Promise.all(all.map((engine) => engine.quit()));
  }
}
