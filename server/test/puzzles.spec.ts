import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { normalizeConfig } from '../src/config.js';
import { replay, parseGames } from '../src/chess/pgn.js';
import { fenOf } from '../src/chess/position.js';
import { EngineRegistry, type EngineDefinition } from '../src/engine/registry.js';
import { candidatePlies, CLUB_RULES, findPuzzles, isOnlyMove, LICHESS_RULES, themesFor, type EngineChoice, type EvalPoint, type PuzzleSearch } from '../src/puzzles/find.js';
import { formatLichessCsv, matches, parseFilter, parseLichessCsv, streamLichess } from '../src/puzzles/lichess.js';
import { INITIAL_RATING, rate } from '../src/puzzles/rating.js';
import { pickNext, replayRating, reviewState, type PuzzleRef } from '../src/puzzles/train.js';
import { yourNames, type Attempt } from '../src/puzzles/files.js';

/**
 * Puzzles: the finder's rules (with a scripted engine, so each rule is pinned
 * down exactly), the Lichess database reader, the rating and review
 * schedule, and the HTTP API against a temp folder and the fake UCI engine.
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

1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0
`;

/** Five rows of the real database (CC0), in its current column order. */
const LICHESS_ROWS = `PuzzleId,FEN,Moves,Rating,RatingDeviation,Popularity,NbPlays,Themes,GameUrl,OpeningTags,DailyDate
00008,r6k/pp2r2p/4Rp1Q/3p4/8/1N1P2R1/PqP2bPP/7K b - - 0 24,f2g3 e6e7 b2b1 b3c1 b1c1 h6c1,1819,77,95,10446,crushing hangingPiece long middlegame,https://lichess.org/game/787zsVup/black#48,,
0000D,5rk1/1p3ppp/pq3b2/8/8/1P1Q1N2/P4PPP/3R2K1 w - - 2 27,d3d6 f8d8 d6d8 f6d8,1433,75,96,37700,advantage endgame short,https://lichess.org/game/F8M8OS71#53,,
0000H,r4rk1/pp3ppp/8/2bqp2b/3N4/P2Bn2P/1PPN1P2/R1BQ1RK1 w - - 1 15,d1h5 d5g2,1032,78,100,92,mate mateIn1 middlegame oneMove,https://lichess.org/game/EwHRkfas#29,French_Defense French_Defense_Tarrasch_Variation,
0008Q,8/4R3/1p2P3/p4r2/P6p/1P3Pk1/4K3/8 w - - 1 64,e7f7 f5e5 e2f1 e5e6,1392,80,92,775,advantage endgame rookEndgame short,https://lichess.org/game/MQSyb3KW#127,,
0009B,r2qr1k1/b1p2ppp/pp4n1/P1P1p3/4P1n1/B2P2Pb/3NBP1P/RN1QR1K1 b - - 1 16,b6c5 e2g4 h3g4 d1g4,1061,75,88,617,advantage middlegame short,https://lichess.org/game/4MWQCxQ6/black#32,Kings_Pawn_Game Kings_Pawn_Game_Leonardis_Variation,
`;

function scholar() {
  return replay(parseGames(SCHOLAR)[0]!);
}

/** White-view evals for each position of the Scholar's mate game (7 plies + start). */
function scholarEvals(): EvalPoint[] {
  const turns = ['white', 'black', 'white', 'black', 'white', 'black', 'white', 'black'] as const;
  const cp = [20, 30, 20, 40, 30, 50, null, null];
  return turns.map((turn, ply) => ({
    turn,
    // After 3... Nf6?? white mates in one; after 4. Qxf7# black is mated.
    eval: ply === 6 ? { cp: null, mate: 1 } : ply === 7 ? { cp: null, mate: 0 } : { cp: cp[ply]!, mate: null },
  }));
}

/** A scripted engine: answers by position, else "the first legal move, level". */
function scripted(answers: Record<string, EngineChoice[]>): PuzzleSearch & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async top(line, n) {
      const fen = fenOf(line.pos);
      calls.push(fen);
      const key = Object.keys(answers).find((k) => fen.startsWith(k));
      if (key) return answers[key]!.slice(0, n);
      const [from, dests] = [...line.pos.allDests()].find(([, d]) => d.nonEmpty()) ?? [];
      if (from === undefined || !dests) return [];
      const files = 'abcdefgh';
      const sq = (s: number) => `${files[s % 8]}${Math.floor(s / 8) + 1}`;
      return [{ uci: `${sq(from)}${sq(dests.first()!)}`, score: { cp: 0, mate: null } }];
    },
  };
}

describe('finding puzzles in a game', () => {
  it('turns a blunder into a mate-in-one puzzle, and knows the player found it', async () => {
    const game = scholar();
    const afterNf6 = game.moves[5]!.fenAfter.split(' ')[0]!;
    const search = scripted({ [afterNf6]: [
      { uci: 'h5f7', score: { cp: null, mate: 1 } },
      { uci: 'c4f7', score: { cp: 120, mate: null } },
    ] });
    const found = await findPuzzles(game, scholarEvals(), search);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      ply: 6,
      fen: game.moves[5]!.fenBefore,
      moves: ['g8f6', 'h5f7'],
      solver: 'white',
      kind: 'mate',
      setup: '3... Nf6',
      played: 'Qxf7#',
      found: true,
    });
    expect(found[0]!.themes).toEqual(expect.arrayContaining(['mate', 'mateIn1', 'oneMove', 'opening']));
  });

  it('drops a candidate whose best move is not the only good one', async () => {
    const game = scholar();
    const afterNf6 = game.moves[5]!.fenAfter.split(' ')[0]!;
    // Two mates in one: nothing to find.
    const search = scripted({ [afterNf6]: [
      { uci: 'h5f7', score: { cp: null, mate: 1 } },
      { uci: 'c4f7', score: { cp: null, mate: 1 } },
    ] });
    expect(await findPuzzles(game, scholarEvals(), search)).toEqual([]);
  });

  it('only looks where the last move handed over a chance', () => {
    const game = scholar();
    expect(candidatePlies(game.startFen, 'standard', game.moves, scholarEvals())).toEqual([{ ply: 6, kind: 'mate' }]);
    // Already winning before the move: no candidate.
    const winning = scholarEvals().map((e, i) => (i === 5 ? { ...e, eval: { cp: 900, mate: null } } : e));
    const evals = winning.map((e, i) => (i === 6 ? { ...e, eval: { cp: 950, mate: null } } : e));
    expect(candidatePlies(game.startFen, 'standard', game.moves, evals)).toEqual([]);
  });

  it("keeps a hanging knight that Lichess's stricter thresholds pass over", async () => {
    // Black drops a knight to a pawn: about +3, short of Lichess's +3.8 swing.
    const game = replay(parseGames('[FEN "6k1/5ppp/5n2/8/8/3P4/5PPP/6K1 b - - 0 1"]\n[SetUp "1"]\n\n1... Ne4 2. dxe4 Kf8 *')[0]!);
    const evals: EvalPoint[] = [
      { turn: 'black', eval: { cp: -20, mate: null } },
      { turn: 'white', eval: { cp: 280, mate: null } },
      { turn: 'black', eval: { cp: 280, mate: null } },
      { turn: 'white', eval: { cp: 280, mate: null } },
    ];
    const afterNe4 = game.moves[0]!.fenAfter.split(' ')[0]!;
    const afterDxe4 = game.moves[1]!.fenAfter.split(' ')[0]!;
    const answers = {
      [afterNe4]: [
        { uci: 'd3e4', score: { cp: 280, mate: null } },
        { uci: 'g2g3', score: { cp: -20, mate: null } },
      ],
      [afterDxe4]: [
        { uci: 'g8f8', score: { cp: -280, mate: null } },
        { uci: 'h7h6', score: { cp: -290, mate: null } },
      ],
    };
    // Afterwards nothing stands out: two equal moves end the line.
    const level = (search: ReturnType<typeof scripted>): PuzzleSearch => ({
      async top(line, n) {
        const fen = fenOf(line.pos).split(' ')[0]!;
        if (fen === afterNe4 || fen === afterDxe4) return search.top(line, n);
        return [
          { uci: 'g1f1', score: { cp: 280, mate: null } },
          { uci: 'g1h1', score: { cp: 280, mate: null } },
        ];
      },
    });
    const club = await findPuzzles(game, evals, level(scripted(answers)), CLUB_RULES);
    expect(club).toHaveLength(1);
    expect(club[0]).toMatchObject({ ply: 1, moves: ['f6e4', 'd3e4'], solver: 'white', kind: 'advantage', found: true });
    expect(club[0]!.themes).toEqual(expect.arrayContaining(['advantage', 'oneMove', 'hangingPiece']));
    expect(await findPuzzles(game, evals, level(scripted(answers)), LICHESS_RULES)).toEqual([]);
  });

  it('judges an only move the way Lichess does', () => {
    const m = (cp: number | null, mate: number | null = null): EngineChoice => ({ uci: 'a1a2', score: { cp, mate } });
    expect(isOnlyMove([m(500)])).toBe(true);
    expect(isOnlyMove([m(600), m(0)])).toBe(true);
    expect(isOnlyMove([m(300), m(150)])).toBe(false);
    expect(isOnlyMove([m(null, 1), m(null, 2)])).toBe(true);
    expect(isOnlyMove([m(null, 3), m(null, 4)])).toBe(false);
  });

  it('tags a knight fork', () => {
    // Black wastes a move; Nc7+ forks the king and the rook, and takes it.
    const fen = 'r3k3/7p/8/3N4/8/8/8/4K3 b - - 0 1';
    const themes = themesFor(fen, 'standard', ['h7h6', 'd5c7', 'e8d7', 'c7a8'], 'advantage', { cp: 700, mate: null });
    expect(themes).toEqual(expect.arrayContaining(['fork', 'short', 'endgame', 'crushing']));
  });
});

describe('the Lichess database', () => {
  it('reads rows by column name and writes them back in its format', () => {
    const rows = parseLichessCsv(LICHESS_ROWS);
    expect(rows).toHaveLength(5);
    expect(rows[2]).toMatchObject({ id: '0000H', rating: 1032, themes: ['mate', 'mateIn1', 'middlegame', 'oneMove'], plays: 92 });
    expect(parseLichessCsv(formatLichessCsv(rows))).toEqual(rows);
  });

  it('filters by rating, theme and popularity', () => {
    const rows = parseLichessCsv(LICHESS_ROWS);
    const f = parseFilter({ count: 10, minRating: 1000, maxRating: 1500, themes: ['short'], minPlays: 0 });
    expect(rows.filter((r) => matches(r, f)).map((r) => r.id)).toEqual(['0000D', '0008Q', '0009B']);
    expect(() => parseFilter({ minRating: 2000, maxRating: 1000 })).toThrow(/above/);
  });

  it('streams a .zst file and stops as soon as it has enough', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lichess-'));
    const path = join(dir, 'puzzles.csv.zst');
    writeFileSync(path, zstdCompressSync(Buffer.from(LICHESS_ROWS)));
    const seen: string[] = [];
    const progress = await streamLichess(path, (row) => {
      seen.push(row.id);
      return seen.length < 2;
    });
    expect(seen).toEqual(['00008', '0000D']);
    expect(progress.rows).toBe(2);
  });
});

describe('rating and review', () => {
  it('moves the rating up for a solve and down for a miss, and grows surer', () => {
    const up = rate(INITIAL_RATING, 1500, 80, 1);
    const down = rate(INITIAL_RATING, 1500, 80, 0);
    expect(up.rating).toBeGreaterThan(1500);
    expect(down.rating).toBeLessThan(1500);
    expect(up.rd).toBeLessThan(INITIAL_RATING.rd);
    // A solve of a hard puzzle is worth more than a solve of an easy one.
    expect(rate(INITIAL_RATING, 2000, 80, 1).rating).toBeGreaterThan(rate(INITIAL_RATING, 1000, 80, 1).rating);
  });

  const attempt = (puzzle: string, at: string, solved: boolean, rated = false): Attempt => ({
    puzzle,
    at,
    solved,
    hints: 0,
    shown: false,
    ms: 1000,
    rated,
    puzzleRating: rated ? 1500 : null,
    puzzleRd: rated ? 80 : null,
  });

  it('brings a missed puzzle back at growing gaps until it is solved four times running', () => {
    expect(reviewState([attempt('p', '2026-11-01T10:00:00Z', true)])).toBeNull();
    const missed = [attempt('p', '2026-11-01T10:00:00Z', false)];
    expect(reviewState(missed)).toEqual({ box: 0, due: new Date('2026-11-01T10:05:00Z') });
    const once = [...missed, attempt('p', '2026-11-01T10:10:00Z', true)];
    expect(reviewState(once)!.due).toEqual(new Date('2026-11-02T10:10:00Z'));
    const retired = [...once, ...['2026-11-03', '2026-11-08', '2026-11-20'].map((d) => attempt('p', `${d}T10:00:00Z`, true))];
    expect(reviewState(retired)).toEqual({ box: 4, due: null });
  });

  it('picks reviews that are due, and new puzzles near your rating', () => {
    const refs: PuzzleRef[] = [
      { id: 'lichess:easy', source: 'lichess', rating: 900, themes: ['fork'], you: null, missed: false },
      { id: 'lichess:near', source: 'lichess', rating: 1520, themes: ['pin'], you: null, missed: false },
      { id: 'game:g:12', source: 'game', rating: null, themes: ['mate'], you: 'solver', missed: true },
    ];
    const attempts = [attempt('game:g:12', '2026-11-01T10:00:00Z', false)];
    const now = new Date('2026-11-01T12:00:00Z');
    const opts = { source: 'all', side: 'any', theme: null, mode: 'review', exclude: null } as const;
    expect(pickNext(refs, attempts, 1500, opts, now)).toMatchObject({ id: 'game:g:12', reason: 'review', due: 1, unseen: 2 });
    const fresh = pickNext(refs, attempts, 1500, { ...opts, mode: 'new', source: 'lichess' }, now, () => 0);
    expect(fresh.id).toBe('lichess:near');
    expect(pickNext(refs, attempts, 1500, { ...opts, mode: 'new', theme: 'fork' }, now).id).toBe('lichess:easy');
    expect(pickNext(refs, attempts, 1500, { ...opts, mode: 'new', source: 'games', side: 'missed' }, now).id).toBeNull();
  });

  it('rates only first attempts at Lichess puzzles', () => {
    const r = replayRating([attempt('a', '2026-11-01T10:00:00Z', true, true), attempt('a', '2026-11-01T10:01:00Z', false)]);
    expect(r.games).toBe(1);
    expect(r.rating).toBeGreaterThan(1500);
    expect(r.provisional).toBe(true);
  });

  it('works out which player is you', () => {
    const files = [
      ...Array.from({ length: 6 }, (_, i) => ({ white: 'chaoticmbcr', black: `opp${i}`, playerSide: null })),
      { white: 'Me', black: 'Stockfish 19', playerSide: 'white' as const },
    ];
    expect([...yourNames(files)].sort()).toEqual(['chaoticmbcr', 'me']);
  });
});

// ---------------------------------------------------------------------------
// the API

let folder: string;
const registries: EngineRegistry[] = [];

function makeApp(puzzles: Record<string, unknown> = {}) {
  const config = normalizeConfig(
    { dataDir: join(folder, 'chess'), analysis: { engine: 'fake', depth: 6 }, puzzles: { workers: 2, threads: 1, hashMb: 16, ...puzzles } },
    folder,
  );
  const registry = new EngineRegistry([fakeEngine], config.analysis);
  registries.push(registry);
  return createApp(config, registry);
}

const dataDir = () => join(folder, 'chess');

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'chess-puzzles-'));
});

afterAll(async () => {
  await Promise.all(registries.map((r) => r.close()));
});

async function until<T>(get: () => Promise<T>, done: (v: T) => boolean): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const v = await get();
    if (done(v)) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out');
}

function writeGamePuzzleFile() {
  const game = scholar();
  mkdirSync(join(dataDir(), 'puzzles', 'games'), { recursive: true });
  writeFileSync(
    join(dataDir(), 'puzzles', 'games', '2026-10-01-ann-vs-ben.json'),
    JSON.stringify({
      version: 1,
      game: '2026-10-01-ann-vs-ben',
      movesKey: 'x',
      scannedAt: '2026-11-01T00:00:00.000Z',
      engine: 'fake',
      engineVersion: null,
      basis: 'screen',
      depth: 12,
      verifyDepth: 18,
      white: 'Ann',
      black: 'Ben',
      date: '2026-10-01',
      variant: 'standard',
      playerSide: 'black',
      puzzles: [
        {
          ply: 6,
          fen: game.moves[5]!.fenBefore,
          moves: ['g8f6', 'h5f7'],
          solver: 'white',
          kind: 'mate',
          themes: ['mate', 'mateIn1', 'oneMove', 'opening'],
          setup: '3... Nf6',
          played: 'Qxf7#',
          found: true,
          finalScore: { cp: null, mate: 1 },
        },
      ],
    }),
  );
}

describe('puzzles API', () => {
  it('serves puzzles from both sources, records attempts and rates the first Lichess try', async () => {
    const app = makeApp();
    writeGamePuzzleFile();
    writeFileSync(join(dataDir(), 'puzzles', 'lichess.csv'), formatLichessCsv(parseLichessCsv(LICHESS_ROWS)));

    const stats = await request(app).get('/api/chess/puzzles/stats');
    expect(stats.status).toBe(200);
    expect(stats.body.pools).toEqual({
      games: { total: 1, unseen: 1, yours: 0, theirs: 1, missed: 0 },
      lichess: { total: 5, unseen: 5 },
    });
    expect(stats.body.you).toEqual(['ben']);

    const game = await request(app).get(`/api/chess/puzzles/${encodeURIComponent('game:2026-10-01-ann-vs-ben:6')}`);
    expect(game.body.puzzle).toMatchObject({ source: 'game', solver: 'white', game: { you: 'opponent', setup: '3... Nf6' } });

    // Lichess castling (e1g1) comes back in chessops form; the solver is the side not to move.
    const lichess = await request(app).get('/api/chess/puzzles/lichess:0000D');
    expect(lichess.body.puzzle).toMatchObject({ solver: 'black', moves: ['d3d6', 'f8d8', 'd6d8', 'f6d8'], rating: 1433 });

    const next = await request(app).get('/api/chess/puzzles/next?source=lichess&theme=mateIn1');
    expect(next.body).toMatchObject({ id: 'lichess:0000H', reason: 'new', puzzle: { solver: 'black' } });

    const first = await request(app).post('/api/chess/puzzles/attempts').send({ puzzle: 'lichess:0000H', solved: true, ms: 4200 });
    expect(first.status).toBe(201);
    expect(first.body.attempt.rated).toBe(true);
    expect(first.body.rating.change).toBeGreaterThan(0);
    const again = await request(app).post('/api/chess/puzzles/attempts').send({ puzzle: 'lichess:0000H', solved: false, ms: 900 });
    expect(again.body.attempt.rated).toBe(false);
    expect(again.body.rating.change).toBe(0);

    const month = new Date().toISOString().slice(0, 7);
    const log = readFileSync(join(dataDir(), 'puzzles', 'attempts', `${month}.jsonl`), 'utf-8').trim().split('\n');
    expect(log.map((l) => JSON.parse(l).puzzle)).toEqual(['lichess:0000H', 'lichess:0000H']);

    const after = await request(app).get('/api/chess/puzzles/stats');
    expect(after.body.attempts).toMatchObject({ total: 2, solved: 1, streak: 0 });
    expect(after.body.rating.games).toBe(1);
    expect(after.body.themes.find((t: { theme: string }) => t.theme === 'mateIn1')).toMatchObject({ puzzles: 2, attempts: 2, solved: 1 });

    expect((await request(app).post('/api/chess/puzzles/attempts').send({ puzzle: 'lichess:nope', solved: true })).status).toBe(404);
    expect((await request(app).post('/api/chess/puzzles/attempts').send({ puzzle: 'lichess:0000H' })).status).toBe(400);
  });

  it('scans games for puzzles in the background, once each', async () => {
    const app = makeApp();
    await request(app).post('/api/chess/games').send({ pgn: SCHOLAR });
    const before = await request(app).get('/api/chess/puzzles/scan');
    expect(before.body.games).toEqual({ eligible: 1, scanned: 0, due: 1 });

    expect((await request(app).post('/api/chess/puzzles/scan')).status).toBe(202);
    const done = await until(
      async () => (await request(app).get('/api/chess/puzzles/scan')).body,
      (b) => b.job.status === 'done',
    );
    expect(done.job).toMatchObject({ total: 1, done: 1, failed: 0 });
    expect(done.games).toEqual({ eligible: 1, scanned: 1, due: 0 });
    const file = JSON.parse(readFileSync(join(dataDir(), 'puzzles', 'games', '2026-10-01-ann-vs-ben.json'), 'utf-8'));
    expect(file).toMatchObject({ game: '2026-10-01-ann-vs-ben', basis: 'screen', white: 'Ann', black: 'Ben', puzzles: [] });

    const one = await request(app).get('/api/chess/puzzles/game/2026-10-01-ann-vs-ben');
    expect(one.body).toMatchObject({ scanned: true, puzzles: [] });
  });

  it('imports Lichess puzzles from the database, skipping ones already there', async () => {
    const db = join(folder, 'lichess_db_puzzle.csv.zst');
    writeFileSync(db, zstdCompressSync(Buffer.from(LICHESS_ROWS)));
    const app = makeApp({ lichessDatabase: db });
    const run = async (body: Record<string, unknown>) => {
      expect((await request(app).post('/api/chess/puzzles/lichess').send(body)).status).toBe(202);
      return until(
        async () => (await request(app).get('/api/chess/puzzles/lichess')).body,
        (b) => b.job.status !== 'running',
      );
    };
    const first = await run({ count: 2, minRating: 1000, maxRating: 2000, minPlays: 0 });
    expect(first).toMatchObject({ job: { status: 'done', added: 2 }, puzzles: 2 });
    const second = await run({ count: 2, minRating: 1000, maxRating: 2000, minPlays: 0 });
    expect(second).toMatchObject({ job: { status: 'done', added: 2 }, puzzles: 4 });
    const ids = parseLichessCsv(readFileSync(join(dataDir(), 'puzzles', 'lichess.csv'), 'utf-8')).map((r) => r.id);
    expect(ids).toEqual(['00008', '0000D', '0000H', '0008Q']);
    expect((await request(app).post('/api/chess/puzzles/lichess').send({ count: 0 })).status).toBe(400);
  });

  it('lists endgames from the folder and records practice', async () => {
    const app = makeApp();
    mkdirSync(join(dataDir(), 'endgames'), { recursive: true });
    writeFileSync(
      join(dataDir(), 'endgames', 'queen-mate.md'),
      '---\nname: Queen mate\ngroup: Basic mates\norder: 1\nfen: 8/8/8/4k3/8/8/8/4K2Q w - - 0 1\ngoal: mate\nsummary: Mate with king and queen.\n---\n\nDrive the king to the edge.\n',
    );
    writeFileSync(join(dataDir(), 'endgames', 'broken.md'), '---\nname: Broken\nfen: not a fen\n---\n');
    const list = await request(app).get('/api/chess/endgames');
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ id: 'queen-mate', side: 'white', goal: 'mate', hint: 'Drive the king to the edge.', attempts: 0 });
    const rec = await request(app).post('/api/chess/puzzles/attempts').send({ puzzle: 'endgame:queen-mate', solved: true, ms: 60000 });
    expect(rec.body.attempt).toMatchObject({ rated: false });
    expect((await request(app).get('/api/chess/endgames')).body[0]).toMatchObject({ attempts: 1, solved: 1 });
    expect((await request(app).post('/api/chess/puzzles/attempts').send({ puzzle: 'endgame:nope', solved: true })).status).toBe(404);
    expect(existsSync(join(dataDir(), 'puzzles', 'lichess.csv'))).toBe(false);
  });
});
