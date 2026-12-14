import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { ChatRequest, EngineNotes } from '../src/assistants/chat.js';
import { nameSides } from '../src/assistants/board.js';
import { buildPrompt, promptFacts } from '../src/assistants/chat.js';
import { checkAnswer, evidenceFor } from '../src/assistants/check.js';
import { explain, standing } from '../src/assistants/explain.js';
import { isLoopbackUrl, leavesComputer, stripThinking } from '../src/assistants/http.js';
import { parseCliLine, smallModel, type ModelChoice } from '../src/assistants/providers.js';
import { Assistants, assistantsFrom } from '../src/assistants/registry.js';
import { INITIAL_FEN } from '../src/chess/position.js';
import { normalizeConfig } from '../src/config.js';
import { EngineRegistry } from '../src/engine/registry.js';

/**
 * The coach on small models: the prompt they get, the check their answers go
 * through, Stockfish's own explanation behind them, and the whole way through
 * the API against a fake OpenAI-style server. No real AI and no real engine.
 */

const here = dirname(fileURLToPath(import.meta.url));

/** After 1. e4 e5 2. Ba6?, with Black to take the bishop. */
const req: ChatRequest = {
  fen: INITIAL_FEN,
  moves: ['e2e4', 'e7e5', 'f1a6'],
  player: 'white',
  verdict: {
    san: 'Ba6',
    moveNumber: 2,
    color: 'white',
    judgement: 'blunder',
    winBefore: 54,
    winAfter: 12,
    note: null,
    facts: ['Ba6 puts your bishop on a6, where Nxa6 takes it for free.'],
    best: { text: '2. Nf3 Nc6', evalText: '+0.32' },
    reply: { text: '2... Nxa6 3. d4', evalText: '-5.10' },
    terminal: null,
  },
  history: [],
  question: 'Why was Ba6 bad?',
};
const line = { rank: 1, eval: { cp: -510, mate: null }, evalText: '-5.10', depth: 18, san: ['Nxa6', 'd4', 'exd4'], text: '2... Nxa6 3. d4 exd4', uci: [] };
const notes: EngineNotes = { engine: 'Stockfish 19', depth: 18, lines: [line], terminal: null, asked: [] } as EngineNotes;

describe('checking an answer', () => {
  const evidence = () => evidenceFor(req, notes, [promptFacts(buildPrompt(req, notes, { tools: false, compact: true }))]);
  const check = (text: string) => checkAnswer(text, evidence());

  it('passes an answer that keeps to the engine', () => {
    expect(check('Ba6 loses a bishop: Black plays Nxa6 and nothing takes back (-5.10). Nf3 was better, at +0.32.')).toEqual([]);
    expect(check('Your winning chances fell from 54% to 12%, a drop of 42%.')).toEqual([]);
  });

  it('passes moves that are legal in the position, before it, or along a line', () => {
    expect(check('Black could also play bxa6. Instead of Ba6, Bc4 develops. After Nxa6, Nf3 is normal.')).toEqual([]);
  });

  it('knows a piece on its square from a move', () => {
    expect(check('The Nb8 was always ready to take.')).toEqual([]);
  });

  it('catches a move that is not legal anywhere near', () => {
    expect(check('Black wins with Qxf2 at once.')).toEqual(["Qxf2 is not a legal move here or in the engine's lines"]);
    expect(check('You should castle with O-O now.')).toHaveLength(1);
  });

  it('catches evaluations, mates and figures the engine never gave', () => {
    expect(check('White is fine (+1.50).')).toEqual(['Stockfish did not give the evaluation +1.50']);
    expect(check('This allows mate in 3.')).toEqual(['Stockfish did not find a mate in 3']);
    expect(check('You still win 80% of the time.')).toEqual(['Stockfish did not give the figure 80%']);
    // The sign matters: +5.10 says White is winning.
    expect(check('The score is now +5.10.')).toHaveLength(1);
  });

  it("does not take the prompt's own examples as evidence", () => {
    expect(check('White mates: #3.')).toHaveLength(1);
  });

  it('catches false statements about the board', () => {
    expect(check('The bishop on a6 is attacked by the knight on b8.')).toEqual([]);
    expect(check('Black’s b7 pawn attacks the bishop on a6.')).toEqual([]);
    expect(check('The bishop on a6 is attacked by the knight on c6.')).toHaveLength(1);
    expect(check('Your **knight on g1** defends the bishop on a6.')).toEqual(['It is not true that "Your knight on g1 defends the bishop on a6"']);
    expect(check('The rook on d5 is strong.')).toEqual(['There is no rook on d5']);
    // True only once the engine's line is played: the knight has taken on a6.
    expect(check('The knight on a6 is guarded by the pawn on b7.')).toEqual([]);
  });

  it('accepts what the assistant checked with the engine itself', () => {
    const withTool = evidenceFor(req, notes, ['1. +0.45  2. Nc3 Nf6 3. f4']);
    expect(checkAnswer('2. Nc3 keeps +0.45.', withTool)).toEqual([]);
    const claude = parseCliLine('claude', JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: '+0.45 Nc3' }] }] } }));
    expect(claude).toEqual([{ type: 'evidence', text: '+0.45 Nc3' }]);
  });
});

describe('the facts a small model is given', () => {
  it('lists the pieces and what can be taken, not a diagram', () => {
    const prompt = buildPrompt(req, notes, { tools: false, compact: true });
    expect(prompt).toContain("Now it is Black's turn.");
    expect(prompt).toContain('White: king e1, queen d1');
    expect(prompt).toContain("- White's bishop on a6 is attacked by Black's knight on b8 and Black's pawn on b7; nothing defends it.");
    expect(prompt).not.toContain('FEN');
  });

  it('names the sides when the reader did not play the move', () => {
    expect(nameSides('Ba6 puts your bishop on a6, where Nxa6 takes it: you lose a bishop and win a pawn, as their knight is safe.', 'white')).toBe(
      "Ba6 puts White's bishop on a6, where Nxa6 takes it: White loses a bishop and wins a pawn, as Black's knight is safe.",
    );
  });
});

describe("Stockfish's own explanation", () => {
  it('says what happened, why, and what was better', () => {
    const text = explain(req, notes);
    expect(text).toContain('**2. Ba6** was a blunder. White\'s winning chances went from 54% to 12%.');
    expect(text).toContain('- Ba6 puts your bishop on a6');
    expect(text).toContain('Better was **2. Nf3 Nc6** (+0.32).');
    expect(text).toContain('Black is winning (-5.10)');
    expect(checkAnswer(text, evidenceFor(req, notes, [promptFacts(buildPrompt(req, notes, { tools: false }))]))).toEqual([]);
  });

  it('puts an evaluation into words', () => {
    expect(standing({ cp: 10, mate: null })).toBe('the position is about even');
    expect(standing({ cp: -120, mate: null })).toBe('Black is clearly better');
    expect(standing({ cp: null, mate: -2 })).toBe('Black has a forced mate in 2');
  });
});

describe('choosing a model', () => {
  const models = (...ids: string[]): ModelChoice[] => ids.map((id) => ({ id, label: id, efforts: [], defaultEffort: null, note: null, isDefault: false }));

  it('starts with the small one', () => {
    expect(smallModel(models('opus', 'sonnet', 'haiku'))).toBe('haiku');
    expect(smallModel(models('big-5', 'big-5-mini', 'big-5-nano'))).toBe('big-5-nano');
    expect(smallModel(models('gemini-9-pro-high', 'gemini-9-flash-high', 'gemini-9-flash-low'))).toBe('gemini-9-flash-low');
    // "gemini" is not "mini".
    expect(smallModel(models('gemini-9-pro'))).toBeNull();
  });

  it('knows which coaches send the game somewhere else', () => {
    expect(isLoopbackUrl('http://localhost:1234/v1')).toBe(true);
    expect(isLoopbackUrl('http://127.0.0.1.example.com/v1')).toBe(false);
    const local = { baseUrl: 'http://127.0.0.1:11434/v1', apiKey: null };
    expect(leavesComputer(local, 'llama3.2:3b')).toBe(false);
    expect(leavesComputer(local, 'big-model:cloud')).toBe(true);
    expect(leavesComputer({ baseUrl: 'https://api.example.com/v1', apiKey: 'k' }, 'small')).toBe(true);
  });

  it('keeps a reasoning model’s thinking out of the answer', () => {
    expect(stripThinking('<think>Qh5??</think>\nTake the bishop.')).toBe('Take the bishop.');
    expect(stripThinking('still thinking</think>Take it.')).toBe('Take it.');
  });

  it('asks a local server for the saved model, or another when it was removed', async () => {
    const config = normalizeConfig({ assistants: { ollama: { model: 'big:70b' } } }, tmpdir()).assistants;
    const all = new Assistants(assistantsFrom(config), null, 1000);
    const asked = (...ids: string[]) => {
      all.models = async () => models(...ids);
      return all.choose(all.get('ollama'), {}).then((d) => d.model);
    };
    expect(await asked('tiny:1b', 'big:70b')).toBe('big:70b');
    expect(await asked('tiny:1b', 'other:9b')).toBe('tiny:1b');
    expect(() => normalizeConfig({ assistants: { ollama: 'big:70b' } }, tmpdir())).toThrow(/assistants.ollama/);
  });

  it('always offers Stockfish alone, and leaves out what is turned off', () => {
    const ids = (raw: object) => assistantsFrom(normalizeConfig({ assistants: raw }, tmpdir()).assistants).map((d) => d.id);
    const off = { claude: false, codex: false, grok: false, agy: false };
    expect(ids(off)).toEqual(['ollama', 'lmstudio', 'stockfish']);
    expect(ids({ ...off, local: false })).toEqual(['stockfish']);
    expect(ids({ ...off, local: false, api: { baseUrl: 'https://api.example.com/v1' } })).toEqual(['api', 'stockfish']);
  });
});

// ---------------------------------------------------------------------------

const servers: Server[] = [];
const registries: EngineRegistry[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  delete process.env.TEST_COACH_KEY;
});
afterAll(async () => {
  await Promise.all(registries.map((r) => r.close()));
});

interface Seen {
  url: string;
  auth: string | undefined;
  body: { model?: string; messages?: { content: string }[]; temperature?: number };
}

/** A server that gives these answers in turn (the last one again and again), and notes what it was asked. */
async function fakeAi(answers: string[], status = 200): Promise<{ baseUrl: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((q, res) => {
    let text = '';
    q.on('data', (c) => (text += c));
    q.on('end', () => {
      seen.push({ url: q.url!, auth: q.headers.authorization, body: text ? (JSON.parse(text) as Seen['body']) : {} });
      res.setHeader('Content-Type', 'application/json');
      if (q.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'text-embedder' }, { id: 'tiny-chat' }] }));
      res.statusCode = status;
      if (status !== 200) return res.end(JSON.stringify({ error: { message: 'nope' } }));
      const content = answers.length > 1 ? answers.shift() : answers[0];
      return res.end(JSON.stringify({ model: 'tiny-chat', choices: [{ message: { content } }] }));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
}

function makeApp(baseUrl: string) {
  const folder = mkdtempSync(join(tmpdir(), 'chess-coach-'));
  const off = { local: false, claude: false, codex: false, grok: false, agy: false };
  const config = normalizeConfig(
    { dataDir: folder, analysis: { engine: 'fake', depth: 4 }, assistants: { ...off, api: { name: 'Tiny', baseUrl, apiKeyEnv: 'TEST_COACH_KEY' } } },
    folder,
  );
  const registry = new EngineRegistry(
    [{ id: 'fake', name: 'FakeFish', path: process.execPath, args: [resolve(here, 'fixtures/fake-engine.mjs')], options: {}, levels: null, detected: false }],
    config.analysis,
  );
  registries.push(registry);
  return createApp(config, registry, Assistants.fromConfig(config));
}

async function ask(app: ReturnType<typeof makeApp>, id = 'api') {
  const r = await request(app).post(`/api/chess/assistants/${id}/ask`).send({ moves: ['e2e4', 'e7e5'], question: 'What now?' });
  const frames = r.text.split('\n\n').filter(Boolean);
  const last = frames.at(-1)!;
  return { event: /^event: (.*)$/m.exec(last)![1], data: JSON.parse(/^data: (.*)$/m.exec(last)![1]!) as Record<string, unknown> };
}

describe('a coach over HTTP', () => {
  it('lists its chat models and answers with the small prompt, sending the key', async () => {
    process.env.TEST_COACH_KEY = 'test-key-value';
    const ai = await fakeAi(['Develop a knight: Nf3 attacks the pawn.']);
    const app = makeApp(ai.baseUrl);
    const list = (await request(app).get('/api/chess/assistants')).body.assistants as Record<string, unknown>[];
    expect(list.map((a) => a.id)).toEqual(['api', 'stockfish']);
    expect(list[0]).toMatchObject({ name: 'Tiny', available: true, sendsData: false, model: 'tiny-chat' });
    expect((list[0]!.models as ModelChoice[]).map((m) => m.id)).toEqual(['tiny-chat']);

    const { event, data } = await ask(app);
    expect(event).toBe('answer');
    expect(data).toMatchObject({ text: 'Develop a knight: Nf3 attacks the pawn.', assistant: 'api', check: 'passed', model: 'tiny-chat' });
    const sent = ai.seen.at(-1)!;
    expect(sent).toMatchObject({ url: '/v1/chat/completions', auth: 'Bearer test-key-value', body: { model: 'tiny-chat' } });
    expect(sent.body.messages![0]!.content).toContain('Use only moves and evaluations written below');
    expect(JSON.stringify(list)).not.toContain('test-key-value');
  });

  it('asks again when the answer does not match the engine', async () => {
    const ai = await fakeAi(['Win at once with Qxf7, +9.00.', 'Nf3 is a good developing move.']);
    const { data } = await ask(makeApp(ai.baseUrl));
    expect(data).toMatchObject({ text: 'Nf3 is a good developing move.', check: 'retried' });
    const second = ai.seen.at(-1)!.body.messages![0]!.content;
    expect(second).toContain('YOUR LAST ANSWER WAS WRONG');
    expect(second).toContain('Qxf7 is not a legal move');
  });

  it("shows Stockfish's explanation when the second answer is wrong too", async () => {
    const ai = await fakeAi(['Play Qxf7 for +9.00.']);
    const { data } = await ask(makeApp(ai.baseUrl));
    expect(data).toMatchObject({ assistant: 'stockfish', assistantName: 'Stockfish', check: 'replaced', model: null });
    expect(data.text).toContain('The best line is');
    expect(data.text).not.toContain('Qxf7');
    expect(ai.seen.filter((s) => s.url.endsWith('completions'))).toHaveLength(2);
  });

  it('answers with no AI at all', async () => {
    const ai = await fakeAi(['unused']);
    const { data } = await ask(makeApp(ai.baseUrl), 'stockfish');
    expect(data).toMatchObject({ assistant: 'stockfish', check: 'engine' });
    expect(ai.seen).toHaveLength(0);
  });

  it('says plainly what went wrong', async () => {
    const refused = await ask(makeApp((await fakeAi([''], 401)).baseUrl));
    expect(refused).toEqual({ event: 'error', data: { error: 'Tiny refused the API key (401)' } });
    const empty = await ask(makeApp((await fakeAi([''])).baseUrl));
    expect(empty.data.error).toBe('Tiny gave no answer');
  });
});
