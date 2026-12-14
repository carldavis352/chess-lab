import { accessSync, chmodSync, constants, cpSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, normalizeApi, normalizeConfig, readRawConfig, suggestedDataDir, type Config } from './config.js';
import { CLI_IDS } from './assistants/providers.js';
import { BadRequest } from './errors.js';
import { writeFileAtomic } from './platform/atomicWrite.js';

/**
 * What the Settings page and the installer change: the data folder and the AI
 * coach. Everything else in the settings file is edited by hand, and kept as
 * it is when these are saved.
 */

export interface SettingsView {
  /** A data folder has been chosen. */
  configured: boolean;
  /** These settings can be seen and changed here (only on the computer the app runs on). */
  canEdit: boolean;
  dataDir?: string | null;
  /** The chosen folder can't be found now (a drive that isn't connected). */
  missing?: boolean;
  suggestedDataDir?: string;
  configPath?: string | null;
  local?: boolean;
  /** Never the key: only whether there is one. */
  api?: { name: string; baseUrl: string; model: string | null; apiKeyEnv: string | null; hasKey: boolean } | null;
}

export function settingsView(config: Config, configPath: string | null, canEdit: boolean): SettingsView {
  if (!canEdit) return { configured: config.dataDir !== null, canEdit };
  const { api, local } = config.assistants;
  return {
    configured: config.dataDir !== null,
    canEdit,
    dataDir: config.dataDir,
    missing: config.dataDir !== null && !existsSync(config.dataDir),
    suggestedDataDir: suggestedDataDir(),
    configPath,
    local,
    api: api && {
      name: api.name,
      baseUrl: api.baseUrl,
      model: api.model,
      apiKeyEnv: api.apiKeyEnv,
      hasKey: Boolean(api.apiKey ?? (api.apiKeyEnv && process.env[api.apiKeyEnv])),
    },
  };
}

const COACHES_WITH_MODELS: string[] = [...CLI_IDS, 'ollama', 'lmstudio', 'api'];

/** The starter endgames that come with the app. */
const STARTER = resolve(dirname(fileURLToPath(import.meta.url)), '../starter');

/** Make a folder ready to hold the app's data: created if need be, with the starter endgames the first time. */
export function prepareDataDir(path: string): string {
  const dir = resolve(path);
  if (dir === parse(dir).root) throw new BadRequest('Choose a folder, not a whole drive');
  try {
    mkdirSync(join(dir, 'games'), { recursive: true });
    if (!statSync(dir).isDirectory()) throw new Error('it is not a folder');
    accessSync(dir, constants.W_OK);
    const endgames = join(dir, 'endgames');
    if (!existsSync(endgames)) cpSync(join(STARTER, 'endgames'), endgames, { recursive: true });
  } catch (err) {
    throw new BadRequest(`Can't use ${dir}: ${(err as Error).message}`);
  }
  return dir;
}

/** The settings file with a change from the Settings page or the installer applied. Validates before anything is written. */
export function applyChange(raw: Record<string, unknown>, change: Record<string, unknown>): Record<string, unknown> {
  const next = { ...raw };
  if (change.dataDir !== undefined) {
    if (typeof change.dataDir !== 'string' || !isAbsolute(change.dataDir.trim())) {
      throw new BadRequest('The data folder must be a full path, such as C:\\Chess or /home/me/chess');
    }
    next.dataDir = resolve(change.dataDir.trim());
  }
  if (change.local !== undefined || change.api !== undefined) {
    const old = (typeof raw.assistants === 'object' && raw.assistants !== null ? raw.assistants : {}) as Record<string, unknown>;
    const assistants: Record<string, unknown> = { ...old };
    if (change.local !== undefined) assistants.local = change.local !== false;
    if (change.api === null) delete assistants.api;
    else if (change.api !== undefined) {
      const given = change.api as Record<string, unknown>;
      if (given.apiKey !== undefined) throw new BadRequest('Put the API key in an environment variable or in the settings file, not here');
      const before = old.api as Record<string, unknown> | undefined;
      const api: Record<string, unknown> = { name: given.name, baseUrl: given.baseUrl, model: given.model, apiKeyEnv: given.apiKeyEnv };
      for (const key of Object.keys(api)) if (api[key] === undefined || api[key] === null || api[key] === '') delete api[key];
      const clean = normalizeApi(api);
      // A key in the file belongs to the server it was entered for, so it doesn't follow a change of address.
      if (before?.apiKey && clean && originOf(before.baseUrl) === originOf(clean.baseUrl)) api.apiKey = before.apiKey;
      assistants.api = api;
    }
    next.assistants = assistants;
  }
  if (change.coach !== undefined) next.assistants = withCoachModel(next.assistants, change.coach);
  return next;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The `assistants` settings with one coach's model and effort set; null for either means its default. */
function withCoachModel(raw: unknown, change: unknown): Record<string, unknown> {
  const assistants: Record<string, unknown> = isObject(raw) ? { ...raw } : {};
  const { id, model, effort } = isObject(change) ? change : {};
  if (typeof id !== 'string' || !COACHES_WITH_MODELS.includes(id)) throw new BadRequest('That coach has no model to choose');
  const old = assistants[id];
  if (old === false || (id === 'api' && !isObject(old))) throw new BadRequest(`${id} is turned off in the settings file`);
  const entry: Record<string, unknown> = isObject(old) ? { ...old } : {};
  // Only the AI tools take an effort.
  const given = (CLI_IDS as string[]).includes(id) ? { model, effort } : { model };
  for (const [key, value] of Object.entries(given)) {
    if (value === undefined || value === null || value === '') delete entry[key];
    else entry[key] = value;
  }
  if (Object.keys(entry).length > 0) assistants[id] = entry;
  else delete assistants[id];
  return assistants;
}

function originOf(url: unknown): string | null {
  try {
    return new URL(String(url)).origin;
  } catch {
    return null;
  }
}

/** Save a change and return the configuration it makes. `configPath` null (tests) keeps it in memory. */
export function saveSettings(current: Config, configPath: string | null, change: Record<string, unknown>): Config {
  try {
    const raw = configPath ? readRawConfig(configPath) : {};
    const next = applyChange(raw, change);
    const config = normalizeConfig(next, configPath ? dirname(configPath) : process.cwd());
    if (change.dataDir !== undefined) prepareDataDir(config.dataDir!);
    if (!configPath) {
      return { ...current, dataDir: config.dataDir ?? current.dataDir, assistants: next.assistants ? config.assistants : current.assistants };
    }
    writeFileAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`);
    // It may hold an API key. (Windows keeps the user's settings folder private already.)
    if (process.platform !== 'win32') chmodSync(configPath, 0o600);
    return config;
  } catch (err) {
    if (err instanceof ConfigError) throw new BadRequest(err.message);
    throw err;
  }
}
