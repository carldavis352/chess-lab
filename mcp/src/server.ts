import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  gid,
  type AnalysisState,
  type Api,
  type EngineInfo,
  type GameDetail,
  type GameSummary,
  type ImportResult,
  type OpeningStats,
  type PositionAnalysis,
  type PositionInfo,
  type Question,
  type Review,
} from './api.js';
import {
  formatEngines,
  formatGame,
  formatGameList,
  formatImport,
  formatKeyMoments,
  formatOpenings,
  formatPosition,
  formatPositionAnalysis,
  formatQuestions,
  formatSummary,
} from './format.js';

/**
 * The chess MCP server: Claude's view of the chess app. Every tool is a thin
 * call to the chess server's HTTP API plus text formatting — the server owns
 * the data folder and the engines.
 *
 * What it is for: reviewing the user's games with an engine at hand, answering
 * the questions they pin to positions in the UI, and comparing games and
 * openings. Claude does the explaining; Stockfish does the calculating. A claim
 * about a position should rest on an engine line, not on recall.
 */

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });

const REVIEW_GUIDE = `Write the review for a club player who wants to improve, in Markdown:
## Summary — who stood better when and why, in two or three sentences; the result and how it came about.
## Opening — what was played, where it left book or the plan went wrong (name the opening if known).
## Key moments — the turning point and the costly mistakes, each as "**N. Move?** — what it allowed, what was better and WHY (the idea, not just the move)". Quote engine lines from analyze_position/analyze_game; never assert an evaluation the engine did not give.
## Patterns — recurring themes (loose pieces, king safety, trading when behind, time trouble if clocks show it).
## Takeaways — 2–4 concrete, generalisable lessons, each one line.
Keep it under ~600 words. Explain ideas in words; the engine supplies the moves.`;

async function resolvePosition(
  api: Api,
  args: { game?: string; ply?: number; fen?: string; moves?: string[] },
): Promise<{ fen?: string; moves: string[]; variant?: string }> {
  if (args.game) {
    const game = await api.get<GameDetail>(`/games/${gid(args.game)}`);
    const ply = args.ply ?? game.moves.length;
    if (ply > game.moves.length) throw new Error(`Game ${args.game} has only ${game.moves.length} plies.`);
    return {
      fen: game.startFen,
      moves: [...game.moves.slice(0, ply).map((m) => m.uci), ...(args.moves ?? [])],
      variant: game.variant,
    };
  }
  return { fen: args.fen, moves: args.moves ?? [] };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createServer(api: Api): McpServer {
  const server = new McpServer({ name: 'chess', version: '0.1.0' });

  const positionArgs = {
    game: z.string().optional().describe('Game id (from list_games). With ply, picks a position from that game.'),
    ply: z.number().int().min(0).optional().describe('Half-moves from the start of the game: 0 = start, N = after the Nth move. Defaults to the final position.'),
    fen: z.string().optional().describe('A FEN to start from instead of a game. Defaults to the normal start position.'),
    moves: z
      .array(z.string())
      .optional()
      .describe('Moves to play on from that position first, SAN ("Nf3") or UCI ("g1f3") — to explore a line.'),
  };

  server.registerTool(
    'list_engines',
    {
      title: 'List chess engines',
      description: 'The installed UCI engines (Stockfish, and any others configured) and their difficulty levels.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      const { engines } = await api.get<{ engines: EngineInfo[] }>('/engines');
      return text(formatEngines(engines));
    },
  );

  server.registerTool(
    'list_games',
    {
      title: 'List games',
      description: "Games in the user's library, newest first: id, date, players, result, opening, and whether each is analysed/reviewed.",
      inputSchema: {
        player: z.string().optional().describe('Only games this player played (exact name, any case).'),
        query: z.string().optional().describe('Free-text filter over players, event, opening, ECO, date.'),
        limit: z.number().int().min(1).max(500).optional().describe('Most games to list (default 40).'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ player, query, limit }) => {
      const params = new URLSearchParams();
      if (player) params.set('player', player);
      if (query) params.set('q', query);
      const games = await api.get<GameSummary[]>(`/games${params.size ? `?${params}` : ''}`);
      return text(formatGameList(games.slice(0, limit ?? 40), games.length));
    },
  );

  server.registerTool(
    'get_game',
    {
      title: 'Get a game',
      description:
        'One game in full: headers, the numbered move list (with evals and ?!/?/?? marks once analysed), engine summary, key moments, questions asked about it, and any saved review.',
      inputSchema: {
        id: z.string().describe('Game id from list_games.'),
        include_pgn: z.boolean().optional().describe('Also return the raw PGN (with variations and comments).'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ id, include_pgn }) => {
      const [game, state, questions] = await Promise.all([
        api.get<GameDetail>(`/games/${gid(id)}`),
        api.get<AnalysisState>(`/games/${gid(id)}/analysis`),
        api.get<Question[]>(`/questions?game=${gid(id)}`),
      ]);
      let review: string | null = null;
      if (game.reviewed) review = (await api.get<Review>(`/games/${gid(id)}/review`)).markdown;
      const out = formatGame(game, state.analysis, state.status, review, questions);
      return text(include_pgn ? `${out}\n\n## PGN\n\`\`\`\n${game.pgn}\n\`\`\`` : out);
    },
  );

  server.registerTool(
    'get_position',
    {
      title: 'Get a position',
      description: 'A position as a drawn board, FEN, side to move and legal moves — from a game at a given ply, or a FEN plus moves.',
      inputSchema: positionArgs,
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      if (args.game && !args.moves?.length) {
        const ply = args.ply === undefined ? '' : `?ply=${args.ply}`;
        return text(formatPosition(await api.get<PositionInfo>(`/games/${gid(args.game)}/position${ply}`)));
      }
      const p = await resolvePosition(api, args);
      return text(formatPosition(await api.post<PositionInfo>('/position', p)));
    },
  );

  server.registerTool(
    'analyze_position',
    {
      title: 'Analyse a position with the engine',
      description:
        "Ask the engine (full strength) for the best lines in a position. Evals are from White's side: +1.00 ≈ a pawn up for White, #3 = White mates in 3. Use it to check every claim you make about a position, and to explore 'what if' lines via moves.",
      inputSchema: {
        ...positionArgs,
        multipv: z.number().int().min(1).max(8).optional().describe('How many alternative lines (default 3).'),
        depth: z.number().int().min(1).max(40).optional().describe('Search depth (default from config, ~18). Deeper is slower.'),
        engine: z.string().optional().describe('Engine id from list_engines (default: the analysis engine).'),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const p = await resolvePosition(api, args);
      const result = await api.post<PositionAnalysis>('/analyse', { ...p, multipv: args.multipv, depth: args.depth, engine: args.engine });
      return text(formatPositionAnalysis(result));
    },
  );

  server.registerTool(
    'analyze_game',
    {
      title: 'Analyse a whole game',
      description:
        "Run (or fetch) the engine's move-by-move analysis of a game: per-side accuracy and centipawn loss, and every inaccuracy/mistake/blunder with the better move. Judgements follow Lichess's win-probability thresholds. Long games take a minute or two; if it is still running when this returns, call it again.",
      inputSchema: {
        id: z.string().describe('Game id from list_games.'),
        depth: z.number().int().min(4).max(30).optional().describe('Search depth per position (default from config, ~18).'),
        engine: z.string().optional().describe('Engine id (default: the analysis engine).'),
        refresh: z.boolean().optional().describe('Re-run even if an up-to-date analysis exists.'),
        wait_seconds: z.number().int().min(0).max(110).optional().describe('How long to wait for a running analysis (default 50).'),
      },
    },
    async ({ id, depth, engine, refresh, wait_seconds }) => {
      let state = await api.get<AnalysisState>(`/games/${gid(id)}/analysis`);
      const wantsRun = refresh || state.status === 'none' || state.status === 'stale' || state.status === 'error';
      if (wantsRun && state.status !== 'running') state = await api.post<AnalysisState>(`/games/${gid(id)}/analysis`, { depth, engine });
      const deadline = Date.now() + (wait_seconds ?? 50) * 1000;
      while (state.status === 'running' && Date.now() < deadline) {
        await sleep(1500);
        state = await api.get<AnalysisState>(`/games/${gid(id)}/analysis`);
      }
      if (state.status === 'running') {
        const j = state.job;
        return text(`Still analysing: ${j?.done ?? 0}/${j?.total ?? '?'} positions at depth ${j?.depth ?? '?'}. Call analyze_game again to collect the result.`);
      }
      if (state.status === 'error') return text(`Analysis failed: ${state.job?.error ?? 'unknown error'}`);
      if (!state.analysis) return text('No analysis available.');
      const game = await api.get<GameSummary>(`/games/${gid(id)}`);
      return text(`${formatSummary(state.analysis, game)}\n\n## Key moments\n${formatKeyMoments(state.analysis)}\n\nCall get_game for the full annotated move list.`);
    },
  );

  server.registerTool(
    'engine_move',
    {
      title: 'What would a level play?',
      description:
        "The move an engine plays at a given difficulty level in a position — e.g. 'what would a ~1500 play here'. Levels come from list_engines. For the objectively best move use analyze_position instead.",
      inputSchema: {
        ...positionArgs,
        level: z.string().describe('Level id from list_engines, e.g. "elo-1500", "easy", "max".'),
        engine: z.string().optional().describe('Engine id (default: the analysis engine).'),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const p = await resolvePosition(api, args);
      const r = await api.post<{ san: string; uci: string; eval: { cp: number | null; mate: number | null } | null }>('/move', {
        ...p,
        level: args.level,
        engine: args.engine,
      });
      return text(`${args.level} plays ${r.san} (${r.uci}).`);
    },
  );

  server.registerTool(
    'import_pgn',
    {
      title: 'Import PGN',
      description: 'Add one or more games (PGN text, e.g. a chess.com or Lichess export) to the library. Duplicates are skipped.',
      inputSchema: { pgn: z.string().describe('PGN text; may hold many games.') },
    },
    async ({ pgn }) => text(formatImport(await api.post<ImportResult>('/games', { pgn }))),
  );

  server.registerTool(
    'get_review',
    {
      title: 'Get a saved review',
      description: 'The written review saved for a game, if any.',
      inputSchema: { id: z.string().describe('Game id.') },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const r = await api.get<Review>(`/games/${gid(id)}/review`);
      return text(`Review of \`${id}\` by ${r.coach ?? 'unknown'} (${r.date?.slice(0, 10) ?? 'undated'}):\n\n${r.markdown}`);
    },
  );

  server.registerTool(
    'save_review',
    {
      title: 'Save a game review',
      description: `Save a written review of a game to the data folder; it appears in the app's Review panel. An existing review is never replaced unless overwrite is true — only overwrite when the user asked for a new review.\n\n${REVIEW_GUIDE}`,
      inputSchema: {
        id: z.string().describe('Game id.'),
        markdown: z.string().describe('The review, Markdown.'),
        overwrite: z.boolean().optional().describe('Replace an existing review.'),
      },
    },
    async ({ id, markdown, overwrite }) => {
      await api.put<Review>(`/games/${gid(id)}/review`, { markdown, overwrite, coach: 'claude' });
      return text(`Saved the review of \`${id}\`. It shows in the app's Review panel on refresh.`);
    },
  );

  server.registerTool(
    'list_questions',
    {
      title: 'List questions',
      description: 'Questions the user pinned to positions in the app ("why not Nxe5 here?"), with the position. Open ones are waiting for an answer.',
      inputSchema: {
        status: z.enum(['open', 'answered', 'all']).optional().describe('Default open.'),
        game: z.string().optional().describe('Only questions about this game.'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ status, game }) => {
      const params = new URLSearchParams();
      if ((status ?? 'open') !== 'all') params.set('status', status ?? 'open');
      if (game) params.set('game', game);
      return text(formatQuestions(await api.get<Question[]>(`/questions${params.size ? `?${params}` : ''}`)));
    },
  );

  server.registerTool(
    'answer_question',
    {
      title: 'Answer a question',
      description:
        'Answer a question the user asked about a position. Look at the position (get_position) and check the engine (analyze_position) first; explain the idea in words, cite the engine line, keep it to a few short paragraphs of Markdown. Each question is answered once.',
      inputSchema: {
        id: z.string().describe('Question id from list_questions.'),
        answer: z.string().describe('The answer, Markdown.'),
      },
    },
    async ({ id, answer }) => {
      await api.post<Question>(`/questions/${encodeURIComponent(id)}/answer`, { answer, coach: 'claude' });
      return text(`Answered \`${id}\`. The answer shows in the app on refresh.`);
    },
  );

  server.registerTool(
    'opening_report',
    {
      title: 'Results by opening',
      description: "A player's results grouped by opening (from the PGN's Opening/ECO headers) — to spot which openings and strategies work for them and which do not.",
      inputSchema: { player: z.string().optional().describe('Player name as it appears in the PGNs. Omit for all games.') },
      annotations: { readOnlyHint: true },
    },
    async ({ player }) => {
      const s = await api.get<OpeningStats>(`/stats/openings${player ? `?player=${encodeURIComponent(player)}` : ''}`);
      return text(formatOpenings(s));
    },
  );

  server.registerPrompt(
    'review-game',
    {
      title: 'Review a game',
      description: 'Analyse a game with the engine and write a review into the app.',
      argsSchema: { id: z.string().describe('Game id (from list_games).') },
    },
    ({ id }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Review chess game \`${id}\` with the chess tools.\n\n1. get_game, then analyze_game (wait for it to finish).\n2. For the turning point and each mistake or blunder, get_position at that ply and analyze_position to understand what the better move achieves; explore a candidate line with moves if it helps.\n3. Answer any open questions on this game with answer_question.\n4. save_review (do not overwrite an existing review unless I asked for a new one).\n\n${REVIEW_GUIDE}`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'answer-questions',
    {
      title: 'Answer my chess questions',
      description: 'Answer every open question pinned to a position in the app.',
    },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: 'Use list_questions to find my open chess questions. For each: get_position, analyze_position (and explore the line I asked about with moves), then answer_question — explain the idea in plain words and cite the engine line that proves it.',
          },
        },
      ],
    }),
  );

  return server;
}
