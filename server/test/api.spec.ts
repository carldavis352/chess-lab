import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { locateDataDir, normalizeConfig } from '../src/config.js';
import { EngineRegistry, type EngineDefinition } from '../src/engine/registry.js';
import { clockBudgetMs } from '../src/engine/search.js';

/**
 * The HTTP API against a temp folder and a fake UCI engine (a Node script that
 * speaks the protocol — see fixtures/fake-engine.mjs). No Stockfish needed.
 */

const here = dirname(fileURLToPath(import.meta.url));
const fakeEngine: EngineDefinition = {
  id: 'fake',
  name: 'FakeFish',
  path: process.execPath,
  args: [resolve(here, 'fixtures/fake-engine.mjs')],
  options: {},
  levels: null,
  detected: false,
};

const SCHOLAR = `[Event "Club night"]
[Date "2026.10.01"]
[White "Ann"]
[Black "Ben"]
[Result "1-0"]
[ECO "C20"]
[Opening "King's Pawn Game"]

1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0
`;

const FREESTYLE = `[Event "Freestyle"]
[Date "2026.10.02"]
[White "Ann"]
[Black "Cat"]
[Result "*"]
[Variant "Freestyle"]
[FEN "bqnbrkrn/pppppppp/8/8/8/8/PPPPPPPP/BQNBRKRN w KQkq - 0 1"]
[SetUp "1"]

1. g3 g6 *
`;

let folder: string;
let registry: EngineRegistry;
const registries: EngineRegistry[] = [];

function makeApp() {
  const config = normalizeConfig({ dataDir: join(folder, 'chess'), analysis: { engine: 'fake', depth: 6 } }, folder);
  registry = new EngineRegistry([fakeEngine], config.analysis);
  registries.push(registry);
  return createApp(config, registry);
}

const dataDir = () => join(folder, 'chess');

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'chess-folder-'));
});

afterAll(async () => {
  await Promise.all(registries.map((r) => r.close()));
});

async function waitForAnalysis(app: ReturnType<typeof makeApp>, id: string) {
  for (let i = 0; i < 100; i++) {
    const r = await request(app).get(`/api/chess/games/${encodeURIComponent(id)}/analysis`);
    if (r.body.status !== 'running') return r.body;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error('analysis did not finish');
}

describe('games', () => {
  it('imports, lists, de-duplicates and reads games', async () => {
    const app = makeApp();
    const first = await request(app).post('/api/chess/games').send({ pgn: `${SCHOLAR}\n${FREESTYLE}` });
    expect(first.status).toBe(201);
    expect(first.body.imported.map((g: { id: string }) => g.id)).toEqual(['2026-10-01-ann-vs-ben', '2026-10-02-ann-vs-cat']);

    const again = await request(app).post('/api/chess/games').send({ pgn: SCHOLAR });
    expect(again.status).toBe(200);
    expect(again.body.duplicates).toEqual([{ id: '2026-10-01-ann-vs-ben' }]);

    const list = await request(app).get('/api/chess/games');
    expect(list.body.map((g: { id: string; variant: string }) => [g.id, g.variant])).toEqual([
      ['2026-10-02-ann-vs-cat', 'chess960'],
      ['2026-10-01-ann-vs-ben', 'standard'],
    ]);

    const game = await request(app).get('/api/chess/games/2026-10-01-ann-vs-ben');
    expect(game.body.moves).toHaveLength(7);
    expect(game.body.moves[6]).toMatchObject({ san: 'Qxf7#', color: 'white', moveNumber: 4 });
    expect(game.body.pgn).toContain('1. e4 e5');
  });

  it('rejects games with illegal moves and refuses empty input', async () => {
    const app = makeApp();
    const r = await request(app).post('/api/chess/games').send({ pgn: '[White "x"]\n\n1. e4 e5 2. Ke3 *' });
    expect(r.body.rejected[0].reason).toMatch(/Ke3/);
    expect((await request(app).post('/api/chess/games').send({ pgn: '' })).status).toBe(400);
  });

  it('continues an unfinished game in its own file, and nothing else', async () => {
    const app = makeApp();
    const pgn = (result: string, moves: string, white = 'Me') =>
      `[White "${white}"]\n[Black "Stockfish 19 (Rated ~2000)"]\n[Date "2026.11.08"]\n[Result "${result}"]\n\n${moves} ${result}\n`;
    const id = (await request(app).post('/api/chess/games').send({ pgn: pgn('*', '1. e4 e5') })).body.imported[0].id as string;

    const more = await request(app).put(`/api/chess/games/${id}`).send({ pgn: pgn('*', '1. e4 e5 2. Nf3 Nc6') });
    expect(more.status).toBe(200);
    expect(more.body.moves.map((m: { san: string }) => m.san)).toEqual(['e4', 'e5', 'Nf3', 'Nc6']);
    const done = await request(app).put(`/api/chess/games/${id}`).send({ pgn: pgn('1-0', '1. e4 e5 2. Nf3 Nc6 3. Bb5') });
    expect(done.body.result).toBe('1-0');
    expect((await request(app).get('/api/chess/games')).body).toHaveLength(1); // the same file, not a new game

    // now finished: no more changes
    expect((await request(app).put(`/api/chess/games/${id}`).send({ pgn: pgn('*', '1. e4') })).status).toBe(409);
    const other = (await request(app).post('/api/chess/games').send({ pgn: pgn('*', '1. d4', 'Someone') })).body.imported[0].id as string;
    expect((await request(app).put(`/api/chess/games/${other}`).send({ pgn: pgn('*', '1. d4 d5') })).status).toBe(400); // White differs
    expect((await request(app).put(`/api/chess/games/${other}`).send({ pgn: pgn('*', '1. d4 d5', 'Someone') + pgn('*', '1. e4', 'Someone') })).status).toBe(400);
    expect((await request(app).put(`/api/chess/games/${encodeURIComponent(`${other}@1`)}`).send({ pgn: pgn('*', '1. d4', 'Someone') })).status).toBe(400);
    expect((await request(app).put('/api/chess/games/no-such-game').send({ pgn: pgn('*', '1. e4') })).status).toBe(404);
  });

  it('lists games on the same day by start time, latest first', async () => {
    const app = makeApp();
    const game = (white: string, time: string) => `[White "${white}"]\n[Black "B"]\n[Date "2026.11.08"]\n[UTCTime "${time}"]\n[Result "*"]\n\n1. e4 *\n`;
    await request(app).post('/api/chess/games').send({ pgn: `${game('Zoe', '9:05')}\n${game('Al', '21:30:15')}` });
    const list = (await request(app).get('/api/chess/games')).body as { white: string; time: string | null }[];
    expect(list.map((g) => [g.white, g.time])).toEqual([
      ['Al', '21:30:15'],
      ['Zoe', '09:05:00'],
    ]);
  });

  it('opens each game of a hand-dropped multi-game file', async () => {
    mkdirSync(join(dataDir(), 'games'), { recursive: true });
    writeFileSync(join(dataDir(), 'games', 'lichess export.pgn'), `${SCHOLAR}\n${FREESTYLE}`);
    const app = makeApp();
    const list = await request(app).get('/api/chess/games');
    expect(list.body.map((g: { id: string }) => g.id).sort()).toEqual(['lichess export@1', 'lichess export@2']);
    const game = await request(app).get(`/api/chess/games/${encodeURIComponent('lichess export@2')}`);
    expect(game.body.variant).toBe('chess960');
    expect((await request(app).get(`/api/chess/games/${encodeURIComponent('lichess export')}`)).status).toBe(404);
  });

  it('refuses ids that would escape the folder', async () => {
    const app = makeApp();
    expect((await request(app).get(`/api/chess/games/${encodeURIComponent('../secrets')}`)).status).toBe(400);
  });

  it('describes a position mid-game', async () => {
    const app = makeApp();
    await request(app).post('/api/chess/games').send({ pgn: SCHOLAR });
    const r = await request(app).get('/api/chess/games/2026-10-01-ann-vs-ben/position?ply=6');
    expect(r.body).toMatchObject({ ply: 6, lastMove: '3... Nf6', nextMove: 'Qxf7#', turn: 'white' });
    expect(r.body.legalMoves).toContain('Qxf7#');
    const end = await request(app).get('/api/chess/games/2026-10-01-ann-vs-ben/position');
    expect(end.body.status).toMatch(/checkmate/);
  });
});

describe('engines', () => {
  it('lists engines with a ladder built from their options', async () => {
    const r = await request(makeApp()).get('/api/chess/engines');
    expect(r.body.engines[0]).toMatchObject({ id: 'fake', available: true, version: 'FakeFish 1', chess960: true });
    expect(r.body.engines[0].levels.map((l: { id: string }) => l.id)).toContain('elo-1500');
  });

  it('reports a missing binary instead of failing', async () => {
    const config = normalizeConfig({ dataDir: join(folder, 'chess') }, folder);
    const broken = new EngineRegistry([{ ...fakeEngine, id: 'gone', path: join(folder, 'no-such-engine.exe'), args: [] }], config.analysis);
    registries.push(broken);
    const r = await request(createApp(config, broken)).get('/api/chess/engines');
    expect(r.body.engines[0]).toMatchObject({ id: 'gone', available: false });
  });

  it('plays a move at a level, converting standard castling', async () => {
    const app = makeApp();
    const r = await request(app)
      .post('/api/chess/move')
      .send({ engine: 'fake', level: 'elo-1500', fen: 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1' });
    expect(r.status).toBe(200);
    // The fake prefers castling and answers e1c1 (standard notation).
    expect(r.body).toMatchObject({ san: 'O-O-O', uci: 'e1a1' });
  });

  it('castles in Chess960 notation for a Freestyle game', async () => {
    const app = makeApp();
    const r = await request(app)
      .post('/api/chess/move')
      .send({ engine: 'fake', level: 'max', fen: 'bqnbrkrn/pppppppp/8/8/8/8/PPPPPPPP/BQNBRKRN w KQkq - 0 1', variant: 'chess960' });
    expect(r.body).toMatchObject({ san: 'O-O', uci: 'f1g1' });
  });

  it('analyses a position after a line of SAN moves', async () => {
    const r = await request(makeApp()).post('/api/chess/analyse').send({ moves: ['e4', 'e5'], multipv: 2 });
    expect(r.status).toBe(200);
    expect(r.body.lines).toHaveLength(2);
    expect(r.body.lines[0]).toMatchObject({ rank: 1, evalText: '+0.10' });
    expect(r.body.line).toEqual(['e4', 'e5']);
  });

  it('keeps the engine inside its clock in a timed game', async () => {
    expect(clockBudgetMs({ ms: 180_000, incMs: 2000 })).toBe(7500);
    expect(clockBudgetMs({ ms: 3000, incMs: 0 })).toBe(100);
    expect(clockBudgetMs({ ms: 10, incMs: 0 })).toBe(20);
    const app = makeApp();
    const timed = await request(app).post('/api/chess/move').send({ engine: 'fake', level: 'max', moves: ['e2e4'], clock: { ms: 60_000, incMs: 0 } });
    expect(timed.status).toBe(200);
    expect((await request(app).post('/api/chess/move').send({ engine: 'fake', level: 'max', clock: { ms: -1, incMs: 0 } })).status).toBe(400);
    expect((await request(app).post('/api/chess/move').send({ engine: 'fake', level: 'max', clock: 'fast' })).status).toBe(400);
  });

  it('rejects an unknown level and an illegal line', async () => {
    const app = makeApp();
    expect((await request(app).post('/api/chess/move').send({ engine: 'fake', level: 'nope' })).status).toBe(400);
    expect((await request(app).post('/api/chess/analyse').send({ moves: ['e5'] })).status).toBe(400);
  });

  it('streams live analysis over SSE until the depth cap', async () => {
    const r = await request(makeApp()).get('/api/chess/live?engine=fake&depth=8&multipv=2&moves=e2e4');
    expect(r.headers['content-type']).toMatch(/text\/event-stream/);
    expect(r.text).toContain('event: info');
    const done = /event: done\ndata: (.*)\n/.exec(r.text);
    expect(done).not.toBeNull();
    const payload = JSON.parse(done![1]!);
    expect(payload.depth).toBeGreaterThanOrEqual(8);
    expect(payload.lines).toHaveLength(2);
  });
});

describe('analysis', () => {
  it('analyses a game in the background and stores the result', async () => {
    const app = makeApp();
    await request(app).post('/api/chess/games').send({ pgn: SCHOLAR });
    const start = await request(app).post('/api/chess/games/2026-10-01-ann-vs-ben/analysis').send({ depth: 6 });
    expect(start.status).toBe(202);
    const state = await waitForAnalysis(app, '2026-10-01-ann-vs-ben');
    expect(state.status).toBe('done');
    expect(state.analysis.positions).toHaveLength(8);
    expect(state.analysis.positions[7]).toMatchObject({ terminal: expect.stringMatching(/checkmate/), evalText: '1-0' });
    expect(state.analysis.moves).toHaveLength(7);
    expect(existsSync(join(dataDir(), 'analysis', '2026-10-01-ann-vs-ben.json'))).toBe(true);

    const list = await request(app).get('/api/chess/games');
    expect(list.body[0].analysed).toBe(true);
  });

  it('marks an analysis stale when the game is edited', async () => {
    const app = makeApp();
    await request(app).post('/api/chess/games').send({ pgn: SCHOLAR });
    await request(app).post('/api/chess/games/2026-10-01-ann-vs-ben/analysis').send({});
    await waitForAnalysis(app, '2026-10-01-ann-vs-ben');
    const path = join(dataDir(), 'games', '2026-10-01-ann-vs-ben.pgn');
    writeFileSync(path, readFileSync(path, 'utf-8').replace(' 4. Qxf7# 1-0', ' *').replace('[Result "1-0"]', '[Result "*"]'));
    const r = await request(app).get('/api/chess/games/2026-10-01-ann-vs-ben/analysis');
    expect(r.body.status).toBe('stale');
  });
});

describe('reviews and questions', () => {
  it('saves a review once and only overwrites when asked', async () => {
    const app = makeApp();
    await request(app).post('/api/chess/games').send({ pgn: SCHOLAR });
    const url = '/api/chess/games/2026-10-01-ann-vs-ben/review';
    expect((await request(app).get(url)).status).toBe(404);
    expect((await request(app).put(url).send({ markdown: '## Summary\nWhite mated fast.' })).status).toBe(200);
    expect((await request(app).put(url).send({ markdown: 'again' })).status).toBe(409);
    expect((await request(app).put(url).send({ markdown: 'again', overwrite: true })).status).toBe(200);
    const r = await request(app).get(url);
    expect(r.body).toMatchObject({ coach: 'claude', markdown: 'again' });
    expect(readFileSync(join(dataDir(), 'reviews', '2026-10-01-ann-vs-ben.md'), 'utf-8')).toMatch(/^---\ngame: 2026-10-01-ann-vs-ben\n/);
  });

  it('asks and answers a question about a position', async () => {
    const app = makeApp();
    await request(app).post('/api/chess/games').send({ pgn: SCHOLAR });
    const fen = 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4';
    const asked = await request(app)
      .post('/api/chess/questions')
      .send({ game: '2026-10-01-ann-vs-ben', ply: 6, fen, lastMove: '3... Nf6', question: 'Why does Nf6 lose?' });
    expect(asked.status).toBe(201);
    expect(asked.body).toMatchObject({ status: 'open', ply: 6, question: 'Why does Nf6 lose?' });

    const open = await request(app).get('/api/chess/questions?status=open');
    expect(open.body).toHaveLength(1);
    const id = open.body[0].id;

    const answered = await request(app).post(`/api/chess/questions/${id}/answer`).send({ answer: 'It ignores **Qxf7#**.' });
    expect(answered.body).toMatchObject({ status: 'answered', answer: 'It ignores **Qxf7#**.', coach: 'claude' });
    expect((await request(app).post(`/api/chess/questions/${id}/answer`).send({ answer: 'x' })).status).toBe(409);

    const game = await request(app).get('/api/chess/games');
    expect(game.body[0].questions).toEqual({ open: 0, answered: 1 });
  });

  it('refuses a question with a bad FEN or an unknown game', async () => {
    const app = makeApp();
    expect((await request(app).post('/api/chess/questions').send({ fen: 'nonsense', question: 'q' })).status).toBe(400);
    expect(
      (await request(app).post('/api/chess/questions').send({ game: 'missing', fen: '8/8/8/4k3/8/8/8/4K3 w - - 0 1', question: 'q' })).status,
    ).toBe(404);
  });
});

describe('stats', () => {
  it('tallies results by opening from a player’s side', async () => {
    const app = makeApp();
    await request(app).post('/api/chess/games').send({ pgn: `${SCHOLAR}\n${FREESTYLE}` });
    const r = await request(app).get('/api/chess/stats/openings?player=ben');
    expect(r.body.games).toBe(1);
    expect(r.body.openings[0]).toMatchObject({ opening: "King's Pawn Game", black: { wins: 0, draws: 0, losses: 1 }, score: 0 });
  });
});

afterAll(() => {
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch {
    /* temp dir cleanup is best-effort on Windows */
  }
});

describe('play coach', () => {
  it('judges a move against the engine’s choice', async () => {
    const app = makeApp();
    const r = await request(app).post('/api/chess/coach/move').send({ moves: [], move: 'e4' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ san: 'e4', uci: 'e2e4', color: 'white', moveNumber: 1, judgement: 'good', terminal: null, facts: [] });
    // The fake engine prefers the first legal move in UCI order, and answers the same way.
    expect(r.body.best.san[0]).toBe('a3');
    expect(r.body.reply.san[0]).toBe('a5');
    expect(r.body.engine).toBe('fake');
  });

  it('takes the engine’s own move as best, and keeps its line as the reply', async () => {
    const app = makeApp();
    const r = await request(app).post('/api/chess/coach/move').send({ moves: ['e4', 'e5'], move: 'a2a3' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ san: 'a3', judgement: 'best', best: null, moveNumber: 2 });
    expect(r.body.reply.san[0]).toBe('Bxa3'); // the fake engine grabs captures first
  });

  it('explains a move that ends the game in stalemate', async () => {
    const app = makeApp();
    const r = await request(app).post('/api/chess/coach/move').send({ fen: '7k/8/6Q1/8/8/8/8/K7 w - - 0 1', move: 'Qf7' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ terminal: 'stalemate — draw', reply: null });
    expect(r.body.facts[0].kind).toBe('stalemate');
  });

  it('refuses a missing or illegal move, and a finished game', async () => {
    const app = makeApp();
    expect((await request(app).post('/api/chess/coach/move').send({ moves: [] })).status).toBe(400);
    expect((await request(app).post('/api/chess/coach/move').send({ moves: [], move: 'e5' })).status).toBe(400);
    const mated = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';
    const r = await request(app).post('/api/chess/coach/move').send({ fen: mated, move: 'e3' });
    expect(r.status).toBe(400);
    expect(r.body.error).toContain('already over');
  });
});

describe('finding the folder', () => {
  it('follows a folder to another drive letter, and leaves the rest alone', () => {
    const on = (...paths: string[]) => (p: string) => paths.includes(p);
    // Where config.json says: used as is.
    expect(locateDataDir('G:/Synced/Chess', on('G:/Synced/Chess'))).toBe('G:/Synced/Chess');
    // It came back as H: after a restart.
    expect(locateDataDir('G:/Synced/Chess', on('H:/Synced/Chess'))).toBe('H:/Synced/Chess');
    expect(locateDataDir('G:\\Synced\\Chess', on('E:\\Synced\\Chess'))).toBe('E:\\Synced\\Chess');
    // Nowhere yet (drive not ready): the configured path, so the warning names it.
    expect(locateDataDir('G:/Synced/Chess', on())).toBe('G:/Synced/Chess');
    // Not a drive-letter path: never guessed at.
    expect(locateDataDir('/home/me/folder', on('/home/you/folder'))).toBe('/home/me/folder');
  });
});
