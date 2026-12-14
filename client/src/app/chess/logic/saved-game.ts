import { clockComment, timeControlHeader, type TimeControl } from './clock';
import type { CoachVerdict } from './coach';
import { assistanceHeader, utcStamp, type Aid } from './rating';
import { START_FEN, type GameTree } from './tree';

/** How a game played here is written as PGN: its headers, clocks, and what Resume and the rating need. */

export interface PlayedGame {
  tree: GameTree;
  result: string;
  reason: string;
  playerName: string;
  playerSide: 'white' | 'black';
  engineName: string;
  engineId: string;
  level: { id: string; elo: number | null };
  coach: string;
  /** Any verdict of this game, to credit the engine that judged it. */
  verdict: CoachVerdict | undefined;
  aids: Aid[];
  timeControl: TimeControl | null;
  /** A resumed game keeps the headers it was saved with (players, date). */
  resumed: Map<string, string> | null;
  now: Date;
}

const two = (n: number) => String(n).padStart(2, '0');

export function savedGameHeaders(g: PlayedGame): Map<string, string> {
  const white = g.playerSide === 'white';
  const headers = g.resumed
    ? new Map(g.resumed)
    : new Map<string, string>([
        ['Event', g.tree.chess960 ? 'Freestyle game vs engine' : 'Game vs engine'],
        ['Site', 'Chess Lab'],
        ['Date', `${g.now.getFullYear()}.${two(g.now.getMonth() + 1)}.${two(g.now.getDate())}`],
        ['Round', '-'],
        ['White', white ? g.playerName : g.engineName],
        ['Black', white ? g.engineName : g.playerName],
      ]);
  headers.set('Result', g.result);
  if (g.level.elo) headers.set(white ? 'BlackElo' : 'WhiteElo', String(g.level.elo));
  // What Resume needs to pick the game back up.
  headers.set('PlayerSide', g.playerSide);
  headers.set('EngineId', g.engineId);
  headers.set('EngineLevel', g.level.id);
  headers.set('CoachSetting', g.coach);
  if (g.verdict) headers.set('Annotator', `Play coach (${g.verdict.version ?? g.verdict.engine})`);
  headers.set('Termination', g.reason);
  // What the rating reads: the help this game had ("none" = rated), and when it was played.
  headers.set('Assistance', assistanceHeader(g.aids));
  const stamp = utcStamp(g.now);
  headers.set('UTCDate', stamp.date);
  headers.set('UTCTime', stamp.time);
  if (g.timeControl) headers.set('TimeControl', timeControlHeader(g.timeControl));
  return headers;
}

/** Each move's clock, the way Lichess and chess.com write it: `[%clk 0:02:58.4]` before any other comment. */
export function noteClocks(tree: GameTree, clockAfter: ReadonlyMap<string, number>): void {
  for (const [id, ms] of clockAfter) {
    const node = tree.get(id);
    if (!node) continue;
    const [first, ...rest] = node.comments;
    node.comments = [first ? `${clockComment(ms)} ${first}` : clockComment(ms), ...rest];
  }
}

/** A game begun from a position set up on the board, not the normal start or a Chess960 one. Not rated. */
export function startsFromSetUp(tree: GameTree): boolean {
  if (tree.chess960) return false;
  const key = (fen: string) => fen.split(' ').slice(0, 4).join(' ');
  return key(tree.root.fen) !== key(START_FEN);
}
