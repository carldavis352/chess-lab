import { createReadStream, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { createZstdDecompress } from 'node:zlib';
import { BadRequest } from '../errors.js';

/**
 * The Lichess puzzle database (database.lichess.org/#puzzles, CC0): millions
 * of puzzles, each rated and tagged by theme, as one zstd-compressed CSV.
 *
 * The file is ordered by puzzle id, and ids are random — so the first N rows
 * that match a filter are already a fair sample, and an import stops reading
 * (and downloading) as soon as it has enough. Importing more with the same
 * filter reads further on: rows already in the data folder are skipped.
 *
 * Columns: PuzzleId, FEN (the position BEFORE the opponent's move), Moves
 * (UCI: the opponent's move, then the solution and replies), Rating,
 * RatingDeviation, Popularity (-100..100), NbPlays, Themes, GameUrl,
 * OpeningTags (and DailyDate, which isn't kept).
 */

export const LICHESS_COLUMNS = [
  'PuzzleId',
  'FEN',
  'Moves',
  'Rating',
  'RatingDeviation',
  'Popularity',
  'NbPlays',
  'Themes',
  'GameUrl',
  'OpeningTags',
] as const;

export interface LichessPuzzle {
  id: string;
  fen: string;
  /** UCI as Lichess writes it (castling as a two-square king move). */
  moves: string[];
  rating: number;
  rd: number;
  popularity: number;
  plays: number;
  themes: string[];
  gameUrl: string | null;
  openings: string[];
}

const ID_RE = /^[A-Za-z0-9]{3,12}$/;
const UCI_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

/** One CSV row, by column name. Null for a row that isn't a usable puzzle. */
export function parseRow(cells: string[], index: Map<string, number>): LichessPuzzle | null {
  const get = (name: string) => cells[index.get(name) ?? -1]?.trim() ?? '';
  const id = get('PuzzleId');
  const moves = get('Moves').split(/\s+/).filter(Boolean);
  const rating = Number(get('Rating'));
  if (!ID_RE.test(id) || moves.length < 2 || !moves.every((m) => UCI_RE.test(m)) || !Number.isFinite(rating)) return null;
  const fen = get('FEN');
  if (fen.split(' ').length < 4) return null;
  const num = (name: string, dflt: number) => {
    const n = Number(get(name));
    return get(name) !== '' && Number.isFinite(n) ? n : dflt;
  };
  return {
    id,
    fen,
    moves,
    rating,
    rd: num('RatingDeviation', 100),
    popularity: num('Popularity', 0),
    plays: num('NbPlays', 0),
    themes: get('Themes').split(/\s+/).filter(Boolean),
    gameUrl: get('GameUrl') || null,
    openings: get('OpeningTags').split(/\s+/).filter(Boolean),
  };
}

function headerIndex(header: string): Map<string, number> {
  return new Map(header.replace(/^﻿/, '').split(',').map((name, i) => [name.trim(), i]));
}

/** Every puzzle in a CSV text in Lichess's format (the data folder's `puzzles/lichess.csv`). */
export function parseLichessCsv(text: string): LichessPuzzle[] {
  const lines = text.split(/\r?\n/);
  const header = lines.shift();
  if (!header) return [];
  const index = headerIndex(header);
  const out: LichessPuzzle[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const row = parseRow(line.split(','), index);
    if (row) out.push(row);
  }
  return out;
}

export function formatLichessCsv(rows: LichessPuzzle[]): string {
  const lines = rows.map((r) =>
    [r.id, r.fen, r.moves.join(' '), r.rating, r.rd, r.popularity, r.plays, r.themes.join(' '), r.gameUrl ?? '', r.openings.join(' ')].join(','),
  );
  return `${LICHESS_COLUMNS.join(',')}\n${lines.join('\n')}${lines.length ? '\n' : ''}`;
}

// ---------------------------------------------------------------------------
// choosing puzzles to import

export interface ImportFilter {
  /** How many new puzzles to add. */
  count: number;
  minRating: number;
  maxRating: number;
  /** Keep a puzzle with any of these themes; empty = every theme. */
  themes: string[];
  /** Skip puzzles players disliked (Lichess's -100..100 vote score). */
  minPopularity: number;
  /** Skip puzzles too new to have a settled rating. */
  minPlays: number;
}

export function parseFilter(raw: Record<string, unknown>): ImportFilter {
  const int = (v: unknown, dflt: number, min: number, max: number, name: string) => {
    if (v === undefined || v === null || v === '') return dflt;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new BadRequest(`"${name}" must be a whole number from ${min} to ${max}`);
    return n;
  };
  const themes = raw.themes === undefined || raw.themes === null ? [] : raw.themes;
  if (!Array.isArray(themes) || themes.length > 30 || !themes.every((t) => typeof t === 'string' && /^[A-Za-z0-9]{1,40}$/.test(t))) {
    throw new BadRequest('"themes" must be a list of Lichess theme names, such as ["fork", "pin"]');
  }
  const filter: ImportFilter = {
    count: int(raw.count, 500, 1, 20_000, 'count'),
    minRating: int(raw.minRating, 400, 0, 4000, 'minRating'),
    maxRating: int(raw.maxRating, 3500, 0, 4000, 'maxRating'),
    themes: themes as string[],
    minPopularity: int(raw.minPopularity, 50, -100, 100, 'minPopularity'),
    minPlays: int(raw.minPlays, 100, 0, 1_000_000, 'minPlays'),
  };
  if (filter.minRating > filter.maxRating) throw new BadRequest('"minRating" is above "maxRating"');
  return filter;
}

export function matches(p: LichessPuzzle, f: ImportFilter): boolean {
  if (p.rating < f.minRating || p.rating > f.maxRating) return false;
  if (p.popularity < f.minPopularity || p.plays < f.minPlays) return false;
  return f.themes.length === 0 || f.themes.some((t) => p.themes.includes(t));
}

// ---------------------------------------------------------------------------
// reading the database

export interface StreamProgress {
  /** Bytes of the (compressed) file read so far, and its size when known. */
  bytes: number;
  totalBytes: number | null;
  rows: number;
}

/**
 * Read the database row by row from a URL or a file (`.zst` is decompressed
 * on the fly). `onRow` returns false to stop: the download stops with it.
 */
export async function streamLichess(
  source: string,
  onRow: (row: LichessPuzzle) => boolean,
  opts: { signal?: AbortSignal; onProgress?: (p: StreamProgress) => void } = {},
): Promise<StreamProgress> {
  const progress: StreamProgress = { bytes: 0, totalBytes: null, rows: 0 };
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  opts.signal?.addEventListener('abort', onAbort);
  let input: Readable;
  if (/^https?:\/\//i.test(source)) {
    let res: Response;
    try {
      res = await fetch(source, { signal: abort.signal });
    } catch (err) {
      throw new Error(`Couldn't download the Lichess puzzle database: ${(err as Error).message}`);
    }
    if (!res.ok || !res.body) throw new Error(`Couldn't download the Lichess puzzle database: the server answered ${res.status}`);
    const length = Number(res.headers.get('content-length'));
    progress.totalBytes = Number.isFinite(length) && length > 0 ? length : null;
    input = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>);
  } else {
    try {
      progress.totalBytes = statSync(source).size;
    } catch {
      throw new Error(`No Lichess puzzle database at ${source}`);
    }
    input = createReadStream(source);
  }
  input.on('data', (chunk: Buffer) => {
    progress.bytes += chunk.length;
  });
  const decoded = /\.zst$/i.test(source.split('?')[0]!) ? input.pipe(createZstdDecompress()) : input;
  // Destroying mid-file (we stop early on purpose) makes the streams complain; that's expected.
  const quiet = () => undefined;
  const lines = createInterface({ input: decoded, crlfDelay: Infinity });
  let index: Map<string, number> | null = null;
  let failure: Error | null = null;
  decoded.once('error', (err) => {
    failure = err;
    lines.close();
  });
  try {
    for await (const line of lines) {
      if (opts.signal?.aborted) break;
      if (!index) {
        index = headerIndex(line);
        if (!index.has('PuzzleId') || !index.has('Moves')) throw new Error('That file is not the Lichess puzzle database (no PuzzleId/Moves columns)');
        continue;
      }
      progress.rows++;
      const row = parseRow(line.split(','), index);
      if (row && !onRow(row)) break;
      if (progress.rows % 5000 === 0) opts.onProgress?.(progress);
    }
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    lines.close();
    input.on('error', quiet);
    decoded.on('error', quiet);
    abort.abort();
    input.destroy();
    if (decoded !== input) decoded.destroy();
  }
  if (failure && !opts.signal?.aborted) throw new Error(`Couldn't read the Lichess puzzle database: ${(failure as Error).message}`);
  opts.onProgress?.(progress);
  return progress;
}
