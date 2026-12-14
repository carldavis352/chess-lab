import type { Request, Router } from 'express';
import type { PuzzlesConfig } from '../config.js';
import type { EngineRegistry } from '../engine/registry.js';
import { BadRequest } from '../errors.js';
import { StoreError } from '../platform/pathSafety.js';
import { LichessImport, PuzzleScan, scanPlan } from './jobs.js';
import { isRated, parsePick, pickNext, puzzleStats, replayRating, type PuzzleRef } from './train.js';
import {
  allGamePuzzles,
  appendAttempt,
  fromGame,
  fromLichess,
  listEndgames,
  readAttempts,
  readEndgame,
  readGamePuzzles,
  readLichess,
  yourNames,
  type Attempt,
  type Puzzle,
} from './files.js';

/**
 * `/api/chess/puzzles/*` and `/api/chess/endgames/*`. Like everything else,
 * read fresh from the data folder on every request: the puzzle files, the Lichess
 * set and the attempts log.
 */

function param(req: Request, name: string): string {
  const v = (req.params as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(v) ? (v[0] ?? '') : (v ?? '');
}

function query(req: Request): (name: string) => string | undefined {
  return (name) => {
    const v = (req.query as Record<string, unknown>)[name];
    return typeof v === 'string' && v !== '' ? v : undefined;
  };
}

function body(req: Request): Record<string, unknown> {
  return typeof req.body === 'object' && req.body !== null ? (req.body as Record<string, unknown>) : {};
}

/** Every puzzle in the data folder, as selection sees them, plus a way to build one in full. */
async function loadPuzzles(root: string) {
  const [files, attempts] = await Promise.all([allGamePuzzles(root), readAttempts(root)]);
  const lichess = readLichess(root);
  const you = yourNames(files);
  const refs: PuzzleRef[] = [];
  const builders = new Map<string, () => Puzzle>();
  for (const file of files) {
    for (const p of file.puzzles) {
      const full = fromGame(file, p, you);
      refs.push({
        id: full.id,
        source: 'game',
        rating: null,
        themes: p.themes,
        you: full.game!.you,
        // Missed = you played something else; a game that ended right there (resigned, flagged) wasn't a miss.
        missed: full.game!.you === 'solver' && !p.found && p.played !== null,
      });
      builders.set(full.id, () => full);
    }
  }
  for (const row of lichess) {
    const id = `lichess:${row.id}`;
    refs.push({ id, source: 'lichess', rating: row.rating, themes: row.themes, you: null, missed: false });
    builders.set(id, () => fromLichess(row));
  }
  return {
    refs,
    attempts,
    you,
    puzzle(id: string): Puzzle {
      const build = builders.get(id);
      if (!build) throw new StoreError(`No puzzle "${id}"`, 'NOT_FOUND');
      return build();
    },
  };
}

export function registerPuzzleRoutes(router: Router, root: string, registry: EngineRegistry, cfg: PuzzlesConfig): void {
  const scan = new PuzzleScan(root, registry, cfg);
  const lichessImport = new LichessImport(root, cfg);

  router.get('/puzzles/stats', async (_req, res) => {
    const all = await loadPuzzles(root);
    res.json({ ...puzzleStats(all.refs, all.attempts), you: [...all.you] });
  });

  /** The next puzzle to solve: `source`, `side`, `theme`, `mode` (new | review), `exclude`. */
  router.get('/puzzles/next', async (req, res) => {
    const all = await loadPuzzles(root);
    const rating = replayRating(all.attempts);
    const pick = pickNext(all.refs, all.attempts, rating.rating, parsePick(query(req)));
    res.json({ ...pick, puzzle: pick.id ? all.puzzle(pick.id) : null, rating });
  });

  // ---- finding puzzles in your games -------------------------------------

  router.get('/puzzles/scan', async (_req, res) => {
    const plan = await scanPlan(root);
    res.json({ job: scan.status(), games: { eligible: plan.eligible, scanned: plan.scanned, due: plan.due.length }, workers: cfg.workers });
  });

  router.post('/puzzles/scan', async (_req, res) => {
    res.status(202).json({ job: await scan.start() });
  });

  router.delete('/puzzles/scan', (_req, res) => {
    res.json({ job: scan.stop() });
  });

  // ---- importing Lichess puzzles ------------------------------------------

  router.get('/puzzles/lichess', (_req, res) => {
    res.json({ job: lichessImport.status(), puzzles: readLichess(root).length });
  });

  /** `{ count, minRating, maxRating, themes }` — adds that many new puzzles to the data folder's set. */
  router.post('/puzzles/lichess', (req, res) => {
    res.status(202).json({ job: lichessImport.start(body(req)) });
  });

  router.delete('/puzzles/lichess', (_req, res) => {
    res.json({ job: lichessImport.stop() });
  });

  // ---- attempts -------------------------------------------------------------

  /** Record one attempt: `{ puzzle, solved, hints, shown, ms }`. A puzzle id, or `endgame:<slug>`. */
  router.post('/puzzles/attempts', async (req, res) => {
    const b = body(req);
    const id = typeof b.puzzle === 'string' ? b.puzzle : '';
    const count = (v: unknown, name: string, max: number) => {
      if (v === undefined || v === null) return 0;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > max) throw new BadRequest(`"${name}" must be a whole number from 0 to ${max}`);
      return v;
    };
    if (typeof b.solved !== 'boolean') throw new BadRequest('"solved" must be true or false');
    const all = await loadPuzzles(root);
    let puzzle: Pick<Puzzle, 'id' | 'source' | 'rating' | 'ratingDeviation'>;
    if (id.startsWith('endgame:')) {
      readEndgame(root, id.slice('endgame:'.length));
      puzzle = { id, source: 'game', rating: null, ratingDeviation: null };
    } else {
      puzzle = all.puzzle(id);
    }
    const rated = !id.startsWith('endgame:') && isRated(puzzle, all.attempts);
    const attempt: Attempt = {
      puzzle: id,
      at: new Date().toISOString(),
      solved: b.solved,
      hints: count(b.hints, 'hints', 50),
      shown: b.shown === true,
      ms: count(b.ms, 'ms', 24 * 3_600_000),
      rated,
      puzzleRating: rated ? puzzle.rating : null,
      puzzleRd: rated ? puzzle.ratingDeviation : null,
    };
    const before = replayRating(all.attempts);
    await appendAttempt(root, attempt);
    const after = replayRating([...all.attempts, attempt]);
    res.status(201).json({ attempt, rating: { before, after, change: after.rating - before.rating } });
  });

  // ---- one game's puzzles, one puzzle ---------------------------------------

  /** The puzzles found in one game (empty when it hasn't been scanned or had none). */
  router.get('/puzzles/game/:id', async (req, res) => {
    const id = param(req, 'id');
    const file = readGamePuzzles(root, id);
    if (!file) {
      res.json({ game: id, scanned: false, puzzles: [] });
      return;
    }
    const you = yourNames(await allGamePuzzles(root));
    res.json({ game: id, scanned: true, scannedAt: file.scannedAt, puzzles: file.puzzles.map((p) => fromGame(file, p, you)) });
  });

  router.get('/puzzles/:id', async (req, res) => {
    const all = await loadPuzzles(root);
    const id = param(req, 'id');
    res.json({ puzzle: all.puzzle(id), attempts: all.attempts.filter((a) => a.puzzle === id) });
  });

  // ---- endgames ---------------------------------------------------------------

  router.get('/endgames', async (_req, res) => {
    const endgames = listEndgames(root);
    const attempts = await readAttempts(root);
    res.json(
      endgames.map((e) => {
        const mine = attempts.filter((a) => a.puzzle === `endgame:${e.id}`);
        return { ...e, attempts: mine.length, solved: mine.filter((a) => a.solved).length, last: mine.at(-1)?.at ?? null };
      }),
    );
  });

  router.get('/endgames/:id', (req, res) => {
    res.json(readEndgame(root, param(req, 'id')));
  });
}

