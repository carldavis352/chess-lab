import type { LevelConfig, UciOptionValue } from '../config.js';
import type { UciOptionSpec } from './uci.js';

/**
 * Difficulty levels — what "play Stockfish at 1500" means in UCI options.
 *
 * An engine's ladder is built from the options it actually declares, so any
 * UCI engine gets a sensible set without configuration:
 *
 *   - `Skill Level` (Stockfish's 0–20 knob) plus a hard depth cap gives the
 *     levels below Stockfish's rated floor. Stockfish makes no Elo claim for
 *     them, so neither do we: they are labelled by behaviour, not a number.
 *   - `UCI_LimitStrength` + `UCI_Elo` is the engine's own rated limiter. The
 *     floor for Stockfish is 1320 — already a competent club player. These
 *     numbers are on Stockfish's engine-rating scale, not chess.com's or
 *     Lichess's player ratings.
 *   - An engine with neither gets depth-capped levels.
 *
 * Levels in config (e.g. one per Maia network) replace the generated ladder.
 *
 * A caveat worth keeping in view: an engine held down this way blunders like an
 * engine, not a person — it plays a clean game, then drops something for no
 * reason a human would recognise. Maia (lc0 with weights trained on human games
 * at a given rating) errs the way a player at that rating does; see the README.
 */

export interface Level {
  id: string;
  label: string;
  /** Claimed strength on the engine's own scale, or null where none is honest. */
  elo: number | null;
  /** One line on what playing this feels like. */
  blurb: string;
  options: Record<string, UciOptionValue>;
  moveTimeMs: number | null;
  depth: number | null;
  nodes: number | null;
}

const RATED = [1320, 1400, 1500, 1600, 1700, 1800, 1900, 2000, 2200, 2400, 2600, 2800, 3000];

function ratedBlurb(elo: number): string {
  if (elo < 1450) return 'The weakest rated setting. Solid, but misses most tactics.';
  if (elo < 1650) return 'Wins a pawn if you leave one hanging. Punishes loose pieces.';
  if (elo < 1850) return 'Finds two-move tactics reliably; openings are sound.';
  if (elo < 2100) return 'You need a plan — material alone will not hold.';
  if (elo < 2500) return 'Positional pressure as well as tactics. Punishing.';
  return 'Near the top of the scale. Expect to lose; study how.';
}

function fromConfig(level: LevelConfig): Level {
  return { ...level, options: { ...level.options } };
}

/** The ladder for one engine, weakest first. */
export function levelsFor(
  declared: ReadonlyMap<string, UciOptionSpec>,
  configured: LevelConfig[] | null,
): Level[] {
  if (configured && configured.length > 0) return configured.map(fromConfig);

  const levels: Level[] = [];
  const skill = declared.get('Skill Level');
  const elo = declared.get('UCI_Elo');
  const limits = declared.has('UCI_LimitStrength');
  const unlimited: Record<string, UciOptionValue> = {};
  if (limits) unlimited.UCI_LimitStrength = false;

  if (skill) {
    const skillOpts = (n: number) => ({ ...unlimited, 'Skill Level': n });
    levels.push(
      {
        id: 'gentle',
        label: 'Gentle',
        elo: null,
        blurb: 'Looks one move ahead. It will hang pieces — take them.',
        options: skillOpts(skill.min ?? 0),
        moveTimeMs: 50,
        depth: 1,
        nodes: null,
      },
      {
        id: 'easy',
        label: 'Easy',
        elo: null,
        blurb: 'Sees simple tactics but misses anything two moves deep.',
        options: skillOpts(Math.max(skill.min ?? 0, 1)),
        moveTimeMs: 100,
        depth: 3,
        nodes: null,
      },
      {
        id: 'steady',
        label: 'Steady',
        elo: null,
        blurb: 'Punishes one-move blunders. Still loses to a real plan.',
        options: skillOpts(Math.max(skill.min ?? 0, 3)),
        moveTimeMs: 150,
        depth: 5,
        nodes: null,
      },
    );
  }

  if (elo && limits && elo.min !== null && elo.max !== null) {
    const min = elo.min;
    const max = elo.max;
    const steps = [min, ...RATED.filter((e) => e > min && e <= max)];
    for (const rating of steps) {
      levels.push({
        id: `elo-${rating}`,
        label: `Rated ~${rating}`,
        elo: rating,
        blurb: ratedBlurb(rating),
        options: { UCI_LimitStrength: true, UCI_Elo: rating },
        moveTimeMs: rating <= 2000 ? 300 : 600,
        depth: null,
        nodes: null,
      });
    }
  } else if (skill) {
    for (const n of [6, 10, 15]) {
      if (skill.max !== null && n > skill.max) continue;
      levels.push({
        id: `skill-${n}`,
        label: `Skill ${n}`,
        elo: null,
        blurb: `Skill Level ${n} of ${skill.max ?? 20}.`,
        options: { ...unlimited, 'Skill Level': n },
        moveTimeMs: 300,
        depth: null,
        nodes: null,
      });
    }
  } else {
    for (const depth of [1, 2, 4, 6, 9, 12]) {
      levels.push({
        id: `depth-${depth}`,
        label: `Depth ${depth}`,
        elo: null,
        blurb: `Searches ${depth} ${depth === 1 ? 'move' : 'moves'} deep and no further.`,
        options: { ...unlimited },
        moveTimeMs: 2000,
        depth,
        nodes: null,
      });
    }
  }

  levels.push({
    id: 'max',
    label: 'Full strength',
    elo: null,
    blurb: 'No limiter. Superhuman — useful to test a position, hopeless as a sparring partner.',
    options: skill ? { ...unlimited, 'Skill Level': skill.max ?? 20 } : { ...unlimited },
    moveTimeMs: 1000,
    depth: null,
    nodes: null,
  });
  return levels;
}
