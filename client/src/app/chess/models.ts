import type { Evaluation, Judgement } from './logic/eval';

/** Shapes of the chess server's API (`/api/chess`). */

export interface Level {
  id: string;
  label: string;
  elo: number | null;
  blurb: string;
}

export interface EngineInfo {
  id: string;
  name: string;
  path: string;
  detected: boolean;
  available: boolean;
  error: string | null;
  version: string | null;
  chess960: boolean;
  multiPv: boolean;
  levels: Level[];
}

export interface EnginesResponse {
  engines: EngineInfo[];
  analysisEngine: string | null;
  analysisDepth: number;
}

export interface GameSummary {
  id: string;
  white: string | null;
  black: string | null;
  whiteElo: string | null;
  blackElo: string | null;
  result: string;
  date: string | null;
  /** Start time "HH:MM:SS", when the PGN records one. */
  time: string | null;
  event: string | null;
  site: string | null;
  link: string | null;
  eco: string | null;
  opening: string | null;
  timeControl: string | null;
  termination: string | null;
  variant: 'standard' | 'chess960' | 'unsupported';
  plies: number;
  analysed: boolean;
  reviewed: boolean;
  questions: { open: number; answered: number };
}

export interface GameDetail extends GameSummary {
  headers: Record<string, string>;
  pgn: string;
  startFen: string;
  error: string | null;
  movesKey: string;
}

export interface ImportResult {
  imported: { id: string; white: string | null; black: string | null; date: string | null }[];
  duplicates: { id: string }[];
  rejected: { index: number; reason: string }[];
}

export interface PositionEval {
  ply: number;
  fen: string;
  eval: Evaluation;
  evalText: string;
  whiteWin: number;
  depth: number;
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
  accuracy: number;
  judgement: Judgement;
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
  job: { engine: string; depth: number; done: number; total: number; error: string | null } | null;
  analysis: GameAnalysis | null;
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
  /** UCI moves from the game's start to the position. */
  moves: string[];
  asked: string;
  status: 'open' | 'answered';
  question: string;
  answer: string | null;
  answered: string | null;
  coach: string | null;
}

export interface EngineLine {
  rank: number;
  eval: Evaluation;
  evalText: string;
  depth: number;
  san: string[];
  text: string;
  uci: string[];
}

export interface LiveUpdate {
  fen: string;
  engine: string;
  version: string | null;
  depth: number;
  nodes: number | null;
  nps: number | null;
  lines: EngineLine[];
  /** True on the final update (depth cap reached). */
  done: boolean;
}

export interface EngineMove {
  uci: string;
  san: string;
  eval: Evaluation | null;
}

// ---- puzzles and endgames ------------------------------------------------

export interface Puzzle {
  /** `lichess:<PuzzleId>` or `game:<game-id>:<ply>`. */
  id: string;
  source: 'game' | 'lichess';
  /** The position before the opponent's move that sets the puzzle. */
  fen: string;
  /** UCI (castling as king takes rook): the opponent's move, then solution and replies. */
  moves: string[];
  solver: 'white' | 'black';
  variant: 'standard' | 'chess960';
  rating: number | null;
  ratingDeviation: number | null;
  themes: string[];
  lichess: { id: string; gameUrl: string | null; popularity: number; plays: number; openings: string[] } | null;
  game: {
    id: string;
    white: string | null;
    black: string | null;
    date: string | null;
    ply: number;
    setup: string;
    played: string | null;
    found: boolean;
    you: 'solver' | 'opponent' | null;
    kind: 'mate' | 'advantage';
  } | null;
}

export interface PuzzleRating {
  rating: number;
  rd: number;
  provisional: boolean;
  games: number;
}

export interface NextPuzzle {
  id: string | null;
  reason: 'new' | 'review' | null;
  due: number;
  unseen: number;
  puzzle: Puzzle | null;
  rating: PuzzleRating;
}

export interface PuzzleAttempt {
  puzzle: string;
  at: string;
  solved: boolean;
  hints: number;
  shown: boolean;
  ms: number;
  rated: boolean;
}

export interface AttemptResult {
  attempt: PuzzleAttempt;
  rating: { before: PuzzleRating; after: PuzzleRating; change: number };
}

export interface ThemeStat {
  theme: string;
  puzzles: number;
  attempts: number;
  solved: number;
}

/** One game that moved your rating (GET /rating). */
export interface RatedGame {
  id: string;
  date: string | null;
  time: string | null;
  side: 'white' | 'black';
  opponent: string | null;
  opponentElo: number;
  result: string;
  /** 1 won, 0.5 drew, 0 lost. */
  score: number;
  before: number;
  after: number;
  change: number;
  provisional: boolean;
}

/** Your rating from Play-page games against rated levels without help (Glicko-2, Elo scale). */
export interface PlayerRating {
  rating: number;
  rd: number;
  provisional: boolean;
  games: number;
  wins: number;
  draws: number;
  losses: number;
  peak: number | null;
  /** Newest first. */
  history: RatedGame[];
  unrated: { assisted: number; untracked: number; 'unrated-level': number; 'set-up-position': number };
}

export interface PuzzleStats {
  rating: PuzzleRating;
  attempts: { total: number; solved: number; today: number; todaySolved: number; streak: number };
  due: number;
  pools: {
    games: { total: number; unseen: number; yours: number; theirs: number; missed: number };
    lichess: { total: number; unseen: number };
  };
  themes: ThemeStat[];
  recent: { puzzle: string; at: string; solved: boolean; rated: boolean; ratingAfter: number | null }[];
  you: string[];
}

export interface ScanState {
  job: {
    status: 'idle' | 'running' | 'stopping' | 'done' | 'stopped' | 'error';
    total: number;
    done: number;
    found: number;
    failed: number;
    current: string[];
    workers: number;
    startedAt: string | null;
    finishedAt: string | null;
    error: string | null;
  };
  games?: { eligible: number; scanned: number; due: number };
  workers?: number;
}

export interface LichessImportState {
  job: {
    status: 'idle' | 'running' | 'stopping' | 'done' | 'stopped' | 'error';
    rows: number;
    bytes: number;
    totalBytes: number | null;
    matched: number;
    added: number;
    startedAt: string | null;
    finishedAt: string | null;
    error: string | null;
    filter: { count: number; minRating: number; maxRating: number; themes: string[] } | null;
  };
  puzzles?: number;
}

export interface Endgame {
  id: string;
  name: string;
  group: string;
  order: number;
  fen: string;
  side: 'white' | 'black';
  goal: 'mate' | 'promote' | 'draw';
  holdMoves: number;
  summary: string;
  hint: string;
  source: string | null;
  attempts?: number;
  solved?: number;
  last?: string | null;
}

/** POST /analyse: the best lines in a position. */
export interface PositionLines {
  engine: string;
  depth: number;
  lines: { rank: number; eval: Evaluation; evalText: string; san: string[]; uci: string[] }[];
}
