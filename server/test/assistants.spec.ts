import { parseSan } from 'chessops/san';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { formatChatEntry, parseChatLog, type ChatEntry } from '../src/chatLog.js';
import { buildPrompt, candidateLines, parseChatRequest, type ChatRequest, type EngineNotes } from '../src/assistants/chat.js';
import {
  buildRun,
  effortsFor,
  parseAgyModels,
  parseCliLine,
  parseCodexModels,
  parseGrokModels,
  supportsEngineTools,
  type AssistantDefinition,
} from '../src/assistants/providers.js';
import { Assistants } from '../src/assistants/registry.js';
import { INITIAL_FEN, positionFromFen } from '../src/chess/position.js';
import { normalizeConfig } from '../src/config.js';
import { EngineRegistry, type EngineDefinition } from '../src/engine/registry.js';

/**
 * The coach chat: how each CLI is run, how its output is read, what goes into
 * the prompt, and the endpoint end to end against a fake CLI. No real AI and
 * no network — the "assistant" is a Node script speaking Claude Code's
 * stream-json (fixtures/fake-assistant.mjs).
 */

const here = dirname(fileURLToPath(import.meta.url));
const def = (id: AssistantDefinition['id'], path: string | null = `/bin/${id}`): AssistantDefinition => ({
  id,
  name: id,
  path,
  prefixArgs: [],
  model: null,
  effort: null,
});
const tools = { node: '/usr/bin/node', script: '/repo/mcp/dist/index.js', chessUrl: 'http://127.0.0.1:8960' };
const opts = { cwd: '/tmp/chat', promptPath: '/tmp/chat/p.txt', tools };

describe('running the CLIs', () => {
  it('runs Claude with no built-in tools, no settings, only the chess engine tools', () => {
    const run = buildRun(def('claude'), 'PROMPT', opts);
    expect(run.stdin).toBe('PROMPT');
    const a = run.args;
    expect(a.slice(0, 1)).toEqual(['-p']);
    expect(a[a.indexOf('--tools') + 1]).toBe('');
    expect(a[a.indexOf('--setting-sources') + 1]).toBe('');
    expect(a).toContain('--strict-mcp-config');
    expect(a).toContain('--no-session-persistence');
    expect(a[a.indexOf('--allowedTools') + 1]).toBe('mcp__chess__analyze_position,mcp__chess__get_position');
    const mcp = JSON.parse(a[a.indexOf('--mcp-config') + 1]!) as { mcpServers: { chess: { env: Record<string, string> } } };
    expect(mcp.mcpServers.chess.env.CHESS_URL).toBe('http://127.0.0.1:8960');
    expect(buildRun(def('claude'), 'P', { ...opts, tools: null }).args).not.toContain('--mcp-config');
  });

  it('runs Codex read-only, without its shell or the user config, with only the engine tools', () => {
    const run = buildRun({ ...def('codex'), model: 'gpt-x' }, 'PROMPT', opts);
    const a = run.args;
    expect(a[0]).toBe('exec');
    expect(a.at(-1)).toBe('-');
    expect(a).toEqual(expect.arrayContaining(['--ignore-user-config', '--ephemeral', '--disable', 'shell_tool', '-s', 'read-only', '-m', 'gpt-x']));
    expect(a).toContain('mcp_servers.chess.enabled_tools=["analyze_position","get_position"]');
    expect(a).toContain('mcp_servers.chess.args=["/repo/mcp/dist/index.js"]');
  });

  it('runs Grok from a prompt file with every tool denied and nothing imported', () => {
    const run = buildRun(def('grok'), 'PROMPT', opts);
    expect(run.stdin).toBeNull();
    expect(run.promptFile).toEqual({ path: '/tmp/chat/p.txt', text: 'PROMPT' });
    expect(run.args).toEqual(expect.arrayContaining(['--deny', '*', '--permission-mode', 'dontAsk', '--disable-web-search', '--no-subagents']));
    expect(run.args).not.toContain('--mcp-config');
    expect(run.env.GROK_CLAUDE_MCPS_ENABLED).toBe('false');
    expect(run.env.GROK_CURSOR_HOOKS_ENABLED).toBe('false');
  });

  it('runs Antigravity as a tool-less agent in its own folder, every tool action denied, the prompt on stdin', () => {
    const run = buildRun({ ...def('agy'), model: 'gemini-3.8-flash-low' }, 'PROMPT "quoted"\nline 2', opts);
    const a = run.args;
    expect(run.cwd).toBe(join('/tmp/chat', 'agy'));
    expect(a).toEqual(expect.arrayContaining(['--output-format', 'stream-json', '--input-format', 'stream-json', '-p=', '--disable-slash-commands']));
    expect(a[a.indexOf('--agent') + 1]).toBe('chess-coach');
    expect(a[a.indexOf('--model') + 1]).toBe('gemini-3.8-flash-low');
    expect(a).not.toContain('--effort');
    // The prompt is one stream-json message, not an argument.
    expect(a.join(' ')).not.toContain('PROMPT');
    expect(run.stdin!.endsWith('\n')).toBe(true);
    expect(JSON.parse(run.stdin!)).toEqual({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: 'PROMPT "quoted"\nline 2' }] } });
    // The agent has no tools; the settings deny every action anyway.
    const agent = run.setupFiles.find((f) => f.path === join('/tmp/chat', 'agy', '.agents', 'agents', 'chess-coach', 'agent.md'))!;
    expect(agent.text).toMatch(/^---\nname: chess-coach\n/);
    expect(agent.text).toContain('\ntools: []\n');
    const settings = run.setupFiles.find((f) => f.path === a[a.indexOf('--settings') + 1])!;
    const deny = (JSON.parse(settings.text) as { permissions: { deny: string[] } }).permissions.deny;
    for (const action of ['command', 'unsandboxed', 'read_file', 'write_file', 'read_url', 'execute_url', 'mcp']) expect(deny).toContain(`${action}(*)`);
    // No engine tools: it answers from the lines in the prompt.
    expect(supportsEngineTools('agy')).toBe(false);
  });

  it('passes the chosen model and effort in each CLI’s own flags', () => {
    const pick = { model: 'm-1', effort: 'low' };
    const claude = buildRun({ ...def('claude'), ...pick }, 'P', opts).args;
    expect(claude[claude.indexOf('--model') + 1]).toBe('m-1');
    expect(claude[claude.indexOf('--effort') + 1]).toBe('low');
    const codex = buildRun({ ...def('codex'), ...pick }, 'P', opts).args;
    expect(codex[codex.indexOf('-m') + 1]).toBe('m-1');
    expect(codex).toContain('model_reasoning_effort="low"');
    expect(codex.at(-1)).toBe('-');
    const grok = buildRun({ ...def('grok'), ...pick }, 'P', opts).args;
    expect(grok[grok.indexOf('--model') + 1]).toBe('m-1');
    expect(grok[grok.indexOf('--reasoning-effort') + 1]).toBe('low');
    for (const id of ['claude', 'codex', 'grok'] as const) {
      const a = buildRun(def(id), 'P', opts).args;
      expect(a.filter((x) => ['--model', '-m', '--effort', '--reasoning-effort'].includes(x) || x.startsWith('model_reasoning'))).toEqual([]);
    }
  });

  it('reads the model lists Codex and Grok print', () => {
    const codex = parseCodexModels(
      JSON.stringify({
        models: [
          { slug: 'b', display_name: 'B', priority: 2, visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }], default_reasoning_level: 'low' },
          { slug: 'hidden', priority: 0, visibility: 'hide', supported_reasoning_levels: [] },
          {
            slug: 'a',
            display_name: 'A',
            description: 'Fast',
            priority: 1,
            visibility: 'list',
            supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
            default_reasoning_level: 'high',
          },
        ],
      }),
    );
    expect(codex).toEqual([
      { id: 'a', label: 'A', efforts: ['low', 'high'], defaultEffort: 'high', note: 'Fast', isDefault: false },
      { id: 'b', label: 'B', efforts: ['low'], defaultEffort: 'low', note: null, isDefault: false },
    ]);
    expect(effortsFor('codex', codex, null)).toEqual(['low']);
    expect(effortsFor('codex', codex, 'a')).toEqual(['low', 'high']);
    expect(parseCodexModels('not json')).toEqual([]);

    const grok = parseGrokModels('You are logged in.\n\nDefault model: g-2\n\nAvailable models:\n  * g-2 (default)\n  - g-2-fast\n');
    expect(grok.map((m) => [m.id, m.isDefault])).toEqual([
      ['g-2', true],
      ['g-2-fast', false],
    ]);
    expect(grok[0]!.efforts).toEqual(['low', 'medium', 'high', 'xhigh']);

    // `agy models`: id TAB label, the effort part of each model.
    const agy = parseAgyModels('gemini-4-argon-low\tGemini 4 Argon (Low)\r\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\r\nFetching available models...\r\n');
    expect(agy).toEqual([
      { id: 'gemini-4-argon-low', label: 'Gemini 4 Argon (Low)', efforts: [], defaultEffort: null, note: null, isDefault: false },
      { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)', efforts: [], defaultEffort: null, note: null, isDefault: false },
    ]);
    expect(effortsFor('agy', agy, null)).toEqual([]);
    expect(effortsFor('agy', agy, 'gemini-4-argon-low')).toEqual([]);
  });

  it('reads each CLI’s event stream', () => {
    const claude = (o: unknown) => parseCliLine('claude', JSON.stringify(o));
    expect(claude({ type: 'system', subtype: 'init', model: 'claude-x' })).toEqual([{ type: 'model', model: 'claude-x' }]);
    expect(claude({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__chess__analyze_position', input: { moves: ['e4', 'e5', 'Nf3'] } }] } })).toEqual([
      { type: 'status', text: 'Checking e4 e5 Nf3 with Stockfish' },
    ]);
    expect(claude({ type: 'result', subtype: 'success', is_error: false, result: 'Because…' })).toEqual([{ type: 'final', text: 'Because…' }]);
    expect(claude({ type: 'result', subtype: 'error_max_turns', is_error: true })[0]!.type).toBe('error');

    const codex = (o: unknown) => parseCliLine('codex', JSON.stringify(o));
    expect(codex({ type: 'item.started', item: { type: 'mcp_tool_call', tool: 'analyze_position', arguments: { moves: ['Nxe5'] } } })).toEqual([
      { type: 'status', text: 'Checking Nxe5 with Stockfish' },
    ]);
    expect(codex({ type: 'item.completed', item: { type: 'agent_message', text: 'Answer' } })).toEqual([{ type: 'message', text: 'Answer' }]);
    expect(codex({ type: 'turn.failed', error: { message: 'usage limit' } })).toEqual([{ type: 'error', error: 'usage limit' }]);

    const grok = (o: unknown) => parseCliLine('grok', JSON.stringify(o));
    expect(grok({ type: 'text', data: 'Nxe5 ' })).toEqual([{ type: 'delta', text: 'Nxe5 ' }]);
    expect(grok({ type: 'thought', data: 'hmm' })).toEqual([]);
    expect(grok({ type: 'end', stopReason: 'end_turn' })).toEqual([]);
    expect(grok({ type: 'end', stopReason: 'max_turns' })[0]!.type).toBe('error');
    expect(parseCliLine('grok', 'not json')).toEqual([]);

    // Antigravity, as `agy -p --output-format stream-json` prints it.
    const agy = (o: unknown) => parseCliLine('agy', JSON.stringify(o));
    expect(agy({ event: 'init', init: { model: 'gemini-3.8-flash-low', tools: ['view_file'], permission_mode: 'strict' } })).toEqual([
      { type: 'model', model: 'gemini-3.8-flash-low' },
    ]);
    expect(agy({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE' } })).toEqual([]);
    expect(agy({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Nxe5 ' } })).toEqual([
      { type: 'delta', text: 'Nxe5 ' },
    ]);
    expect(agy({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'read_file', tool_info: { parameters: {} } } })[0]!.type).toBe(
      'status',
    );
    expect(agy({ event: 'result', result: { status: 'SUCCESS', response: 'Because…\n' } })).toEqual([{ type: 'final', text: 'Because…\n' }]);
    expect(agy({ event: 'result', result: { status: 'ERROR', response: '', error: 'quota exhausted' } })).toEqual([{ type: 'error', error: 'quota exhausted' }]);
  });
});

describe('the prompt', () => {
  const afterBa6 = ['e4', 'c5', 'Ba6'];

  it('finds the moves a question names, here or instead of the last move', () => {
    const line = (moves: string[]) => {
      const p = positionFromFen(INITIAL_FEN);
      for (const m of moves) p.play(parseSan(p, m)!);
      return p;
    };
    const after = line(afterBa6);
    const before = line(afterBa6.slice(0, 2));
    expect(candidateLines('Why not Nf3? And is bxa6 forced?', after, before)).toEqual([
      { from: 'before', moves: ['Nf3'] },
      { from: 'here', moves: ['bxa6'] },
    ]);
    expect(candidateLines('What about bxa6 Nf3 here?', after, before)).toEqual([{ from: 'here', moves: ['bxa6', 'Nf3'] }]);
    expect(candidateLines('Is the knight on d4 strong?', after, before)).toEqual([]);
    expect(candidateLines('What about d4?', after, before)).toEqual([{ from: 'before', moves: ['d4'] }]);
    expect(candidateLines('no moves in this one', after, before)).toEqual([]);
  });

  const notes: EngineNotes = {
    engine: 'Stockfish 19',
    depth: 20,
    lines: [{ rank: 1, eval: { cp: -730, mate: null }, evalText: '-7.30', depth: 20, san: ['Nxa6'], text: '2... Nxa6 3. Nc3', uci: ['b8a6'] }],
    terminal: null,
    asked: [{ label: '2. Nf3', from: 'before', line: { rank: 1, eval: { cp: 30, mate: null }, evalText: '+0.30', depth: 18, san: ['e6'], text: '2... e6 3. d4', uci: [] }, terminal: null }],
  };
  const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
    fen: INITIAL_FEN,
    moves: afterBa6,
    player: 'white',
    verdict: {
      san: 'Ba6',
      moveNumber: 2,
      color: 'white',
      judgement: 'blunder',
      winBefore: 54,
      winAfter: 7,
      note: null,
      facts: ['Ba6 puts your bishop on a6, where Nxa6 takes it for free — nothing can take back on a6.'],
      best: { text: '2. Nf3 e6', evalText: '+0.32' },
      reply: { text: '2... Nxa6 3. Nc3', evalText: '-7.30' },
      terminal: null,
    },
    history: [{ question: 'Earlier?', answer: 'Earlier answer.' }],
    question: 'Why not Nf3?',
    ...over,
  });

  it('carries the game, the coach verdict, the engine lines and the conversation', () => {
    const p = buildPrompt(req(), notes, { tools: false });
    expect(p).toContain('Moves so far: 1. e4 c5 2. Ba6');
    expect(p).toContain('2. Ba6 was a blunder: White\'s winning chances went from 54% to 7%.');
    expect(p).toContain('- Ba6 puts your bishop on a6');
    expect(p).toContain('ENGINE DATA (Stockfish 19, depth 20)');
    expect(p).toContain('1. -7.30  2... Nxa6 3. Nc3');
    expect(p).toContain('- 2. Nf3 (instead of the last move played): +0.30, engine continues 2... e6 3. d4');
    expect(p).toContain('Player: Earlier?\nCoach: Earlier answer.');
    expect(p.trimEnd().endsWith("PLAYER'S QUESTION\nWhy not Nf3?")).toBe(true);
    expect(p).toContain('You have no tools.');
    expect(p).not.toContain('analyze_position');
  });

  it('tells an assistant with engine tools how to call them', () => {
    const p = buildPrompt(req({ verdict: null, history: [] }), notes, { tools: true });
    expect(p).toContain('call analyze_position with fen "rnbqkbnr/pp1ppppp/B7/2p5/4P3/8/PPPP1PPP/RNBQK1NR b KQkq - 1 2"');
    expect(p).not.toContain('COACH VERDICT');
  });

  it('validates what the client sends', () => {
    expect(() => parseChatRequest({ question: '  ' }, INITIAL_FEN)).toThrow(/question/);
    expect(() => parseChatRequest({ question: 'x', moves: 'e4' }, INITIAL_FEN)).toThrow(/moves/);
    const r = parseChatRequest({ question: 'x', verdict: { judgement: 'blunder' }, history: [{ question: 'a' }, { question: 'b', answer: 'c' }] }, INITIAL_FEN);
    expect(r.verdict).toBeNull(); // no move named: dropped
    expect(r.history).toEqual([{ question: 'b', answer: 'c' }]);
    expect(r.fen).toBe(INITIAL_FEN);
  });
});


// ---------------------------------------------------------------------------

const fakeEngine: EngineDefinition = {
  id: 'fake',
  name: 'FakeFish',
  path: process.execPath,
  args: [resolve(here, 'fixtures/fake-engine.mjs')],
  options: {},
  levels: null,
  detected: false,
};
const fakeCli = resolve(here, 'fixtures/fake-assistant.mjs');
const registries: EngineRegistry[] = [];
afterAll(async () => {
  await Promise.all(registries.map((r) => r.close()));
});

/** Each makeApp's temp folder, newest last. */
const folders: string[] = [];

function makeApp(assistantArgs: string[] = [], opts: { timeoutMs?: number; maxConcurrent?: number; tools?: boolean; effort?: string } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'chess-chat-'));
  folders.push(folder);
  const config = normalizeConfig({ dataDir: join(folder, 'chess'), analysis: { engine: 'fake', depth: 4 } }, folder);
  const registry = new EngineRegistry([fakeEngine], config.analysis);
  registries.push(registry);
  const claude: AssistantDefinition = {
    id: 'claude',
    name: 'Claude',
    path: process.execPath,
    prefixArgs: [fakeCli, ...assistantArgs],
    model: null,
    effort: opts.effort ?? null,
  };
  const assistants = new Assistants(
    [claude, { ...def('grok'), name: 'Grok', path: null }],
    opts.tools ? { node: process.execPath, script: '/nowhere.js', chessUrl: 'http://127.0.0.1:1' } : null,
    opts.timeoutMs ?? 20_000,
    opts.maxConcurrent ?? 2,
  );
  return createApp(config, registry, assistants);
}

/** The server-sent events of a finished response, in order. */
function events(text: string): { event: string; data: Record<string, unknown> }[] {
  return text
    .split('\n\n')
    .filter((f) => f.trim())
    .map((f) => {
      const event = /^event: (.*)$/m.exec(f)?.[1] ?? '';
      const data = JSON.parse(/^data: (.*)$/m.exec(f)?.[1] ?? '{}') as Record<string, unknown>;
      return { event, data };
    });
}

describe('the coach chat endpoint', () => {
  it('lists the assistants it found', async () => {
    const r = await request(makeApp()).get('/api/chess/assistants');
    const [claude, grok] = r.body.assistants as Record<string, unknown>[];
    expect(claude).toMatchObject({ id: 'claude', name: 'Claude', available: true, engineTools: false, sendsData: true, model: 'haiku', effort: null });
    expect((claude!.models as { id: string }[]).map((m) => m.id)).toEqual(['haiku', 'sonnet', 'opus', 'fable']);
    expect(claude!.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(grok).toEqual({ id: 'grok', name: 'Grok', available: false, sendsData: true, engineTools: false, model: null, savedModel: null, effort: null, models: [], efforts: [] });
  });

  it('runs the model and effort a question asks for, and says which model answered', async () => {
    const app = makeApp();
    const picked = events((await request(app).post('/api/chess/assistants/claude/ask').send({ question: 'Hi?', model: 'sonnet', effort: 'low' })).text);
    expect(picked.at(-1)!.data).toMatchObject({ model: 'sonnet', effort: 'low' });
    expect(picked.at(-1)!.data.text).toMatch(/\| effort low$/);
    const plain = events((await request(app).post('/api/chess/assistants/claude/ask').send({ question: 'Hi?' })).text);
    expect(plain.at(-1)!.data).toMatchObject({ model: 'haiku', effort: null });
    expect(plain.at(-1)!.data.text).not.toContain('effort');
    // config.json's effort applies when the question doesn't pick one
    const configured = events((await request(makeApp([], { effort: 'high' })).post('/api/chess/assistants/claude/ask').send({ question: 'Hi?' })).text);
    expect(configured.at(-1)!.data.text).toMatch(/\| effort high$/);
  });

  it('refuses a model or effort the CLI does not offer', async () => {
    const app = makeApp();
    const ask = (b: object) => request(app).post('/api/chess/assistants/claude/ask').send({ question: 'Hi?', ...b });
    const unknown = await ask({ model: 'gpt-9' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toContain('haiku, sonnet, opus, fable');
    expect((await ask({ model: 'sonnet', effort: 'ultra' })).status).toBe(400);
    expect((await ask({ model: '--tools' })).status).toBe(400);
    expect((await ask({ effort: 7 })).status).toBe(400);
  });

  it('asks Stockfish, then the assistant, and streams the answer', async () => {
    const r = await request(makeApp())
      .post('/api/chess/assistants/claude/ask')
      .send({ moves: ['e2e4', 'e7e5'], question: 'Why not Nf3?', player: 'white' });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('text/event-stream');
    const ev = events(r.text);
    expect(ev.map((e) => e.event)).toEqual(['status', 'status', 'status', 'answer']);
    expect(ev[2]!.data.text).toBe('Checking Nf3 with Stockfish');
    expect(ev[3]!.data).toMatchObject({ assistant: 'claude', engine: 'FakeFish 1' });
    expect(ev[3]!.data.text).toBe('ENGINE DATA (FakeFish 1, depth 12) | Why not Nf3? | no tools');
  });

  it('tells an assistant with engine tools about them', async () => {
    const r = await request(makeApp([], { tools: true })).post('/api/chess/assistants/claude/ask').send({ question: 'Plan?' });
    expect(events(r.text).at(-1)!.data.text).toContain('with tools');
  });

  it('reports a CLI that fails, and one that runs too long', async () => {
    const failed = events((await request(makeApp(['fail'])).post('/api/chess/assistants/claude/ask').send({ question: 'Hi?' })).text);
    expect(failed.at(-1)).toEqual({ event: 'error', data: { error: 'Claude gave no answer (exit code 1): not logged in' } });
    const slow = events((await request(makeApp(['slow'], { timeoutMs: 800 })).post('/api/chess/assistants/claude/ask').send({ question: 'Hi?' })).text);
    expect(slow.at(-1)!.data.error).toMatch(/took longer than/);
  });

  it('refuses an unknown or missing assistant, a bad request, and too many at once', async () => {
    const app = makeApp();
    expect((await request(app).post('/api/chess/assistants/gpt/ask').send({ question: 'x' })).status).toBe(400);
    expect((await request(app).post('/api/chess/assistants/grok/ask').send({ question: 'x' })).status).toBe(503);
    expect((await request(app).post('/api/chess/assistants/claude/ask').send({ question: '' })).status).toBe(400);
    expect((await request(app).post('/api/chess/assistants/claude/ask').send({ question: 'x', moves: ['e5'] })).status).toBe(400);
    const full = makeApp([], { maxConcurrent: 0 });
    expect((await request(full).post('/api/chess/assistants/claude/ask').send({ question: 'x' })).status).toBe(429);
  });
});

describe('saved conversations', () => {
  const entry = (over: Partial<ChatEntry> = {}): ChatEntry => ({
    asked: '2026-11-08T22:40:00.000Z',
    at: 'after 6...Nf6',
    fen: INITIAL_FEN,
    moves: ['e2e4', 'e7e5'],
    variant: 'standard',
    question: 'Why is Nf6 bad?',
    answer: 'It leaves **f7** to the knight and bishop.',
    assistant: 'codex',
    assistantName: 'Codex',
    model: 'gpt-6.1-sol',
    modelLabel: 'GPT-6.1-Sol',
    effort: 'medium',
    ms: 12000,
    engine: 'Stockfish 19',
    depth: 20,
    ...over,
  });

  it('writes each exchange as readable Markdown and reads it back', () => {
    const tricky = entry({
      at: 'after 3. Nd5 --> odd',
      question: 'Two lines:\nwhy not Nh6?',
      answer: '> A quote first.\n\n### A heading\n\nThen text.',
    });
    const text = `${formatChatEntry(entry())}\n${formatChatEntry(tricky)}`;
    expect(formatChatEntry(entry())).toContain('### after 6...Nf6 · Codex\n\n> Why is Nf6 bad?\n\nIt leaves **f7**');
    expect(parseChatLog(text)).toEqual([entry(), tricky]);
    expect(parseChatLog('notes by hand\n<!-- chat {broken -->\n> q\n\na\n')).toEqual([]);
  });

  it('saves a game’s questions and answers to its chat file, and lists them back', async () => {
    const app = makeApp();
    const folder = folders.at(-1)!;
    const pgn = '[White "Me"]\n[Black "You"]\n[Date "2026.11.08"]\n[Result "*"]\n\n1. e4 e5 *\n';
    const id = ((await request(app).post('/api/chess/games').send({ pgn })).body.imported[0] as { id: string }).id;
    const ask = (question: string, extra: object = {}) =>
      request(app).post('/api/chess/assistants/claude/ask').send({ moves: ['e2e4', 'e7e5'], question, ...extra });

    const first = events((await ask('Why e5?', { game: id, at: 'after 1...e5' })).text).at(-1)!;
    expect(first.data).toMatchObject({ saved: true, saveError: null });
    await ask('And now?', { game: id, at: 'after 1...e5' });
    const unsaved = events((await ask('Not kept', {})).text).at(-1)!;
    expect(unsaved.data).toMatchObject({ saved: false });

    const chat = await request(app).get(`/api/chess/games/${id}/chat`);
    expect(chat.status).toBe(200);
    const entries = chat.body.entries as ChatEntry[];
    expect(entries.map((e) => e.question)).toEqual(['Why e5?', 'And now?']);
    expect(entries[0]).toMatchObject({ at: 'after 1...e5', moves: ['e2e4', 'e7e5'], assistant: 'claude', assistantName: 'Claude', engine: 'FakeFish 1' });
    expect(entries[0]!.answer).toContain('Why e5?');
    const file = readFileSync(join(folder, 'chess', 'chats', `${id}.md`), 'utf-8');
    expect(file.startsWith(`---\ngame: ${id}\n---\n`)).toBe(true);
    expect(file).toContain('### after 1...e5 · Claude\n\n> Why e5?');

    expect((await ask('x', { game: 'no-such-game' })).status).toBe(404);
    expect((await request(app).get('/api/chess/games/no-such-game/chat')).status).toBe(404);
    expect((await request(app).get(`/api/chess/games/${id}/chat`)).body.entries).toHaveLength(2);
  });
});
