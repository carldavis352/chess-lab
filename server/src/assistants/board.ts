import { attacks } from 'chessops/attacks';
import type { Position } from 'chessops/chess';
import type { Color, Role, SquareName } from 'chessops/types';
import { makeSquare, parseSquare } from 'chessops/util';

/** What stands where and what attacks what: plain facts for a prompt, and the truth to check an answer against. */

export const VALUE: Record<Role, number> = { pawn: 1, knight: 3, bishop: 3, rook: 5, queen: 9, king: 100 };
const NAME: Record<Color, string> = { white: 'White', black: 'Black' };
const other = (c: Color): Color => (c === 'white' ? 'black' : 'white');

export interface Placed {
  role: Role;
  color: Color;
  square: number;
}

export function pieces(pos: Position): Placed[] {
  return [...pos.board].map(([square, piece]) => ({ role: piece.role, color: piece.color, square }));
}

/** Whether a piece on `from` bears on `to`: an attack on an enemy piece, a defence of its own. */
export function bearsOn(pos: Position, from: Placed, to: number): boolean {
  return from.square !== to && attacks({ role: from.role, color: from.color }, from.square, pos.board.occupied).has(to);
}

const called = (p: Placed) => `${NAME[p.color]}'s ${p.role} on ${makeSquare(p.square)}`;
const list = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

/** "White: king c1, queen d3, …" for each side. */
export function pieceList(pos: Position): string[] {
  const all = pieces(pos).sort((a, b) => VALUE[b.role] - VALUE[a.role] || a.square - b.square);
  return (['white', 'black'] as const).map(
    (c) => `${NAME[c]}: ${all.filter((p) => p.color === c).map((p) => `${p.role} ${makeSquare(p.square)}`).join(', ')}`,
  );
}

/** Pieces that can be won as things stand: attacked with nothing defending them, or by something worth less. */
export function attackedFacts(pos: Position): string[] {
  const all = pieces(pos);
  const out: string[] = [];
  for (const p of all.sort((a, b) => VALUE[b.role] - VALUE[a.role])) {
    const by = all.filter((q) => q.color === other(p.color) && bearsOn(pos, q, p.square));
    if (by.length === 0) continue;
    if (p.role === 'king') {
      out.push(`${called(p)} is in check from ${list(by.map(called))}.`);
      continue;
    }
    const guards = all.filter((q) => q.color === p.color && bearsOn(pos, q, p.square));
    const cheaper = by.some((q) => VALUE[q.role] < VALUE[p.role]);
    if (guards.length > 0 && !cheaper) continue;
    const defended = guards.length > 0 ? `defended by ${list(guards.map((g) => `the ${g.role} on ${makeSquare(g.square)}`))}` : 'nothing defends it';
    out.push(`${called(p)} is attacked by ${list(by.map(called))}; ${defended}.`);
  }
  return out.slice(0, 8);
}

// ---------------------------------------------------------------------------
// Claims in an answer.

const ROLES = 'king|queen|rook|bishop|knight|pawn';
/** "your knight on e5", "the e5 knight", "Black's queen". */
const PIECE = `(?:(?:the|your|their|his|her|its|my|an?|white's|black's|white|black|opponent's|undefended|loose)\\s+)*(?:([a-h][1-8])[ -])?(${ROLES})(?:\\s+(?:on|at)\\s+([a-h][1-8]))?`;
const ACTIVE = new RegExp(`\\b${PIECE}\\s+(?:is\\s+|also\\s+|now\\s+)*(attacks|attacking|hits|hitting|defends|defending|protects|protecting|guards|guarding)\\s+${PIECE}`, 'gi');
const PASSIVE = new RegExp(`\\b${PIECE}\\s+(?:is|was|gets)\\s+(?:now\\s+|being\\s+|already\\s+)*(attacked|hit|defended|protected|guarded)\\s+by\\s+${PIECE}`, 'gi');
const STANDS = new RegExp(`\\b(?:the|your|their|white's|black's|opponent's)\\s+(${ROLES})\\s+on\\s+([a-h][1-8])\\b`, 'gi');

interface Named {
  role: Role;
  square: number | undefined;
}

const named = (role: string, square: string | undefined): Named => ({
  role: role.toLowerCase() as Role,
  square: square ? parseSquare(square.toLowerCase() as SquareName) : undefined,
});
const is = (p: Placed, n: Named) => p.role === n.role && (n.square === undefined || p.square === n.square);

/** True in any of the positions: some such piece attacks (an enemy) or defends (its own) some such other. */
function holds(positions: Position[], from: Named, to: Named, attack: boolean): boolean {
  return positions.some((pos) => {
    const all = pieces(pos);
    return all.some((a) => is(a, from) && all.some((b) => is(b, to) && (a.color !== b.color) === attack && bearsOn(pos, a, b.square)));
  });
}

/** Whether a piece of this kind stands on the square in any of the positions, or could go there. */
function canStand(positions: Position[], n: Named): boolean {
  return positions.some(
    (pos) =>
      pieces(pos).some((p) => is(p, n)) ||
      [...pos.allDests()].some(([from, dests]) => pos.board.get(from)?.role === n.role && dests.has(n.square!)),
  );
}

/** Claims about the board that are false in every position the answer can be about. */
export function falseClaims(answer: string, positions: Position[]): string[] {
  const text = answer.replace(/[*_`]/g, '').replace(/’/g, "'");
  const out = new Set<string>();
  const claim = (whole: string, from: Named, to: Named, verb: string) => {
    if (!holds(positions, from, to, /attack|hit/i.test(verb))) out.add(`It is not true that "${whole.trim()}"`);
  };
  for (const m of text.matchAll(ACTIVE)) claim(m[0], named(m[2]!, m[1] ?? m[3]), named(m[6]!, m[5] ?? m[7]), m[4]!);
  for (const m of text.matchAll(PASSIVE)) claim(m[0], named(m[6]!, m[5] ?? m[7]), named(m[2]!, m[1] ?? m[3]), m[4]!);
  for (const m of text.matchAll(STANDS)) {
    if (!canStand(positions, named(m[1]!, m[2]))) out.add(`There is no ${m[1]!.toLowerCase()} on ${m[2]!.toLowerCase()}`);
  }
  return [...out];
}

/** The play coach speaks to the side that moved ("your bishop"); this names the sides, for a reader who may be neither. */
export function nameSides(text: string, mover: Color): string {
  const me = NAME[mover];
  const them = NAME[other(mover)];
  return text
    .replace(/\byou lose (.*?) and win\b/g, `${me} loses $1 and wins`)
    .replace(/\byou lose\b/g, `${me} loses`)
    .replace(/\byours?\b/gi, `${me}'s`)
    .replace(/\byou\b/gi, me)
    .replace(/\btheir\b/gi, `${them}'s`);
}
