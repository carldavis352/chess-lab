/**
 * The chess server's HTTP API, as the MCP tools use it. The MCP server never
 * touches the data folder itself: the chess server is the one writer, and the one
 * place engines run.
 */

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface Api {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
  put<T>(path: string, body: unknown): Promise<T>;
}

export function createApi(baseUrl: string, fetchImpl: typeof fetch = fetch): Api {
  const base = baseUrl.replace(/\/+$/, '');
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(`${base}/api/chess${path}`, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new ApiError(
        `Chess Lab at ${base} is not reachable (${(err as Error).message}). ` +
          'Start Chess Lab, then try again.',
        0,
      );
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON body: reported below */
    }
    if (!res.ok) {
      const message = (data as { error?: string } | null)?.error ?? `${res.status} ${res.statusText}`;
      throw new ApiError(message, res.status);
    }
    return data as T;
  }
  return {
    get: (path) => call('GET', path),
    post: (path, body) => call('POST', path, body),
    put: (path, body) => call('PUT', path, body),
  };
}

/** Path segment for a game id (ids may hold spaces and `@`). */
export const gid = (id: string) => encodeURIComponent(id);

// ---- response shapes (the parts the tools read) ---------------------------

export interface Evaluation {
  cp: number | null;
  mate: number | null;
}

export interface Level {
  id: string;
  label: string;
  elo: number | null;
  blurb: string;
}

export interface EngineInfo {
  id: string;
  name: string;
  available: boolean;
  error: string | null;
  version: string | null;
  chess960: boolean;
  levels: Level[];
}

export interface GameSummary {
  id: string;
  white: string | null;
  black: string | null;
  whiteElo: string | null;
  blackElo: string | null;
  result: string;
  date: string | null;
  event: string | null;
  link: string | null;
  eco: string | null;
  opening: string | null;
  timeControl: string | null;
  termination: string | null;
  variant: string;
  plies: number;
  analysed: boolean;
  reviewed: boolean;
  questions: { open: number; answered: number };
}

export interface MoveRecord {
  ply: number;
  moveNumber: number;
  color: 'white' | 'black';
  san: string;
  uci: string;
  comments: string[];
}

export interface GameDetail extends GameSummary {
  pgn: string;
  startFen: string;
  moves: MoveRecord[];
  error: string | null;
}

export interface PositionEval {
  ply: number;
  evalText: string;
  whiteWin: number;
  best: string | null;
  pv: string[];
  terminal: string | null;
}

export interface MoveAnalysis {
  ply: number;
  moveNumber: number;
  color: 'white' | 'black';
  san: string;
  winBefore: number;
  winAfter: number;
  lost: number;
  judgement: 'best' | 'good' | 'inaccuracy' | 'mistake' | 'blunder';
  best: string | null;
  bestLine: string[];
  note: string | null;
}

export interface SideSummary {
  accuracy: number;
  acpl: number;
  best: number;
  inaccuracies: number;
  mistakes: number;
  blunders: number;
}

export interface GameAnalysis {
  engine: string;
  engineVersion: string | null;
  depth: number;
  analysedAt: string;
  positions: PositionEval[];
  moves: MoveAnalysis[];
  summary: Record<'white' | 'black', SideSummary>;
  turningPoint: number | null;
}

export interface AnalysisState {
  status: 'none' | 'running' | 'error' | 'done' | 'stale';
  job: { done: number; total: number; error: string | null; depth: number; engine: string } | null;
  analysis: GameAnalysis | null;
}

export interface PositionInfo {
  fen: string;
  board: string;
  turn: 'white' | 'black';
  moveNumber: number;
  check: boolean;
  status: string | null;
  legalMoves: string[];
  chess960: boolean;
  line: string[];
  game?: string;
  ply?: number;
  plies?: number;
  lastMove?: string | null;
  nextMove?: string | null;
  comments?: string[];
  eval?: { text: string; best: string | null; line: string[]; depth: number } | null;
}

export interface EngineLine {
  rank: number;
  evalText: string;
  depth: number;
  text: string;
}

export interface PositionAnalysis {
  engine: string;
  version: string | null;
  fen: string;
  depth: number;
  board: string;
  line: string[];
  lines: EngineLine[];
}

export interface Review {
  game: string;
  date: string | null;
  coach: string | null;
  markdown: string;
}

export interface Question {
  id: string;
  game: string | null;
  ply: number | null;
  fen: string;
  lastMove: string | null;
  asked: string;
  status: 'open' | 'answered';
  question: string;
  answer: string | null;
}

export interface ImportResult {
  imported: { id: string; white: string | null; black: string | null; date: string | null }[];
  duplicates: { id: string }[];
  rejected: { index: number; reason: string }[];
}

export interface OpeningStats {
  player: string | null;
  games: number;
  openings: {
    opening: string;
    eco: string | null;
    count: number;
    score: number | null;
    white: { wins: number; draws: number; losses: number };
    black: { wins: number; draws: number; losses: number };
    games: string[];
  }[];
}
