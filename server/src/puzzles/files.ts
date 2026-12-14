import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { ATOMIC_TMP_MARKER, writeFileAtomic } from '../platform/atomicWrite.js';
import { safeResolve, StoreError } from '../platform/pathSafety.js';
import { moveFromUci, positionFromFen, uciOf, type Color, type Variant } from '../chess/position.js';
import { BadRequest } from '../errors.js';
import { parseFrontmatter, readFiles } from '../store.js';
import type { FoundPuzzle, PuzzleKind } from './find.js';
import { formatLichessCsv, parseLichessCsv, type LichessPuzzle } from './lichess.js';

/**
 * The puzzles' files, under the data folder:
 *
 *   puzzles/games/<game-id>.json   puzzles found in one game (derived engine
 *                                  output, written only by the scan job; an
 *                                  empty list = scanned, nothing found)
 *   puzzles/lichess.csv            puzzles imported from the Lichess database,
 *                                  in its own CSV format
 *   puzzles/attempts/<YYYY-MM>.jsonl  every attempt, one JSON line each —
 *                                  the training history, append-only; the
 *                                  rating and review schedule are replayed
 *                                  from it on every request
 *   endgames/<slug>.md             endgame positions to practise (frontmatter
 *                                  + a hint), hand- or AI-written
 */

const GAME_PUZZLES_DIR = ['puzzles', 'games'] as const;
const LICHESS_FILE = ['puzzles', 'lichess.csv'] as const;
const ATTEMPTS_DIR = ['puzzles', 'attempts'] as const;
const ENDGAMES_DIR = 'endgames';

const GAME_ID_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,150}(@[1-9][0-9]{0,4})?$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;

// ---------------------------------------------------------------------------
// puzzles found in games

export interface GamePuzzleFile {
  version: 1;
  /** The finder's rules version (`RULES_VERSION`); files from older rules are searched again. */
  rules?: number;
  game: string;
  /** The game's moves when scanned; a game continued since is scanned again. */
  movesKey: string;
  scannedAt: string;
  engine: string;
  engineVersion: string | null;
  /** Where the candidate evals came from: the game's full analysis, or a quicker pass. */
  basis: 'analysis' | 'screen' | 'skipped';
  /** Depth of those evals, and of the searches that checked each puzzle. */
  depth: number;
  verifyDepth: number;
  white: string | null;
  black: string | null;
  date: string | null;
  variant: Variant;
  /** The side you played, when the game says (games played in this app). */
  playerSide: Color | null;
  puzzles: FoundPuzzle[];
}

function gamePuzzlePath(root: string, gameId: string): string {
  if (!GAME_ID_RE.test(gameId) || gameId.includes('..')) throw new StoreError(`Invalid game id "${gameId}"`, 'INVALID_ID');
  return safeResolve(root, ...GAME_PUZZLES_DIR, `${gameId}.json`);
}

export function writeGamePuzzles(root: string, file: GamePuzzleFile): void {
  writeFileAtomic(gamePuzzlePath(root, file.game), `${JSON.stringify(file, null, 2)}\n`);
}

export function readGamePuzzles(root: string, gameId: string): GamePuzzleFile | null {
  const path = gamePuzzlePath(root, gameId);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as GamePuzzleFile;
  } catch {
    return null;
  }
}

/** Every game's puzzle file (read together: on a synced drive each open costs milliseconds). */
export async function allGamePuzzles(root: string): Promise<GamePuzzleFile[]> {
  const dir = safeResolve(root, ...GAME_PUZZLES_DIR);
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.includes(ATOMIC_TMP_MARKER));
  const texts = await readFiles(names.map((f) => safeResolve(dir, f)));
  const out: GamePuzzleFile[] = [];
  for (const text of texts) {
    if (text === null) continue;
    try {
      const file = JSON.parse(text) as GamePuzzleFile;
      if (file && typeof file.game === 'string' && Array.isArray(file.puzzles)) out.push(file);
    } catch {
      /* a torn or hand-broken file is skipped, not fatal */
    }
  }
  return out;
}

/**
 * Your names, worked out from the games: whoever plays in at least a quarter
 * of them (at least 3) is you — a personal library is mostly your own games —
 * plus the side the app recorded in games played here.
 */
export function yourNames(files: Pick<GamePuzzleFile, 'white' | 'black' | 'playerSide'>[]): Set<string> {
  const counts = new Map<string, number>();
  const you = new Set<string>();
  for (const f of files) {
    for (const name of new Set([f.white, f.black])) {
      if (name) counts.set(name.toLowerCase(), (counts.get(name.toLowerCase()) ?? 0) + 1);
    }
    const mine = f.playerSide === 'white' ? f.white : f.playerSide === 'black' ? f.black : null;
    if (mine) you.add(mine.toLowerCase());
  }
  const threshold = Math.max(3, files.length / 4);
  for (const [name, n] of counts) if (n >= threshold) you.add(name);
  return you;
}

// ---------------------------------------------------------------------------
// the puzzle shape the API serves (both sources)

export type PuzzleSource = 'game' | 'lichess';

export interface Puzzle {
  /** `lichess:<PuzzleId>` or `game:<game-id>:<ply>`. */
  id: string;
  source: PuzzleSource;
  /** The position before the first move — the opponent's move that sets the puzzle. */
  fen: string;
  /** chessops UCI: the opponent's move, then the solution and the replies. */
  moves: string[];
  solver: Color;
  variant: Variant;
  rating: number | null;
  ratingDeviation: number | null;
  themes: string[];
  lichess: { id: string; gameUrl: string | null; popularity: number; plays: number; openings: string[] } | null;
  game: {
    id: string;
    white: string | null;
    black: string | null;
    date: string | null;
    /** Ply of the move that set the puzzle. */
    ply: number;
    setup: string;
    played: string | null;
    found: boolean;
    /** Whose chance it was: yours, your opponent's, or unknown. */
    you: 'solver' | 'opponent' | null;
    kind: PuzzleKind;
  } | null;
}

export function gamePuzzleId(gameId: string, ply: number): string {
  return `game:${gameId}:${ply}`;
}

export function fromGame(file: GamePuzzleFile, p: FoundPuzzle, you: Set<string>): Puzzle {
  const solverName = (p.solver === 'white' ? file.white : file.black)?.toLowerCase();
  const otherName = (p.solver === 'white' ? file.black : file.white)?.toLowerCase();
  return {
    id: gamePuzzleId(file.game, p.ply),
    source: 'game',
    fen: p.fen,
    moves: p.moves,
    solver: p.solver,
    variant: file.variant,
    rating: null,
    ratingDeviation: null,
    themes: p.themes,
    lichess: null,
    game: {
      id: file.game,
      white: file.white,
      black: file.black,
      date: file.date,
      ply: p.ply,
      setup: p.setup,
      played: p.played,
      found: p.found,
      you: solverName && you.has(solverName) ? 'solver' : otherName && you.has(otherName) ? 'opponent' : null,
      kind: p.kind,
    },
  };
}

/** The side that solves a Lichess puzzle: the one NOT to move in its FEN (the opponent moves first). */
export function lichessSolver(fen: string): Color {
  return fen.split(' ')[1] === 'b' ? 'white' : 'black';
}

export function fromLichess(row: LichessPuzzle): Puzzle {
  // Lichess writes castling as a two-square king move; the app uses chessops' king-takes-rook.
  const pos = positionFromFen(row.fen);
  const moves: string[] = [];
  for (const uci of row.moves) {
    const move = moveFromUci(pos, uci);
    if (!move) break;
    moves.push(uciOf(move));
    pos.play(move);
  }
  return {
    id: `lichess:${row.id}`,
    source: 'lichess',
    fen: row.fen,
    moves,
    solver: lichessSolver(row.fen),
    variant: 'standard',
    rating: row.rating,
    ratingDeviation: row.rd,
    themes: row.themes,
    lichess: { id: row.id, gameUrl: row.gameUrl, popularity: row.popularity, plays: row.plays, openings: row.openings },
    game: null,
  };
}

// ---------------------------------------------------------------------------
// the Lichess puzzles imported so far

function lichessPath(root: string): string {
  return safeResolve(root, ...LICHESS_FILE);
}

export function readLichess(root: string): LichessPuzzle[] {
  const path = lichessPath(root);
  if (!existsSync(path)) return [];
  return parseLichessCsv(readFileSync(path, 'utf-8'));
}

/** Add puzzles to the data folder's Lichess set (ids already there are skipped). Returns how many were new. */
export function addLichess(root: string, rows: LichessPuzzle[]): number {
  const existing = readLichess(root);
  const known = new Set(existing.map((r) => r.id));
  const fresh = rows.filter((r) => !known.has(r.id) && known.add(r.id));
  if (fresh.length > 0) writeFileAtomic(lichessPath(root), formatLichessCsv([...existing, ...fresh]));
  return fresh.length;
}

// ---------------------------------------------------------------------------
// attempts (append-only JSON lines, one file per month)

export interface Attempt {
  /** A puzzle id, or `endgame:<slug>`. */
  puzzle: string;
  at: string;
  /** Solved first time, with no hint and without looking at the answer. */
  solved: boolean;
  hints: number;
  /** Gave up and looked at the solution. */
  shown: boolean;
  ms: number;
  /** Counted toward the rating: a Lichess puzzle's first attempt. */
  rated: boolean;
  /** The puzzle's rating when it was rated, so the history replays without the puzzle file. */
  puzzleRating: number | null;
  puzzleRd: number | null;
}

export async function readAttempts(root: string): Promise<Attempt[]> {
  const dir = safeResolve(root, ...ATTEMPTS_DIR);
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir)
    .filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f))
    .sort();
  const texts = await readFiles(names.map((f) => safeResolve(dir, f)));
  const out: Attempt[] = [];
  for (const text of texts) {
    for (const line of (text ?? '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const a = JSON.parse(line) as Attempt;
        if (typeof a.puzzle === 'string' && typeof a.at === 'string') out.push(a);
      } catch {
        /* a hand-broken line is skipped */
      }
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

let appending: Promise<unknown> = Promise.resolve();

/** Add one attempt to this month's file. Appends are serialised: two at once can't lose one. */
export function appendAttempt(root: string, attempt: Attempt): Promise<void> {
  const task = appending.then(() => {
    const month = attempt.at.slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) throw new BadRequest('Bad attempt time');
    const path = safeResolve(root, ...ATTEMPTS_DIR, `${month}.jsonl`);
    const existing = existsSync(path) ? readFileSync(path, 'utf-8') : '';
    const head = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`;
    writeFileAtomic(path, `${head}${JSON.stringify(attempt)}\n`);
  });
  appending = task.catch(() => undefined);
  return task;
}

// ---------------------------------------------------------------------------
// endgames to practise

export type EndgameGoal = 'mate' | 'promote' | 'draw';

export interface Endgame {
  id: string;
  name: string;
  group: string;
  /** Sort order within the list (lower first). */
  order: number;
  fen: string;
  /** You play the side to move in the FEN. */
  side: Color;
  goal: EndgameGoal;
  /** For a draw: how many moves to hold out (0 = until the game is drawn). */
  holdMoves: number;
  /** One-line description shown in the list. */
  summary: string;
  /** Markdown shown on request. */
  hint: string;
  source: string | null;
}

function readEndgameFile(root: string, id: string): Endgame | null {
  const path = safeResolve(root, ENDGAMES_DIR, `${id}.md`);
  if (!existsSync(path)) return null;
  const { meta, body } = parseFrontmatter(readFileSync(path, 'utf-8'));
  const fen = meta.fen ?? '';
  try {
    positionFromFen(fen);
  } catch {
    return null;
  }
  const goal = (['mate', 'promote', 'draw'] as const).find((g) => g === meta.goal) ?? 'mate';
  return {
    id,
    name: meta.name || id,
    group: meta.group || 'Endgames',
    order: Number.isFinite(Number(meta.order)) ? Number(meta.order) : 100,
    fen,
    side: fen.split(' ')[1] === 'b' ? 'black' : 'white',
    goal,
    holdMoves: Number.isInteger(Number(meta.moves)) ? Math.max(0, Number(meta.moves)) : 0,
    summary: meta.summary ?? '',
    hint: body.trim(),
    source: meta.source || null,
  };
}

export function listEndgames(root: string): Endgame[] {
  const dir = safeResolve(root, ENDGAMES_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md') && !f.includes(ATOMIC_TMP_MARKER) && SLUG_RE.test(f.slice(0, -3)))
    .map((f) => readEndgameFile(root, f.slice(0, -3)))
    .filter((e): e is Endgame => e !== null)
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}

export function readEndgame(root: string, id: string): Endgame {
  if (!SLUG_RE.test(id)) throw new StoreError(`Invalid endgame id "${id}"`, 'INVALID_ID');
  const e = readEndgameFile(root, id);
  if (!e) throw new StoreError(`No endgame "${id}"`, 'NOT_FOUND');
  return e;
}
