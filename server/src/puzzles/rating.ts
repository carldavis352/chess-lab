/**
 * Puzzle rating: Glicko-2 (glicko.net/glicko/glicko2.pdf), one puzzle per
 * rating period, the way Lichess rates puzzle solvers. It is never stored:
 * every request replays the rated attempts in the data folder from the start.
 */

export interface Rating {
  rating: number;
  /** Rating deviation: how unsure the rating still is. */
  rd: number;
  volatility: number;
}

export const INITIAL_RATING: Rating = { rating: 1500, rd: 500, volatility: 0.09 };
/** Lichess shows a rating with a "?" until its deviation falls below this. */
export const PROVISIONAL_RD = 110;

const SCALE = 173.7178;
const TAU = 0.75;
const MIN_RD = 45;
const MAX_RD = 500;

function g(phi: number): number {
  return 1 / Math.sqrt(1 + (3 * phi * phi) / (Math.PI * Math.PI));
}

/**
 * The player's rating after one result against a puzzle (or engine) rated
 * `opponent` ± `opponentRd`: 1 = solved or won, 0.5 = drew, 0 = failed or lost.
 */
export function rate(player: Rating, opponent: number, opponentRd: number, score: number): Rating {
  const mu = (player.rating - 1500) / SCALE;
  const phi = player.rd / SCALE;
  const muJ = (opponent - 1500) / SCALE;
  const gJ = g(Math.min(MAX_RD, Math.max(MIN_RD, opponentRd)) / SCALE);
  const e = 1 / (1 + Math.exp(-gJ * (mu - muJ)));
  const v = 1 / (gJ * gJ * e * (1 - e));
  const delta = v * gJ * (score - e);

  // New volatility (step 5, the Illinois algorithm).
  const a = Math.log(player.volatility ** 2);
  const f = (x: number) => {
    const ex = Math.exp(x);
    return (ex * (delta * delta - phi * phi - v - ex)) / (2 * (phi * phi + v + ex) ** 2) - (x - a) / (TAU * TAU);
  };
  let A = a;
  let B: number;
  if (delta * delta > phi * phi + v) {
    B = Math.log(delta * delta - phi * phi - v);
  } else {
    let k = 1;
    while (f(a - k * TAU) < 0) k++;
    B = a - k * TAU;
  }
  let fA = f(A);
  let fB = f(B);
  for (let i = 0; i < 100 && Math.abs(B - A) > 1e-6; i++) {
    const C = A + ((A - B) * fA) / (fB - fA);
    const fC = f(C);
    if (fC * fB <= 0) {
      A = B;
      fA = fB;
    } else {
      fA /= 2;
    }
    B = C;
    fB = fC;
  }
  const volatility = Math.exp(A / 2);

  const phiStar = Math.sqrt(phi * phi + volatility * volatility);
  const phiNew = 1 / Math.sqrt(1 / (phiStar * phiStar) + 1 / v);
  const muNew = mu + phiNew * phiNew * gJ * (score - e);
  return {
    rating: SCALE * muNew + 1500,
    rd: Math.min(MAX_RD, Math.max(MIN_RD, SCALE * phiNew)),
    volatility,
  };
}
