/**
 * Chess960 / Freestyle start positions by their standard number, 0–959
 * (Scharnagl's numbering, the one Lichess and FIDE use; #518 is the normal
 * start position):
 *
 *   n % 4          → light-squared bishop on b, d, f or h
 *   (n / 4) % 4    → dark-squared bishop on a, c, e or g
 *   (n / 16) % 6   → queen on the nth free square
 *   n / 96 (0–9)   → the two knights, by the table below, on the free squares
 *   the last three free squares take rook, king, rook — so the king always
 *   sits between its rooks, and castling works.
 */

const KNIGHTS: [number, number][] = [
  [0, 1],
  [0, 2],
  [0, 3],
  [0, 4],
  [1, 2],
  [1, 3],
  [1, 4],
  [2, 3],
  [2, 4],
  [3, 4],
];

/** Back rank for position `n`, a to h, uppercase: e.g. 518 → "RNBQKBNR". */
export function backRank(n: number): string {
  if (!Number.isInteger(n) || n < 0 || n > 959) throw new RangeError(`Chess960 positions are numbered 0–959, not ${n}`);
  const rank: (string | null)[] = Array(8).fill(null);
  let rest = n;
  rank[(rest % 4) * 2 + 1] = 'B';
  rest = Math.floor(rest / 4);
  rank[(rest % 4) * 2] = 'B';
  rest = Math.floor(rest / 4);
  const free = () => rank.flatMap((p, i) => (p === null ? [i] : []));
  rank[free()[rest % 6]!] = 'Q';
  rest = Math.floor(rest / 6);
  const [a, b] = KNIGHTS[rest]!;
  const squares = free();
  rank[squares[a]!] = 'N';
  rank[squares[b]!] = 'N';
  const [r1, k, r2] = free();
  rank[r1!] = 'R';
  rank[k!] = 'K';
  rank[r2!] = 'R';
  return rank.join('');
}

/** The start FEN for position `n`. Castling rights in X-FEN form (KQkq = outermost rooks). */
export function chess960Fen(n: number): string {
  const white = backRank(n);
  return `${white.toLowerCase()}/pppppppp/8/8/8/8/PPPPPPPP/${white} w KQkq - 0 1`;
}

export function randomChess960(): number {
  return Math.floor(Math.random() * 960);
}

export const STANDARD_POSITION = 518;
