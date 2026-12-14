import { Component, DestroyRef, ElementRef, computed, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { Subscription } from 'rxjs';
import { ChessApiService, errorText } from './chess-api.service';
import { renderMarkdown } from '../core/markdown';
import {
  answerMeta,
  checkNote,
  defaultLabels,
  effortChoices,
  validPick,
  type AssistantInfo,
  type ChatContext,
  type ModelPick,
  type SavedChatEntry,
} from './logic/chat';
import { isSlip, moveLabel } from './logic/coach';

const ASSISTANT_KEY = 'chess.chatAssistant';
const PICKS_KEY = 'chess.chatModels';

interface ChatMessage {
  question: string;
  /** Where the question was asked: "after 14. Nf3". */
  at: string;
  assistant: string;
  answer: string | null;
  html: string | null;
  error: string | null;
  /** Engine and timing, once answered. */
  meta: string | null;
}

/**
 * The coach chat: ask about the position on the board in plain words, and
 * get an answer from a small AI model (a local one, an API, or a signed-in AI
 * CLI), or from Stockfish alone. The server checks the position (and any move
 * you name) with Stockfish first, hands the assistant those lines, and checks
 * the answer against them, so answers rest on the engine, not on guesses.
 */
@Component({
  selector: 'app-coach-chat',
  imports: [RouterLink],
  template: `
    <div class="head">
      <h2>Ask the coach</h2>
      @if (available().length > 1) {
        <select [value]="assistant()?.id" (change)="pick($any($event.target).value)" [disabled]="busy()" aria-label="Assistant">
          @for (a of available(); track a.id) {
            <option [value]="a.id" [selected]="a.id === assistant()?.id">{{ a.name }}</option>
          }
        </select>
      } @else if (assistant(); as a) {
        <span class="muted small">{{ a.name }}</span>
      }
    </div>

    @if (loadError()) {
      <p class="error small">{{ loadError() }}</p>
    } @else if (loaded() && available().length === 0) {
      <p class="muted small">
        No coach is available. Check the engine and the AI on the Settings page.
      </p>
    } @else {
      @if (assistant(); as a) {
        @if (a.models.length > 0 || efforts().length > 0) {
          <div class="opts">
            @if (a.models.length > 0) {
              <label>
                Model
                <select (change)="setModel($any($event.target).value)" [disabled]="busy()">
                  <option value="" [selected]="!modelPick().model">{{ labels().model }}</option>
                  @for (m of a.models; track m.id) {
                    <option [value]="m.id" [selected]="m.id === modelPick().model">{{ m.label }}</option>
                  }
                </select>
              </label>
            }
            @if (efforts().length > 0) {
              <label>
                Effort
                <select (change)="setEffort($any($event.target).value)" [disabled]="busy()">
                  <option value="" [selected]="!modelPick().effort">{{ labels().effort }}</option>
                  @for (e of efforts(); track e) {
                    <option [value]="e" [selected]="e === modelPick().effort">{{ e }}</option>
                  }
                </select>
              </label>
            }
          </div>
          @if (modelNote(); as note) {
            <p class="muted tiny note">{{ note }}</p>
          }
        }
      }
      @if (messages().length === 0) {
        <p class="muted small">
          Ask anything about the position on the board — why a move is bad, what to do here, what their last move threatens. Stockfish
          checks the position and any move you name first.
          @if (assistant()?.id === 'stockfish') {
            For answers in everyday words, add a small AI model on the <a routerLink="/settings">Settings</a> page.
          }
        </p>
      }
      <div class="messages" #scroller>
        @for (m of messages(); track $index) {
          <div class="q">
            <span class="at">{{ m.at }}</span>
            {{ m.question }}
          </div>
          @if (m.html) {
            <div class="a" [innerHTML]="m.html"></div>
            <div class="meta">{{ m.meta }}</div>
          } @else if (m.error) {
            <div class="a error">{{ m.error }}</div>
          } @else {
            <div class="a pending">
              {{ status() }}… <span class="muted">{{ elapsed() }} s</span>
              <button type="button" class="link" (click)="stop()">Stop</button>
            </div>
          }
        }
      </div>

      @if (!busy() && context() && assistant()) {
        <div class="chips">
          @for (s of suggestions(); track s) {
            <button type="button" class="chip" (click)="ask(s)">{{ s }}</button>
          }
        </div>
      }
      <form (submit)="$event.preventDefault(); ask()">
        <textarea
          #box
          rows="2"
          [value]="draft()"
          (input)="draft.set($any($event.target).value)"
          (keydown.enter)="onEnter($event)"
          [disabled]="!context() || !assistant()"
          placeholder="e.g. Why not Nf6 here?"
        ></textarea>
        <button type="submit" class="primary" [disabled]="busy() || !draft().trim() || !context() || !assistant()">Ask</button>
      </form>
      @if (assistant(); as a) {
        <p class="muted tiny">
          {{ a.sendsData ? 'Your question and this game are sent to ' + a.name + ' online' : 'Nothing leaves this computer' }}
          · {{ gameId() ? 'saved with this game' : 'not saved' }}
        </p>
      }
      @if (historyError()) {
        <p class="error tiny">Couldn't load the saved conversation: {{ historyError() }}</p>
      }
    }
  `,
  styles: `
    :host {
      display: block;
    }
    .head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      margin-bottom: 0.4rem;
    }
    h2 {
      font-size: 1.05rem;
      margin: 0;
    }
    select,
    textarea {
      font: inherit;
      border: 1px solid var(--border-strong);
      border-radius: 6px;
      background: var(--surface);
      color: var(--text);
    }
    select {
      padding: 0.2rem 0.35rem;
      font-size: 0.88rem;
    }
    .opts {
      display: flex;
      flex-wrap: wrap;
      gap: 0.3rem 0.8rem;
      font-size: 0.8rem;
      color: var(--muted);
      margin-bottom: 0.3rem;
    }
    .opts label {
      display: flex;
      align-items: center;
      gap: 0.3rem;
    }
    .opts select {
      font-size: 0.8rem;
      padding: 0.1rem 0.25rem;
      max-width: 11rem;
    }
    .note {
      margin: 0 0 0.3rem;
    }
    .messages {
      max-height: 26rem;
      overflow-y: auto;
    }
    .q {
      margin: 0.7rem 0 0.25rem;
      font-weight: 600;
    }
    .at {
      display: inline-block;
      font-weight: 400;
      font-size: 0.75rem;
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 0 0.4rem;
      margin-right: 0.3rem;
    }
    .a {
      font-size: 0.93rem;
      line-height: 1.5;
    }
    .a :first-child {
      margin-top: 0;
    }
    .a :last-child {
      margin-bottom: 0;
    }
    .a.pending {
      color: var(--muted);
      font-style: italic;
    }
    .meta {
      font-size: 0.75rem;
      color: var(--faint, var(--muted));
      margin-top: 0.2rem;
    }
    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 0.3rem;
      margin: 0.7rem 0 0.4rem;
    }
    .chip {
      font-size: 0.8rem;
      padding: 0.15rem 0.55rem;
      border-radius: 999px;
    }
    form {
      display: flex;
      gap: 0.4rem;
      align-items: flex-end;
      margin-top: 0.4rem;
    }
    textarea {
      flex: 1;
      resize: vertical;
      padding: 0.35rem 0.45rem;
    }
    button.link {
      border: none;
      background: none;
      padding: 0 0 0 0.3rem;
      color: var(--accent);
      text-decoration: underline;
      font-style: normal;
    }
    .muted {
      color: var(--muted);
    }
    .small {
      font-size: 0.85rem;
    }
    .tiny {
      font-size: 0.75rem;
      margin: 0.35rem 0 0;
    }
    .error {
      color: var(--danger-text);
    }
  `,
})
export class CoachChat {
  private readonly api = inject(ChessApiService);

  /** The position questions are about; null before a game starts. */
  readonly context = input<ChatContext | null>(null);
  /** A new value (a new game) clears the conversation. */
  readonly resetKey = input<unknown>(null);
  /**
   * The saved game on screen, if any: its conversation is loaded from its
   * file, and every answered question is saved to it. Null = not saved.
   */
  readonly gameId = input<string | null>(null);
  /** A question was sent (the Play page counts it as help in a game being played). */
  readonly asked = output<void>();
  readonly historyError = signal<string | null>(null);

  readonly assistants = signal<AssistantInfo[]>([]);
  readonly loaded = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly chosen = signal<string | null>(readChoice());
  readonly messages = signal<ChatMessage[]>([]);
  readonly draft = signal('');
  readonly status = signal('Thinking');
  readonly elapsed = signal(0);

  readonly available = computed(() => this.assistants().filter((a) => a.available));
  readonly assistant = computed<AssistantInfo | null>(() => {
    const list = this.available();
    return list.find((a) => a.id === this.chosen()) ?? (list.length > 0 ? list[0]! : null);
  });
  /** The model and effort picked for each assistant (remembered in the browser). */
  readonly picks = signal<Record<string, ModelPick>>(readPicks());
  readonly modelPick = computed<ModelPick>(() => {
    const a = this.assistant();
    return a ? validPick(a, this.picks()[a.id]) : { model: null, effort: null };
  });
  readonly efforts = computed(() => {
    const a = this.assistant();
    return a ? effortChoices(a, this.modelPick().model) : [];
  });
  readonly labels = computed(() => {
    const a = this.assistant();
    return a ? defaultLabels(a, this.modelPick().model) : { model: 'Default', effort: 'Default' };
  });
  readonly modelNote = computed(() => {
    const a = this.assistant();
    const id = this.modelPick().model ?? a?.model;
    return a?.models.find((m) => m.id === id)?.note ?? null;
  });
  readonly busy = computed(() => this.messages().some((m) => !m.answer && !m.error));
  readonly suggestions = computed(() => {
    const ctx = this.context();
    const out: string[] = [];
    if (ctx?.verdict && isSlip(ctx.verdict)) out.push(`Why was ${moveLabel(ctx.verdict)} a ${ctx.verdict.judgement}?`);
    out.push('What should I be thinking about here?', 'What is my opponent threatening?');
    return out;
  });

  private readonly scroller = viewChild<ElementRef<HTMLElement>>('scroller');
  private readonly box = viewChild<ElementRef<HTMLTextAreaElement>>('box');
  private sub: Subscription | null = null;
  private historySub: Subscription | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    this.api
      .assistants()
      .pipe(takeUntilDestroyed())
      .subscribe({
        next: (r) => {
          this.assistants.set(r.assistants);
          this.loaded.set(true);
        },
        error: (err: unknown) => this.loadError.set(errorText(err)),
      });
    effect(() => {
      this.resetKey();
      const game = this.gameId();
      untracked(() => {
        this.stop();
        this.messages.set([]);
        this.historyError.set(null);
        this.historySub?.unsubscribe();
        this.historySub = null;
        if (game) this.loadHistory(game);
      });
    });
    inject(DestroyRef).onDestroy(() => {
      this.stop();
      this.historySub?.unsubscribe();
    });
  }

  /** The game's saved conversation goes before anything asked meanwhile. */
  private loadHistory(game: string): void {
    this.historySub = this.api.chat(game).subscribe({
      next: (r) => {
        if (this.gameId() !== game) return;
        this.messages.update((now) => [...r.entries.map(savedMessage), ...now]);
        this.scrollDown();
      },
      error: (err: unknown) => this.historyError.set(errorText(err)),
    });
  }

  pick(id: string): void {
    this.chosen.set(id);
    try {
      localStorage.setItem(ASSISTANT_KEY, id);
    } catch {
      /* the choice just won't persist */
    }
  }

  setModel(id: string): void {
    const a = this.assistant();
    if (!a) return;
    // An effort the new model doesn't take falls back to its default.
    this.savePick(a.id, validPick(a, { model: id || null, effort: this.modelPick().effort }));
  }

  setEffort(effort: string): void {
    const a = this.assistant();
    if (a) this.savePick(a.id, { model: this.modelPick().model, effort: effort || null });
  }

  private savePick(id: string, pick: ModelPick): void {
    this.picks.update((all) => ({ ...all, [id]: pick }));
    try {
      localStorage.setItem(PICKS_KEY, JSON.stringify(this.picks()));
    } catch {
      /* the choice just won't persist */
    }
  }

  /** Put a question in the box (from elsewhere on the page) for the user to send or edit. */
  prefill(text: string): void {
    this.draft.set(text);
    const el = this.box()?.nativeElement;
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    el?.focus();
  }

  onEnter(e: Event): void {
    const k = e as KeyboardEvent;
    if (k.shiftKey) return;
    k.preventDefault();
    this.ask();
  }

  ask(text?: string): void {
    const question = (text ?? this.draft()).trim();
    const ctx = this.context();
    const assistant = this.assistant();
    const pick = this.modelPick();
    if (!question || !ctx || !assistant || this.busy()) return;
    this.asked.emit();
    const history = this.messages()
      .filter((m) => m.answer)
      .slice(-8)
      .map((m) => ({ question: m.question, answer: m.answer! }));
    const index = this.messages().length;
    this.messages.update((list) => [
      ...list,
      { question, at: ctx.label, assistant: assistant.name, answer: null, html: null, error: null, meta: null },
    ]);
    if (!text) this.draft.set('');
    this.status.set('Thinking');
    this.elapsed.set(0);
    const started = Date.now();
    this.timer = setInterval(() => this.elapsed.set(Math.round((Date.now() - started) / 1000)), 1000);
    this.scrollDown();
    const update = (change: Partial<ChatMessage>) =>
      this.messages.update((list) => list.map((m, i) => (i === index ? { ...m, ...change } : m)));
    this.sub = this.api
      .askAssistant(assistant.id, {
        fen: ctx.fen,
        moves: ctx.moves,
        variant: ctx.variant,
        player: ctx.player,
        verdict: ctx.verdict,
        history,
        question,
        model: pick.model,
        effort: pick.effort,
        game: this.gameId(),
        at: ctx.label,
      })
      .subscribe({
        next: (e) => {
          if (e.type === 'status') this.status.set(e.text);
          else if (e.type === 'answer') {
            const model = e.model ? (assistant.models.find((m) => m.id === e.model)?.label ?? e.model) : null;
            const by = answerMeta({ assistantName: e.assistantName ?? assistant.name, modelLabel: model, effort: e.effort, ms: e.ms, engine: e.engine, depth: e.depth });
            const meta = [by, checkNote(e.check, assistant.name)].filter(Boolean).join(' · ');
            update({
              answer: e.text,
              html: renderMarkdown(e.text),
              meta: e.saveError ? `${meta} · not saved: ${e.saveError}` : meta,
            });
          } else update({ error: e.error });
        },
        error: (err: unknown) => {
          update({ error: errorText(err) });
          this.endRun();
        },
        complete: () => {
          if (!this.messages()[index]?.answer && !this.messages()[index]?.error) update({ error: 'The answer stream ended without an answer.' });
          this.endRun();
          this.scrollDown();
        },
      });
  }

  stop(): void {
    if (!this.sub) return;
    this.sub.unsubscribe();
    this.messages.update((list) => list.map((m) => (!m.answer && !m.error ? { ...m, error: 'Stopped.' } : m)));
    this.endRun();
  }

  private endRun(): void {
    this.sub = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private scrollDown(): void {
    setTimeout(() => {
      const el = this.scroller()?.nativeElement;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }
}

/** A saved exchange as a chat message. */
function savedMessage(e: SavedChatEntry): ChatMessage {
  return {
    question: e.question,
    at: e.at,
    assistant: e.assistantName,
    answer: e.answer,
    html: renderMarkdown(e.answer),
    error: null,
    meta: answerMeta({ ...e, modelLabel: e.modelLabel ?? e.model }),
  };
}

function readPicks(): Record<string, ModelPick> {
  try {
    const raw = JSON.parse(localStorage.getItem(PICKS_KEY) ?? '{}') as unknown;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, ModelPick>) : {};
  } catch {
    return {};
  }
}

function readChoice(): string | null {
  try {
    return localStorage.getItem(ASSISTANT_KEY);
  } catch {
    return null;
  }
}
