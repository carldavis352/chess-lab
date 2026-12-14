import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Position } from 'chessops/chess';
import { fenOf, INITIAL_FEN, numberedLine, parseMove, positionFromFen, terminalStatus, textBoard, type Color } from '../chess/position.js';
import { BadRequest } from '../errors.js';
import type { EngineRegistry } from '../engine/registry.js';
import { analysePosition, prepareLine, type EngineLine, type PreparedLine } from '../engine/search.js';
import { coachMove } from '../engine/coach.js';
import { attackedFacts, nameSides, pieceList } from './board.js';
import { passed } from './check.js';
import { buildRun, parseCliLine, supportsEngineTools, type AssistantDefinition, type CliEvent, type EngineTools } from './providers.js';

/**
 * One question to the coach chat: gather what Stockfish says about the
 * position (and about any move the question names), put it in the prompt with
 * the game and the coach's verdict, and run one headless CLI call.
 *
 * The engine work happens here, before the model is asked, so every assistant
 * — tools or not — answers from the same lines, and a model that can't call
 * the engine still never has to guess an evaluation.
 */

// ---------------------------------------------------------------------------
// The request.

export interface VerdictSummary {
  san: string;
  moveNumber: number;
  color: Color;
  judgement: string;
  winBefore: number;
  winAfter: number;
  note: string | null;
  facts: string[];
  best: { text: string; evalText: string } | null;
  reply: { text: string; evalText: string } | null;
  terminal: string | null;
}

export interface ChatRequest {
  fen: string;
  /** Moves from `fen` to the position asked about. */
  moves: string[];
  variant?: string;
  /** The side the user plays, when the chat is about one of their games. */
  player: Color | null;
  /** The coach's verdict on the user's last move, when there is one. */
  verdict: VerdictSummary | null;
  history: { question: string; answer: string }[];
  question: string;
}

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');

function lineSummary(v: unknown): { text: string; evalText: string } | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  const text = str(o.text, 400);
  return text ? { text, evalText: str(o.evalText, 12) } : null;
}

/** Validate the body of `POST /assistants/:id/ask`. */
export function parseChatRequest(body: Record<string, unknown>, initialFen: string): ChatRequest {
  const question = str(body.question, 2000).trim();
  if (!question) throw new BadRequest('"question" is required');
  const moves = body.moves ?? [];
  if (!Array.isArray(moves) || moves.some((m) => typeof m !== 'string')) throw new BadRequest('"moves" must be a list of moves');
  const player = body.player === 'white' || body.player === 'black' ? body.player : null;
  const history = Array.isArray(body.history) ? body.history : [];
  let verdict: VerdictSummary | null = null;
  if (typeof body.verdict === 'object' && body.verdict !== null) {
    const v = body.verdict as Record<string, unknown>;
    verdict = {
      san: str(v.san, 12),
      moveNumber: typeof v.moveNumber === 'number' ? v.moveNumber : 0,
      color: v.color === 'black' ? 'black' : 'white',
      judgement: str(v.judgement, 12),
      winBefore: typeof v.winBefore === 'number' ? v.winBefore : 0,
      winAfter: typeof v.winAfter === 'number' ? v.winAfter : 0,
      note: str(v.note, 200) || null,
      facts: Array.isArray(v.facts)
        ? v.facts.slice(0, 6).map((f) => str((f as { text?: unknown })?.text, 400)).filter(Boolean)
        : [],
      best: lineSummary(v.best),
      reply: lineSummary(v.reply),
      terminal: str(v.terminal, 60) || null,
    };
    if (!verdict.san) verdict = null;
  }
  return {
    fen: str(body.fen, 200).trim() || initialFen,
    moves: (moves as string[]).slice(0, 600),
    variant: typeof body.variant === 'string' ? body.variant : undefined,
    player,
    verdict,
    history: history
      .slice(-8)
      .map((h) => ({ question: str((h as Record<string, unknown>)?.question, 2000), answer: str((h as Record<string, unknown>)?.answer, 4000) }))
      .filter((h) => h.question && h.answer),
    question,
  };
}

// ---------------------------------------------------------------------------
// Engine lines for the prompt.

/** SAN as people type it in a question: Nf3, exd5, e4, O-O, e8=Q, Qxf7+ … */
const SAN_RE = /(?<![A-Za-z0-9])(?:O-O-O|O-O|0-0-0|0-0|[KQRBN][a-h]?[1-8]?x?[a-h][1-8]|[a-h]x[a-h][1-8](?:=?[QRBN])?|[a-h][1-8](?:=?[QRBN])?)[+#]?(?![A-Za-z0-9])/g;

const sameMove = (a: string, b: string | undefined) => a.replace(/[+#]/g, '') === b?.replace(/[+#]/g, '');

export interface Candidate {
  /** Played from the position asked about, or from the one before the last move ("instead of …"). */
  from: 'here' | 'before';
  moves: string[];
}

/**
 * Moves the question names, as lines to check: a run of moves that plays as
 * one line from the position, else each move on its own — here, or before
 * the last move when it is an alternative to it. At most three.
 */
export function candidateLines(question: string, here: Position, before: Position | null): Candidate[] {
  const tokens = [...question.matchAll(SAN_RE)]
    // "the knight on d4" names a square, not the pawn move d4.
    .filter((m) => !(/^[a-h][1-8]$/.test(m[0]) && /\b(on|at|from|to|onto|into|of|the)\s+$/i.test(question.slice(0, m.index))))
    .map((m) => m[0].replace(/0/g, 'O'));
  if (tokens.length === 0) return [];
  if (tokens.length >= 2) {
    const walk = here.clone();
    const sans: string[] = [];
    for (const t of tokens) {
      const m = parseMove(walk, t);
      if (!m) break;
      walk.play(m);
      sans.push(t);
    }
    if (sans.length === tokens.length) return [{ from: 'here', moves: sans }];
  }
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const t of tokens) {
    if (seen.has(t)) continue;
    seen.add(t);
    if (parseMove(here, t)) out.push({ from: 'here', moves: [t] });
    else if (before && parseMove(before, t)) out.push({ from: 'before', moves: [t] });
    if (out.length === 3) break;
  }
  return out;
}

export interface EngineNotes {
  engine: string;
  depth: number;
  /** The position asked about: the engine's top lines (empty when the game is over). */
  lines: EngineLine[];
  terminal: string | null;
  /** What the side not to move would play, when the question is about threats. */
  threat?: EngineLine | null;
  /** Lines the question named, each with where it starts. */
  asked: { label: string; from: 'here' | 'before'; moves: string[]; line: EngineLine | null; terminal: string | null }[];
}

/**
 * The request with the play coach's reasons for the last move. The Play page
 * sends them; a review only has the judgement, and the reasons are the one
 * thing a small model can't work out, so they are worked out here.
 */
export async function withReasons(registry: EngineRegistry, req: ChatRequest): Promise<ChatRequest> {
  const move = req.moves.at(-1);
  if (!move || req.verdict?.facts.length) {
    const v = req.verdict;
    return v && v.color !== req.player ? { ...req, verdict: { ...v, facts: v.facts.map((f) => nameSides(f, v.color)) } } : req;
  }
  const v = await coachMove(registry, { fen: req.fen, moves: req.moves.slice(0, -1), move, variant: req.variant, moveTimeMs: 1000 });
  const facts = v.facts.map((f) => (v.color === req.player ? f.text : nameSides(f.text, v.color)));
  // A judgement that came with the question is from a deeper analysis, and is what the page shows.
  return { ...req, verdict: { ...v, ...req.verdict, facts, best: v.best, reply: v.reply, terminal: v.terminal } };
}

export async function engineNotes(registry: EngineRegistry, req: ChatRequest, capMs = 1500): Promise<EngineNotes> {
  const line = prepareLine(req.fen, req.moves, req.variant);
  const before = req.moves.length > 0 ? prepareLine(req.fen, req.moves.slice(0, -1), req.variant) : null;
  const here = await analysePosition(registry, line, { multiPv: 3, capMs });
  const asked: EngineNotes['asked'] = [];
  for (const c of candidateLines(req.question, line.pos, before?.pos ?? null)) {
    // "Why was Nxe4 bad?" names the move just played: the verdict covers it.
    if (c.from === 'before' && c.moves.length === 1 && sameMove(c.moves[0]!, line.sans.at(-1))) continue;
    const base: PreparedLine = c.from === 'here' ? line : before!;
    const probe = prepareLine(req.fen, [...base.ucis, ...c.moves], req.variant);
    const label = numberedLine(base.pos, probe.sans.slice(base.sans.length));
    const result = await analysePosition(registry, probe, { multiPv: 1, capMs: 1000 });
    asked.push({ label, from: c.from, moves: c.moves, line: result.lines[0] ?? null, terminal: terminalStatus(probe.pos) });
  }
  // "What is my opponent threatening?": their best move if it were their turn.
  let threat: EngineLine | null = null;
  const about = /threat|attack|danger|worr|want|opponent|plan/i.test(req.question);
  const flipped = about && !terminalStatus(line.pos) ? passed(line.pos) : null;
  if (flipped && !terminalStatus(flipped)) {
    const result = await analysePosition(registry, prepareLine(fenOf(flipped), [], req.variant), { multiPv: 1, capMs: 1000 });
    threat = result.lines[0] ?? null;
  }
  return { engine: here.version ?? here.engine, depth: here.depth, lines: here.lines, terminal: terminalStatus(line.pos), threat, asked };
}

// ---------------------------------------------------------------------------
// The prompt.

const JUDGEMENT_WORD: Record<string, string> = { inaccuracy: 'an inaccuracy', mistake: 'a mistake', blunder: 'a blunder', good: 'a good move', best: 'the best move' };

/**
 * The rules for a small model: few, short and concrete. Long instructions are
 * the first thing a small model drops, and the check (`check.ts`) backs these up.
 */
const COMPACT_RULES = [
  'You are a friendly chess coach. Stockfish, a chess engine, has already analysed the position. Your job is to explain what it found in simple words.',
  '',
  'Rules:',
  '1. Use only moves and evaluations written below. Do not work out new moves or numbers.',
  '2. The facts below are already correct. Choose the ones that answer the question and say them in your own words. Do not add other claims about which piece attacks or defends which.',
  '3. Say the main reason first. If there was a better move, name it.',
  '4. Write 2 to 5 short sentences. No headings, no lists of moves.',
  '5. If the answer is not below, say "Stockfish did not check that."',
  '+ numbers are good for White, - numbers are good for Black. #3 means White mates in 3, #-3 means Black mates in 3.',
];

/** The part of a prompt an answer may quote: the game, the engine's lines and the conversation, not the rules' examples. */
export function promptFacts(prompt: string): string {
  return prompt.slice(Math.max(0, prompt.indexOf('\nGAME\n')));
}

export function buildPrompt(req: ChatRequest, notes: EngineNotes, opts: { tools: boolean; compact?: boolean }): string {
  const line = prepareLine(req.fen, req.moves, req.variant);
  const start = positionFromFen(req.fen);
  const pos = line.pos;
  const out: string[] = [];
  if (opts.compact) out.push(...COMPACT_RULES);
  else out.push(
    'You are a chess coach. An improving club player is practising against a chess engine in their own chess app and has a question about their game.',
    '',
    'Rules:',
    '- Ground every claim about the position in the ENGINE DATA below' +
      (opts.tools ? ' or in a line you check yourself with the analyze_position tool' : '') +
      '. Never state an evaluation, a winning line or a tactic the engine did not show. If you would need a line you do not have, say what you would check instead of guessing.',
    '- Explain the idea in plain words: what each side threatens, which pieces are loose or overloaded, what the move changes, and how to spot it next time. Name squares and use SAN.',
    '- Be brief: 2–6 sentences unless they ask for more. Plain text or simple Markdown; no headings.',
    '- Evaluations are from White’s point of view: +1.00 means White is about a pawn better, #3 means White mates in 3, #-3 means Black does.',
  );
  if (req.player) out.push(`- The player is ${req.player}; "you" means them.`);
  else out.push('- Say "White" and "Black", not "you": the player may be either.');
  if (opts.tools) {
    out.push(
      `- To check a line that is not below, call analyze_position with fen "${fenOf(pos)}" and moves = the line from this position (SAN). Use it instead of guessing; don't repeat lines already given.`,
    );
  } else if (!opts.compact) {
    out.push('- You have no tools. Everything you may rely on is below.');
  }
  out.push('', 'GAME');
  if (line.sans.length > 0) out.push(`Moves so far: ${numberedLine(start, line.sans)}`);
  else out.push('No moves played yet.');
  if (fenOf(start) !== INITIAL_FEN) out.push(`(The game started from FEN ${fenOf(start)}.)`);
  if (opts.compact) {
    // A small model misreads a board diagram; it can read a list.
    out.push(`Now it is ${pos.turn === 'white' ? 'White' : 'Black'}'s turn. The pieces:`, ...pieceList(pos));
    const attacked = attackedFacts(pos);
    if (attacked.length > 0) out.push('', 'WHAT IS ATTACKED NOW', ...attacked.map((f) => `- ${f}`));
  } else out.push(`Current position (FEN ${fenOf(pos)}):`, textBoard(pos));
  if (notes.terminal) out.push(`The game is over: ${notes.terminal}.`);

  if (req.verdict) {
    const v = req.verdict;
    const side = v.color === 'white' ? 'White' : 'Black';
    out.push('', `THE LAST MOVE, PLAYED BY ${side.toUpperCase()} (judged by Stockfish)`);
    out.push(
      `${v.moveNumber}${v.color === 'white' ? '.' : '...'} ${v.san} was ${JUDGEMENT_WORD[v.judgement] ?? v.judgement}: ${side}'s winning chances went from ${Math.round(v.winBefore)}% to ${Math.round(v.winAfter)}%.`,
    );
    if (v.note) out.push(`${v.note}.`);
    if (v.terminal) out.push(`The move ended the game: ${v.terminal}.`);
    for (const f of v.facts) out.push(`- ${f}`);
    if (v.best) out.push(`Engine's better line instead: ${v.best.text} (${v.best.evalText})`);
    if (v.reply) out.push(`${side === 'White' ? 'Black' : 'White'}'s best reply to it: ${v.reply.text} (${v.reply.evalText})`);
  }

  out.push('', `ENGINE DATA (${notes.engine}, depth ${notes.depth})`);
  if (notes.lines.length === 0) out.push('No lines: the game is over in this position.');
  else {
    out.push(`Best lines in the current position (${pos.turn} to move):`);
    for (const l of notes.lines) out.push(`${l.rank}. ${l.evalText}  ${l.text}`);
  }
  if (notes.threat) {
    const other = pos.turn === 'white' ? 'Black' : 'White';
    out.push(`Threat (what ${other} would play if it were ${other}'s move now): ${notes.threat.evalText}  ${notes.threat.text}`);
  }
  if (notes.asked.length > 0) {
    out.push('Moves named in the question:');
    for (const a of notes.asked) {
      const where = a.from === 'before' ? ' (instead of the last move played)' : '';
      if (a.terminal) out.push(`- ${a.label}${where}: ends the game — ${a.terminal}.`);
      else if (a.line) out.push(`- ${a.label}${where}: ${a.line.evalText}, engine continues ${a.line.text}`);
    }
  }

  if (req.history.length > 0) {
    out.push('', 'CONVERSATION SO FAR');
    for (const h of req.history) out.push(`Player: ${h.question}`, `Coach: ${h.answer}`);
  }
  out.push('', "PLAYER'S QUESTION", req.question);
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Running a CLI.

export interface AskResult {
  answer: string;
  ms: number;
  /** The model that answered, when the CLI reported it; else the one asked for (null = the CLI's default). */
  model: string | null;
}

/** A private working folder: nothing in it for a CLI to read, and no project instructions to pick up. */
export function chatWorkdir(): string {
  const dir = join(tmpdir(), 'chess-coach-chat');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
}

/** Run one question through a CLI, reporting progress, until it answers, fails, times out or is aborted. */
export function runAssistant(
  def: AssistantDefinition,
  prompt: string,
  opts: { tools: EngineTools | null; timeoutMs: number; signal?: AbortSignal; onEvent?: (e: CliEvent) => void },
): Promise<AskResult> {
  const workdir = chatWorkdir();
  const run = buildRun(def, prompt, { cwd: workdir, promptPath: join(workdir, `prompt-${randomUUID()}.txt`), tools: supportsEngineTools(def.id) ? opts.tools : null });
  const cwd = run.cwd ?? workdir;
  for (const f of run.setupFiles) {
    mkdirSync(dirname(f.path), { recursive: true });
    writeFileSync(f.path, f.text, 'utf-8');
  }
  if (run.promptFile) writeFileSync(run.promptFile.path, run.promptFile.text, 'utf-8');
  const started = Date.now();
  return new Promise<AskResult>((resolve, reject) => {
    let settled = false;
    let final: string | null = null;
    let lastMessage: string | null = null;
    let deltas = '';
    let error: string | null = null;
    let reported: string | null = null;
    let stderr = '';
    const child = spawn(run.command, run.args, {
      cwd,
      env: { ...process.env, ...run.env },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const finish = (err: Error | null, answer?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (run.promptFile) rmSync(run.promptFile.path, { force: true });
      if (err) reject(err);
      else resolve({ answer: answer!, ms: Date.now() - started, model: reported ?? def.model });
    };
    const onAbort = () => {
      killTree(child.pid);
      finish(new Error('Cancelled'));
    };
    const timer = setTimeout(() => {
      killTree(child.pid);
      finish(new Error(`${def.name} took longer than ${Math.round(opts.timeoutMs / 1000)} s and was stopped`));
    }, opts.timeoutMs);
    if (opts.signal?.aborted) return onAbort();
    opts.signal?.addEventListener('abort', onAbort);

    child.on('error', (err) => finish(new Error(`Could not start ${def.name}: ${err.message}`)));
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 8000) stderr += chunk.toString('utf-8');
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      for (const e of parseCliLine(def.id, line)) {
        if (e.type === 'final') final = e.text;
        else if (e.type === 'message') lastMessage = e.text;
        else if (e.type === 'delta') deltas += e.text;
        else if (e.type === 'error') error = e.error;
        else if (e.type === 'model') reported = e.model;
        opts.onEvent?.(e);
      }
    });
    child.on('close', (code) => {
      const answer = (final ?? lastMessage ?? deltas).trim();
      if (error) return finish(new Error(error));
      if (answer) return finish(null, answer);
      const why = stderr.trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 400);
      finish(new Error(`${def.name} gave no answer${code ? ` (exit code ${code})` : ''}${why ? `: ${why}` : ''}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(run.stdin ?? '');
  });
}
