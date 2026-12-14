import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { formatChatEntry, parseChatLog, type ChatEntry } from './chatLog.js';
import { join } from 'node:path';
import { ATOMIC_TMP_MARKER, writeFileAtomic } from './platform/atomicWrite.js';
import { safeResolve, slugify, StoreError } from './platform/pathSafety.js';
import {
  gameKey,
  gameLink,
  header,
  headerRecord,
  isoDate,
  mainlineSans,
  movesKey,
  openingName,
  parseGames,
  replay,
  variantOf,
  writePgn,
  type MoveRecord,
  type PgnGame,
} from './chess/pgn.js';
import { positionFromFen, type Variant } from './chess/position.js';
import { BadRequest } from './errors.js';

/**
 * All file I/O for the chess app. The filesystem is the source of truth and
 * every call re-reads it: a PGN dropped into `games/` shows up on refresh, and
 * an AI-written review appears the moment the file lands.
 *
 * Layout — everything under the data folder (`dataDir` in the settings), passed here as `root`:
 *
 *   games/<slug>.pgn         one game per file (a hand-dropped file may hold several)
 *   analysis/<game-id>.json  engine analysis of a game (derived, regenerable)
 *   reviews/<game-id>.md     a written review of a game (AI- or hand-authored)
 *   questions/<id>.md        a question about a position, and its answer
 *
 * A game's id is its file name without `.pgn`. A file holding several games
 * gives each one the id `<file>@<n>` (1-based), so a whole Lichess export
 * dropped into the folder still opens game by game.
 */

const GAMES_DIR = 'games';
const ANALYSIS_DIR = 'analysis';
const REVIEWS_DIR = 'reviews';
const QUESTIONS_DIR = 'questions';
const CHATS_DIR = 'chats';

const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,150}$/;
const GAME_ID_RE = /^([A-Za-z0-9][A-Za-z0-9 ._-]{0,150})(?:@([1-9][0-9]{0,4}))?$/;
const QUESTION_ID_RE = /^\d{4}-\d{2}-\d{2}-\d{6}-[a-f0-9]{4}$/;

export interface GameSummary {
  id: string;
  white: string | null;
  black: string | null;
  whiteElo: string | null;
  blackElo: string | null;
  result: string;
  date: string | null;
  /** Start time "HH:MM:SS" (UTCTime or StartTime), for ordering games on the same day. */
  time: string | null;
  event: string | null;
  site: string | null;
  link: string | null;
  eco: string | null;
  opening: string | null;
  timeControl: string | null;
  termination: string | null;
  variant: Variant | 'unsupported';
  /** Main-line length as written (not replayed — listing stays cheap). */
  plies: number;
  analysed: boolean;
  reviewed: boolean;
  questions: { open: number; answered: number };
}

export interface GameDetail extends GameSummary {
  headers: Record<string, string>;
  /** This one game as PGN, variations and comments included. */
  pgn: string;
  startFen: string;
  moves: MoveRecord[];
  /** Set when the movetext turns illegal partway; `moves` stops there. */
  error: string | null;
  /** Fingerprint of the main line; an analysis made from other moves is stale. */
  movesKey: string;
}

// ---------------------------------------------------------------------------
// ids and files

interface GameRef {
  file: string;
  /** 1-based game index within the file; null for a single-game file. */
  index: number | null;
}

function parseGameId(id: string): GameRef {
  const m = GAME_ID_RE.exec(id);
  if (!m || id.includes('..')) throw new StoreError(`Invalid game id "${id}"`, 'INVALID_ID');
  return { file: m[1]!, index: m[2] ? Number(m[2]) : null };
}

function gamesDir(root: string): string {
  return safeResolve(root, GAMES_DIR);
}

function pgnFiles(root: string): string[] {
  const dir = gamesDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.pgn') && !f.includes(ATOMIC_TMP_MARKER))
    .map((f) => f.slice(0, -4))
    .filter((base) => FILE_RE.test(base))
    .sort();
}

function readPgnFile(root: string, file: string): string {
  return readFileSync(safeResolve(gamesDir(root), `${file}.pgn`), 'utf-8');
}

/** Derived-file path for a game: `<dir>/<game-id><ext>`. */
function derivedPath(root: string, dir: string, id: string, ext: string): string {
  parseGameId(id);
  return safeResolve(root, dir, `${id}${ext}`);
}

function loadGames(root: string, file: string): PgnGame[] {
  try {
    return parseGames(readPgnFile(root, file));
  } catch {
    return [];
  }
}

/**
 * Read every file, up to `batch` at a time. On a synced drive (Google Drive
 * for desktop) each open costs milliseconds, so one-by-one reads of a few
 * hundred games take seconds; overlapping them does not. Still a fresh read
 * of every file on every call — no cache.
 */
export async function readFiles(paths: string[], batch = 64): Promise<(string | null)[]> {
  const out: (string | null)[] = [];
  for (let i = 0; i < paths.length; i += batch) {
    out.push(...(await Promise.all(paths.slice(i, i + batch).map((p) => readFile(p, 'utf-8').catch(() => null)))));
  }
  return out;
}

/** Every game in the data folder with its id, file by file. */
async function allGames(root: string): Promise<{ id: string; game: PgnGame }[]> {
  const files = pgnFiles(root);
  const texts = await readFiles(files.map((file) => safeResolve(gamesDir(root), `${file}.pgn`)));
  const out: { id: string; game: PgnGame }[] = [];
  for (const [i, file] of files.entries()) {
    let games: PgnGame[] = [];
    try {
      games = texts[i] === null ? [] : parseGames(texts[i]!);
    } catch {
      /* an unreadable file lists no games, as loadGames does */
    }
    if (games.length === 1) out.push({ id: file, game: games[0]! });
    else games.forEach((game, i) => out.push({ id: `${file}@${i + 1}`, game }));
  }
  return out;
}

/** Every game's headers, with its id (what the player rating is replayed from). */
export async function gameHeaders(root: string): Promise<{ id: string; headers: Record<string, string> }[]> {
  return (await allGames(root)).map(({ id, game }) => ({ id, headers: headerRecord(game) }));
}

function findGame(root: string, id: string): PgnGame {
  const ref = parseGameId(id);
  const path = safeResolve(gamesDir(root), `${ref.file}.pgn`);
  if (!existsSync(path)) throw new StoreError(`No game "${id}"`, 'NOT_FOUND');
  const games = loadGames(root, ref.file);
  if (ref.index === null) {
    if (games.length !== 1) {
      throw new StoreError(
        games.length === 0
          ? `"${ref.file}.pgn" holds no readable game`
          : `"${ref.file}.pgn" holds ${games.length} games — open "${ref.file}@1" … "${ref.file}@${games.length}"`,
        'NOT_FOUND',
      );
    }
    return games[0]!;
  }
  const game = games[ref.index - 1];
  if (!game) throw new StoreError(`No game "${id}"`, 'NOT_FOUND');
  return game;
}

// ---------------------------------------------------------------------------
// games

/** Which game ids have a `<id><ext>` file in `dir`: one directory listing instead of a check per game. */
function idsWithFile(root: string, dir: string, ext: string): Set<string> {
  const path = safeResolve(root, dir);
  if (!existsSync(path)) return new Set();
  return new Set(
    readdirSync(path)
      .filter((f) => f.endsWith(ext) && !f.includes(ATOMIC_TMP_MARKER))
      .map((f) => f.slice(0, -ext.length)),
  );
}

interface ListContext {
  questionCounts: Map<string, { open: number; answered: number }>;
  analysed: Set<string>;
  reviewed: Set<string>;
}

function summarize(id: string, game: PgnGame, ctx: ListContext): GameSummary {
  const h = headerRecord(game);
  return {
    id,
    white: header(h, 'White'),
    black: header(h, 'Black'),
    whiteElo: header(h, 'WhiteElo'),
    blackElo: header(h, 'BlackElo'),
    result: header(h, 'Result') ?? '*',
    date: isoDate(h),
    time: gameTime(h),
    event: header(h, 'Event'),
    site: header(h, 'Site'),
    link: gameLink(h),
    eco: header(h, 'ECO'),
    opening: openingName(h),
    timeControl: header(h, 'TimeControl'),
    termination: header(h, 'Termination'),
    variant: variantOf(game) ?? 'unsupported',
    plies: mainlineSans(game).length,
    analysed: ctx.analysed.has(id),
    reviewed: ctx.reviewed.has(id),
    questions: ctx.questionCounts.get(id) ?? { open: 0, answered: 0 },
  };
}

function questionCountsByGame(root: string): Map<string, { open: number; answered: number }> {
  const counts = new Map<string, { open: number; answered: number }>();
  for (const q of listQuestions(root)) {
    if (!q.game) continue;
    const c = counts.get(q.game) ?? { open: 0, answered: 0 };
    if (q.status === 'open') c.open++;
    else c.answered++;
    counts.set(q.game, c);
  }
  return counts;
}

/** "HH:MM:SS" from UTCTime (chess.com, Lichess) or StartTime, when the PGN has one. */
function gameTime(h: Record<string, string>): string | null {
  const t = header(h, 'UTCTime') ?? header(h, 'StartTime');
  if (!t || !/^\d{1,2}:\d{2}(:\d{2})?$/.test(t)) return null;
  const [hh, mm, ss = '00'] = t.split(':');
  return `${hh!.padStart(2, '0')}:${mm}:${ss}`;
}

/** Every game, newest first (undated games last; same day: latest start first, then by id). */
export async function listGames(root: string): Promise<GameSummary[]> {
  const ctx: ListContext = {
    questionCounts: questionCountsByGame(root),
    analysed: idsWithFile(root, ANALYSIS_DIR, '.json'),
    reviewed: idsWithFile(root, REVIEWS_DIR, '.md'),
  };
  const games = (await allGames(root)).map(({ id, game }) => summarize(id, game, ctx));
  return games.sort((a, b) => {
    if (a.date !== b.date) return (b.date ?? '').localeCompare(a.date ?? '');
    if (a.time !== b.time) return (b.time ?? '').localeCompare(a.time ?? '');
    return a.id.localeCompare(b.id);
  });
}

export function readGame(root: string, id: string): GameDetail {
  const game = findGame(root, id);
  const replayed = replay(game);
  return {
    ...summarize(id, game, {
      questionCounts: questionCountsByGame(root),
      analysed: new Set(existsSync(derivedPath(root, ANALYSIS_DIR, id, '.json')) ? [id] : []),
      reviewed: new Set(existsSync(derivedPath(root, REVIEWS_DIR, id, '.md')) ? [id] : []),
    }),
    headers: replayed.headers,
    pgn: writePgn(game),
    startFen: replayed.startFen,
    moves: replayed.moves,
    error: replayed.error,
    movesKey: movesKey(replayed.startFen, replayed.moves),
  };
}

export interface ImportResult {
  imported: { id: string; white: string | null; black: string | null; date: string | null }[];
  /** Games already in the data folder (same players, date, result and moves). */
  duplicates: { id: string }[];
  /** Games that could not be stored, with the reason. */
  rejected: { index: number; reason: string }[];
}

function baseSlug(game: PgnGame): string {
  const h = headerRecord(game);
  const parts = [isoDate(h), header(h, 'White') ?? 'unknown', 'vs', header(h, 'Black') ?? 'unknown'];
  return slugify(parts.filter(Boolean).join(' '));
}

function uniqueFile(root: string, base: string, taken: Set<string>): string {
  const dir = gamesDir(root);
  const free = (name: string) => !taken.has(name) && !existsSync(join(dir, `${name}.pgn`));
  if (free(base)) return base;
  let i = 2;
  while (!free(`${base}-${i}`)) i++;
  return `${base}-${i}`;
}

/**
 * Store every game in a PGN text, one file each. Duplicates of games already
 * in the data folder are skipped; games with illegal moves are rejected whole.
 */
export async function importPgn(root: string, text: string): Promise<ImportResult> {
  if (typeof text !== 'string' || text.trim() === '') throw new BadRequest('"pgn" must be non-empty PGN text');
  const games = parseGames(text);
  if (games.length === 0) throw new BadRequest('No games found in that PGN');

  const known = new Map<string, string>();
  for (const { id, game } of await allGames(root)) known.set(gameKey(game), id);

  const result: ImportResult = { imported: [], duplicates: [], rejected: [] };
  const taken = new Set<string>();
  games.forEach((game, i) => {
    const replayed = replay(game);
    if (replayed.error) {
      result.rejected.push({ index: i + 1, reason: replayed.error });
      return;
    }
    const key = gameKey(game);
    const existing = known.get(key);
    if (existing) {
      result.duplicates.push({ id: existing });
      return;
    }
    const file = uniqueFile(root, baseSlug(game), taken);
    taken.add(file);
    writeFileAtomic(safeResolve(gamesDir(root), `${file}.pgn`), `${writePgn(game).trimEnd()}\n`);
    known.set(key, file);
    result.imported.push({
      id: file,
      white: header(replayed.headers, 'White'),
      black: header(replayed.headers, 'Black'),
      date: isoDate(replayed.headers),
    });
  });
  return result;
}

/**
 * Save a resumed game back over its own file. Only an unfinished game (result
 * `*`) can be continued, only with one game, and only with the same players
 * and start position — so this can never overwrite a different or finished
 * game. Moves may differ from the saved ones (a takeback past where the game
 * was paused), as they can in any game being played.
 */
export function continueGame(root: string, id: string, text: string): GameDetail {
  if (typeof text !== 'string' || text.trim() === '') throw new BadRequest('"pgn" must be non-empty PGN text');
  const ref = parseGameId(id);
  if (ref.index !== null) throw new BadRequest(`"${id}" is one game of a multi-game file and can't be continued in place`);
  const before = replay(findGame(root, id));
  const result = header(before.headers, 'Result') ?? '*';
  if (result !== '*') throw new StoreError(`Game "${id}" is finished (${result}); only an unfinished game can be continued`, 'EXISTS');
  const games = parseGames(text);
  if (games.length !== 1) throw new BadRequest('Send exactly one game');
  const game = games[0]!;
  const after = replay(game);
  if (after.error) throw new BadRequest(after.error);
  for (const key of ['White', 'Black'] as const) {
    if (header(after.headers, key) !== header(before.headers, key)) {
      throw new BadRequest(`"${key}" differs from the saved game; this is not the same game`);
    }
  }
  if (after.startFen !== before.startFen) throw new BadRequest('The start position differs from the saved game');
  writeFileAtomic(safeResolve(gamesDir(root), `${ref.file}.pgn`), `${writePgn(game).trimEnd()}\n`);
  return readGame(root, id);
}

// ---------------------------------------------------------------------------
// analysis (derived JSON, written by the analysis job)

export function readAnalysis<T>(root: string, id: string): T | null {
  const path = derivedPath(root, ANALYSIS_DIR, id, '.json');
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as T;
  } catch {
    return null;
  }
}

export function writeAnalysis(root: string, id: string, analysis: unknown): void {
  writeFileAtomic(derivedPath(root, ANALYSIS_DIR, id, '.json'), `${JSON.stringify(analysis, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// frontmatter (plain `key: value` lines between two `---` lines)

export function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const normalized = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!m) return { meta: {}, body: normalized };
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split('\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { meta, body: m[2]!.replace(/^\n+/, '') };
}

function makeFrontmatter(meta: Record<string, string | number | null | undefined>, body: string): string {
  const lines = Object.entries(meta)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}: ${String(v).replace(/\n/g, ' ')}`);
  return `---\n${lines.join('\n')}\n---\n\n${body.trim()}\n`;
}

// ---------------------------------------------------------------------------
// reviews

export interface Review {
  game: string;
  date: string | null;
  coach: string | null;
  markdown: string;
}

export function readReview(root: string, id: string): Review | null {
  const path = derivedPath(root, REVIEWS_DIR, id, '.md');
  if (!existsSync(path)) return null;
  const { meta, body } = parseFrontmatter(readFileSync(path, 'utf-8'));
  return { game: id, date: meta.date ?? null, coach: meta.coach ?? null, markdown: body.trim() };
}

/** Write a review. An existing review is never replaced unless `overwrite`. */
export function saveReview(root: string, id: string, input: { markdown?: unknown; coach?: unknown; overwrite?: unknown }): Review {
  findGame(root, id);
  if (typeof input.markdown !== 'string' || input.markdown.trim() === '') {
    throw new BadRequest('"markdown" must be the review text');
  }
  const path = derivedPath(root, REVIEWS_DIR, id, '.md');
  if (existsSync(path) && input.overwrite !== true) {
    throw new StoreError(`Game "${id}" already has a review — pass overwrite to replace it`, 'EXISTS');
  }
  const coach = typeof input.coach === 'string' && input.coach.trim() !== '' ? input.coach.trim() : 'claude';
  const date = new Date().toISOString();
  writeFileAtomic(path, makeFrontmatter({ game: id, date, coach }, input.markdown));
  return { game: id, date, coach, markdown: input.markdown.trim() };
}

// ---------------------------------------------------------------------------
// questions — asked in the UI about a position, answered by an AI over MCP
// (or by anyone editing the file). The question text is never rewritten;
// answering appends an `## Answer` section.

export interface Question {
  id: string;
  game: string | null;
  /** Ply the question is about (0 = the start position). Null for a loose position. */
  ply: number | null;
  fen: string;
  /** The SAN move that led to this position, for display. */
  lastMove: string | null;
  /** UCI moves from the game's start to this position (finds positions off the main line). */
  moves: string[];
  asked: string;
  status: 'open' | 'answered';
  question: string;
  answer: string | null;
  answered: string | null;
  coach: string | null;
}

const ANSWER_HEADING = /^## Answer\s*$/m;

function readQuestionFile(root: string, id: string): Question | null {
  const path = safeResolve(root, QUESTIONS_DIR, `${id}.md`);
  if (!existsSync(path)) return null;
  const { meta, body } = parseFrontmatter(readFileSync(path, 'utf-8'));
  const split = ANSWER_HEADING.exec(body);
  const question = (split ? body.slice(0, split.index) : body).trim();
  const answer = split ? body.slice(split.index + split[0].length).trim() : '';
  return {
    id,
    game: meta.game || null,
    ply: meta.ply !== undefined && meta.ply !== '' && Number.isInteger(Number(meta.ply)) ? Number(meta.ply) : null,
    fen: meta.fen ?? '',
    lastMove: meta.lastMove || null,
    moves: (meta.moves ?? '').split(/\s+/).filter(Boolean),
    asked: meta.asked ?? '',
    status: answer ? 'answered' : 'open',
    question,
    answer: answer || null,
    answered: meta.answered || null,
    coach: meta.coach || null,
  };
}

/** All questions, oldest first (the order they should be answered in). */
export function listQuestions(root: string, filter: { game?: string; status?: string } = {}): Question[] {
  const dir = safeResolve(root, QUESTIONS_DIR);
  if (!existsSync(dir)) return [];
  const out: Question[] = [];
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith('.md') || f.includes(ATOMIC_TMP_MARKER)) continue;
    const id = f.slice(0, -3);
    if (!QUESTION_ID_RE.test(id)) continue;
    const q = readQuestionFile(root, id);
    if (!q) continue;
    if (filter.game && q.game !== filter.game) continue;
    if (filter.status && q.status !== filter.status) continue;
    out.push(q);
  }
  return out;
}

export function readQuestion(root: string, id: string): Question {
  if (!QUESTION_ID_RE.test(id)) throw new StoreError(`Invalid question id "${id}"`, 'INVALID_ID');
  const q = readQuestionFile(root, id);
  if (!q) throw new StoreError(`No question "${id}"`, 'NOT_FOUND');
  return q;
}

function questionId(now: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `${stamp}-${randomBytes(2).toString('hex')}`;
}

export function askQuestion(
  root: string,
  input: { game?: unknown; ply?: unknown; fen?: unknown; lastMove?: unknown; moves?: unknown; question?: unknown },
): Question {
  if (typeof input.question !== 'string' || input.question.trim() === '') {
    throw new BadRequest('"question" must be the text of the question');
  }
  if (typeof input.fen !== 'string' || input.fen.trim() === '') throw new BadRequest('"fen" is required');
  positionFromFen(input.fen);
  const game = typeof input.game === 'string' && input.game !== '' ? input.game : null;
  if (game) findGame(root, game);
  const ply = typeof input.ply === 'number' && Number.isInteger(input.ply) && input.ply >= 0 ? input.ply : null;
  const now = new Date();
  const id = questionId(now);
  writeFileAtomic(
    safeResolve(root, QUESTIONS_DIR, `${id}.md`),
    makeFrontmatter(
      {
        game: game ?? '',
        ply,
        fen: input.fen.trim(),
        lastMove: typeof input.lastMove === 'string' ? input.lastMove : null,
        moves: Array.isArray(input.moves) && input.moves.every((m) => typeof m === 'string' && /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(m))
          ? (input.moves as string[]).join(' ')
          : null,
        asked: now.toISOString(),
      },
      input.question,
    ),
  );
  return readQuestion(root, id);
}

// ---------------------------------------------------------------------------
// coach-chat conversations (chats/<game-id>.md, appended to, never rewritten)

/** A game's saved coach-chat exchanges, oldest first (none yet = empty). */
export function readChat(root: string, id: string): ChatEntry[] {
  findGame(root, id);
  const path = derivedPath(root, CHATS_DIR, id, '.md');
  if (!existsSync(path)) return [];
  return parseChatLog(parseFrontmatter(readFileSync(path, 'utf-8')).body);
}

/** Add one exchange to the end of a game's chat file, creating it on the first. */
export function appendChat(root: string, id: string, entry: ChatEntry): void {
  findGame(root, id);
  const path = derivedPath(root, CHATS_DIR, id, '.md');
  const existing = existsSync(path) ? readFileSync(path, 'utf-8').replace(/\r\n/g, '\n') : null;
  const head = existing ?? makeFrontmatter({ game: id }, '');
  writeFileAtomic(path, `${head.trimEnd()}\n\n${formatChatEntry(entry)}`);
}

/** Append the answer to a question. An answered question is not re-answered. */
export function answerQuestion(root: string, id: string, input: { answer?: unknown; coach?: unknown }): Question {
  const q = readQuestion(root, id);
  if (typeof input.answer !== 'string' || input.answer.trim() === '') {
    throw new BadRequest('"answer" must be the answer text');
  }
  if (q.status === 'answered') throw new StoreError(`Question "${id}" is already answered`, 'EXISTS');
  const path = safeResolve(root, QUESTIONS_DIR, `${id}.md`);
  const { meta, body } = parseFrontmatter(readFileSync(path, 'utf-8'));
  const coach = typeof input.coach === 'string' && input.coach.trim() !== '' ? input.coach.trim() : 'claude';
  writeFileAtomic(
    path,
    makeFrontmatter(
      { ...meta, answered: new Date().toISOString(), coach },
      `${body.trim()}\n\n## Answer\n\n${input.answer.trim()}`,
    ),
  );
  return readQuestion(root, id);
}

