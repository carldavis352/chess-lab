import { describe, expect, it } from 'vitest';
import { arrowFor, destsFor, gameOver, isPromotion, lastMoveKeys, moveFromBoard } from './board';
import { backRank, chess960Fen } from './chess960';
import { formatEval, lineArrowWidths, whiteWinPercent } from './eval';
import { material } from './material';
import { coachComment, coachShapes, shortLine, shouldStop, type CoachVerdict } from './coach';
import {
  clockComment,
  clockOf,
  commentText,
  flagged,
  formatClock,
  moved,
  newClock,
  parseTimeControl,
  remaining,
  run,
  timeControlHeader,
} from './clock';
import { EMPTY_PLACEMENT, START_PLACEMENT, castlingAllowed, setupFen, setupFromFen, setupProblem } from './editor';
import { DEFAULT_SORT, nextSort, readSort, sortGames } from './library';
import type { EngineInfo, GameSummary } from '../models';
import { enginePlayerName, isResumable, resumePlan, timeControlFromHeader } from './resume';
import { answerMeta, coachChange, defaultLabels, effortChoices, parseSseFrame, takeSseFrames, validPick, type AssistantInfo } from './chat';
import { GameTree, positionFromFen, START_FEN } from './tree';
import { checkMove, drillOutcome, evalFor, fenAfter, numberedSans, themeLabel } from './puzzle';
import {
  aidsFromSettings,
  assistanceHeader,
  changeText,
  parseAssistance,
  ratingText,
  unratedReasons,
  utcStamp,
  withAid,
} from './rating';

describe('Chess960 numbering', () => {
  it('maps 518 to the normal start position', () => {
    expect(backRank(518)).toBe('RNBQKBNR');
  });

  it('matches published positions', () => {
    // Lichess / chess960 reference: #0 BBQNNRKR, #959 RKRNNQBB.
    expect(backRank(0)).toBe('BBQNNRKR');
    expect(backRank(959)).toBe('RKRNNQBB');
  });

  it('always puts the king between its rooks and the bishops on opposite colours', () => {
    for (let n = 0; n < 960; n++) {
      const r = backRank(n);
      const rooks = [...r].flatMap((p, i) => (p === 'R' ? [i] : []));
      const bishops = [...r].flatMap((p, i) => (p === 'B' ? [i] : []));
      expect(rooks[0]! < r.indexOf('K') && r.indexOf('K') < rooks[1]!).toBe(true);
      expect((bishops[0]! + bishops[1]!) % 2).toBe(1);
    }
    expect(new Set(Array.from({ length: 960 }, (_, n) => backRank(n))).size).toBe(960);
  });

  it('produces a legal FEN', () => {
    expect(() => positionFromFen(chess960Fen(0))).not.toThrow();
  });
});

describe('game tree', () => {
  const pgn = '[White "A"]\n[Black "B"]\n\n1. e4 e5 (1... c5 2. Nf3) 2. Nf3 {develops} Nc6 *';

  it('keeps the main line and variations from a PGN', () => {
    const tree = GameTree.fromPgn(pgn);
    expect(tree.mainline().map((n) => n.san)).toEqual(['e4', 'e5', 'Nf3', 'Nc6']);
    const e4 = tree.mainline()[0]!;
    expect(e4.children.map((c) => c.san)).toEqual(['e5', 'c5']);
    expect(e4.children[1]!.mainline).toBe(false);
    expect(tree.mainline()[2]!.comments).toEqual(['develops']);
  });

  it('reuses an existing move and branches on a new one', () => {
    const tree = GameTree.fromPgn(pgn);
    const e4 = tree.mainline()[0]!;
    expect(tree.playSan(e4, 'e5')).toBe(e4.children[0]);
    const d5 = tree.playSan(e4, 'd5')!;
    expect(d5.id).toBe('e2e4 d7d5');
    expect(e4.children).toHaveLength(3);
    expect(tree.get('e2e4 d7d5')).toBe(d5);
    expect(tree.deleteLine(d5)).toBe(e4);
    expect(tree.get('e2e4 d7d5')).toBeUndefined();
  });

  it('writes the tree back to PGN', () => {
    const out = GameTree.fromPgn(pgn).toPgn();
    expect(out).toContain('1. e4 e5 ( 1... c5 2. Nf3 ) 2. Nf3 { develops } Nc6 *');
  });

  it('plays and records Chess960 castling', () => {
    const tree = GameTree.fromFen(chess960Fen(backRankIndex('BQNBRKRN')));
    expect(tree.chess960).toBe(true);
    let node = tree.playSan(tree.root, 'g3')!;
    node = tree.playSan(node, 'g6')!;
    node = tree.playSan(node, 'O-O')!;
    expect(node.uci).toBe('f1g1');
    expect(tree.toPgn()).toMatch(/\[Variant "Chess960"\][\s\S]*2\. O-O \*/);
  });
});

describe('board glue', () => {
  it('turns a two-square king drag into castling', () => {
    const pos = positionFromFen('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1');
    expect(destsFor(pos, false).get('e1')).toEqual(expect.arrayContaining(['g1', 'h1']));
    expect(moveFromBoard(pos, 'e1', 'g1')).toEqual({ from: 4, to: 7 });
    expect(lastMoveKeys('e1h1')).toEqual(['e1', 'h1']);
  });

  it('knows when a move needs a promotion piece', () => {
    const pos = positionFromFen('8/4P3/8/8/8/8/k7/4K3 w - - 0 1');
    expect(isPromotion(pos, 'e7', 'e8')).toBe(true);
    expect(moveFromBoard(pos, 'e7', 'e8', 'knight')).toEqual({ from: 52, to: 60, promotion: 'knight' });
  });

  it('draws arrows from SAN or UCI and refuses illegal ones', () => {
    const pos = positionFromFen(START_FEN);
    expect(arrowFor(pos, 'Nf3')).toEqual({ orig: 'g1', dest: 'f3' });
    expect(arrowFor(pos, 'e2e4')).toEqual({ orig: 'e2', dest: 'e4' });
    expect(arrowFor(pos, 'Ke2')).toBeNull();
  });

  it('detects mate, stalemate and threefold repetition', () => {
    expect(gameOver(positionFromFen('7k/6Q1/6K1/8/8/8/8/8 b - - 0 1'))).toEqual({ result: '1-0', reason: 'checkmate' });
    expect(gameOver(positionFromFen('7k/8/6QK/8/8/8/8/8 b - - 0 1'))?.reason).toBe('stalemate');
    const a = 'r3k3/8/8/8/8/8/8/R3K3 w - - 0 1';
    const b = 'r3k3/8/8/8/8/8/8/R2K4 b - - 1 1';
    expect(gameOver(positionFromFen(a), [a, b, a, b, a])?.reason).toBe('threefold repetition');
  });
});

describe('evaluations', () => {
  it('formats and converts evals', () => {
    expect(formatEval({ cp: 34, mate: null })).toBe('+0.3');
    expect(formatEval({ cp: null, mate: -3 })).toBe('#-3');
    expect(whiteWinPercent({ cp: 0, mate: null })).toBe(50);
    expect(whiteWinPercent({ cp: null, mate: 2 })).toBe(100);
  });

  it('draws arrows only for lines short of a ?!', () => {
    const cp = (c: number) => ({ cp: c, mate: null });
    // Black to move after 6.Ng5: Nh6 +0.24, Nd8 +0.27, Nf6 +1.26 (gives up f7: ?!).
    const [best, near, worse] = lineArrowWidths([cp(24), cp(27), cp(126)], 'black');
    expect(best).toBe(10);
    expect(near).toBeGreaterThanOrEqual(9);
    expect(worse).toBeNull();
    // The same gaps from White's side, and a lost mate.
    expect(lineArrowWidths([cp(-24), cp(-126)], 'white')[1]).toBeNull();
    expect(lineArrowWidths([{ cp: null, mate: 3 }, cp(900)], 'white')[1]).toBeGreaterThan(0);
    expect(lineArrowWidths([{ cp: null, mate: 3 }, cp(100)], 'white')[1]).toBeNull();
  });
});

describe('material', () => {
  /** FENs from the start through each SAN move. */
  function line(sans: string[], fen?: string): string[] {
    const tree = GameTree.fromFen(fen);
    let node = tree.root;
    for (const san of sans) node = tree.playSan(node, san)!;
    return tree.path(node).map((n) => n.fen);
  }

  it('lists what each side has taken and who is ahead', () => {
    expect(material(line([]))).toEqual({ taken: { white: [], black: [] }, balance: 0 });
    const m = material(line(['e4', 'd5', 'exd5', 'Nf6', 'Bb5+', 'c6', 'dxc6', 'Qd6', 'cxb7', 'Nbd7', 'bxa8=Q']));
    expect(m.taken.white).toEqual(['pawn', 'pawn', 'pawn', 'rook']);
    expect(m.taken.black).toEqual([]);
    // Up three pawns and a rook, and the promoted pawn is now a queen: 3 + 5 + (9 - 1).
    expect(m.balance).toBe(16);
  });

  it('counts en passant as taking a pawn', () => {
    expect(material(line(['e4', 'a6', 'e5', 'd5', 'exd6'])).taken.white).toEqual(['pawn']);
  });

  it('counts pieces missing from a custom start as already taken', () => {
    const m = material(line(['a8=Q'], '7k/P7/8/8/8/8/8/K7 w - - 0 1'));
    expect(m.taken.white).toEqual([...Array(8).fill('pawn'), 'knight', 'knight', 'bishop', 'bishop', 'rook', 'rook', 'queen']);
    expect(m.taken.black).toHaveLength(14);
    expect(m.balance).toBe(9);
  });
});

function backRankIndex(rank: string): number {
  for (let n = 0; n < 960; n++) if (backRank(n) === rank) return n;
  throw new Error(rank);
}

describe('play coach', () => {
  const verdict = (over: Partial<CoachVerdict> = {}): CoachVerdict => ({
    engine: 'stockfish',
    version: 'Stockfish 18',
    depth: 20,
    fen: '4k3/8/8/2b5/8/8/6N1/4K3 w - - 0 1',
    fenAfter: '4k3/8/8/2b5/8/4N3/8/4K3 b - - 1 1',
    moveNumber: 1,
    color: 'white',
    san: 'Ne3',
    uci: 'g2e3',
    judgement: 'blunder',
    winBefore: 50,
    winAfter: 20,
    lost: 30,
    evalBefore: '0.00',
    evalAfter: '-3.00',
    note: null,
    best: { san: ['Nf4'], uci: ['g2f4'], text: '1. Nf4', eval: { cp: 0, mate: null }, evalText: '0.00' },
    reply: { san: ['Bxe3'], uci: ['c5e3'], text: '1... Bxe3', eval: { cp: -300, mate: null }, evalText: '-3.00' },
    facts: [{ kind: 'unsafe-square', text: 'Ne3 puts your knight on e3, where Bxe3 takes it for free — nothing defends e3.', squares: ['e3', 'c5'] }],
    terminal: null,
    ...over,
  });

  it('stops the game only at the chosen threshold', () => {
    expect(shouldStop(verdict(), 'blunders')).toBe(true);
    expect(shouldStop(verdict({ judgement: 'mistake' }), 'blunders')).toBe(false);
    expect(shouldStop(verdict({ judgement: 'mistake' }), 'mistakes')).toBe(true);
    expect(shouldStop(verdict({ judgement: 'inaccuracy' }), 'mistakes')).toBe(false);
    expect(shouldStop(verdict({ judgement: 'inaccuracy' }), 'inaccuracies')).toBe(true);
    expect(shouldStop(verdict({ judgement: 'good' }), 'inaccuracies')).toBe(false);
    expect(shouldStop(verdict(), 'off')).toBe(false);
  });

  it('writes the verdict as a PGN comment, braces removed', () => {
    expect(coachComment(verdict())).toBe(
      'Coach: Blunder (winning chances 50% → 20%). Ne3 puts your knight on e3, where Bxe3 takes it for free — nothing defends e3. Better: 1. Nf4 (0.00).',
    );
    expect(coachComment(verdict({ judgement: 'good' }))).toBeNull();
    expect(coachComment(verdict({ facts: [{ kind: 'x', text: 'a {b} c', squares: [] }], best: null }))).not.toMatch(/[{}]/);
  });

  it('shortens a numbered line to a few plies', () => {
    const line = '2. Nf3 e6 3. d4 cxd4 4. Nxd4 a6 5. c4 Nf6';
    expect(shortLine(line, 4)).toBe('2. Nf3 e6 3. d4 cxd4 …');
    expect(shortLine(line, 3)).toBe('2. Nf3 e6 3. d4 …');
    expect(shortLine('14... Qd7 15. c4', 6)).toBe('14... Qd7 15. c4');
  });

  it('draws the threat in red on the position after, the better move in green before', () => {
    const v = verdict();
    const before = positionFromFen(v.fen);
    const after = positionFromFen(v.fenAfter);
    expect(coachShapes(v, 'threat', before, after)).toEqual([{ orig: 'c5', dest: 'e3', brush: 'red' }]);
    expect(coachShapes(v, 'better', before, after)).toEqual([{ orig: 'g2', dest: 'f4', brush: 'green' }]);
  });

  it('keeps a taken-back move as a variation beside the retry', () => {
    const tree = GameTree.fromFen();
    const e4 = tree.playSan(tree.root, 'e4')!;
    const e5 = tree.playSan(e4, 'e5')!;
    const bad = tree.playSan(e5, 'Qh5')!;
    bad.nags = [4];
    bad.comments = ['Coach: Blunder.'];
    const retry = tree.playSan(e5, 'Nf3')!;
    expect(retry.mainline).toBe(false);
    tree.promote(retry);
    expect(retry.mainline).toBe(true);
    expect(bad.mainline).toBe(false);
    tree.playSan(retry, 'Nc6');
    expect(tree.mainline().map((n) => n.san)).toEqual(['e4', 'e5', 'Nf3', 'Nc6']);
    expect(tree.toPgn()).toContain('2. Nf3 ( 2. Qh5 $4 { Coach: Blunder. } ) 2... Nc6');
  });
});

describe('coach chat stream', () => {
  it('splits a growing buffer into whole frames', () => {
    const { frames, rest } = takeSseFrames('event: status\ndata: {"text":"a"}\n\nevent: answer\ndata: {"te');
    expect(frames).toEqual(['event: status\ndata: {"text":"a"}']);
    expect(rest).toBe('event: answer\ndata: {"te');
    expect(takeSseFrames('event: x\r\ndata: {}\r\n\r\n').frames).toEqual(['event: x\ndata: {}']);
  });

  it('reads status, answer and error events', () => {
    expect(parseSseFrame('event: status\ndata: {"text":"Checking Nf3 with Stockfish"}')).toEqual({ type: 'status', text: 'Checking Nf3 with Stockfish' });
    expect(parseSseFrame('event: answer\ndata: {"text":"Because","assistant":"claude","ms":8000,"engine":"Stockfish 19","depth":20}')).toEqual({
      type: 'answer',
      text: 'Because',
      assistant: 'claude',
      ms: 8000,
      engine: 'Stockfish 19',
      depth: 20,
    });
    expect(parseSseFrame('event: error\ndata: {"error":"not logged in"}')).toEqual({ type: 'error', error: 'not logged in' });
    expect(parseSseFrame(': keep-alive')).toBeNull();
    expect(parseSseFrame('event: status\ndata: {broken')).toBeNull();
  });
});

describe('coach chat answers', () => {
  it('says who answered, how long it took and how deep the engine looked', () => {
    const base = { assistantName: 'Codex', modelLabel: 'GPT-6.1-Sol', effort: 'medium', ms: 12400, engine: 'Stockfish 19', depth: 20 };
    expect(answerMeta(base)).toBe('Codex · GPT-6.1-Sol · medium effort · 12 s · Stockfish 19 depth 20');
    expect(answerMeta({ ...base, modelLabel: null, effort: null, ms: null, depth: null })).toBe('Codex · Stockfish 19');
    // a saved answer adds when it was asked
    expect(answerMeta({ ...base, asked: '2026-11-08T22:40:00.000Z' })).toMatch(/depth 20 · .*\d/);
    expect(answerMeta({ ...base, asked: 'garbage' })).toBe(answerMeta(base));
  });
});

describe('coach chat model picker', () => {
  const model = (id: string, efforts: string[], extra: object = {}) => ({ id, label: id.toUpperCase(), efforts, defaultEffort: null, note: null, isDefault: false, ...extra });
  const codex: AssistantInfo = {
    id: 'codex',
    name: 'Codex',
    available: true,
    sendsData: true,
    engineTools: true,
    model: null,
    savedModel: null,
    effort: null,
    models: [model('sol', ['low', 'medium', 'ultra'], { defaultEffort: 'low' }), model('luna', ['low', 'medium'])],
    efforts: ['low', 'medium'],
  };

  it('keeps a stored pick only while the assistant still offers it', () => {
    expect(validPick(codex, { model: 'sol', effort: 'ultra' })).toEqual({ model: 'sol', effort: 'ultra' });
    expect(validPick(codex, { model: 'luna', effort: 'ultra' })).toEqual({ model: 'luna', effort: null });
    expect(validPick(codex, { model: 'gone', effort: 'medium' })).toEqual({ model: null, effort: 'medium' });
    expect(validPick(codex, undefined)).toEqual({ model: null, effort: null });
    expect(effortChoices(codex, 'sol')).toEqual(['low', 'medium', 'ultra']);
    expect(effortChoices(codex, null)).toEqual(['low', 'medium']);
  });

  it('saves a model with an effort it takes', () => {
    const saved = { ...codex, savedModel: 'sol', effort: 'ultra' };
    expect(coachChange(codex, { model: 'sol' })).toEqual({ id: 'codex', model: 'sol', effort: null });
    expect(coachChange({ ...saved, efforts: ['low', 'medium', 'ultra'] }, { effort: 'low' })).toEqual({ id: 'codex', model: 'sol', effort: 'low' });
    expect(coachChange(saved, { model: 'luna' })).toEqual({ id: 'codex', model: 'luna', effort: null });
    expect(coachChange(saved, { model: null })).toEqual({ id: 'codex', model: null, effort: null });
  });

  it('says what Default means when it is known', () => {
    expect(defaultLabels(codex, null)).toEqual({ model: 'Default', effort: 'Default' });
    expect(defaultLabels(codex, 'sol')).toEqual({ model: 'Default', effort: 'Default (low)' });
    const grok = { ...codex, models: [model('g-2', ['low'], { isDefault: true })] };
    expect(defaultLabels(grok, null).model).toBe('Default (G-2)');
    const configured = { ...codex, model: 'luna', effort: 'medium' };
    expect(defaultLabels(configured, null)).toEqual({ model: 'Default (LUNA)', effort: 'Default (medium)' });
    expect(defaultLabels({ ...configured, effort: 'ultra' }, 'luna').effort).toBe('Default');
  });
});

describe('chess clocks', () => {
  const blitz = parseTimeControl('3+2')!;

  it('reads time controls, and refuses nonsense', () => {
    expect(blitz).toEqual({ id: '3+2', initialMs: 180_000, incrementMs: 2000 });
    expect(parseTimeControl('0.5+0')).toEqual({ id: '0.5+0', initialMs: 30_000, incrementMs: 0 });
    expect(timeControlHeader(blitz)).toBe('180+2');
    for (const bad of ['unlimited', '', null, '0+0', '3+', '999+0', '3+90', '-1+2']) expect(parseTimeControl(bad)).toBeNull();
  });

  it('runs one side at a time, adds the increment, and flags at zero', () => {
    let c = newClock(blitz, 0);
    expect(remaining(c, 'white', 5000)).toBe(180_000); // nothing runs until told to
    c = run(c, 'white', 1000);
    expect(remaining(c, 'white', 4000)).toBe(177_000);
    expect(remaining(c, 'black', 4000)).toBe(180_000);
    c = moved(c, 'white', blitz.incrementMs, 4000); // 3 s used, 2 s back
    expect(c.running).toBeNull();
    expect(c.white).toBe(179_000);
    c = run(c, 'black', 4500);
    expect(run(c, 'black', 9999)).toBe(c); // already running: untouched
    expect(flagged(c, 4500 + 179_999)).toBeNull();
    expect(flagged(c, 4500 + 180_000)).toBe('black');
    c = run(c, null, 10_500); // paused (the coach is checking)
    expect(remaining(c, 'black', 99_999)).toBe(174_000);
    expect(flagged(c, 99_999_999)).toBeNull();
  });

  it('shows clocks as a clock does, and writes them as PGN does', () => {
    expect(formatClock(180_000)).toBe('3:00');
    expect(formatClock(65_400)).toBe('1:05');
    expect(formatClock(3_725_000)).toBe('1:02:05');
    expect(formatClock(9_460)).toBe('0:09.4');
    expect(formatClock(-50)).toBe('0:00.0');
    expect(clockComment(178_400)).toBe('[%clk 0:02:58.4]');
    expect(clockComment(180_000)).toBe('[%clk 0:03:00]');
    expect(clockOf(['[%clk 0:02:58.4] Coach: Hangs the knight.'])).toBe(178_400);
    expect(clockOf(['{ [%clk 1:00:00] }'])).toBe(3_600_000);
    expect(clockOf(['no clock'])).toBeNull();
    expect(commentText('[%clk 0:02:58.4] Coach: Hangs the knight.')).toBe('Coach: Hangs the knight.');
    expect(commentText('[%eval 0.3] [%clk 0:01:00]')).toBe('');
  });
});

describe('position editor', () => {
  const s = (placement: string, turn: 'white' | 'black' = 'white', castling = 'KQkq') => ({ placement, turn, castling });

  it('makes a FEN with only the castling rights the pieces allow', () => {
    expect(setupFen(s(START_PLACEMENT))).toBe(`${START_PLACEMENT} w KQkq - 0 1`);
    // white's h1 rook gone: no white short castling
    const noRook = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBN1';
    expect(castlingAllowed(noRook)).toBe('Qkq');
    expect(setupFen(s(noRook, 'black'))).toBe(`${noRook} b Qkq - 0 1`);
    expect(setupFen(s(START_PLACEMENT, 'white', ''))).toBe(`${START_PLACEMENT} w - - 0 1`);
  });

  it('reads a FEN or a bare board back in', () => {
    expect(setupFromFen('r3k2r/8/8/8/8/8/8/R3K2R b Kq - 4 20')).toEqual({ placement: 'r3k2r/8/8/8/8/8/8/R3K2R', turn: 'black', castling: 'Kq' });
    expect(setupFromFen('8/8/8/8/8/8/8/8')).toEqual({ placement: EMPTY_PLACEMENT, turn: 'white', castling: '' });
    expect(setupFromFen('not a fen')).toBeNull();
  });

  it('says why a position can’t be used', () => {
    expect(setupProblem(s(START_PLACEMENT))).toBeNull();
    expect(setupProblem(s(EMPTY_PLACEMENT))).toBe('The board is empty.');
    expect(setupProblem(s('4k3/8/8/8/8/8/8/8'))).toBe('Each side needs exactly one king.');
    expect(setupProblem(s('P3k3/8/8/8/8/8/8/4K3'))).toMatch(/Pawns can.t stand/);
    // Black's king attacked by the rook on e1... with white to move: Black is in check on White's turn
    expect(setupProblem(s('4k3/8/8/8/8/8/8/K3R3', 'white', ''))).toMatch(/^Black is in check, but it.s White.s turn/);
    expect(setupProblem(s('4k3/8/8/8/8/8/8/K3R3', 'black', ''))).toBeNull();
  });
});

describe('games list sorting', () => {
  const g = (id: string, over: Partial<GameSummary>): GameSummary => ({
    id, white: null, black: null, whiteElo: null, blackElo: null, result: '*', date: null, time: null, event: null, site: null,
    link: null, eco: null, opening: null, timeControl: null, termination: null, variant: 'standard', plies: 0,
    analysed: false, reviewed: false, questions: { open: 0, answered: 0 }, ...over,
  });
  const games = [
    g('a', { date: '2026-11-08', time: '09:00:00', white: 'zed', black: 'Me', result: '0-1', eco: 'C23', opening: 'Bishops Opening', plies: 40 }),
    g('b', { date: '2026-11-08', time: '21:30:00', white: 'Me', black: 'amy', result: '1-0', eco: 'B02', opening: 'Alekhine', plies: 9 }),
    g('c', { date: '2026-10-01', white: 'Bob', black: 'Me', result: '1/2-1/2', plies: 100 }),
    g('d', { white: 'me', black: 'Cat', result: '*', plies: 0 }),
  ];
  const ids = (key: Parameters<typeof nextSort>[1], dir: 'asc' | 'desc') => sortGames(games, { key, dir }).map((x) => x.id);

  it('sorts by date and time, undated games last either way', () => {
    expect(ids('date', 'desc')).toEqual(['b', 'a', 'c', 'd']);
    expect(ids('date', 'asc')).toEqual(['c', 'a', 'b', 'd']);
  });

  it('sorts names without caring about case, and results by outcome', () => {
    expect(ids('white', 'asc')).toEqual(['c', 'b', 'd', 'a']); // Bob, Me / me (newest first on a tie), zed
    expect(ids('black', 'desc')).toEqual(['a', 'c', 'd', 'b']); // Me, Me, Cat, amy
    expect(ids('result', 'asc')).toEqual(['b', 'c', 'a', 'd']); // 1-0, ½-½, 0-1, *
  });

  it('sorts openings by ECO, missing ones last, and moves by length', () => {
    expect(ids('opening', 'asc')).toEqual(['b', 'a', 'c', 'd']);
    expect(ids('opening', 'desc')).toEqual(['a', 'b', 'c', 'd']);
    expect(ids('moves', 'desc')).toEqual(['c', 'a', 'b', 'd']);
  });

  it('flips on a second click, starts each column its own way, and ignores a bad stored sort', () => {
    expect(nextSort(DEFAULT_SORT, 'date')).toEqual({ key: 'date', dir: 'asc' });
    expect(nextSort(DEFAULT_SORT, 'white')).toEqual({ key: 'white', dir: 'asc' });
    expect(nextSort({ key: 'white', dir: 'asc' }, 'moves')).toEqual({ key: 'moves', dir: 'desc' });
    expect(readSort({ key: 'black', dir: 'desc' })).toEqual({ key: 'black', dir: 'desc' });
    expect(readSort({ key: 'elo', dir: 'up' })).toEqual(DEFAULT_SORT);
    expect(readSort(null)).toEqual(DEFAULT_SORT);
  });
});

describe('resuming a paused game', () => {
  const level = (id: string, label: string) => ({ id, label, elo: null, blurb: '', options: {}, moveTimeMs: null, depth: null, nodes: null });
  const stockfish = {
    id: 'stockfish', name: 'Stockfish', version: 'Stockfish 19', path: '', detected: true, available: true, error: null,
    chess960: true, multiPv: true, levels: [level('easy', 'Easy'), level('rated-2000', 'Rated ~2000')],
  } as unknown as EngineInfo;
  const pgn = (headers: string, moves: string) => `${headers}\n\n${moves} *\n`;

  it('reads the side, engine, level, coach and clocks a saved game records', () => {
    const tree = GameTree.fromPgn(
      pgn(
        '[White "Me"]\n[Black "Anything"]\n[Result "*"]\n[PlayerSide "white"]\n[EngineId "stockfish"]\n[EngineLevel "easy"]\n[CoachSetting "blunders"]\n[TimeControl "180+2"]',
        '1. e4 { [%clk 0:02:58.4] } e5 { [%clk 0:03:01] } 2. Nf3 { [%clk 0:02:40] Coach: fine. }',
      ),
    );
    const plan = resumePlan(tree.headers, tree.mainline(), [stockfish]);
    expect(plan.side).toBe('white');
    expect(plan.engine?.id).toBe('stockfish');
    expect(plan.level?.id).toBe('easy');
    expect(plan.coach).toBe('blunders');
    expect(plan.timeControl).toMatchObject({ id: '3+2', initialMs: 180_000, incrementMs: 2000 });
    expect(plan.clocks).toEqual({ white: 160_000, black: 181_000 });
  });

  it('works out an older game from the engine player’s name', () => {
    const tree = GameTree.fromPgn(pgn('[White "Stockfish 19 (Rated ~2000)"]\n[Black "Me"]\n[Result "*"]', '1. d4'));
    const plan = resumePlan(tree.headers, tree.mainline(), [stockfish]);
    expect(plan).toMatchObject({ side: 'black', coach: null, timeControl: null, clocks: null });
    expect(plan.level?.id).toBe('rated-2000');
    // an engine no longer installed still gives away the side; the level is left to the user
    const gone = resumePlan(GameTree.fromPgn(pgn('[White "Me"]\n[Black "Komodo 3 (Hard)"]\n[Result "*"]', '1. e4')).headers, [], [stockfish]);
    expect(gone).toMatchObject({ side: 'white', engine: null, level: null });
    const unavailable = resumePlan(tree.headers, tree.mainline(), [{ ...stockfish, available: false }]);
    expect(unavailable).toMatchObject({ side: 'black', engine: null, level: null });
  });

  it('starts a clock with no [%clk] yet at its full time, and knows which games can resume', () => {
    const tree = GameTree.fromPgn(pgn('[White "Me"]\n[Black "Stockfish 19 (Easy)"]\n[TimeControl "60+0"]\n[Result "*"]', '1. e4 { [%clk 0:00:55] }'));
    expect(resumePlan(tree.headers, tree.mainline(), [stockfish]).clocks).toEqual({ white: 55_000, black: 60_000 });
    expect(timeControlFromHeader('600')).toBeNull();
    expect(enginePlayerName(stockfish, stockfish.levels[1]!)).toBe('Stockfish 19 (Rated ~2000)');
    expect(isResumable({ result: '*', site: 'chess app' })).toBe(true);
    expect(isResumable({ result: '1-0', site: 'chess app' })).toBe(false);
    expect(isResumable({ result: '*', site: 'Chess.com' })).toBe(false);
  });
});

describe('puzzles', () => {
  // Lichess 0000D: White plays Qd6, Black (the solver) answers Rd8, Qxd8+ Bxd8.
  const fen = '5rk1/1p3ppp/pq3b2/8/8/1P1Q1N2/P4PPP/3R2K1 w - - 2 27';
  const moves = ['d3d6', 'f8d8', 'd6d8', 'f6d8'];

  it('checks a move against the line', () => {
    expect(checkMove(fen, moves, 1, 'f8d8')).toBe('correct');
    expect(checkMove(fen, moves, 1, 'f8e8')).toBe('wrong');
    expect(checkMove(fen, moves, 1, 'a1a2')).toBe('wrong');
    expect(checkMove(fen, moves, 3, 'f6d8')).toBe('solved');
  });

  it('accepts a different checkmate', () => {
    // Back-rank mate: Ra8# is the line, Rb8# mates too.
    const mate = '6k1/5ppp/8/8/8/8/8/RR4K1 b - - 0 1';
    expect(checkMove(mate, ['g8h8', 'a1a8'], 1, 'b1b8')).toBe('solved');
    expect(checkMove(mate, ['g8h8', 'a1a8'], 1, 'a1a2')).toBe('wrong');
  });

  it('numbers the line and names themes', () => {
    expect(numberedSans(fen, moves)).toEqual(['27. Qd6', 'Rd8', '28. Qxd8+', 'Bxd8']);
    // The solution as shown: Black's first move keeps its number.
    expect(numberedSans(fen, moves, 1).slice(1)).toEqual(['27... Rd8', '28. Qxd8+', 'Bxd8']);
    expect(fenAfter(fen, moves, 1).split(' ')[1]).toBe('b');
    expect(themeLabel('mateIn2')).toBe('Mate in 2');
    expect(themeLabel('hangingPiece')).toBe('Hanging piece');
    expect(themeLabel('pillsburysMate')).toBe("Pillsbury's mate");
    expect(themeLabel('rookEndgame')).toBe('Rook endgame');
  });
});

describe('endgame drills', () => {
  const base = { side: 'white' as const, youMoved: true, promoted: false, evalForYou: null, yourMoves: 3, holdMoves: 0 };

  it('reads an eval from either side', () => {
    expect(evalFor({ cp: 150, mate: null }, 'black')).toBe(-150);
    expect(evalFor({ cp: null, mate: 3 }, 'white')).toBeGreaterThan(9000);
    expect(evalFor({ cp: null, mate: 3 }, 'black')).toBeLessThan(-9000);
  });

  it('wins a mate drill by mating, and loses it to a draw', () => {
    expect(drillOutcome('mate', { ...base, over: { result: '1-0', reason: 'checkmate' } })?.result).toBe('success');
    expect(drillOutcome('mate', { ...base, over: { result: '1/2-1/2', reason: 'stalemate' } })).toEqual({
      result: 'fail',
      reason: 'Drawn by stalemate — the win got away.',
    });
    expect(drillOutcome('mate', base)).toBeNull();
  });

  it('wins a promotion drill on promoting with a won position', () => {
    expect(drillOutcome('promote', { ...base, promoted: true, evalForYou: 900 })?.result).toBe('success');
    expect(drillOutcome('promote', { ...base, promoted: true, evalForYou: 0 })).toBeNull();
  });

  it('holds a draw drill for its moves, and fails when the engine is winning', () => {
    const draw = { ...base, side: 'black' as const, holdMoves: 25 };
    expect(drillOutcome('draw', { ...draw, over: { result: '1/2-1/2', reason: 'threefold repetition' } })?.result).toBe('success');
    expect(drillOutcome('draw', { ...draw, youMoved: false, evalForYou: -650 })?.result).toBe('fail');
    expect(drillOutcome('draw', { ...draw, yourMoves: 25, evalForYou: -40 })?.result).toBe('success');
    expect(drillOutcome('draw', { ...draw, yourMoves: 12, evalForYou: -40 })).toBeNull();
  });
});

describe('your rating: help in a game', () => {
  it('writes and reads back the Assistance header', () => {
    expect(assistanceHeader([])).toBe('none');
    // Always in the same order, whatever order the help came in.
    expect(assistanceHeader(['takeback', 'eval bar'])).toBe('eval bar, takeback');
    expect(parseAssistance('none')).toEqual([]);
    expect(parseAssistance('eval bar, takeback')).toEqual(['eval bar', 'takeback']);
    // A game saved before help was tracked, or with something unrecognised, counts as helped.
    expect(parseAssistance(undefined)).toEqual(['not tracked']);
    expect(parseAssistance('')).toEqual(['not tracked']);
    expect(parseAssistance('hints')).toEqual(['not tracked']);
  });

  it('starts a game with the help its settings give, and adds help once', () => {
    expect(aidsFromSettings({ coach: 'off', evalBar: false })).toEqual([]);
    expect(aidsFromSettings({ coach: 'blunders', evalBar: true })).toEqual(['coach', 'eval bar']);
    expect(withAid(['coach'], 'coach')).toEqual(['coach']);
    expect(withAid(['coach'], 'takeback')).toEqual(['coach', 'takeback']);
  });

  it('says why a game will not count', () => {
    const clean = { aids: [] as never[], levelElo: 1500, setUpPosition: false };
    expect(unratedReasons(clean)).toEqual([]);
    expect(unratedReasons({ ...clean, levelElo: null })).toEqual(['this level has no rating (pick a "Rated ~" level)']);
    expect(unratedReasons({ ...clean, setUpPosition: true })).toEqual(['it starts from a set-up position']);
    expect(unratedReasons({ ...clean, aids: ['eval bar', 'coach chat'] })).toEqual(['the eval bar was on', 'you asked the coach chat']);
    // Before the game: in the present tense.
    expect(unratedReasons({ ...clean, aids: ['coach'] }, true)).toEqual(['the coach is on']);
  });

  it('formats the rating, its change and the UTC stamp', () => {
    expect(ratingText({ rating: 1523, provisional: true })).toBe('1523?');
    expect(ratingText({ rating: 1523, provisional: false })).toBe('1523');
    expect([changeText(12), changeText(-8), changeText(0)]).toEqual(['+12', '−8', '±0']);
    expect(utcStamp(new Date(Date.UTC(2026, 10, 14, 3, 4, 5)))).toEqual({ date: '2026.11.14', time: '03:04:05' });
  });
});
