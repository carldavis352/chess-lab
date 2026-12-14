import type { ApiAssistantConfig } from '../config.js';
import type { ModelChoice } from './providers.js';

/**
 * AI servers that speak the OpenAI chat API: Ollama and LM Studio on this
 * computer (found by themselves), and one the user names in the settings —
 * another local server, or a hosted API.
 *
 * They get no tools: a small model answers from the lines Stockfish found,
 * which the prompt carries, and its answer is checked against them
 * (`check.ts`).
 */

export interface HttpEndpoint {
  /** Up to and including `/v1`. */
  baseUrl: string;
  apiKey: string | null;
}

export const LOCAL_SERVERS = [
  { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
  { id: 'lmstudio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1' },
] as const;

/** The key of a configured API: from the settings file, or the variable it names. */
export function apiKeyOf(api: ApiAssistantConfig, env: NodeJS.ProcessEnv = process.env): string | null {
  return api.apiKey ?? (api.apiKeyEnv ? (env[api.apiKeyEnv] ?? null) : null);
}

export function isLoopbackUrl(url: string): boolean {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** Whether a question to this server and model leaves the computer. Ollama runs its `…-cloud` models elsewhere. */
export function leavesComputer(endpoint: HttpEndpoint, model: string | null): boolean {
  return !isLoopbackUrl(endpoint.baseUrl) || /[-:]cloud$/i.test(model ?? '');
}

const headers = (e: HttpEndpoint): Record<string, string> => ({
  'Content-Type': 'application/json',
  ...(e.apiKey ? { Authorization: `Bearer ${e.apiKey}` } : {}),
});

/** Models that can't hold a conversation: embeddings, speech, images, moderation. */
const NOT_CHAT = /embed|bge-|rerank|whisper|tts|transcribe|dall-e|image|moderation|realtime|audio/i;

/** What the server offers; null when it isn't there or refuses. */
export async function listHttpModels(endpoint: HttpEndpoint, timeoutMs = 1500): Promise<ModelChoice[] | null> {
  try {
    const res = await fetch(`${endpoint.baseUrl}/models`, {
      headers: headers(endpoint),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = ((await res.json()) as { data?: unknown }).data;
    if (!Array.isArray(data)) return null;
    return data
      .map((m) => (m as { id?: unknown } | null)?.id)
      .filter((id): id is string => typeof id === 'string' && /^[\w.:@\/-]{1,120}$/.test(id) && !NOT_CHAT.test(id))
      .map((id) => ({ id, label: id, efforts: [], defaultEffort: null, note: null, isDefault: false }));
  } catch {
    return null;
  }
}

/** Reasoning models may put their thinking in the answer; the player gets only what follows it. */
export function stripThinking(text: string): string {
  return text
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .replace(/^[\s\S]*<\/think(?:ing)?>/i, '')
    .trim();
}

/** One question, one answer. */
export async function askHttp(
  name: string,
  endpoint: HttpEndpoint,
  model: string,
  prompt: string,
  opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<{ answer: string; ms: number; model: string }> {
  const started = Date.now();
  const timer = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timer]) : timer;
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${endpoint.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: headers(endpoint),
      // A key must not follow a redirect to somewhere else.
      redirect: 'error',
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        stream: false,
        // Steadier wording from small local models; some hosted ones refuse the setting.
        ...(isLoopbackUrl(endpoint.baseUrl) ? { temperature: 0.2 } : {}),
      }),
      signal,
    });
    text = await res.text();
  } catch (err) {
    if (opts.signal?.aborted) throw new Error('Cancelled');
    if (timer.aborted) throw new Error(`${name} took longer than ${Math.round(opts.timeoutMs / 1000)} s and was stopped`);
    throw new Error(`Could not reach ${name}: ${(err as Error).message}`);
  }
  let data: { error?: unknown; model?: unknown; choices?: { message?: { content?: unknown } }[] } = {};
  try {
    data = (JSON.parse(text) ?? {}) as typeof data;
  } catch {
    /* reported below */
  }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw new Error(`${name} refused the API key (${res.status})`);
    const why = typeof data.error === 'string' ? data.error : (data.error as { message?: string } | undefined)?.message;
    throw new Error(`${name} answered ${res.status}${why ? `: ${String(why).slice(0, 300)}` : ''}`);
  }
  const content = data.choices?.[0]?.message?.content;
  const answer = typeof content === 'string' ? stripThinking(content) : '';
  if (!answer) throw new Error(`${name} gave no answer`);
  return { answer, ms: Date.now() - started, model: typeof data.model === 'string' ? data.model : model };
}
