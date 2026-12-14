// A tiny UCI engine for tests: legal moves via chessops, deterministic choice.
// It prefers castling (to exercise notation conversion), then captures, then
// the first legal move in sorted UCI order, and always scores +0.10 for the
// side to move. `go infinite` streams deepening lines until `stop`.
import { createInterface } from 'node:readline';
import { Chess, castlingSide, normalizeMove } from 'chessops/chess';
import { parseFen } from 'chessops/fen';
import { makeUci, parseUci, makeSquare, squareFromCoords, squareRank } from 'chessops/util';

const options = { MultiPV: 1, UCI_Chess960: false };
let pos = Chess.default();
let infinite = null;

const send = (line) => process.stdout.write(`${line}\n`);

function engineUci(p, move) {
  if (options.UCI_Chess960) return makeUci(move);
  const side = castlingSide(p, move);
  if (!side) return makeUci(move);
  const to = squareFromCoords(side === 'h' ? 6 : 2, squareRank(move.from));
  return makeSquare(move.from) + makeSquare(to);
}

function ranked(p) {
  const moves = [];
  for (const [from, dests] of p.allDests()) for (const to of dests) moves.push({ from, to });
  const score = (m) => (castlingSide(p, m) ? 0 : p.board.get(m.to) ? 1 : 2);
  return moves.sort((a, b) => score(a) - score(b) || makeUci(a).localeCompare(makeUci(b)));
}

function lines(depth) {
  const moves = ranked(pos);
  if (moves.length === 0) {
    send(`info depth 0 score ${pos.isCheck() ? 'mate 0' : 'cp 0'}`);
    return null;
  }
  const n = Math.min(Number(options.MultiPV) || 1, moves.length);
  for (let i = 0; i < n; i++) {
    const p = pos.clone();
    const first = moves[i];
    const pv = [engineUci(p, first)];
    p.play(first);
    const reply = ranked(p)[0];
    if (reply) pv.push(engineUci(p, reply));
    send(`info depth ${depth} seldepth ${depth} multipv ${i + 1} score cp ${10 - i * 5} nodes ${depth * 1000} nps 100000 time ${depth} pv ${pv.join(' ')}`);
  }
  return engineUci(pos, moves[0]);
}

createInterface({ input: process.stdin }).on('line', (raw) => {
  const line = raw.trim();
  if (line === 'uci') {
    send('id name FakeFish 1');
    send('option name Threads type spin default 1 min 1 max 512');
    send('option name Hash type spin default 16 min 1 max 1024');
    send('option name MultiPV type spin default 1 min 1 max 256');
    send('option name Skill Level type spin default 20 min 0 max 20');
    send('option name UCI_LimitStrength type check default false');
    send('option name UCI_Elo type spin default 1320 min 1320 max 3190');
    send('option name UCI_Chess960 type check default false');
    send('uciok');
  } else if (line === 'isready') send('readyok');
  else if (line.startsWith('setoption name ')) {
    const m = /^setoption name (.+?) value (.*)$/.exec(line);
    if (m) options[m[1]] = m[2] === 'true' ? true : m[2] === 'false' ? false : m[2];
  } else if (line.startsWith('position fen ')) {
    const [fenPart, movesPart] = line.slice('position fen '.length).split(' moves ');
    pos = Chess.fromSetup(parseFen(fenPart.trim()).unwrap()).unwrap();
    for (const u of (movesPart ?? '').split(' ').filter(Boolean)) pos.play(normalizeMove(pos, parseUci(u)));
  } else if (line === 'go infinite') {
    let depth = 0;
    infinite = setInterval(() => lines(++depth), 20);
  } else if (line.startsWith('go')) {
    const best = lines(12);
    send(`bestmove ${best ?? '(none)'}`);
  } else if (line === 'stop') {
    if (infinite) clearInterval(infinite);
    infinite = null;
    const best = ranked(pos)[0];
    send(`bestmove ${best ? engineUci(pos, best) : '(none)'}`);
  } else if (line === 'quit') process.exit(0);
});
