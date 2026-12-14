import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { normalizeConfig } from '../src/config.js';
import { EngineRegistry } from '../src/engine/registry.js';
import { judgeGame, playerRating } from '../src/rating.js';

/**
 * The player's rating: which Play-page games count (finished, against a rated
 * level, with no help at all), and the replay that turns them into a rating.
 */

/** The headers the Play page writes, for a game the player won as White against the 1500 level. */
const played = (over: Record<string, string> = {}): Record<string, string> => ({
  Event: 'Game vs engine',
  Date: '2026.11.14',
  UTCDate: '2026.11.14',
  UTCTime: '20:00:00',
  White: 'Me',
  Black: 'Stockfish 19 (rated ~1500)',
  Result: '1-0',
  BlackElo: '1500',
  PlayerSide: 'white',
  EngineId: 'stockfish',
  EngineLevel: 'elo-1500',
  CoachSetting: 'off',
  Assistance: 'none',
  ...over,
});

describe('which games count', () => {
  it('counts a finished, unassisted game against a rated level, from the player’s side', () => {
    const v = judgeGame('g1', played());
    expect(v && 'rated' in v ? v.rated : null).toMatchObject({ id: 'g1', side: 'white', opponentElo: 1500, score: 1, date: '2026-11-14', time: '20:00:00' });
    const asBlack = judgeGame('g2', played({ White: 'Stockfish', Black: 'Me', PlayerSide: 'black', WhiteElo: '2000', BlackElo: '', Result: '1-0' }));
    expect(asBlack && 'rated' in asBlack ? [asBlack.rated.score, asBlack.rated.opponentElo] : null).toEqual([0, 2000]);
    const draw = judgeGame('g3', played({ Result: '1/2-1/2' }));
    expect(draw && 'rated' in draw ? draw.rated.score : null).toBe(0.5);
  });

  it('leaves out help, untracked games, unrated levels and set-up positions — and says which', () => {
    expect(judgeGame('a', played({ Assistance: 'eval bar' }))).toEqual({ unrated: 'assisted' });
    expect(judgeGame('a', played({ Assistance: 'coach, takeback' }))).toEqual({ unrated: 'assisted' });
    const old = played();
    delete old.Assistance;
    expect(judgeGame('a', old)).toEqual({ unrated: 'untracked' });
    const easy = played({ EngineLevel: 'easy' });
    delete easy.BlackElo;
    expect(judgeGame('a', easy)).toEqual({ unrated: 'unrated-level' });
    expect(judgeGame('a', played({ FEN: '8/8/8/8/8/k7/8/K6Q w - - 0 1', SetUp: '1' }))).toEqual({ unrated: 'set-up-position' });
    // A Chess960 start is a whole game.
    const frc = judgeGame('a', played({ Variant: 'Freestyle', FEN: 'bqnbrkrn/pppppppp/8/8/8/8/PPPPPPPP/BQNBRKRN w KQkq - 0 1', SetUp: '1' }));
    expect(frc && 'rated' in frc).toBe(true);
  });

  it('ignores unfinished games and games not played on the Play page', () => {
    expect(judgeGame('a', played({ Result: '*' }))).toBeNull();
    expect(judgeGame('a', { White: 'Ann', Black: 'Ben', Result: '1-0', WhiteElo: '1500', BlackElo: '1500' })).toBeNull();
  });
});

describe('the rating', () => {
  it('starts at 1500, provisional, and moves with each result in the order played', () => {
    expect(playerRating([])).toMatchObject({ rating: 1500, provisional: true, games: 0, peak: null, history: [] });
    const games = [
      // Listed out of order: the replay sorts by when each game was played.
      { id: 'second', headers: played({ UTCTime: '21:00:00', Result: '0-1' }) },
      { id: 'first', headers: played({ UTCTime: '20:00:00', Result: '1-0' }) },
      { id: 'helped', headers: played({ UTCTime: '22:00:00', Assistance: 'coach' }) },
      { id: 'old', headers: { ...played({ UTCTime: '19:00:00' }), Assistance: '' } },
    ];
    const r = playerRating(games);
    expect(r.history.map((g) => g.id)).toEqual(['second', 'first']);
    const [second, first] = r.history;
    expect(first!.before).toBe(1500);
    expect(first!.change).toBeGreaterThan(0);
    expect(second!.before).toBe(first!.after);
    expect(second!.change).toBeLessThan(0);
    expect(r.rating).toBe(second!.after);
    expect(r).toMatchObject({ games: 2, wins: 1, losses: 1, draws: 0, provisional: true });
    expect(r.unrated).toEqual({ assisted: 1, untracked: 1, 'unrated-level': 0, 'set-up-position': 0 });
  });

  it('settles with mixed results, keeps climbing (but less each time) on a winning streak, barely moves on a draw', () => {
    const at = (i: number) => `20:${String(i).padStart(2, '0')}:00`;
    // Even results against one level: the rating stays near it and stops being provisional.
    const even = playerRating(Array.from({ length: 20 }, (_, i) => ({ id: `e${i}`, headers: played({ UTCTime: at(i), Result: i % 2 ? '0-1' : '1-0' }) })));
    expect(Math.abs(even.rating - 1500)).toBeLessThan(60);
    expect(even.provisional).toBe(false);
    expect(even.peak).not.toBeNull();

    // Beating the same level every time: up and up, each win worth less, and still provisional —
    // winning against a much weaker opponent says little about how strong you are.
    const wins = playerRating(Array.from({ length: 20 }, (_, i) => ({ id: `w${i}`, headers: played({ UTCTime: at(i) }) })));
    expect(wins.rating).toBeGreaterThan(1800);
    const changes = [...wins.history].reverse().map((g) => g.change);
    expect(changes.every((c) => c >= 0)).toBe(true);
    expect(changes.at(-1)!).toBeLessThan(changes[0]!);
    expect(wins.provisional).toBe(true);
    expect(wins.peak).toBeNull();

    const drawn = playerRating([{ id: 'd', headers: played({ Result: '1/2-1/2' }) }]);
    expect(Math.abs(drawn.history[0]!.change)).toBeLessThanOrEqual(1);
  });
});

describe('GET /rating', () => {
  const registries: EngineRegistry[] = [];
  afterAll(async () => {
    await Promise.all(registries.map((r) => r.close()));
  });

  it('replays the folder’s games', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'chess-rating-'));
    const games = join(folder, 'chess', 'games');
    mkdirSync(games, { recursive: true });
    const pgn = (h: Record<string, string>, moves: string) =>
      `${Object.entries(h)
        .map(([k, v]) => `[${k} "${v}"]`)
        .join('\n')}\n\n${moves} ${h.Result}\n`;
    writeFileSync(join(games, 'won.pgn'), pgn(played(), '1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7#'));
    writeFileSync(join(games, 'helped.pgn'), pgn(played({ UTCTime: '21:00:00', Assistance: 'eval bar', Result: '0-1' }), '1. f3 e5 2. g4 Qh4#'));
    writeFileSync(join(games, 'club.pgn'), pgn({ White: 'Ann', Black: 'Ben', Result: '1-0' }, '1. e4 e5'));
    const config = normalizeConfig({ dataDir: join(folder, 'chess') }, folder);
    const registry = new EngineRegistry([], config.analysis);
    registries.push(registry);
    const r = await request(createApp(config, registry)).get('/api/chess/rating');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ games: 1, wins: 1, provisional: true, unrated: { assisted: 1 } });
    expect(r.body.history[0]).toMatchObject({ id: 'won', before: 1500, opponentElo: 1500, result: '1-0' });
    expect(r.body.rating).toBeGreaterThan(1500);
  });
});
