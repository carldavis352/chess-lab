/**
 * A game's coach-chat conversation as a Markdown file in the data folder,
 * `chats/<game-id>.md`: frontmatter `game`, then one block per exchange,
 * oldest first. Each block opens with a one-line HTML comment holding the
 * exchange's details as JSON (invisible when the file is rendered), then a
 * heading, the question as a blockquote, and the answer:
 *
 *     <!-- chat {"asked":"2026-11-08T22:40:00.000Z","at":"after 6...Nf6",…} -->
 *     ### after 6...Nf6 · Codex
 *
 *     > Why is Nf6 bad?
 *
 *     Nf6 leaves f7 to the knight and bishop…
 *
 * New exchanges are appended; earlier ones are never rewritten.
 */

export interface ChatEntry {
  /** ISO time the answer arrived. */
  asked: string;
  /** Where the question was asked: "after 14. Nf3", "at the start". */
  at: string;
  /** The position: the line's start and the UCI moves from it. */
  fen: string;
  moves: string[];
  variant: string;
  question: string;
  answer: string;
  /** Assistant id (`claude`, `codex`, `grok`, `agy`) and display name. */
  assistant: string;
  assistantName: string;
  model: string | null;
  modelLabel: string | null;
  effort: string | null;
  ms: number | null;
  engine: string | null;
  depth: number | null;
}

const META_RE = /^<!-- chat (\{.*\}) -->$/;

/** One exchange as its Markdown block (ends with a newline). */
export function formatChatEntry(e: ChatEntry): string {
  const { question, answer, ...meta } = e;
  // "-->" would end the comment early; > is the same JSON string.
  const json = JSON.stringify(meta).replace(/-->/g, '--\\u003e');
  const quoted = question
    .trim()
    .split(/\r?\n/)
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
  return `<!-- chat ${json} -->\n### ${oneLine(e.at)} · ${oneLine(e.assistantName)}\n\n${quoted}\n\n${answer.trim()}\n`;
}

/** Every exchange in a chat file's body (after the frontmatter), oldest first. Unreadable blocks are skipped. */
export function parseChatLog(body: string): ChatEntry[] {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const out: ChatEntry[] = [];
  let i = 0;
  while (i < lines.length) {
    const m = META_RE.exec(lines[i]!);
    if (!m) {
      i++;
      continue;
    }
    let end = i + 1;
    while (end < lines.length && !META_RE.test(lines[end]!)) end++;
    const entry = parseBlock(m[1]!, lines.slice(i + 1, end));
    if (entry) out.push(entry);
    i = end;
  }
  return out;
}

function parseBlock(json: string, lines: string[]): ChatEntry | null {
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
  let i = 0;
  if (lines[i]?.startsWith('### ')) i++;
  while (i < lines.length && lines[i]!.trim() === '') i++;
  const question: string[] = [];
  while (i < lines.length && lines[i]!.startsWith('>')) question.push(lines[i++]!.replace(/^> ?/, ''));
  const answer = lines.slice(i).join('\n').trim();
  if (question.length === 0 || !answer) return null;
  const s = (k: string) => (typeof meta[k] === 'string' ? (meta[k] as string) : null);
  const n = (k: string) => (typeof meta[k] === 'number' ? (meta[k] as number) : null);
  return {
    asked: s('asked') ?? '',
    at: s('at') ?? '',
    fen: s('fen') ?? '',
    moves: Array.isArray(meta['moves']) ? (meta['moves'] as unknown[]).filter((x): x is string => typeof x === 'string') : [],
    variant: s('variant') ?? 'standard',
    question: question.join('\n').trim(),
    answer,
    assistant: s('assistant') ?? '',
    assistantName: s('assistantName') ?? s('assistant') ?? 'AI',
    model: s('model'),
    modelLabel: s('modelLabel'),
    effort: s('effort'),
    ms: n('ms'),
    engine: s('engine'),
    depth: n('depth'),
  };
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
