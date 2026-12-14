import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import type { HttpEndpoint } from './http.js';

/**
 * The AI CLIs, one of the coach chat's ways to reach an AI (`http.ts` has the
 * others): the coding-agent CLIs already installed and
 * logged in on this machine — Claude Code (`claude`), OpenAI Codex (`codex`),
 * xAI's Grok Build (`grok`) and Google's Antigravity CLI (`agy`). No API
 * keys: each CLI runs with whatever account it is signed in to.
 *
 * Every run is one headless call with every tool that could touch the machine
 * switched off — no shell, no file access, no web. Claude and Codex get one
 * thing instead: the chess MCP server (`mcp/`), allowed only its
 * read-only engine tools, so they can check lines with Stockfish. Grok can't
 * be given an MCP server for one run without a trusted folder or a change to
 * the user's global config, and Antigravity runs as an agent with no tools at
 * all, so those two answer from the engine lines the server puts in the
 * prompt (which every assistant gets).
 */

/** The AI CLIs. */
export type CliId = 'claude' | 'codex' | 'grok' | 'agy';
export const CLI_IDS: CliId[] = ['claude', 'codex', 'grok', 'agy'];
/** Every coach: local models, an API from the settings, the CLIs, and Stockfish's own words. */
export type AssistantId = CliId | 'ollama' | 'lmstudio' | 'api' | 'stockfish';
export const ASSISTANT_IDS: AssistantId[] = ['ollama', 'lmstudio', 'api', ...CLI_IDS, 'stockfish'];

export function isCli(id: AssistantId): id is CliId {
  return (CLI_IDS as string[]).includes(id);
}

export const ASSISTANT_NAMES: Record<CliId, string> = { claude: 'Claude', codex: 'Codex', grok: 'Grok', agy: 'Antigravity' };

export interface AssistantDefinition {
  id: AssistantId;
  name: string;
  /** A CLI's executable; null when it is not installed, and for a coach that isn't a CLI. */
  path: string | null;
  /** Set for a coach reached over HTTP (`http.ts`). */
  http?: HttpEndpoint;
  /** Arguments placed before the CLI's own (tests run a fake CLI through node). */
  prefixArgs: string[];
  /** Model to ask for; null = the CLI's own default. */
  model: string | null;
  /** Reasoning effort to ask for; null = the CLI's own default. */
  effort: string | null;
}

/** One model a CLI offers, and the effort levels it takes. */
export interface ModelChoice {
  /** What the CLI's model flag takes. */
  id: string;
  label: string;
  efforts: string[];
  /** The effort the CLI uses for this model when none is given, when it says. */
  defaultEffort: string | null;
  /** The CLI's own one-line description, when it gives one. */
  note: string | null;
  /** The model the CLI uses when none is given, when it says. */
  isDefault: boolean;
}

/**
 * The small, cheap model to start with. Stockfish has already done the
 * analysis, so putting it into words needs nothing bigger. Null when none of
 * the names says it is small.
 */
export function smallModel(models: ModelChoice[]): string | null {
  const has = (id: string, word: string) => new RegExp(`(^|[-_.:/])${word}($|[-_.:/])`, 'i').test(id);
  for (const word of ['haiku', 'nano', 'mini', 'lite', 'flash', 'fast', 'small']) {
    const named = models.filter((m) => has(m.id, word));
    const pick = named.find((m) => has(m.id, 'low')) ?? named[0];
    if (pick) return pick.id;
  }
  return null;
}

/** `claude --effort` levels; `--model` takes an alias for the latest model of each family. */
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CLAUDE_MODELS: ModelChoice[] = ['haiku', 'sonnet', 'opus', 'fable'].map((id) => ({
  id,
  label: id[0]!.toUpperCase() + id.slice(1),
  efforts: CLAUDE_EFFORTS,
  defaultEffort: null,
  note: null,
  isDefault: false,
}));
/** `grok --reasoning-effort` levels (from its own error message for an unknown one). */
export const GROK_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

type Json = Record<string, unknown>;

/** `codex debug models`: the catalog the Codex picker shows (hidden models left out). */
export function parseCodexModels(text: string): ModelChoice[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  const models = (raw as { models?: unknown })?.models;
  if (!Array.isArray(models)) return [];
  return (models as Json[])
    .filter((m) => typeof m.slug === 'string' && m.visibility !== 'hide')
    .sort((a, b) => Number(a.priority ?? 0) - Number(b.priority ?? 0))
    .map((m) => {
      const levels = Array.isArray(m.supported_reasoning_levels) ? (m.supported_reasoning_levels as Json[]) : [];
      return {
        id: String(m.slug),
        label: typeof m.display_name === 'string' ? m.display_name : String(m.slug),
        efforts: levels.map((l) => l.effort).filter((e): e is string => typeof e === 'string'),
        defaultEffort: typeof m.default_reasoning_level === 'string' ? m.default_reasoning_level : null,
        note: typeof m.description === 'string' ? m.description : null,
        isDefault: false,
      };
    });
}

/** `grok models`: "Available models:" then one `* name (default)` / `- name` line each. */
export function parseGrokModels(text: string): ModelChoice[] {
  const out: ModelChoice[] = [];
  const list = text.split(/Available models:/i)[1] ?? '';
  for (const line of list.split(/\r?\n/)) {
    const m = /^\s*[*-]\s+([\w.:\/-]+)(\s+\(default\))?\s*$/.exec(line);
    if (!m) continue;
    out.push({ id: m[1]!, label: m[1]!, efforts: GROK_EFFORTS, defaultEffort: null, note: null, isDefault: Boolean(m[2]) });
  }
  return out;
}

/**
 * `agy models`: one `id<TAB>label` line each, e.g. `gemini-3.8-flash-low	Gemini 3.8 Flash (Low)`.
 * The effort is part of each model (its own entry), so none are offered separately.
 */
export function parseAgyModels(text: string): ModelChoice[] {
  const out: ModelChoice[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^([\w.:\/-]+)\t+(.+?)\s*$/.exec(line);
    if (!m) continue;
    out.push({ id: m[1]!, label: m[2]!, efforts: [], defaultEffort: null, note: null, isDefault: false });
  }
  return out;
}

/** The models a CLI offers. Claude's are fixed aliases; the others are asked (an empty list when that fails). */
export function discoverModels(def: AssistantDefinition, timeoutMs = 15_000): Promise<ModelChoice[]> {
  if (!def.path) return Promise.resolve([]);
  if (def.id === 'claude') return Promise.resolve(CLAUDE_MODELS);
  const args = def.id === 'codex' ? ['debug', 'models'] : ['models'];
  const parse = def.id === 'codex' ? parseCodexModels : def.id === 'agy' ? parseAgyModels : parseGrokModels;
  return new Promise((resolve) => {
    execFile(def.path!, [...def.prefixArgs, ...args], { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve([]);
      resolve(parse(stdout));
    });
  });
}

/** The effort levels to offer with a model (null = the CLI's default model). */
export function effortsFor(id: AssistantId, models: ModelChoice[], model: string | null): string[] {
  const chosen = model ? models.find((m) => m.id === model) : undefined;
  if (chosen) return chosen.efforts;
  if (id === 'claude') return CLAUDE_EFFORTS;
  if (id === 'grok') return GROK_EFFORTS;
  // Each Antigravity model carries its own effort ("… (Low)", "… (High)").
  if (id === 'agy') return [];
  // Codex's default model isn't reported: offer what every listed model takes.
  if (models.length === 0) return [];
  return models.map((m) => m.efforts).reduce((a, b) => a.filter((e) => b.includes(e)));
}

/** Where the chess MCP server is, and how it reaches this server's API. */
export interface EngineTools {
  node: string;
  script: string;
  chessUrl: string;
}

/** The read-only chess MCP tools an assistant may call. */
export const ENGINE_TOOLS = ['analyze_position', 'get_position'];

/** The CLIs that can be handed the engine tools for a single run. */
export function supportsEngineTools(id: AssistantId): boolean {
  return id === 'claude' || id === 'codex';
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** PATH first, then the CLIs' own install folders. Only real executables: a `.cmd` shim can't be spawned without a shell. */
function findCli(id: CliId): string | null {
  const home = homedir();
  const local = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
  const extra: Record<CliId, string[]> = {
    claude: [join(home, '.local', 'bin'), join(home, '.claude', 'local')],
    codex: [join(local, 'Programs', 'OpenAI', 'Codex', 'bin'), join(home, '.codex', 'bin')],
    grok: [join(home, '.grok', 'bin')],
    agy: [join(local, 'agy', 'bin'), join(home, '.local', 'bin')],
  };
  const file = process.platform === 'win32' ? `${id}.exe` : id;
  for (const dir of [...(process.env.PATH ?? '').split(delimiter), ...extra[id]]) {
    if (!dir) continue;
    const path = join(dir, file);
    if (existsSync(path) && isExecutable(path)) return path;
  }
  return null;
}

export interface AssistantSettings {
  enabled: boolean;
  path: string | null;
  model: string | null;
  effort: string | null;
}

/** The CLIs: configured paths win, otherwise each is looked up on this machine. */
export function resolveAssistants(settings: Partial<Record<CliId, AssistantSettings>> = {}): AssistantDefinition[] {
  return CLI_IDS.filter((id) => settings[id]?.enabled !== false).map((id) => {
    const s = settings[id];
    const configured = s?.path && isAbsolute(s.path) && existsSync(s.path) ? s.path : null;
    return { id, name: ASSISTANT_NAMES[id], path: configured ?? findCli(id), prefixArgs: [], model: s?.model ?? null, effort: s?.effort ?? null };
  });
}

// ---------------------------------------------------------------------------
// One headless run per question.

export interface CliRun {
  command: string;
  args: string[];
  /** Written to the process's stdin, then closed. */
  stdin: string | null;
  /** Written before the run and deleted after (Grok reads its prompt from a file). */
  promptFile: { path: string; text: string } | null;
  /** Written before the run and left in place: fixed setup the CLI reads (Antigravity's agent and settings). */
  setupFiles: { path: string; text: string }[];
  /** Where to run, when not the shared chat folder. */
  cwd: string | null;
  env: Record<string, string>;
}

/**
 * Antigravity's coach agent: `tools: []` gives the model no tool at all (no
 * shell, files, web search, browser, subagents, scheduling…), where the
 * default agent has dozens. Read from `<workspace>/.agents/agents/`.
 */
export const AGY_AGENT = 'chess-coach';
const AGY_AGENT_FILE = [
  '---',
  `name: ${AGY_AGENT}`,
  'description: Answers a chess player\'s question from the engine data given in the prompt. Uses no tools.',
  'tools: []',
  'mainAgent: true',
  'subagent: false',
  'commandExecutionPolicy: off',
  '---',
  '',
  'You are a chess coach inside a chess app. You have no tools: answer from the information in the message only.',
  '',
].join('\n');

/** Per-run settings (never saved to the user's own): deny every tool action, should one still be offered. */
const AGY_SETTINGS = JSON.stringify({
  toolPermission: 'strict',
  allowNonWorkspaceAccess: false,
  permissions: {
    allow: [],
    ask: [],
    deny: ['command(*)', 'unsandboxed(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'],
  },
});

/** A TOML basic string — JSON's escaping is valid TOML. */
const toml = (s: string) => JSON.stringify(s);

export function buildRun(
  def: AssistantDefinition,
  prompt: string,
  opts: { cwd: string; promptPath: string; tools: EngineTools | null },
): CliRun {
  if (!def.path) throw new Error(`${def.name} is not installed`);
  const model = def.model ? ['--model', def.model] : [];
  const tools = supportsEngineTools(def.id) ? opts.tools : null;
  const effort = (flag: string) => (def.effort ? [flag, def.effort] : []);
  if (def.id === 'claude') {
    const mcp = tools
      ? [
          '--mcp-config',
          JSON.stringify({ mcpServers: { chess: { command: tools.node, args: [tools.script], env: { CHESS_URL: tools.chessUrl } } } }),
          '--allowedTools',
          ENGINE_TOOLS.map((t) => `mcp__chess__${t}`).join(','),
        ]
      : [];
    return {
      command: def.path,
      args: [
        ...def.prefixArgs,
        '-p',
        '--output-format',
        'stream-json',
        '--verbose',
        '--no-session-persistence',
        // No settings files (so no hooks or permission rules of the user's),
        // no built-in tools, no MCP servers but the one given here.
        '--setting-sources',
        '',
        '--tools',
        '',
        '--strict-mcp-config',
        '--permission-mode',
        'dontAsk',
        ...mcp,
        ...model,
        ...effort('--effort'),
      ],
      stdin: prompt,
      promptFile: null,
      setupFiles: [],
      cwd: null,
      env: {},
    };
  }
  if (def.id === 'agy') {
    // Its own folder: the agent definition there must not be picked up by the other CLIs.
    const cwd = join(opts.cwd, 'agy');
    const settings = join(cwd, 'settings.json');
    return {
      command: def.path,
      args: [
        ...def.prefixArgs,
        '--output-format',
        'stream-json',
        // The prompt arrives on stdin as one stream-json message, so its length isn't bound by the command line.
        '--input-format',
        'stream-json',
        '-p=',
        '--disable-slash-commands',
        '--agent',
        AGY_AGENT,
        '--settings',
        settings,
        ...model,
        ...effort('--effort'),
      ],
      stdin: `${JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } })}\n`,
      promptFile: null,
      setupFiles: [
        { path: join(cwd, '.agents', 'agents', AGY_AGENT, 'agent.md'), text: AGY_AGENT_FILE },
        { path: settings, text: AGY_SETTINGS },
      ],
      cwd,
      env: {},
    };
  }
  if (def.id === 'codex') {
    const mcp = tools
      ? [
          '-c',
          `mcp_servers.chess.command=${toml(tools.node)}`,
          '-c',
          `mcp_servers.chess.args=[${toml(tools.script)}]`,
          '-c',
          `mcp_servers.chess.env={CHESS_URL=${toml(tools.chessUrl)}}`,
          '-c',
          `mcp_servers.chess.enabled_tools=[${ENGINE_TOOLS.map(toml).join(',')}]`,
        ]
      : [];
    return {
      command: def.path,
      args: [
        ...def.prefixArgs,
        'exec',
        '--json',
        '--skip-git-repo-check',
        '--ephemeral',
        // The user's config.toml (other MCP servers, profiles) stays out; sign-in still applies.
        '--ignore-user-config',
        '--ignore-rules',
        '--disable',
        'shell_tool',
        '-s',
        'read-only',
        '-C',
        opts.cwd,
        '-c',
        'approval_policy="never"',
        ...mcp,
        ...(def.model ? ['-m', def.model] : []),
        ...(def.effort ? ['-c', `model_reasoning_effort=${toml(def.effort)}`] : []),
        '-',
      ],
      stdin: prompt,
      promptFile: null,
      setupFiles: [],
      cwd: null,
      env: {},
    };
  }
  // Grok: nothing it discovers from Claude or Cursor setups (MCP servers,
  // hooks, skills, instructions) loads, and every tool call is denied.
  const off = ['MCPS', 'HOOKS', 'SKILLS', 'AGENTS', 'RULES'];
  const env: Record<string, string> = {};
  for (const vendor of ['CLAUDE', 'CURSOR']) for (const cell of off) env[`GROK_${vendor}_${cell}_ENABLED`] = 'false';
  return {
    command: def.path,
    args: [
      ...def.prefixArgs,
      '--prompt-file',
      opts.promptPath,
      '--output-format',
      'streaming-json',
      '--tools',
      'todo_write',
      '--disallowed-tools',
      'Agent',
      '--deny',
      '*',
      '--permission-mode',
      'dontAsk',
      '--disable-web-search',
      '--no-subagents',
      '--max-turns',
      '3',
      '--cwd',
      opts.cwd,
      ...model,
      ...effort('--reasoning-effort'),
    ],
    stdin: null,
    promptFile: { path: opts.promptPath, text: prompt },
    setupFiles: [],
    cwd: null,
    env,
  };
}

// ---------------------------------------------------------------------------
// Reading each CLI's event stream (one JSON object per line).

export type CliEvent =
  /** Something to show while waiting ("Checking 4. Nxe5 with Stockfish"). */
  | { type: 'status'; text: string }
  /** A complete message; the last one is the answer unless a `final` arrives. */
  | { type: 'message'; text: string }
  /** A piece of the answer as it streams. */
  | { type: 'delta'; text: string }
  /** The CLI's own report of the final answer. */
  | { type: 'final'; text: string }
  /** What a tool the assistant used told it: its answer may rest on this too. */
  | { type: 'evidence'; text: string }
  /** The model the CLI says it is running (Claude reports it when it starts). */
  | { type: 'model'; model: string }
  | { type: 'error'; error: string };

function toolStatus(tool: string, input: unknown): string {
  const moves = (input as { moves?: unknown })?.moves;
  const line = Array.isArray(moves) && moves.length ? ` ${moves.slice(-4).join(' ')}` : '';
  return tool.endsWith('get_position') ? `Looking at the position${line}` : `Checking${line} with Stockfish`;
}

/** A tool result's text: a plain string, or MCP's list of text parts. */
function toolText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Json[]).map((c) => (typeof c?.text === 'string' ? c.text : '')).join('\n');
}

export function parseCliLine(id: AssistantId, line: string): CliEvent[] {
  let e: Json;
  try {
    e = JSON.parse(line) as Json;
  } catch {
    return [];
  }
  if (typeof e !== 'object' || e === null) return [];
  if (id === 'claude') {
    if (e.type === 'system' && e.subtype === 'init' && typeof e.model === 'string') return [{ type: 'model', model: e.model }];
    if (e.type === 'assistant') {
      const content = ((e.message as Json | undefined)?.content as Json[] | undefined) ?? [];
      return content.flatMap((c): CliEvent[] => {
        if (c.type === 'tool_use') return [{ type: 'status', text: toolStatus(String(c.name), c.input) }];
        if (c.type === 'text' && typeof c.text === 'string' && c.text.trim()) return [{ type: 'message', text: c.text }];
        return [];
      });
    }
    if (e.type === 'user') {
      const content = (e.message as Json | undefined)?.content;
      const parts = Array.isArray(content) ? (content as Json[]) : [];
      return parts.filter((c) => c.type === 'tool_result').map((c): CliEvent => ({ type: 'evidence', text: toolText(c.content) }));
    }
    if (e.type === 'result') {
      if (e.is_error || (e.subtype !== undefined && e.subtype !== 'success')) {
        return [{ type: 'error', error: typeof e.result === 'string' && e.result ? e.result : `Claude stopped (${String(e.subtype)})` }];
      }
      return typeof e.result === 'string' ? [{ type: 'final', text: e.result }] : [];
    }
    return [];
  }
  if (id === 'codex') {
    const item = e.item as Json | undefined;
    if (e.type === 'item.started' && item?.type === 'mcp_tool_call') {
      return [{ type: 'status', text: toolStatus(String(item.tool), item.arguments) }];
    }
    if (e.type === 'item.completed' && item?.type === 'mcp_tool_call') {
      return [{ type: 'evidence', text: toolText((item.result as Json | undefined)?.content) }];
    }
    if (e.type === 'item.completed' && item?.type === 'agent_message' && typeof item.text === 'string') {
      return [{ type: 'message', text: item.text }];
    }
    if (e.type === 'turn.failed' || e.type === 'error') {
      const err = (e.error as Json | undefined)?.message ?? e.message;
      return [{ type: 'error', error: typeof err === 'string' ? err : 'Codex failed' }];
    }
    return [];
  }
  if (id === 'agy') {
    // {"event":"init","init":{model}}, {"event":"step_update","step_update":{step_type,text_delta,…}}, {"event":"result","result":{status,response,error}}
    if (e.event === 'init') {
      const model = (e.init as Json | undefined)?.model;
      return typeof model === 'string' ? [{ type: 'model', model }] : [];
    }
    if (e.event === 'step_update') {
      const s = (e.step_update as Json | undefined) ?? {};
      if (s.step_type === 'agent_response' && typeof s.text_delta === 'string' && s.text_delta) return [{ type: 'delta', text: s.text_delta }];
      if (s.step_type === 'tool' && s.state === 'ACTIVE') {
        return [{ type: 'status', text: toolStatus(String(s.tool_name ?? ''), (s.tool_info as Json | undefined)?.parameters) }];
      }
      return [];
    }
    if (e.event === 'result') {
      const r = (e.result as Json | undefined) ?? {};
      if (r.status !== 'SUCCESS') {
        return [{ type: 'error', error: typeof r.error === 'string' && r.error ? r.error : `Antigravity stopped (${String(r.status)})` }];
      }
      return typeof r.response === 'string' ? [{ type: 'final', text: r.response }] : [];
    }
    return [];
  }
  // grok streaming-json
  if (e.type === 'text' && typeof e.data === 'string') return [{ type: 'delta', text: e.data }];
  if (e.type === 'tool_call') return [{ type: 'status', text: toolStatus(String(e.toolName ?? e.title ?? ''), e.rawInput) }];
  if (e.type === 'error') return [{ type: 'error', error: typeof e.message === 'string' ? e.message : 'Grok failed' }];
  if (e.type === 'end' && e.stopReason !== 'end_turn') return [{ type: 'error', error: `Grok stopped (${String(e.stopReason)})` }];
  return [];
}
