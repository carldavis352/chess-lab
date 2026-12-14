import type { EngineRegistry } from '../engine/registry.js';
import { buildPrompt, engineNotes, promptFacts, runAssistant, withReasons, type AskResult, type ChatRequest, type EngineNotes } from './chat.js';
import { checkAnswer, evidenceFor } from './check.js';
import { explain } from './explain.js';
import { askHttp } from './http.js';
import type { AssistantDefinition, EngineTools } from './providers.js';

/**
 * `passed`: the answer held up. `retried`: the first one didn't, the second
 * did. `replaced`: neither did, so this is Stockfish's own explanation.
 * `engine`: no AI was asked.
 */
export type CheckResult = 'passed' | 'retried' | 'replaced' | 'engine';

export interface CoachAnswer extends AskResult {
  notes: EngineNotes;
  check: CheckResult;
}

/**
 * One question, start to finish: Stockfish looks at the position, the
 * assistant puts what it found into words, and the words are checked against
 * what it found before they are shown.
 */
export async function askCoach(
  registry: EngineRegistry,
  def: AssistantDefinition,
  asked: ChatRequest,
  opts: { tools: EngineTools | null; timeoutMs: number; signal: AbortSignal; onStatus: (text: string) => void },
): Promise<CoachAnswer> {
  const started = Date.now();
  opts.onStatus('Asking Stockfish about the position');
  const req = await withReasons(registry, asked);
  if (opts.signal.aborted) throw new Error('Cancelled');
  const notes = await engineNotes(registry, req);
  if (opts.signal.aborted) throw new Error('Cancelled');
  if (def.id === 'stockfish') return { answer: explain(req, notes), ms: Date.now() - started, model: null, notes, check: 'engine' };

  const prompt = buildPrompt(req, notes, { tools: opts.tools !== null, compact: def.http !== undefined });
  /** What the assistant's own engine checks told it. */
  const seen: string[] = [];
  const ask = async (text: string): Promise<AskResult> => {
    if (def.http) {
      if (!def.model) throw new Error(`${def.name} has no model to ask: install one, or name one in the settings`);
      return askHttp(def.name, def.http, def.model, text, { timeoutMs: opts.timeoutMs, signal: opts.signal });
    }
    return runAssistant(def, text, {
      tools: opts.tools,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      onEvent: (e) => {
        if (e.type === 'status') opts.onStatus(e.text);
        else if (e.type === 'evidence') seen.push(e.text);
      },
    });
  };
  const problemsWith = (answer: string) => checkAnswer(answer, evidenceFor(req, notes, [promptFacts(prompt), ...seen]));

  opts.onStatus(`Waiting for ${def.name}`);
  const first = await ask(prompt);
  const problems = problemsWith(first.answer);
  if (problems.length === 0) return { ...first, notes, check: 'passed' };

  opts.onStatus('The answer did not match Stockfish; asking again');
  let second: AskResult | null = null;
  try {
    second = await ask(
      [
        prompt,
        '',
        'YOUR LAST ANSWER WAS WRONG',
        ...problems.map((p) => `- ${p}.`),
        'Answer the question again. Use only moves and evaluations from the ENGINE DATA.',
      ].join('\n'),
    );
  } catch (err) {
    if (opts.signal.aborted) throw err;
  }
  const ms = Date.now() - started;
  if (second && problemsWith(second.answer).length === 0) return { ...second, ms, notes, check: 'retried' };
  return { answer: explain(req, notes), ms, model: null, notes, check: 'replaced' };
}
