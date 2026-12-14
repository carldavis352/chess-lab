import type { CoachSetting } from './coach';

/** What the Play page's setup remembers in the browser. */
export interface PlayPrefs {
  engine: string | null;
  level: string | null;
  color: 'white' | 'black' | 'random';
  variant: 'standard' | 'chess960';
  name: string;
  coach: CoachSetting;
  /** "unlimited", or a time control such as "3+2". */
  time: string;
  /** Show the evaluation bar beside the board while playing. */
  evalBar: boolean;
}

const PREFS_KEY = 'chess.playPrefs';

export function loadPlayPrefs(): PlayPrefs {
  const fallback: PlayPrefs = {
    engine: null,
    level: null,
    color: 'white',
    variant: 'standard',
    name: 'Me',
    coach: 'mistakes',
    time: 'unlimited',
    evalBar: true,
  };
  try {
    return { ...fallback, ...(JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<PlayPrefs>) };
  } catch {
    return fallback;
  }
}

export function savePlayPrefs(prefs: PlayPrefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* preferences just won't persist */
  }
}
