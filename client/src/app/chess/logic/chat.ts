import type { Judgement } from './eval';

/**
 * The coach chat, client side: the shapes the server streams, and reading
 * its server-sent events.
 */

export interface AssistantInfo {
  id: 'ollama' | 'lmstudio' | 'api' | 'claude' | 'codex' | 'grok' | 'agy' | 'stockfish';
  name: string;
  available: boolean;
  /** The question and the game go to an online service, not just to this computer. */
  sendsData: boolean;
  /** Can check lines with Stockfish itself; otherwise it answers from the lines the server gathers. */
  engineTools: boolean;
  /** Used unless another is picked; null = the CLI's own default. */
  model: string | null;
  /** The model saved in the settings; null = chosen automatically. */
  savedModel: string | null;
  effort: string | null;
  /** What the model picker offers (empty when the CLI couldn't be asked). */
  models: ModelChoice[];
  /** Effort levels for the default model. */
  efforts: string[];
}

/** One model a CLI offers, and the effort levels it takes. */
export interface ModelChoice {
  id: string;
  label: string;
  efforts: string[];
  /** The effort the CLI uses for this model when none is given, when it says. */
  defaultEffort: string | null;
  note: string | null;
  /** The model the CLI uses when none is given, when it says. */
  isDefault: boolean;
}

/** A model and effort picked for one assistant; null = its default. */
export interface ModelPick {
  model: string | null;
  effort: string | null;
}

/** Keep a stored pick only while the assistant still offers it. */
export function validPick(a: Pick<AssistantInfo, 'models' | 'efforts'>, pick: ModelPick | undefined): ModelPick {
  const model = pick?.model && a.models.some((m) => m.id === pick.model) ? pick.model : null;
  const efforts = effortChoices(a, model);
  const effort = pick?.effort && efforts.includes(pick.effort) ? pick.effort : null;
  return { model, effort };
}

/** The effort levels to offer with a model (null = the assistant's default model). */
export function effortChoices(a: Pick<AssistantInfo, 'models' | 'efforts'>, model: string | null): string[] {
  return (model ? a.models.find((m) => m.id === model)?.efforts : null) ?? a.efforts;
}

/** A change on the Settings page to what is saved for a coach. An effort the new model doesn't take is dropped. */
export function coachChange(
  a: Pick<AssistantInfo, 'id' | 'savedModel' | 'effort' | 'models' | 'efforts'>,
  change: Partial<ModelPick>,
): ModelPick & { id: AssistantInfo['id'] } {
  // Back to automatic: an effort chosen for another model goes too.
  if (change.model === null) return { id: a.id, model: null, effort: null };
  const model = change.model ?? a.savedModel;
  const effort = change.effort !== undefined ? change.effort : a.effort;
  return { id: a.id, model, effort: effort && effortChoices(a, model).includes(effort) ? effort : null };
}

const PICKS_KEY = 'chess.chatModels';

/** The model and effort picked beside each coach, remembered in this browser. */
export function readPicks(): Record<string, ModelPick> {
  try {
    const raw = JSON.parse(localStorage.getItem(PICKS_KEY) ?? '{}') as unknown;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, ModelPick>) : {};
  } catch {
    return {};
  }
}

export function writePicks(picks: Record<string, ModelPick>): void {
  try {
    localStorage.setItem(PICKS_KEY, JSON.stringify(picks));
  } catch {
    /* the choice just won't persist */
  }
}

/** What "Default" means in the pickers, when it is known: "Default (grok-4.7)", "Default (low)". */
export function defaultLabels(
  a: Pick<AssistantInfo, 'model' | 'effort' | 'models' | 'efforts'>,
  model: string | null,
): { model: string; effort: string } {
  const configured = a.model ? (a.models.find((m) => m.id === a.model)?.label ?? a.model) : null;
  const cliDefault = a.models.find((m) => m.isDefault)?.label ?? null;
  const name = configured ?? cliDefault;
  // As the server does: config.json's effort, unless a picked model doesn't take it; then the model's own default.
  const configuredEffort = a.effort && (!model || effortChoices(a, model).includes(a.effort)) ? a.effort : null;
  const effort = configuredEffort ?? a.models.find((m) => m.id === (model ?? a.model))?.defaultEffort ?? null;
  return { model: name ? `Default (${name})` : 'Default', effort: effort ? `Default (${effort})` : 'Default' };
}

export type AskEvent =
  | { type: 'status'; text: string }
  | {
      type: 'answer';
      text: string;
      assistant: string;
      assistantName?: string;
      /** How the answer held up against Stockfish; `replaced` = it didn't, and this is Stockfish's own explanation. */
      check?: 'passed' | 'retried' | 'replaced' | 'engine';
      /** The model that answered when the CLI said; else the one asked for (null = its default). */
      model: string | null;
      effort: string | null;
      ms: number;
      engine: string;
      depth: number;
      /** Whether the exchange went into the game's chat file (only when a game was given). */
      saved?: boolean;
      saveError?: string | null;
    }
  | { type: 'error'; error: string };

/** What the check found, for the line under an answer; null when there is nothing to say. */
export function checkNote(check: string | undefined, asked: string): string | null {
  if (check === 'passed') return 'checked against Stockfish';
  if (check === 'retried') return 'corrected after a check against Stockfish';
  if (check === 'replaced') return `${asked}'s answer did not match Stockfish, so this is Stockfish's own explanation`;
  return null;
}

/** One saved exchange from a game's chat file (`GET /games/:id/chat`). */
export interface SavedChatEntry {
  asked: string;
  at: string;
  fen: string;
  moves: string[];
  variant: string;
  question: string;
  answer: string;
  assistant: string;
  assistantName: string;
  model: string | null;
  modelLabel: string | null;
  effort: string | null;
  ms: number | null;
  engine: string | null;
  depth: number | null;
}

/**
 * The small line under an answer: who answered (assistant · model · effort),
 * how long it took, and the engine's depth. `asked` (a saved answer from an
 * earlier visit) adds the date it was asked.
 */
export function answerMeta(a: {
  assistantName: string;
  modelLabel: string | null;
  effort: string | null;
  ms: number | null;
  engine: string | null;
  depth: number | null;
  asked?: string;
}): string {
  const parts = [a.assistantName, a.modelLabel, a.effort ? `${a.effort} effort` : null];
  if (a.ms !== null) parts.push(`${(a.ms / 1000).toFixed(0)} s`);
  if (a.engine) parts.push(a.depth !== null ? `${a.engine} depth ${a.depth}` : a.engine);
  if (a.asked) {
    const d = new Date(a.asked);
    if (!Number.isNaN(d.getTime())) parts.push(d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }));
  }
  return parts.filter(Boolean).join(' · ');
}

/**
 * A judgement of the player's last move to give the assistant: the play
 * coach's verdict, or a move of a full-game analysis (a CoachVerdict fits).
 */
export interface ChatVerdict {
  san: string;
  moveNumber: number;
  color: 'white' | 'black';
  judgement: Judgement;
  winBefore: number;
  winAfter: number;
  note: string | null;
  facts: { text: string }[];
  best: { text: string; evalText: string } | null;
  reply: { text: string; evalText: string } | null;
  terminal: string | null;
}

/** What a question is about: a position in a game, and the coach's verdict on the player's last move. */
export interface ChatContext {
  fen: string;
  /** UCI moves from `fen` to the position. */
  moves: string[];
  variant: 'standard' | 'chess960';
  player: 'white' | 'black' | null;
  verdict: ChatVerdict | null;
  /** "after 14. Nf3", "at the start" — shown with each question. */
  label: string;
}

/** One `event:` / `data:` frame of a server-sent event stream, or null for a comment or keep-alive. */
export function parseSseFrame(frame: string): AskEvent | null {
  let event = 'message';
  const data: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (data.length === 0) return null;
  try {
    const payload = JSON.parse(data.join('\n')) as Record<string, unknown>;
    if (event === 'status') return { type: 'status', text: String(payload['text'] ?? '') };
    if (event === 'error') return { type: 'error', error: String(payload['error'] ?? 'Something went wrong.') };
    if (event === 'answer') return { type: 'answer', ...(payload as Omit<Extract<AskEvent, { type: 'answer' }>, 'type'>) };
  } catch {
    /* a malformed frame is skipped */
  }
  return null;
}

/** Split a growing buffer into complete frames; the rest waits for more bytes. */
export function takeSseFrames(buffer: string): { frames: string[]; rest: string } {
  const parts = buffer.replace(/\r\n/g, '\n').split('\n\n');
  const rest = parts.pop() ?? '';
  return { frames: parts.filter((f) => f.trim() !== ''), rest };
}
