import { existsSync, readFileSync } from 'node:fs';
import { availableParallelism, homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/**
 * Runtime configuration. `config.json` is looked for in this order:
 *
 *   1. the path in the `CHESS_LAB_CONFIG` environment variable
 *   2. `config.json` beside the app (a development checkout, or a portable copy)
 *   3. the user's own settings folder (`userConfigPath`), where the installer
 *      and the Settings page write it
 *
 * None of them existing is fine: the app starts with defaults and its Settings
 * page asks for the data folder.
 */
export interface Config {
  /**
   * The data folder, an absolute path: `games/` (PGN), `analysis/` (engine
   * analysis), `reviews/`, `questions/`, `chats/`, `puzzles/`, `endgames/`.
   * Null until one has been chosen.
   */
  dataDir: string | null;
  /** TCP port for the HTTP server. */
  port: number;
  /** Addresses to bind: IPs and/or the `"tailscale"` sentinel. Loopback only by default. */
  bind: string[];
  /** Extra host names the app may be opened under (a reverse proxy's name, say). */
  allowedHosts: string[];
  /**
   * UCI engines beyond the auto-detected Stockfish (or overriding it, by
   * reusing the id `stockfish`). Empty means "detect Stockfish only".
   */
  engines: EngineConfig[];
  /** Defaults for full-game analysis. */
  analysis: AnalysisConfig;
  /** The AI coach: local models, an API, or the AI CLIs signed in on this computer. */
  assistants: AssistantsConfig;
  /** Finding puzzles in your games, and importing Lichess's. */
  puzzles: PuzzlesConfig;
  /** Absolute path to the built client to serve. Optional (dev proxy / tests). */
  clientDir?: string;
}

export type UciOptionValue = string | number | boolean;

/** A difficulty level for an engine, declared in config (e.g. one per Maia net). */
export interface LevelConfig {
  id: string;
  label: string;
  elo: number | null;
  blurb: string;
  options: Record<string, UciOptionValue>;
  moveTimeMs: number | null;
  depth: number | null;
  nodes: number | null;
}

export interface EngineConfig {
  /** Stable id: `[a-z0-9-]`, used in API calls and stored analysis. */
  id: string;
  name: string;
  /** Absolute path to a UCI binary. */
  path: string;
  /** Command-line arguments, rarely needed (lc0 takes its options over UCI). */
  args: string[];
  /** Options sent at startup — threads, hash, weights file. */
  options: Record<string, UciOptionValue>;
  /** Levels to offer for this engine instead of the generated ladder. */
  levels: LevelConfig[] | null;
}

export interface AnalysisConfig {
  /** Engine used for game analysis and the live analysis board. */
  engine: string;
  /** Search depth per position for a full-game analysis. */
  depth: number;
  /** Threads given to analysis searches (play uses one thread). */
  threads: number;
  /** Transposition table size for analysis, MB. */
  hashMb: number;
}

export interface PuzzlesConfig {
  /** Engines searching games at once while finding puzzles (each its own process). */
  workers: number;
  /** Threads per puzzle engine. */
  threads: number;
  /** Hash per puzzle engine, MB. */
  hashMb: number;
  /** Depth of the quick pass over a game that has no full analysis yet. */
  screenDepth: number;
  /** Depth of the searches that check a puzzle has one clear solution. */
  verifyDepth: number;
  /** The Lichess puzzle database: a URL or a file path (.csv or .csv.zst). */
  lichessDatabase: string;
}

export const LICHESS_PUZZLE_DATABASE = 'https://database.lichess.org/lichess_db_puzzle.csv.zst';

export type AssistantCli = 'claude' | 'codex' | 'grok' | 'agy';

export interface AssistantCliConfig {
  enabled: boolean;
  /** Absolute path to the executable; null = find it on this machine. */
  path: string | null;
  /** Model to ask for; null = the CLI's default. */
  model: string | null;
  /** Reasoning effort to ask for (`low`, `medium`, …); null = the CLI's default. */
  effort: string | null;
}

/** An OpenAI-compatible server: a hosted API, or any local one not found by itself. */
export interface ApiAssistantConfig {
  /** Shown in the picker. */
  name: string;
  /** Up to and including the version: `https://api.example.com/v1`. */
  baseUrl: string;
  model: string | null;
  /** The key itself; only ever read from the settings file. */
  apiKey: string | null;
  /** Or the environment variable that holds it. */
  apiKeyEnv: string | null;
}

export interface AssistantsConfig {
  /** Look for Ollama and LM Studio on this computer. */
  local: boolean;
  /** The model to ask each of them for; absent = the smallest one there. */
  localModels: Partial<Record<'ollama' | 'lmstudio', string>>;
  api: ApiAssistantConfig | null;
  /** Per CLI. Absent = detect it and use its defaults. */
  cli: Partial<Record<AssistantCli, AssistantCliConfig>>;
  /** Longest one question may run, seconds. */
  timeoutSec: number;
}

const DEFAULTS = { port: 8960, bind: ['127.0.0.1'] } as const;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function fail(msg: string): never {
  throw new ConfigError(`config.json: ${msg}`);
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

function isOptionMap(v: unknown): v is Record<string, UciOptionValue> {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    Object.values(v).every((x) => ['string', 'number', 'boolean'].includes(typeof x))
  );
}

function positiveOrNull(v: unknown, what: string): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) fail(`${what} must be a positive integer or null`);
  return v;
}

function normalizeLevel(raw: unknown, where: string): LevelConfig {
  if (typeof raw !== 'object' || raw === null) fail(`${where} must be an object`);
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || !ID_RE.test(o.id)) fail(`${where}.id must match [a-z0-9-]`);
  if (typeof o.label !== 'string' || o.label.trim() === '') fail(`${where}.label is required`);
  if (o.options !== undefined && !isOptionMap(o.options)) fail(`${where}.options must map names to values`);
  const level: LevelConfig = {
    id: o.id,
    label: o.label,
    elo: positiveOrNull(o.elo, `${where}.elo`),
    blurb: typeof o.blurb === 'string' ? o.blurb : '',
    options: (o.options as Record<string, UciOptionValue> | undefined) ?? {},
    moveTimeMs: positiveOrNull(o.moveTimeMs, `${where}.moveTimeMs`),
    depth: positiveOrNull(o.depth, `${where}.depth`),
    nodes: positiveOrNull(o.nodes, `${where}.nodes`),
  };
  if (!level.moveTimeMs && !level.depth && !level.nodes) level.moveTimeMs = 500;
  return level;
}

function normalizeEngine(raw: unknown, i: number, baseDir: string): EngineConfig {
  const where = `engines[${i}]`;
  if (typeof raw !== 'object' || raw === null) fail(`${where} must be an object`);
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || !ID_RE.test(o.id)) fail(`${where}.id must match [a-z0-9-]`);
  if (typeof o.path !== 'string' || o.path.trim() === '') fail(`${where}.path is required`);
  if (o.args !== undefined && (!Array.isArray(o.args) || o.args.some((a) => typeof a !== 'string'))) {
    fail(`${where}.args must be an array of strings`);
  }
  if (o.options !== undefined && !isOptionMap(o.options)) fail(`${where}.options must map names to values`);
  if (o.levels !== undefined && !Array.isArray(o.levels)) fail(`${where}.levels must be an array`);
  return {
    id: o.id,
    name: typeof o.name === 'string' && o.name.trim() !== '' ? o.name : o.id,
    path: isAbsolute(o.path) ? o.path : resolve(baseDir, o.path),
    args: (o.args as string[] | undefined) ?? [],
    options: (o.options as Record<string, UciOptionValue> | undefined) ?? {},
    levels: Array.isArray(o.levels) ? o.levels.map((l, j) => normalizeLevel(l, `${where}.levels[${j}]`)) : null,
  };
}

function normalizeAnalysis(raw: unknown): AnalysisConfig {
  const o = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const int = (v: unknown, dflt: number, min: number, max: number, name: string): number => {
    if (v === undefined) return dflt;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
      fail(`analysis.${name} must be an integer from ${min} to ${max}`);
    }
    return v;
  };
  return {
    engine: typeof o.engine === 'string' && o.engine.trim() !== '' ? o.engine : 'stockfish',
    depth: int(o.depth, 18, 1, 40, 'depth'),
    threads: int(o.threads, 2, 1, 64, 'threads'),
    hashMb: int(o.hashMb, 128, 1, 4096, 'hashMb'),
  };
}

/** `"puzzles": { "workers": 4, "threads": 2, … }` — every key optional. */
function normalizePuzzles(raw: unknown, baseDir: string): PuzzlesConfig {
  const o = (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const int = (v: unknown, dflt: number, min: number, max: number, name: string): number => {
    if (v === undefined) return dflt;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
      fail(`puzzles.${name} must be an integer from ${min} to ${max}`);
    }
    return v;
  };
  // A quarter of the machine's cores in engines of two threads each: the
  // scan is a background job, and the board should stay responsive.
  const workers = Math.max(1, Math.min(8, Math.floor(availableParallelism() / 4)));
  let lichessDatabase = LICHESS_PUZZLE_DATABASE;
  if (o.lichessDatabase !== undefined) {
    if (typeof o.lichessDatabase !== 'string' || o.lichessDatabase.trim() === '') fail('puzzles.lichessDatabase must be a URL or a file path');
    const v = o.lichessDatabase.trim();
    lichessDatabase = /^https?:\/\//i.test(v) || isAbsolute(v) ? v : resolve(baseDir, v);
  }
  return {
    workers: int(o.workers, workers, 1, 32, 'workers'),
    threads: int(o.threads, 2, 1, 64, 'threads'),
    hashMb: int(o.hashMb, 64, 1, 4096, 'hashMb'),
    screenDepth: int(o.screenDepth, 12, 4, 30, 'screenDepth'),
    verifyDepth: int(o.verifyDepth, 18, 6, 40, 'verifyDepth'),
    lichessDatabase,
  };
}

const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,80}$/;
const MODEL_RE = /^[\w.:@\/-]{1,120}$/;

/** `"api": { "baseUrl": "https://api.example.com/v1", "model": "small-model", "apiKeyEnv": "COACH_API_KEY" }` */
export function normalizeApi(raw: unknown): ApiAssistantConfig | null {
  if (raw === undefined || raw === null || raw === false) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('assistants.api must be an object');
  const o = raw as Record<string, unknown>;
  let url: URL;
  try {
    url = new URL(String(o.baseUrl));
  } catch {
    fail('assistants.api.baseUrl must be an address such as "http://127.0.0.1:8080/v1"');
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    fail('assistants.api.baseUrl must be a plain http:// or https:// address, without a key in it');
  }
  const text = (key: string, re: RegExp, what: string): string | null => {
    const v = o[key];
    if (v === undefined || v === null || v === '') return null;
    if (typeof v !== 'string' || !re.test(v)) fail(`assistants.api.${key} must be ${what}`);
    return v;
  };
  return {
    name: text('name', /^[^\x00-\x1f<>]{1,40}$/, 'a short name') ?? url.hostname,
    baseUrl: url.href.replace(/\/+$/, ''),
    model: text('model', MODEL_RE, 'a model name'),
    apiKey: text('apiKey', /^[\x21-\x7e]{1,500}$/, 'a key'),
    apiKeyEnv: text('apiKeyEnv', ENV_RE, 'the name of an environment variable'),
  };
}

/**
 * `"assistants": { "claude": { "model": "sonnet", "effort": "low" }, "grok": false, "timeoutSec": 180 }` —
 * each CLI may be `false` (hidden) or `{ enabled?, path?, model?, effort? }`.
 */
function normalizeAssistants(raw: unknown, baseDir: string): AssistantsConfig {
  if (raw === undefined || raw === null) return { local: true, localModels: {}, api: null, cli: {}, timeoutSec: 180 };
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('"assistants" must be an object');
  const o = raw as Record<string, unknown>;
  const cli: AssistantsConfig['cli'] = {};
  for (const id of ['claude', 'codex', 'grok', 'agy'] as const) {
    const v = o[id];
    if (v === undefined) continue;
    if (v === false) {
      cli[id] = { enabled: false, path: null, model: null, effort: null };
      continue;
    }
    if (typeof v !== 'object' || v === null || Array.isArray(v)) fail(`assistants.${id} must be false or an object`);
    const e = v as Record<string, unknown>;
    if (e.path !== undefined && (typeof e.path !== 'string' || e.path.trim() === '')) fail(`assistants.${id}.path must be a path`);
    if (e.model !== undefined && (typeof e.model !== 'string' || !MODEL_RE.test(e.model))) {
      fail(`assistants.${id}.model must be a model name`);
    }
    if (e.effort !== undefined && (typeof e.effort !== 'string' || !/^[a-z]{2,12}$/.test(e.effort))) {
      fail(`assistants.${id}.effort must be an effort level such as "low"`);
    }
    cli[id] = {
      enabled: e.enabled !== false,
      path: typeof e.path === 'string' ? (isAbsolute(e.path) ? e.path : resolve(baseDir, e.path)) : null,
      model: typeof e.model === 'string' ? e.model : null,
      effort: typeof e.effort === 'string' ? e.effort : null,
    };
  }
  const localModels: AssistantsConfig['localModels'] = {};
  for (const id of ['ollama', 'lmstudio'] as const) {
    const v = o[id];
    if (v === undefined) continue;
    if (typeof v !== 'object' || v === null || Array.isArray(v)) fail(`assistants.${id} must be an object such as { "model": "llama3.2:3b" }`);
    const { model } = v as Record<string, unknown>;
    if (model === undefined) continue;
    if (typeof model !== 'string' || !MODEL_RE.test(model)) fail(`assistants.${id}.model must be a model name`);
    localModels[id] = model;
  }
  const t = o.timeoutSec;
  if (t !== undefined && (typeof t !== 'number' || !Number.isInteger(t) || t < 10 || t > 900)) {
    fail('assistants.timeoutSec must be an integer from 10 to 900');
  }
  return { local: o.local !== false, localModels, api: normalizeApi(o.api), cli, timeoutSec: typeof t === 'number' ? t : 180 };
}

/** Validate a raw config object. Everything has a default; relative paths are from `baseDir`. */
export function normalizeConfig(raw: unknown, baseDir: string): Config {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigError('config.json must contain a JSON object');
  }
  const obj = raw as Record<string, unknown>;

  const dataDir = obj.dataDir ?? null;
  if (dataDir !== null && (typeof dataDir !== 'string' || dataDir.trim() === '')) fail('"dataDir" must be the path of a folder');
  const port = obj.port ?? DEFAULTS.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    fail('"port" must be an integer between 1 and 65535');
  }
  const rawBind = obj.bind ?? [...DEFAULTS.bind];
  const bind = typeof rawBind === 'string' ? [rawBind] : rawBind;
  if (!Array.isArray(bind) || bind.length === 0 || bind.some((b) => typeof b !== 'string' || b.trim() === '')) {
    fail('"bind" must be a non-empty string or array of strings');
  }
  const allowedHosts = obj.allowedHosts ?? [];
  if (!Array.isArray(allowedHosts) || allowedHosts.some((h) => typeof h !== 'string' || !/^[\w.-]{1,253}$/.test(h))) {
    fail('"allowedHosts" must be a list of host names');
  }
  const rawEngines = obj.engines ?? [];
  if (!Array.isArray(rawEngines)) fail('"engines" must be an array');
  const engines = rawEngines.map((e, i) => normalizeEngine(e, i, baseDir));
  const ids = new Set<string>();
  for (const e of engines) {
    if (ids.has(e.id)) fail(`engine id "${e.id}" is listed twice`);
    ids.add(e.id);
  }
  const config: Config = {
    dataDir: dataDir === null ? null : expandHome(dataDir.trim(), baseDir),
    port,
    bind: bind as string[],
    allowedHosts: allowedHosts as string[],
    engines,
    analysis: normalizeAnalysis(obj.analysis),
    assistants: normalizeAssistants(obj.assistants, baseDir),
    puzzles: normalizePuzzles(obj.puzzles, baseDir),
  };
  if (typeof obj.clientDir === 'string' && obj.clientDir.trim() !== '') {
    config.clientDir = isAbsolute(obj.clientDir) ? obj.clientDir : resolve(baseDir, obj.clientDir);
  }
  return config;
}

/** `~/Chess` and relative paths, made absolute. */
function expandHome(path: string, baseDir: string): string {
  const full = /^~(?=$|[\\/])/.test(path) ? join(homedir(), path.slice(1)) : path;
  return isAbsolute(full) ? resolve(full) : resolve(baseDir, full);
}

/** The data folder; only asked for once one is set (see `app.ts`). */
export function dataRoot(config: Config): string {
  if (!config.dataDir) throw new ConfigError('No data folder has been chosen yet');
  return config.dataDir;
}

/** Suggested on the Settings page, and by the installer. */
export function suggestedDataDir(): string {
  return join(homedir(), 'Documents', 'Chess Lab');
}

/**
 * Where the data folder is now. A synced or removable drive can come back
 * under another letter after a restart. When the configured folder is missing
 * and starts with a drive letter, the same path is tried on the other letters;
 * the first that exists wins.
 */
export function locateDataDir(dataDir: string, exists: (path: string) => boolean = existsSync): string {
  if (exists(dataDir)) return dataDir;
  const m = /^([A-Za-z]):([\\/].+)$/.exec(dataDir);
  if (!m) return dataDir;
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    if (letter === m[1]!.toUpperCase()) continue;
    const candidate = `${letter}:${m[2]}`;
    if (exists(candidate)) return candidate;
  }
  return dataDir;
}

/** The user's own settings file. */
export function userConfigPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return join(env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Chess Lab', 'config.json');
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Chess Lab', 'config.json');
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'chess-lab', 'config.json');
}

/** Which settings file applies (it may not exist yet). */
export function configPath(appDir: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.CHESS_LAB_CONFIG) return resolve(env.CHESS_LAB_CONFIG);
  const beside = join(appDir, 'config.json');
  return existsSync(beside) ? beside : userConfigPath(env);
}

/** The raw settings in a file; `{}` when there is none yet. */
export function readRawConfig(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, 'utf-8');
  let raw: unknown;
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (err) {
    throw new ConfigError(`${path} is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new ConfigError(`${path} must contain a JSON object`);
  return raw as Record<string, unknown>;
}

/** Read and validate a settings file. */
export function loadConfig(path: string): Config {
  return normalizeConfig(readRawConfig(path), dirname(path));
}
