import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AssistantsConfig, Config } from '../config.js';
import { BadRequest, EngineUnavailable, TooBusy } from '../errors.js';
import { apiKeyOf, leavesComputer, listHttpModels, LOCAL_SERVERS } from './http.js';
import {
  ASSISTANT_IDS,
  discoverModels,
  effortsFor,
  isCli,
  resolveAssistants,
  smallModel,
  supportsEngineTools,
  type AssistantDefinition,
  type AssistantId,
  type EngineTools,
  type ModelChoice,
} from './providers.js';

export interface AssistantInfo {
  id: AssistantId;
  name: string;
  available: boolean;
  /** The question and the game go to a service elsewhere, not just to this computer. */
  sendsData: boolean;
  /** Can check lines with Stockfish itself (otherwise it answers from the lines the server gathers). */
  engineTools: boolean;
  /** Used unless another is picked: the settings' model, else a small one. Null = the CLI's own default. */
  model: string | null;
  /** The model saved in the settings; null = chosen automatically. */
  savedModel: string | null;
  effort: string | null;
  /** What the model picker offers (empty when the CLI couldn't be asked). */
  models: ModelChoice[];
  /** Effort levels for the default model. */
  efforts: string[];
}

/** The built chess MCP server (`mcp/dist/index.js`), when it exists. */
function mcpScript(): string | null {
  const script = resolve(dirname(fileURLToPath(import.meta.url)), '../../../mcp/dist/index.js');
  return existsSync(script) ? script : null;
}

/** The engine tools for this server: the MCP server, pointed back at this server's loopback port. */
export function engineToolsFor(config: Config): EngineTools | null {
  const script = mcpScript();
  const loopback = config.bind.some((b) => b === '127.0.0.1' || b === 'localhost');
  if (!script || !loopback) return null;
  return { node: process.execPath, script, chessUrl: `http://127.0.0.1:${config.port}` };
}

const NAME_RE = /^[\w.:@\/-]{1,120}$/;

/** Every coach the settings allow, in the order the picker shows them: on this computer first. */
export function assistantsFrom(settings: AssistantsConfig): AssistantDefinition[] {
  const blank = { path: null, prefixArgs: [], model: null, effort: null };
  const defs: AssistantDefinition[] = [];
  if (settings.local) {
    for (const s of LOCAL_SERVERS) defs.push({ ...blank, id: s.id, name: s.name, model: settings.localModels[s.id] ?? null, http: { baseUrl: s.baseUrl, apiKey: null } });
  }
  if (settings.api) {
    const { name, model, baseUrl } = settings.api;
    defs.push({ ...blank, id: 'api', name, model, http: { baseUrl, apiKey: apiKeyOf(settings.api) } });
  }
  return [...defs, ...resolveAssistants(settings.cli), { ...blank, id: 'stockfish', name: 'Stockfish only (no AI)' }];
}

/** Made for code, sums or long thinking: poor and slow explainers. */
const CODE_OR_LONG = /cod(e|er|ex)\b|[-_]r1\b|math/i;

/** The smallest by the size in its name ("llama3.2:3b"), leaving out those made for code or for long thinking. */
function smallestLocal(models: ModelChoice[]): ModelChoice | undefined {
  const size = (m: ModelChoice) => Number(/(\d+(?:\.\d+)?)b\b/i.exec(m.id)?.[1] ?? 12) + (CODE_OR_LONG.test(m.id) ? 1000 : 0);
  return [...models].sort((a, b) => size(a) - size(b))[0];
}

/** The model to use when the question doesn't pick one. */
function defaultModel(def: AssistantDefinition, models: ModelChoice[]): string | null {
  // A model that was removed from Ollama or LM Studio can't be asked: another one there can.
  const gone = (def.id === 'ollama' || def.id === 'lmstudio') && models.length > 0 && !models.some((m) => m.id === def.model);
  if (def.model && !gone) return def.model;
  // A model in a local server was put there by the user: any of them will do.
  const general = models.filter((m) => !CODE_OR_LONG.test(m.id));
  return smallModel(general.length > 0 ? general : models) ?? (def.http ? (smallestLocal(models)?.id ?? null) : null);
}

function sendsData(def: AssistantDefinition, model: string | null): boolean {
  return def.http ? leavesComputer(def.http, model) : isCli(def.id);
}

/** The coach chat's assistants, and how many questions are running. */
export class Assistants {
  private running = 0;
  /** Each CLI's model list, asked once per server run (a failed ask is retried next time). */
  private readonly catalogs = new Map<AssistantId, Promise<ModelChoice[]>>();

  constructor(
    readonly defs: AssistantDefinition[],
    readonly tools: EngineTools | null,
    readonly timeoutMs: number,
    readonly maxConcurrent = 2,
  ) {}

  static fromConfig(config: Config): Assistants {
    return new Assistants(assistantsFrom(config.assistants), engineToolsFor(config), config.assistants.timeoutSec * 1000);
  }

  /** Whether this assistant gets the engine tools. */
  hasEngineTools(def: AssistantDefinition): boolean {
    return def.path !== null && this.tools !== null && supportsEngineTools(def.id);
  }

  /** A server's list is asked each time: local models come and go while the app runs. */
  models(def: AssistantDefinition): Promise<ModelChoice[]> {
    if (def.http) return listHttpModels(def.http).then((m) => m ?? []);
    if (!isCli(def.id)) return Promise.resolve([]);
    let list = this.catalogs.get(def.id);
    if (!list) {
      list = discoverModels(def).then((models) => {
        if (models.length === 0) this.catalogs.delete(def.id);
        return models;
      });
      this.catalogs.set(def.id, list);
    }
    return list;
  }

  async list(): Promise<AssistantInfo[]> {
    return Promise.all(
      this.defs.map(async (d) => {
        const models = d.path || d.http ? await this.models(d) : [];
        const model = defaultModel(d, models);
        return {
          id: d.id,
          name: d.name,
          // An API that lists nothing is still worth asking when the settings name its model.
          available: d.http ? models.length > 0 || (d.id === 'api' && d.model !== null) : d.id === 'stockfish' || d.path !== null,
          sendsData: sendsData(d, model),
          engineTools: this.hasEngineTools(d),
          model,
          savedModel: d.model,
          effort: d.effort,
          models,
          efforts: d.path ? effortsFor(d.id, models, model) : [],
        };
      }),
    );
  }

  get(id: string): AssistantDefinition {
    if (!(ASSISTANT_IDS as string[]).includes(id)) throw new BadRequest(`Unknown assistant "${id}" (one of ${ASSISTANT_IDS.join(', ')})`);
    const def = this.defs.find((d) => d.id === id);
    if (def && (def.http || def.id === 'stockfish')) return def;
    if (!def?.path) throw new EngineUnavailable(`${def?.name ?? id} is not installed or is turned off in config.json`);
    return def;
  }

  /**
   * The assistant as one question asks for it: the request's `model` and
   * `effort` (each optional) over config.json's. Both must be ones the CLI
   * offers, when its list is known.
   */
  async choose(def: AssistantDefinition, body: Record<string, unknown>): Promise<AssistantDefinition> {
    const name = (v: unknown, what: string): string | null => {
      if (v === undefined || v === null || v === '') return null;
      if (typeof v !== 'string' || !NAME_RE.test(v)) throw new BadRequest(`${what} must be a name`);
      return v;
    };
    const asked = name(body.model, 'model');
    const askedEffort = name(body.effort, 'effort');
    const models = await this.models(def);
    if (asked && models.length > 0 && !models.some((m) => m.id === asked)) {
      throw new BadRequest(`${def.name} has no model "${asked}" (one of ${models.map((m) => m.id).join(', ')})`);
    }
    const model = asked ?? defaultModel(def, models);
    const efforts = effortsFor(def.id, models, model);
    if (askedEffort && efforts.length > 0 && !efforts.includes(askedEffort)) {
      throw new BadRequest(`${model ?? `${def.name}'s default model`} takes effort ${efforts.join(', ')}, not "${askedEffort}"`);
    }
    // config.json's effort only goes with the model it was set beside.
    const known = models.some((m) => m.id === model);
    const effort = askedEffort ?? (known && def.effort && !efforts.includes(def.effort) ? null : def.effort);
    return { ...def, model, effort };
  }

  /** Reserve a slot for one question; the returned function releases it. */
  acquire(): () => void {
    if (this.running >= this.maxConcurrent) throw new TooBusy('The coach is already answering — wait for that answer first.');
    this.running++;
    let released = false;
    return () => {
      if (!released) this.running--;
      released = true;
    };
  }
}
