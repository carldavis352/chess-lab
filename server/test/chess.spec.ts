import { describe, expect, it } from 'vitest';
import { gameAccuracy, moveAccuracy, winPercent, winningChances } from '../src/engine/analyse.js';
import { parseInfo, parseOption, goCommand } from '../src/engine/uci.js';
import { levelsFor } from '../src/engine/levels.js';
import { gameKey, openingName, parseGames, replay, variantOf } from '../src/chess/pgn.js';
import {
  formatEval,
  fromEngineUci,
  looksLike960,
  numberedLine,
  positionFromFen,
  textBoard,
  toEngineUci,
  variantFromHeader,
} from '../src/chess/position.js';
import { prepareLine } from '../src/engine/search.js';

const CASTLE_FEN = 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1';
const FRC_FEN = 'bqnbrkrn/pppppppp/8/8/8/8/PPPPPPPP/BQNBRKRN w KQkq - 0 1';

describe('castling notation at the engine boundary', () => {
  it('sends a standard engine the two-square king move', () => {
    const pos = positionFromFen(CASTLE_FEN);
    const kingside = fromEngineUci(pos, 'e1g1')!;
    expect(kingside).toEqual({ from: 4, to: 7 }); // chessops: king takes rook
    expect(toEngineUci(pos, kingside, false)).toBe('e1g1');
    expect(toEngineUci(pos, fromEngineUci(pos, 'e1c1')!, false)).toBe('e1c1');
  });

  it('sends a Chess960 engine king-takes-rook', () => {
    const pos = positionFromFen(FRC_FEN);
    const castle = fromEngineUci(pos, 'f1g1')!;
    expect(toEngineUci(pos, castle, true)).toBe('f1g1');
  });

  it('accepts either form back from an engine', () => {
    const pos = positionFromFen(CASTLE_FEN);
    expect(fromEngineUci(pos, 'e1h1')).toEqual(fromEngineUci(pos, 'e1g1'));
    expect(fromEngineUci(pos, 'e1e3')).toBeUndefined();
  });
});

describe('variants', () => {
  it('reads Freestyle and Fischer Random headers as Chess960', () => {
    for (const v of ['Chess960', 'Freestyle', 'Fischer Random', 'fischerandom']) expect(variantFromHeader(v)).toBe('chess960');
    expect(variantFromHeader(undefined)).toBe('standard');
    expect(variantFromHeader('From Position')).toBe('standard');
    expect(variantFromHeader('Crazyhouse')).toBeNull();
  });

  it('spots a 960 start from the FEN alone', () => {
    expect(looksLike960(FRC_FEN)).toBe(true);
    expect(looksLike960(CASTLE_FEN)).toBe(false);
    expect(looksLike960('8/8/8/4k3/8/8/8/4K3 w - - 0 1')).toBe(false);
  });

  it('replays a Chess960 game with castling', () => {
    const [game] = parseGames(`[Variant "Freestyle"]\n[FEN "${FRC_FEN}"]\n[SetUp "1"]\n\n1. g3 g6 2. O-O O-O *`);
    expect(variantOf(game!)).toBe('chess960');
    const r = replay(game!);
    expect(r.error).toBeNull();
    expect(r.moves.map((m) => m.uci)).toEqual(['g2g3', 'g7g6', 'f1g1', 'f8g8']);
  });
});

describe('PGN', () => {
  const two = `[Event "A"]\n[White "Ann"]\n[Black "Ben"]\n[Result "1-0"]\n\n1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0\n\n[Event "B"]\n[White "Ben"]\n[Black "Ann"]\n\n1. d4 {a comment} d5 (1... Nf6 2. c4) 2. c4 *\n`;

  it('splits a multi-game file and keeps comments and variations', () => {
    const games = parseGames(two);
    expect(games).toHaveLength(2);
    const r = replay(games[1]!);
    expect(r.moves[0]!.comments).toEqual(['a comment']);
    expect(games[1]!.moves.children[0]!.children).toHaveLength(2);
  });

  it('stops at the first illegal move and says where', () => {
    const r = replay(parseGames('1. e4 e5 2. Ke3 *')[0]!);
    expect(r.moves).toHaveLength(2);
    expect(r.error).toMatch(/Ke3.*2\./);
  });

  it('identifies the same game regardless of formatting', () => {
    const a = parseGames('[White "x"]\n[Black "y"]\n\n1. e4 e5 *')[0]!;
    const b = parseGames('[White "x"]\n[Black "y"]\n\n1.e4   e5\n*')[0]!;
    expect(gameKey(a)).toBe(gameKey(b));
  });

  it("names chess.com openings from the ECOUrl", () => {
    expect(openingName({ ECOUrl: 'https://www.chess.com/openings/Sicilian-Defense-Old-Sicilian-Variation-3.d4' })).toBe(
      'Sicilian Defense Old Sicilian Variation',
    );
    expect(openingName({ Opening: 'Italian Game' })).toBe('Italian Game');
  });
});

describe('positions', () => {
  it('draws a board a model can read', () => {
    const board = textBoard(positionFromFen('4k3/8/8/8/8/8/8/4K2R w K - 0 1'));
    expect(board).toContain('1 | . . . . K . . R |');
    expect(board).toContain('White to move.');
  });

  it('numbers lines from black to move', () => {
    const line = prepareLine('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', ['e5', 'Nf3']);
    expect(numberedLine(positionFromFen(line.uci.fen), line.sans)).toBe('1... e5 2. Nf3');
  });

  it('refuses an illegal line with a useful message', () => {
    expect(() => prepareLine('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', ['e4', 'e4'])).toThrow(/Illegal move "e4" after e4/);
  });

  it('formats evaluations from white', () => {
    expect(formatEval({ cp: 35, mate: null })).toBe('+0.35');
    expect(formatEval({ cp: -120, mate: null })).toBe('-1.20');
    expect(formatEval({ cp: null, mate: -2 })).toBe('#-2');
  });
});

describe('UCI parsing', () => {
  it('reads a multipv info line', () => {
    const info = parseInfo('info depth 20 seldepth 28 multipv 2 score cp -15 nodes 123 nps 456 time 7 pv e7e5 g1f3');
    expect(info).toMatchObject({ multipv: 2, depth: 20, score: { cp: -15, mate: null }, pv: ['e7e5', 'g1f3'], nodes: 123 });
  });

  it('skips bounds and info strings', () => {
    expect(parseInfo('info depth 9 score cp 30 upperbound pv e2e4')).toBeNull();
    expect(parseInfo('info string score cp 10 pv e2e4')).toBeNull();
  });

  it('reads option declarations with spaces in names', () => {
    expect(parseOption('option name Skill Level type spin default 20 min 0 max 20')).toEqual([
      'Skill Level',
      { type: 'spin', default: '20', min: 0, max: 20 },
    ]);
  });

  it('never sends a bare go', () => {
    expect(goCommand({})).toBe('go movetime 1000');
    expect(goCommand({ depth: 12 })).toBe('go depth 12');
  });
});

describe('levels', () => {
  const spec = (min: number | null, max: number | null) => ({ type: 'spin', default: null, min, max });

  it('builds the Stockfish ladder from declared options', () => {
    const declared = new Map([
      ['Skill Level', spec(0, 20)],
      ['UCI_LimitStrength', { type: 'check', default: 'false', min: null, max: null }],
      ['UCI_Elo', spec(1320, 3190)],
    ]);
    const ids = levelsFor(declared, null).map((l) => l.id);
    expect(ids.slice(0, 4)).toEqual(['gentle', 'easy', 'steady', 'elo-1320']);
    expect(ids).toContain('elo-3000');
    expect(ids.at(-1)).toBe('max');
  });

  it('falls back to depth caps for an engine with no strength options', () => {
    const ids = levelsFor(new Map(), null).map((l) => l.id);
    expect(ids).toEqual(['depth-1', 'depth-2', 'depth-4', 'depth-6', 'depth-9', 'depth-12', 'max']);
  });

  it('uses configured levels verbatim', () => {
    const level = { id: 'maia-1500', label: 'Maia 1500', elo: 1500, blurb: '', options: { WeightsFile: 'x' }, moveTimeMs: null, depth: null, nodes: 1 };
    expect(levelsFor(new Map(), [level])).toEqual([level]);
  });
});

describe("Lichess's numbers", () => {
  it('maps centipawns to win %', () => {
    expect(winPercent(0)).toBe(50);
    expect(winningChances(1000)).toBeCloseTo(winningChances(5000));
    expect(winPercent(100)).toBeCloseTo(59.1, 1);
  });

  it('gives a perfect move 100 and a disaster about 0', () => {
    expect(moveAccuracy(60, 60)).toBe(100);
    expect(moveAccuracy(60, 65)).toBe(100);
    expect(moveAccuracy(90, 10)).toBeLessThan(5);
  });

  it('scores a clean game higher than a blundered one', () => {
    const calm = [50, 50, 50, 50, 50];
    const moves = [
      { color: 'white' as const, accuracy: 100 },
      { color: 'black' as const, accuracy: 100 },
      { color: 'white' as const, accuracy: 100 },
      { color: 'black' as const, accuracy: 20 },
    ];
    const acc = gameAccuracy(calm, moves);
    expect(acc.white).toBe(100);
    expect(acc.black).toBeLessThan(acc.white);
  });
});
