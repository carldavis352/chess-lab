import { describe, expect, it } from 'vitest';
import { judgeMove } from '../src/engine/analyse.js';
import { coachLine, explainMove, type CoachFact } from '../src/engine/coach.js';
import { parseMove, positionFromFen, type Evaluation } from '../src/chess/position.js';

/**
 * The coach's "why", from hand-built positions and engine lines — the facts
 * must follow from the board and the line alone, so no engine is needed.
 */

const cp = (n: number): Evaluation => ({ cp: n, mate: null });
const mate = (n: number): Evaluation => ({ cp: null, mate: n });

function explain(fen: string, played: string, opts: { best?: [string[], Evaluation]; reply?: [string[], Evaluation]; lost?: number }): CoachFact[] {
  const before = positionFromFen(fen);
  const move = parseMove(before, played);
  if (!move) throw new Error(`illegal test move ${played}`);
  const after = before.clone();
  after.play(move);
  const best = opts.best ? coachLine(before, opts.best[0], opts.best[1]) : null;
  const reply = opts.reply ? coachLine(after, opts.reply[0], opts.reply[1]) : null;
  if (best && best.san.length !== opts.best![0].length) throw new Error('illegal best line');
  if (reply && reply.san.length !== opts.reply![0].length) throw new Error('illegal reply line');
  return explainMove({ before, move, best, reply, lost: opts.lost ?? 30 });
}

const kinds = (facts: CoachFact[]) => facts.map((f) => f.kind);

describe('play coach: why a move was a mistake', () => {
  it('says nothing about a move that cost little', () => {
    const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    expect(explain(start, 'e4', { best: [['d4'], cp(30)], reply: [['e5'], cp(25)], lost: 2 })).toEqual([]);
  });

  it('catches a piece moved to a square where it is taken for free', () => {
    const facts = explain('4k3/8/8/2b5/8/8/6N1/4K3 w - - 0 1', 'Ne3', { reply: [['Bxe3'], cp(-300)] });
    expect(kinds(facts)).toEqual(['unsafe-square']);
    expect(facts[0]!.text).toBe('Ne3 puts your knight on e3, where Bxe3 takes it for free — nothing can take back on e3.');
    expect(facts[0]!.squares).toEqual(['e3', 'c5']);
  });

  it('explains why a defended piece is still lost to a cheaper one', () => {
    const facts = explain('4k3/8/4p3/8/4P3/2N5/8/4K3 w - - 0 1', 'Nd5', { reply: [['exd5', 'exd5'], cp(-200)] });
    expect(kinds(facts)).toEqual(['unsafe-square', 'line-material']);
    expect(facts[0]!.text).toContain('you can take back, but their pawn is worth less than your knight');
    expect(facts[1]!.text).toBe("In the engine's line (1... exd5 2. exd5) you lose a knight and win a pawn.");
  });

  it('notices a piece that was already attacked and left there', () => {
    const facts = explain('4k3/8/8/8/8/1b6/7P/3R2K1 w - - 0 1', 'h3', { reply: [['Bxd1'], cp(-500)] });
    expect(kinds(facts)).toEqual(['ignored-attack']);
    expect(facts[0]!.text).toBe(
      'Your rook on d1 was already under attack, and this move does not save it: Bxd1 takes it for free — nothing can take back on d1.',
    );
  });

  it('names the defender that walked away', () => {
    const facts = explain('4k3/8/1b6/8/3N4/4P3/8/4K3 w - - 0 1', 'e4', { reply: [['Bxd4'], cp(-300)] });
    expect(kinds(facts)).toEqual(['removed-defender']);
    expect(facts[0]!.text).toBe(
      'Your pawn on e3 was defending the knight on d4; once it moved, Bxd4 takes it for free — nothing can take back on d4.',
    );
  });

  it('spots a line the move opened, and what the trade nets', () => {
    const facts = explain('3rk3/8/8/3N4/8/8/8/3QK3 w - - 0 1', 'Nf4', { reply: [['Rxd1+', 'Kxd1'], cp(-500)] });
    expect(kinds(facts)).toEqual(['opened-line', 'line-material']);
    expect(facts[0]!.text).toBe(
      'Moving your knight off d5 opened the line: Rxd1+ takes your queen on d1 — you can take back, but their rook is worth less than your queen.',
    );
    expect(facts[1]!.text).toBe("In the engine's line (1... Rxd1+ 2. Kxd1) you lose a queen and win a rook.");
  });

  it('sees a fork', () => {
    const facts = explain('4k3/8/8/8/1n6/8/7P/R3K3 w - - 0 1', 'h3', {
      best: [['Rb1'], cp(0)],
      reply: [['Nc2+', 'Kd2', 'Nxa1', 'h4'], cp(-500)],
    });
    expect(kinds(facts)).toEqual(['fork', 'line-material']);
    expect(facts[0]!.text).toBe('Nc2+ gives check and attacks your rook on a1 at the same time.');
    expect(facts[1]!.text).toBe("In the engine's line (1... Nc2+ 2. Kd2 Nxa1 3. h4) you lose a rook.");
  });

  it('does not count a capture whose recapture lies past the end of the line', () => {
    const facts = explain('4k3/8/8/8/1n6/8/7P/R3K3 w - - 0 1', 'h3', { reply: [['Nc2+', 'Kd2', 'Nxa1'], cp(-500)] });
    expect(kinds(facts)).toEqual(['fork']);
  });

  it('sees a skewer, and the guard the move took away', () => {
    // 31... Rxh5?? from one of the user's games: the rook stops covering g8.
    const facts = explain('r3k2r/p1p5/1p2p3/7P/4P3/2N1K3/PP4R1/8 b - - 0 31', 'Rxh5', {
      best: [['Kf7', 'Rf2+'], cp(-459)],
      reply: [['Rg8+', 'Ke7', 'Rxa8', 'a5'], cp(490)],
    });
    expect(kinds(facts)).toEqual(['skewer', 'removed-guard', 'line-material']);
    expect(facts[0]!.text).toBe('Rg8+ is a skewer: it checks your king, and your rook on a8 stands behind it on the same line.');
    expect(facts[1]!.text).toBe('Your rook on h8 was guarding g8; once it moved, Rg8+ lands there.');
  });

  it('does not blame a move for a loss the better move suffers too', () => {
    // 14. Kxd1 instead of 14. Rxd1: bxc6 comes either way.
    const facts = explain('r1b1kbnr/pp2p3/2P2p2/nB4p1/7p/2N2NB1/PPP2PPP/R2qK2R w KQkq - 0 14', 'Kxd1', {
      best: [['Rxd1', 'bxc6', 'Bd3'], cp(-94)],
      reply: [['bxc6', 'Bc7'], cp(-413)],
      lost: 23,
    });
    expect(kinds(facts)).toEqual(['positional']);
  });

  it('calls a recapture of what the move took a trade, not a loss', () => {
    const traded = explain('4k3/3q4/8/3n4/8/2N5/8/4K3 w - - 0 1', 'Nxd5', { best: [['Ke2'], cp(0)], reply: [['Qxd5', 'Ke2'], cp(-60)], lost: 8 });
    expect(kinds(traded)).toEqual(['positional']);
    const ruyExchange = 'r1bqkbnr/1ppp1ppp/p1n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 0 4';
    expect(kinds(explain(ruyExchange, 'Bxc6', { best: [['Ba4', 'Nf6', 'O-O'], cp(40)], reply: [['dxc6', 'O-O', 'f6'], cp(-10)], lost: 6 }))).toEqual([
      'positional',
    ]);
    // Taking a pawn with a knight that is then lost is still a loss.
    const greedy = explain('4k3/8/3p4/4p3/8/5N2/8/4K3 w - - 0 1', 'Nxe5', { reply: [['dxe5'], cp(-250)] });
    expect(greedy[0]!.text).toBe('Nxe5 takes a pawn, but dxe5 takes your knight back for free — nothing can take back on e5.');
  });

  it('counts recaptures where the taker lands, behind the taker included', () => {
    // En passant: the pawn lands on e3, where f2 takes back.
    expect(kinds(explain('4k3/8/8/8/3p4/8/4PP2/4K3 w - - 0 1', 'e4', { best: [['Kd2'], cp(0)], reply: [['dxe3', 'fxe3'], cp(-100)], lost: 8 }))).toEqual([
      'positional',
    ]);
    // The queen on a1 recaptures on c3 once the bishop has left b2.
    const xray = explain('4k3/8/8/8/8/2N5/1b6/Q3K3 w - - 0 1', 'Ke2', { best: [['Qxb2'], cp(600)], reply: [['Bxc3', 'Qxc3'], cp(0)] });
    expect(kinds(xray)).toEqual(['missed-capture']);
  });

  it('sees the promoted piece, and no king fork of defended pieces', () => {
    expect(kinds(explain('7k/4P3/8/8/8/8/K7/5r2 w - - 0 1', 'e8=Q+', { reply: [['Rf8'], cp(0)] }))).toEqual(['positional']);
    expect(kinds(explain('r2R4/4P1k1/8/8/8/8/8/4K3 w - - 0 1', 'e8=Q', { reply: [['Rxd8'], cp(0)] }))).toEqual(['positional']);
    expect(kinds(explain('8/8/2R1N3/1P3P2/4k3/8/8/4K3 w - - 0 1', 'Ke2', { reply: [['Kd5'], cp(-50)], lost: 8 }))).toEqual(['positional']);
  });

  it('puts mate first: allowed, or missed', () => {
    const allowed = explain('r5k1/8/8/8/7N/8/5PPP/6K1 w - - 0 1', 'Nf5', { best: [['h3'], cp(0)], reply: [['Ra1#'], mate(-1)] });
    expect(allowed).toEqual([{ kind: 'allows-mate', text: 'This allows checkmate in one: Ra1#.', squares: ['g1'] }]);
    const missed = explain('6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1', 'h3', { best: [['Ra8#'], mate(1)], reply: [['h6'], cp(500)], lost: 1 });
    expect(missed).toEqual([{ kind: 'missed-mate', text: 'You had checkmate in one: Ra8#.', squares: [] }]);
  });

  it('points out a free piece left on the board', () => {
    const facts = explain('4k3/8/8/3q4/8/8/8/3RK3 w - - 0 1', 'Ke2', { best: [['Rxd5'], cp(900)], reply: [['Qe5+'], cp(0)] });
    expect(kinds(facts)).toEqual(['missed-capture']);
    expect(facts[0]!.text).toBe('You could have taken the queen on d5 with Rxd5 — nothing defended it.');
  });

  it('warns about stalemate', () => {
    const facts = explain('7k/8/6Q1/8/8/8/8/K7 w - - 0 1', 'Qf7', { best: [['Kb2'], mate(5)] });
    expect(kinds(facts)).toEqual(['stalemate', 'missed-mate']);
    expect(facts[0]!.text).toContain('black has no legal move and is not in check');
    expect(facts[1]!.text).toBe('You had a forced checkmate in 5, starting with Kb2.');
  });

  it('falls back to "positional" when nothing is lost by force', () => {
    const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const facts = explain(start, 'a4', { best: [['e4'], cp(30)], reply: [['e5'], cp(-20)], lost: 6 });
    expect(kinds(facts)).toEqual(['positional']);
    expect(facts[0]!.text).toContain("don't show you losing more material than after e4");
  });
});

describe('play coach: the judgement', () => {
  it('uses the same rules as full-game analysis', () => {
    const j = judgeMove({ eval: cp(100), turn: 'white' }, { eval: cp(-200), turn: 'black' }, 'white', false);
    expect(j.judgement).toBe('blunder');
    expect(j.lost).toBeGreaterThan(15);
    const best = judgeMove({ eval: cp(40), turn: 'white' }, { eval: cp(40), turn: 'black' }, 'white', true);
    expect(best.judgement).toBe('best');
    const slower = judgeMove({ eval: mate(3), turn: 'white' }, { eval: cp(1500), turn: 'black' }, 'white', false);
    expect(slower).toMatchObject({ judgement: 'inaccuracy', note: 'Lost forced checkmate sequence' });
  });
});
