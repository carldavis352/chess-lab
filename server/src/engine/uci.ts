import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { UciOptionValue } from '../config.js';

/**
 * A UCI engine process, wrapped in promises.
 *
 * Deliberately minimal: handshake, options, search, stop, quit. It knows
 * nothing about games — hand it a position and a limit, get lines back. That
 * keeps it the one place that has to understand the protocol's quirks:
 *
 *   - Scores are from the SIDE TO MOVE's perspective, not white's. Callers that
 *     want a white-relative eval flip it themselves.
 *   - `info` lines stream continuously; the last one per `multipv` index before
 *     `bestmove` is the engine's final word. Bounded scores (`upperbound` /
 *     `lowerbound`) are provisional and skipped.
 *   - `bestmove (none)` comes back for a position with no legal moves.
 *   - Options an engine does not declare are never sent: Stockfish's
 *     `Skill Level` means nothing to lc0, and some engines answer an unknown
 *     option with an error line instead of ignoring it.
 */

export interface UciScore {
  /** Centipawns from the side to move's view. Null when the line is a mate. */
  cp: number | null;
  /** Mate in N for the side to move; negative means the side to move is mated. */
  mate: number | null;
}

export interface SearchLimit {
  moveTimeMs?: number | null;
  depth?: number | null;
  nodes?: number | null;
}

export interface InfoLine {
  /** 1-based rank of this line (`multipv`); 1 when the engine reports none. */
  multipv: number;
  depth: number;
  seldepth: number | null;
  score: UciScore;
  /** Principal variation in the engine's own UCI notation. */
  pv: string[];
  nodes: number | null;
  nps: number | null;
  timeMs: number | null;
}

export interface SearchResult {
  /** Engine-notation UCI, e.g. `e2e4`. Null for a position with no legal moves. */
  bestMove: string | null;
  /** Best line first. At least the primary line when the engine said anything. */
  lines: InfoLine[];
  depth: number;
}

/** A position as UCI sends it: a start FEN plus moves in engine notation. */
export interface UciPosition {
  fen: string;
  moves?: string[];
}

/** One declared option, from the handshake's `option name … type …` lines. */
export interface UciOptionSpec {
  type: string;
  default: string | null;
  min: number | null;
  max: number | null;
}

/** How long to wait past the requested limit before declaring the engine hung. */
const SLACK_MS = 30_000;
const HANDSHAKE_MS = 15_000;

function formatOption(value: UciOptionValue): string {
  return typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value);
}

export function goCommand(limit: SearchLimit | 'infinite'): string {
  if (limit === 'infinite') return 'go infinite';
  const parts: string[] = ['go'];
  if (limit.depth) parts.push('depth', String(limit.depth));
  if (limit.nodes) parts.push('nodes', String(limit.nodes));
  if (limit.moveTimeMs) parts.push('movetime', String(limit.moveTimeMs));
  // Never send a bare `go`: that is an infinite search, and nothing would stop it.
  if (parts.length === 1) parts.push('movetime', '1000');
  return parts.join(' ');
}

function positionCommand(position: UciPosition): string {
  const moves = position.moves?.length ? ` moves ${position.moves.join(' ')}` : '';
  return `position fen ${position.fen}${moves}`;
}

function numberAfter(tokens: string[], key: string): number | null {
  const at = tokens.indexOf(key);
  if (at === -1) return null;
  const n = Number(tokens[at + 1]);
  return Number.isFinite(n) ? n : null;
}

/** Parse one `info` line. Returns null for lines with no usable score. */
export function parseInfo(line: string): InfoLine | null {
  const tokens = line.trim().split(/\s+/);
  if (tokens[0] !== 'info') return null;
  // `info string …` is free text and may contain any of the words below.
  if (tokens[1] === 'string') return null;
  // Provisional scores from an aspiration-window fail; the next line supersedes.
  if (tokens.includes('upperbound') || tokens.includes('lowerbound')) return null;

  const scoreAt = tokens.indexOf('score');
  if (scoreAt === -1) return null;
  const kind = tokens[scoreAt + 1];
  const value = Number(tokens[scoreAt + 2]);
  if (!Number.isFinite(value) || (kind !== 'cp' && kind !== 'mate')) return null;

  const pvAt = tokens.indexOf('pv');
  return {
    multipv: numberAfter(tokens, 'multipv') ?? 1,
    depth: numberAfter(tokens, 'depth') ?? 0,
    seldepth: numberAfter(tokens, 'seldepth'),
    score: kind === 'cp' ? { cp: value, mate: null } : { cp: null, mate: value },
    pv: pvAt === -1 ? [] : tokens.slice(pvAt + 1),
    nodes: numberAfter(tokens, 'nodes'),
    nps: numberAfter(tokens, 'nps'),
    timeMs: numberAfter(tokens, 'time'),
  };
}

/** Parse an `option name <name with spaces> type <t> [default d] [min a] [max b]` line. */
export function parseOption(line: string): [string, UciOptionSpec] | null {
  const m = /^option name (.+?) type (\S+)(.*)$/.exec(line.trim());
  if (!m) return null;
  const rest = m[3] ?? '';
  const def = /\bdefault (.*?)(?= min | max | var |$)/.exec(rest);
  const min = /\bmin (-?\d+)/.exec(rest);
  const max = /\bmax (-?\d+)/.exec(rest);
  return [
    m[1]!,
    {
      type: m[2]!,
      default: def ? def[1]!.trim() : null,
      min: min ? Number(min[1]) : null,
      max: max ? Number(max[1]) : null,
    },
  ];
}

export class UciEngineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UciEngineError';
  }
}

export class UciEngine {
  private readonly listeners = new Set<(line: string) => void>();
  private readonly failWaiters = new Set<(err: Error) => void>();
  private stdoutBuffer = '';
  private dead: Error | null = null;
  private identity = 'unknown';
  private readonly declared = new Map<string, UciOptionSpec>();
  private searching = false;

  private constructor(private readonly proc: ChildProcess) {}

  /** `id name` from the handshake, e.g. `Stockfish 18`. */
  get name(): string {
    return this.identity;
  }

  /** Options the engine declared during the handshake. */
  get options(): ReadonlyMap<string, UciOptionSpec> {
    return this.declared;
  }

  get isDead(): boolean {
    return this.dead !== null;
  }

  supports(option: string): boolean {
    return this.declared.has(option);
  }

  /** Spawn an engine and complete the `uci`/`uciok` handshake. */
  static async start(binaryPath: string, args: string[] = [], options: Record<string, UciOptionValue> = {}): Promise<UciEngine> {
    let proc: ChildProcess;
    try {
      proc = spawn(binaryPath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      throw new UciEngineError(`Could not start "${binaryPath}": ${(err as Error).message}`);
    }
    const engine = new UciEngine(proc);
    engine.attach();

    const capture = (line: string) => {
      if (line.startsWith('id name ')) engine.identity = line.slice('id name '.length).trim();
      const option = parseOption(line);
      if (option) engine.declared.set(option[0], option[1]);
    };
    engine.listeners.add(capture);
    try {
      engine.send('uci');
      await engine.waitFor((l) => l.trim() === 'uciok', HANDSHAKE_MS, 'uciok');
    } catch (err) {
      engine.stop();
      throw new UciEngineError(
        `Engine at "${binaryPath}" did not answer the UCI handshake: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      engine.listeners.delete(capture);
    }

    engine.setOptions(options);
    await engine.isReady();
    return engine;
  }

  private attach(): void {
    this.proc.stdout?.setEncoding('utf-8');
    this.proc.stdout?.on('data', (chunk: string) => this.consume(chunk));
    // stderr is drained so a chatty engine cannot fill the pipe and stall.
    this.proc.stderr?.on('data', () => undefined);
    this.proc.stdin?.on('error', () => undefined);
    this.proc.on('error', (err) => this.die(new UciEngineError(`Engine process error: ${err.message}`)));
    this.proc.on('exit', (code, signal) =>
      this.die(new UciEngineError(`Engine exited (code ${code ?? 'null'}, signal ${signal ?? 'none'})`)),
    );
  }

  private consume(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newline = this.stdoutBuffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, '');
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      for (const listener of [...this.listeners]) listener(line);
      newline = this.stdoutBuffer.indexOf('\n');
    }
  }

  private die(err: Error): void {
    if (this.dead) return;
    this.dead = err;
    for (const fail of [...this.failWaiters]) fail(err);
  }

  private send(command: string): void {
    if (this.dead) throw this.dead;
    this.proc.stdin?.write(`${command}\n`);
  }

  /**
   * Resolve on the first line matching `predicate`. Rejects if the engine dies
   * or the deadline passes — a hung engine must not hang the HTTP server.
   */
  private waitFor(predicate: (line: string) => boolean, timeoutMs: number | null, what: string): Promise<string> {
    if (this.dead) return Promise.reject(this.dead);
    return new Promise<string>((resolve, reject) => {
      const done = () => {
        if (timer) clearTimeout(timer);
        this.listeners.delete(listener);
        this.failWaiters.delete(fail);
      };
      const timer =
        timeoutMs === null
          ? null
          : setTimeout(() => {
              done();
              reject(new UciEngineError(`Timed out after ${timeoutMs}ms waiting for ${what}.`));
            }, timeoutMs);
      const listener = (line: string) => {
        if (!predicate(line)) return;
        done();
        resolve(line);
      };
      const fail = (err: Error) => {
        done();
        reject(err);
      };
      this.listeners.add(listener);
      this.failWaiters.add(fail);
    });
  }

  /** Queue option changes, skipping any the engine never declared. */
  setOptions(options: Record<string, UciOptionValue>): void {
    for (const [name, value] of Object.entries(options)) {
      if (this.declared.size > 0 && !this.declared.has(name)) continue;
      this.send(`setoption name ${name} value ${formatOption(value)}`);
    }
  }

  /** Block until the engine has digested everything sent so far. */
  async isReady(): Promise<void> {
    this.send('isready');
    await this.waitFor((l) => l.trim() === 'readyok', HANDSHAKE_MS, 'readyok');
  }

  /** Clear search state between unrelated positions. */
  async newGame(): Promise<void> {
    this.send('ucinewgame');
    await this.isReady();
  }

  /**
   * Search a position. With `limit: 'infinite'` the search runs until `stop()`
   * is called; `onInfo` sees every scored line as it arrives.
   */
  async search(
    position: UciPosition,
    limit: SearchLimit | 'infinite',
    onInfo?: (info: InfoLine) => void,
  ): Promise<SearchResult> {
    // Latest line per multipv rank; the engine re-reports every rank each depth.
    const latest = new Map<number, InfoLine>();
    const collect = (line: string) => {
      const info = parseInfo(line);
      if (!info) return;
      latest.set(info.multipv, info);
      onInfo?.(info);
    };
    this.listeners.add(collect);
    this.searching = true;
    try {
      this.send(positionCommand(position));
      this.send(goCommand(limit));
      const budget = limit === 'infinite' ? null : (limit.moveTimeMs ?? 0) + (limit.depth || limit.nodes ? 10 * SLACK_MS : SLACK_MS);
      const line = await this.waitFor((l) => l.startsWith('bestmove'), budget, 'bestmove');
      const bestMove = line.trim().split(/\s+/)[1];
      const lines = [...latest.values()].sort((a, b) => a.multipv - b.multipv);
      return {
        bestMove: !bestMove || bestMove === '(none)' ? null : bestMove,
        lines,
        depth: lines[0]?.depth ?? 0,
      };
    } finally {
      this.searching = false;
      this.listeners.delete(collect);
    }
  }

  /** End an infinite search; the pending `search()` resolves with what it found. */
  stopSearch(): void {
    if (this.searching && !this.dead) this.send('stop');
  }

  /** Drop a wedged engine without waiting for a clean exit. */
  stop(): void {
    this.die(new UciEngineError('Engine was stopped.'));
    this.proc.kill();
  }

  /** Ask the engine to exit, then make sure it did. */
  async quit(): Promise<void> {
    if (this.dead) return;
    try {
      this.send('quit');
    } catch {
      /* already gone */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    this.stop();
  }
}
