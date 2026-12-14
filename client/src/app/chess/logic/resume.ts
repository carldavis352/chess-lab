import type { EngineInfo, Level } from '../models';
import { clockOf, parseTimeControl, type TimeControl } from './clock';
import { COACH_SETTINGS, type CoachSetting } from './coach';
import type { TreeNode } from './tree';

/**
 * Picking a paused game back up: from its saved PGN, which side the user
 * played, the engine and level they played against, the coach setting, and
 * each side's time left. Kept free of Angular and the DOM.
 *
 * The Play page writes `PlayerSide`, `EngineId`, `EngineLevel` and
 * `CoachSetting` headers. Games saved before those existed are read from the
 * engine player's name, which has always been "<engine> (<level>)".
 */

export interface ResumePlan {
  /** The user's side; null when it can't be told. */
  side: 'white' | 'black' | null;
  /** Null when the engine or level can't be found (or the engine isn't available): the user picks. */
  engine: EngineInfo | null;
  level: Level | null;
  coach: CoachSetting | null;
  timeControl: TimeControl | null;
  /** Time left for each side, from the last `[%clk]` each side wrote (the full time if none). */
  clocks: { white: number; black: number } | null;
}

/** An unfinished game played in this app: one the Resume button can pick up. */
export function isResumable(g: { result: string; site: string | null }): boolean {
  return g.result === '*' && g.site === 'chess app';
}

/** The engine player's name as saved games write it: "Stockfish 19 (Rated ~2000)". */
export function enginePlayerName(engine: Pick<EngineInfo, 'name' | 'version'>, level: Pick<Level, 'label'>): string {
  return `${engine.version ?? engine.name} (${level.label})`;
}

/** A `TimeControl` header ("180+2", seconds + increment), as the clock's own "3+2". */
export function timeControlFromHeader(value: string | undefined): TimeControl | null {
  const m = /^(\d+)\+(\d+)$/.exec(value?.trim() ?? '');
  return m ? parseTimeControl(`${Number(m[1]) / 60}+${Number(m[2])}`) : null;
}

export function resumePlan(headers: Map<string, string>, mainline: TreeNode[], engines: EngineInfo[]): ResumePlan {
  const sideHeader = headers.get('PlayerSide');
  let side: ResumePlan['side'] = sideHeader === 'white' || sideHeader === 'black' ? sideHeader : null;
  let engine = engines.find((e) => e.id === headers.get('EngineId')) ?? null;
  let level = engine?.levels.find((l) => l.id === headers.get('EngineLevel')) ?? null;

  if (!side || !level) {
    for (const color of ['white', 'black'] as const) {
      const name = headers.get(color === 'white' ? 'White' : 'Black') ?? '';
      const match = engines.flatMap((e) => e.levels.map((l) => ({ e, l }))).find(({ e, l }) => enginePlayerName(e, l) === name);
      if (match) {
        side ??= color === 'white' ? 'black' : 'white';
        if (!level) {
          engine = match.e;
          level = match.l;
        }
        break;
      }
    }
  }
  // An engine no longer on this machine still names its side: "Name (Level)".
  if (!side) {
    const engineLike = (n: string | undefined) => /\(.+\)$/.test(n ?? '');
    if (engineLike(headers.get('White')) !== engineLike(headers.get('Black'))) side = engineLike(headers.get('White')) ? 'black' : 'white';
  }
  if (engine && !engine.available) {
    engine = null;
    level = null;
  }

  const coachHeader = headers.get('CoachSetting');
  const coach = COACH_SETTINGS.some((c) => c.id === coachHeader) ? (coachHeader as CoachSetting) : null;

  const timeControl = timeControlFromHeader(headers.get('TimeControl'));
  let clocks: ResumePlan['clocks'] = null;
  if (timeControl) {
    const last = (color: 'white' | 'black') => {
      for (let i = mainline.length - 1; i >= 0; i--) {
        const n = mainline[i]!;
        if (n.color !== color) continue;
        const ms = clockOf(n.comments);
        if (ms !== null) return ms;
      }
      return timeControl.initialMs;
    };
    clocks = { white: last('white'), black: last('black') };
  }
  return { side, engine, level, coach, timeControl, clocks };
}
