import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../server/src/app.js';
import { normalizeConfig } from '../../server/src/config.js';
import { EngineRegistry } from '../../server/src/engine/registry.js';
import { createApi } from '../src/api.js';
import { createServer } from '../src/server.js';

/**
 * The MCP tools end to end: a real MCP client talks to the MCP server, which
 * calls a real chess server (temp folder, fake UCI engine) over HTTP.
 */

const here = dirname(fileURLToPath(import.meta.url));
let http: Server;
let registry: EngineRegistry;
let client: Client;

const PGN = `[Event "Club night"]
[Date "2026.10.01"]
[White "Ann"]
[Black "Ben"]
[Result "1-0"]
[Opening "King's Pawn Game"]

1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0
`;

beforeAll(async () => {
  const folder = mkdtempSync(join(tmpdir(), 'chess-mcp-'));
  const config = normalizeConfig({ dataDir: join(folder, 'chess'), analysis: { engine: 'fake', depth: 4 } }, folder);
  registry = new EngineRegistry(
    [
      {
        id: 'fake',
        name: 'FakeFish',
        path: process.execPath,
        args: [resolve(here, '../../server/test/fixtures/fake-engine.mjs')],
        options: {},
        levels: null,
        detected: false,
      },
    ],
    config.analysis,
  );
  http = createApp(config, registry).listen(0, '127.0.0.1');
  await new Promise((r) => http.once('listening', r));
  const port = (http.address() as AddressInfo).port;

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(createApi(`http://127.0.0.1:${port}`)).connect(serverSide);
  client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientSide);
});

afterAll(async () => {
  await client?.close();
  await registry?.close();
  await new Promise((r) => http?.close(r));
});

async function call(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as { type: string; text: string }[];
  if (result.isError) throw new Error(content[0]?.text);
  return content.map((c) => c.text).join('\n');
}

describe('chess MCP', () => {
  it('lists its tools and prompts', async () => {
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(
      expect.arrayContaining(['list_games', 'get_game', 'analyze_game', 'analyze_position', 'answer_question', 'save_review', 'opening_report']),
    );
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
    expect(prompts).toEqual(['review-game', 'answer-questions']);
  });

  it('imports a game and lists it', async () => {
    expect(await call('import_pgn', { pgn: PGN })).toContain('`2026-10-01-ann-vs-ben`');
    expect(await call('list_games', { player: 'ann' })).toContain("Ann vs Ben — 1-0 — King's Pawn Game");
  });

  it('describes engines and their levels', async () => {
    const out = await call('list_engines');
    expect(out).toContain('FakeFish 1');
    expect(out).toContain('`elo-1500`');
  });

  it('shows a position from a game with a drawn board', async () => {
    const out = await call('get_position', { game: '2026-10-01-ann-vs-ben', ply: 6 });
    expect(out).toContain('after 3... Nf6');
    expect(out).toContain('Move played next in the game: Qxf7#');
    expect(out).toContain('5 | . . . . p . . Q |');
  });

  it('analyses a position after exploring a line', async () => {
    const out = await call('analyze_position', { game: '2026-10-01-ann-vs-ben', ply: 4, moves: ['Nf3'], multipv: 2 });
    expect(out).toContain('After: e4 e5 Qh5 Nc6 Nf3');
    // Black to move: the engine's +0.10 for the side to move is -0.10 for White.
    expect(out).toMatch(/^1\. -0\.10/m);
    expect(out).toMatch(/^2\. /m);
  });

  it('runs a game analysis and annotates the game', async () => {
    const summary = await call('analyze_game', { id: '2026-10-01-ann-vs-ben', wait_seconds: 20 });
    expect(summary).toContain('accuracy');
    const game = await call('get_game', { id: '2026-10-01-ann-vs-ben' });
    expect(game).toContain('## Engine summary');
    expect(game).toContain('4. Qxf7#');
    expect(game).toContain('(1-0)');
  });

  it('says what a level would play', async () => {
    expect(await call('engine_move', { moves: ['e4'], level: 'elo-1500' })).toMatch(/^elo-1500 plays \S+ \(\w+\)\.$/);
  });

  it('answers questions and saves reviews without clobbering', async () => {
    const res = await fetch(`http://127.0.0.1:${(http.address() as AddressInfo).port}/api/chess/questions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ game: '2026-10-01-ann-vs-ben', ply: 6, fen: 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4', question: 'Why is Nf6 bad?' }),
    });
    const q = (await res.json()) as { id: string };
    expect(await call('list_questions')).toContain('Why is Nf6 bad?');
    expect(await call('answer_question', { id: q.id, answer: 'It allows Qxf7#.' })).toContain('Answered');
    expect(await call('list_questions')).toBe('No questions.');

    expect(await call('save_review', { id: '2026-10-01-ann-vs-ben', markdown: '## Summary\nQuick mate.' })).toContain('Saved');
    await expect(call('save_review', { id: '2026-10-01-ann-vs-ben', markdown: 'again' })).rejects.toThrow(/already has a review/);
    expect(await call('get_review', { id: '2026-10-01-ann-vs-ben' })).toContain('Quick mate.');
  });

  it('reports results by opening', async () => {
    expect(await call('opening_report', { player: 'Ben' })).toContain("King's Pawn Game: 1 game, score 0% — as White +0 =0 -0, as Black +0 =0 -1");
  });

  it('explains when the chess server is down', async () => {
    const [c, s] = InMemoryTransport.createLinkedPair();
    await createServer(createApi('http://127.0.0.1:9')).connect(s);
    const offline = new Client({ name: 'test', version: '1.0.0' });
    await offline.connect(c);
    const result = await offline.callTool({ name: 'list_games', arguments: {} });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0]!.text).toMatch(/not reachable.*Start Chess Lab/);
    await offline.close();
  });
});
