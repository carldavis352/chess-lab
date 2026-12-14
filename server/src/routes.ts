import { isLocal } from './platform/guard.js';
import { Router, type Request } from 'express';
import { fenOf, INITIAL_FEN, legalSans, terminalStatus, textBoard } from './chess/position.js';
import { dataRoot, type Config } from './config.js';
import type { GameAnalysis } from './engine/analyse.js';
import { coachMove } from './engine/coach.js';
import { askCoach } from './assistants/answer.js';
import { parseChatRequest } from './assistants/chat.js';
import type { Assistants } from './assistants/registry.js';
import type { EngineRegistry } from './engine/registry.js';
import { analysePosition, engineMove, prepareLine, type EngineClock } from './engine/search.js';
import { BadRequest } from './errors.js';
import { AnalysisJobs } from './jobs.js';
import { LiveAnalysis } from './live.js';
import { registerPuzzleRoutes } from './puzzles/routes.js';
import { playerRating } from './rating.js';
import { StoreError } from './platform/pathSafety.js';
import {
  answerQuestion,
  appendChat,
  askQuestion,
  continueGame,
  gameHeaders,
  importPgn,
  listGames,
  listQuestions,
  readAnalysis,
  readChat,
  readGame,
  readQuestion,
  readReview,
  saveReview,
  type GameSummary,
} from './store.js';

/** Read a route param as a plain string (Express 5 widens the param type). */
function p(req: Request, name: string): string {
  const v = (req.params as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(v) ? (v[0] ?? '') : (v ?? '');
}

function q(req: Request, name: string): string | undefined {
  const v = (req.query as Record<string, unknown>)[name];
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function body(req: Request): Record<string, unknown> {
  return typeof req.body === 'object' && req.body !== null ? (req.body as Record<string, unknown>) : {};
}

function stringList(v: unknown, what: string): string[] {
  if (v === undefined || v === null) return [];
  if (typeof v === 'string') return v.split(/[\s,]+/).filter(Boolean);
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v as string[];
  throw new BadRequest(`"${what}" must be a list of moves`);
}

function optionalInt(v: unknown, what: string): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new BadRequest(`"${what}" must be a non-negative integer`);
  return n;
}

/** A timed game's engine clock, `{ ms, incMs }`; absent for an unlimited game. */
function engineClock(v: unknown): EngineClock | undefined {
  if (v === undefined || v === null) return undefined;
  const c = v as Record<string, unknown>;
  if (typeof v !== 'object' || !Number.isFinite(c.ms) || !Number.isFinite(c.incMs) || Number(c.ms) < 0 || Number(c.incMs) < 0) {
    throw new BadRequest('"clock" must be { ms, incMs }: the engine time left and increment in milliseconds');
  }
  return { ms: Number(c.ms), incMs: Number(c.incMs) };
}

function optionalString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** A position as the MCP and the client want to see it. */
function describePosition(fen: string, moves: string[], variant?: string) {
  const line = prepareLine(fen, moves, variant);
  const pos = line.pos;
  return {
    fen: fenOf(pos),
    board: textBoard(pos),
    turn: pos.turn,
    moveNumber: pos.fullmoves,
    check: pos.isCheck(),
    status: terminalStatus(pos),
    legalMoves: legalSans(pos),
    chess960: line.chess960,
    line: line.sans,
  };
}

function matchesPlayer(g: GameSummary, player: string): boolean {
  const n = player.toLowerCase();
  return g.white?.toLowerCase() === n || g.black?.toLowerCase() === n;
}

/** What this computer offers, whether or not a data folder has been chosen: engines and coaches. */
export function machineRoutes(router: Router, registry: EngineRegistry, assistants: Assistants): void {
  router.get('/engines', async (req, res) => {
    // Where an engine is installed often names the user, so other devices aren't told.
    const local = isLocal(req);
    const engines = (await registry.list()).map((e) => (local ? e : { ...e, path: '', error: e.error && 'could not be started' }));
    res.json({ engines, analysisEngine: engines.length ? registry.defaultAnalysisEngine() : null, analysisDepth: registry.analysisDepth });
  });

  /** The coaches: local models, a configured API, the AI CLIs, and Stockfish's own explanations. */
  router.get('/assistants', async (_req, res) => {
    res.json({ assistants: await assistants.list() });
  });
}

/** Everything under `/api/chess`. The data folder is re-read on every request. */
export function chessRouter(config: Config, registry: EngineRegistry, assistants: Assistants): Router {
  const router = Router();
  const root = dataRoot(config);
  const jobs = new AnalysisJobs(root, registry);
  const live = new LiveAnalysis(registry);

  machineRoutes(router, registry, assistants);

  // ---- the player's rating (Play-page games without help; see rating.ts) ---

  router.get('/rating', async (_req, res) => {
    res.json(playerRating(await gameHeaders(root)));
  });

  // ---- games -------------------------------------------------------------

  router.get('/games', async (req, res) => {
    let games = await listGames(root);
    const player = q(req, 'player');
    if (player) games = games.filter((g) => matchesPlayer(g, player));
    const text = q(req, 'q')?.toLowerCase();
    if (text) {
      games = games.filter((g) =>
        [g.white, g.black, g.event, g.opening, g.eco, g.date, g.id].some((v) => v?.toLowerCase().includes(text)),
      );
    }
    res.json(games);
  });

  router.post('/games', async (req, res) => {
    const result = await importPgn(root, body(req).pgn as string);
    res.status(result.imported.length > 0 ? 201 : 200).json(result);
  });

  /** Save a resumed (unfinished) game over its own file. */
  router.put('/games/:id', (req, res) => {
    res.json(continueGame(root, p(req, 'id'), body(req).pgn as string));
  });

  router.get('/games/:id', (req, res) => {
    res.json(readGame(root, p(req, 'id')));
  });

  /** One position of a game: ply 0 is the start, ply N is after the Nth move. */
  router.get('/games/:id/position', (req, res) => {
    const game = readGame(root, p(req, 'id'));
    if (game.error && game.moves.length === 0) throw new BadRequest(game.error);
    const ply = optionalInt(q(req, 'ply'), 'ply') ?? game.moves.length;
    if (ply > game.moves.length) throw new BadRequest(`The game has ${game.moves.length} plies; ply ${ply} does not exist`);
    const described = describePosition(game.startFen, game.moves.slice(0, ply).map((m) => m.uci), game.variant);
    const analysis = readAnalysis<GameAnalysis>(root, game.id);
    const evaluated = analysis?.movesKey === game.movesKey ? analysis.positions[ply] : undefined;
    const move = ply > 0 ? game.moves[ply - 1]! : null;
    res.json({
      game: game.id,
      ply,
      plies: game.moves.length,
      lastMove: move ? `${move.moveNumber}${move.color === 'white' ? '.' : '...'} ${move.san}` : null,
      comments: move?.comments ?? [],
      nextMove: game.moves[ply]?.san ?? null,
      eval: evaluated ? { text: evaluated.evalText, best: evaluated.best, line: evaluated.pv, depth: evaluated.depth } : null,
      ...described,
    });
  });

  router.get('/games/:id/analysis', (req, res) => {
    res.json(jobs.state(p(req, 'id')));
  });

  router.post('/games/:id/analysis', (req, res) => {
    const b = body(req);
    const state = jobs.start(p(req, 'id'), { engine: optionalString(b.engine), depth: optionalInt(b.depth, 'depth') });
    res.status(202).json(state);
  });

  /** The game's saved coach-chat conversation, oldest first. */
  router.get('/games/:id/chat', (req, res) => {
    const id = p(req, 'id');
    res.json({ game: id, entries: readChat(root, id) });
  });

  router.get('/games/:id/review', (req, res) => {
    const id = p(req, 'id');
    readGame(root, id);
    const review = readReview(root, id);
    if (!review) throw new StoreError(`Game "${id}" has no review yet`, 'NOT_FOUND');
    res.json(review);
  });

  router.put('/games/:id/review', (req, res) => {
    res.json(saveReview(root, p(req, 'id'), body(req)));
  });

  // ---- questions ---------------------------------------------------------

  router.get('/questions', (req, res) => {
    res.json(listQuestions(root, { game: q(req, 'game'), status: q(req, 'status') }));
  });

  router.post('/questions', (req, res) => {
    res.status(201).json(askQuestion(root, body(req)));
  });

  router.get('/questions/:id', (req, res) => {
    res.json(readQuestion(root, p(req, 'id')));
  });

  router.post('/questions/:id/answer', (req, res) => {
    res.json(answerQuestion(root, p(req, 'id'), body(req)));
  });

  // ---- positions and engines ---------------------------------------------

  router.post('/position', (req, res) => {
    const b = body(req);
    res.json(describePosition(optionalString(b.fen) ?? INITIAL_FEN, stringList(b.moves, 'moves'), optionalString(b.variant)));
  });

  router.post('/analyse', async (req, res) => {
    const b = body(req);
    const line = prepareLine(optionalString(b.fen) ?? INITIAL_FEN, stringList(b.moves, 'moves'), optionalString(b.variant));
    const result = await analysePosition(registry, line, {
      engine: optionalString(b.engine),
      multiPv: optionalInt(b.multipv, 'multipv'),
      depth: optionalInt(b.depth, 'depth'),
      moveTimeMs: optionalInt(b.moveTimeMs, 'moveTimeMs'),
    });
    res.json({ ...result, board: textBoard(line.pos), line: line.sans });
  });

  router.post('/move', async (req, res) => {
    const b = body(req);
    const engineId = optionalString(b.engine) ?? registry.defaultAnalysisEngine();
    const levelId = optionalString(b.level);
    if (!levelId) throw new BadRequest('"level" is required (see GET /api/chess/engines)');
    const level = await registry.level(engineId, levelId);
    const line = prepareLine(optionalString(b.fen) ?? INITIAL_FEN, stringList(b.moves, 'moves'), optionalString(b.variant));
    res.json(await engineMove(registry, line, engineId, level, engineClock(b.clock)));
  });

  router.get('/live', async (req, res) => {
    await live.handle(req, res);
  });

  // ---- play coach --------------------------------------------------------

  /** Judge one move the moment it is played: how much it cost, and why. */
  router.post('/coach/move', async (req, res) => {
    const b = body(req);
    const move = optionalString(b.move);
    if (!move) throw new BadRequest('"move" is required: the move just played, SAN or UCI');
    res.json(
      await coachMove(registry, {
        fen: optionalString(b.fen) ?? INITIAL_FEN,
        moves: stringList(b.moves, 'moves'),
        move,
        variant: optionalString(b.variant),
        engine: optionalString(b.engine),
        depth: optionalInt(b.depth, 'depth'),
        moveTimeMs: optionalInt(b.moveTimeMs, 'moveTimeMs'),
      }),
    );
  });

  // ---- coach chat --------------------------------------------------------

  /**
   * Ask one question about a position. Streams server-sent events: `status`
   * while Stockfish and the assistant work, then one `answer` or `error`.
   * Closing the request stops the assistant.
   */
  router.post('/assistants/:id/ask', async (req, res) => {
    const ask = parseChatRequest(body(req), INITIAL_FEN);
    const def = await assistants.choose(assistants.get(p(req, 'id')), body(req));
    prepareLine(ask.fen, ask.moves, ask.variant); // a bad position is a 400, before the stream starts
    // With `game`, the exchange is appended to that game's chat file once answered.
    const game = optionalString(body(req).game) ?? null;
    if (game) readChat(root, game); // an unknown game is a 404, before the stream starts
    const at = typeof body(req).at === 'string' ? (body(req).at as string).replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    const release = assistants.acquire();
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
      release();
    });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const send = (event: string, data: unknown) => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    try {
      const result = await askCoach(registry, def, ask, {
        tools: assistants.hasEngineTools(def) ? assistants.tools : null,
        timeoutMs: assistants.timeoutMs,
        signal: abort.signal,
        onStatus: (text) => send('status', { text }),
      });
      const { notes } = result;
      // An answer that was replaced is Stockfish's, and says so wherever it is kept.
      const by = result.check === 'replaced' ? { id: 'stockfish', name: 'Stockfish', effort: null } : def;
      let saveError: string | null = null;
      if (game) {
        try {
          const modelLabel = (await assistants.models(def)).find((m) => m.id === result.model)?.label ?? null;
          appendChat(root, game, {
            asked: new Date().toISOString(),
            at: at || 'at this position',
            fen: ask.fen,
            moves: ask.moves,
            variant: ask.variant ?? 'standard',
            question: ask.question,
            answer: result.answer,
            assistant: by.id,
            assistantName: by.name,
            model: result.model,
            modelLabel,
            effort: by.effort,
            ms: result.ms,
            engine: notes.engine,
            depth: notes.depth,
          });
        } catch (err) {
          saveError = err instanceof Error ? err.message : String(err);
        }
      }
      send('answer', {
        text: result.answer,
        assistant: by.id,
        assistantName: by.name,
        check: result.check,
        model: result.model,
        effort: by.effort,
        ms: result.ms,
        engine: notes.engine,
        depth: notes.depth,
        saved: game !== null && saveError === null,
        saveError,
      });
    } catch (err) {
      if (!abort.signal.aborted) send('error', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      release();
      res.end();
    }
  });

  // ---- puzzles and endgames ----------------------------------------------

  registerPuzzleRoutes(router, root, registry, config.puzzles);

  // ---- cross-game views --------------------------------------------------

  /** Results by opening — for one player when `player` is given. */
  router.get('/stats/openings', async (req, res) => {
    const player = q(req, 'player');
    let games = (await listGames(root)).filter((g) => g.variant === 'standard');
    if (player) games = games.filter((g) => matchesPlayer(g, player));
    type Tally = { wins: number; draws: number; losses: number };
    const blank = (): Tally => ({ wins: 0, draws: 0, losses: 0 });
    const rows = new Map<string, { opening: string; eco: string | null; games: string[]; white: Tally; black: Tally }>();
    for (const g of games) {
      const name = g.opening ?? (g.eco ? `ECO ${g.eco}` : 'Unknown opening');
      const row = rows.get(name) ?? { opening: name, eco: g.eco, games: [], white: blank(), black: blank() };
      row.games.push(g.id);
      const side = player ? (g.white?.toLowerCase() === player.toLowerCase() ? 'white' : 'black') : 'white';
      const tally = row[side];
      if (g.result === '1/2-1/2') tally.draws++;
      else if ((g.result === '1-0') === (side === 'white') && g.result !== '*') tally.wins++;
      else if (g.result !== '*') tally.losses++;
      rows.set(name, row);
    }
    const openings = [...rows.values()]
      .map((r) => {
        const all = [r.white, r.black].reduce((a, t) => ({ wins: a.wins + t.wins, draws: a.draws + t.draws, losses: a.losses + t.losses }), blank());
        const decided = all.wins + all.draws + all.losses;
        return { ...r, count: r.games.length, score: decided ? Math.round(((all.wins + all.draws / 2) / decided) * 100) : null };
      })
      .sort((a, b) => b.count - a.count || a.opening.localeCompare(b.opening));
    res.json({ player: player ?? null, games: games.length, openings });
  });

  return router;
}
