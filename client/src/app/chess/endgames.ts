import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import type { DrawShape } from 'chessground/draw';
import { makeFen } from 'chessops/fen';
import { makeUci } from 'chessops/util';
import type { Subscription } from 'rxjs';
import { renderMarkdown } from '../core/markdown';
import { Board, type BoardMove } from './board';
import { ChessApiService, errorText } from './chess-api.service';
import { checkColor, destsFor, gameOver, lastMoveKeys, moveFromBoard } from './logic/board';
import { drillOutcome, evalFor, positionAfter, type DrillOutcome } from './logic/puzzle';
import type { Endgame } from './models';

/** How long the engine thinks per move in a drill: full strength, quick replies. */
const ENGINE_MS = 700;

/**
 * Endgame drills: positions from the data folder's `endgames/` folder, played out
 * against Stockfish at full strength. You play the side to move; the goal
 * (checkmate, promote, or hold the draw) decides when the drill is won.
 */
@Component({
  selector: 'app-endgames-panel',
  imports: [Board],
  template: `
    @if (!current()) {
      @if (loadError()) {
        <p class="error">{{ loadError() }}</p>
      } @else if (loaded() && endgames().length === 0) {
        <p class="muted">
          No endgames yet. They are Markdown files in your data folder, under <code>endgames/</code>. The user guide has the
          format.
        </p>
      }
      <div class="groups">
        @for (g of groups(); track g.name) {
          <div class="card">
            <h2>{{ g.name }}</h2>
            <ul>
              @for (e of g.items; track e.id) {
                <li>
                  <button type="button" class="link" (click)="open(e)">{{ e.name }}</button>
                  <span class="goal">{{ goalShort(e) }}</span>
                  @if (e.solved) {
                    <span class="ok" [title]="e.solved + ' of ' + e.attempts + ' tries'">✓ {{ e.solved }}</span>
                  } @else if (e.attempts) {
                    <span class="muted small">{{ e.attempts }} tr{{ e.attempts === 1 ? 'y' : 'ies' }}</span>
                  }
                  <div class="muted small">{{ e.summary }}</div>
                </li>
              }
            </ul>
          </div>
        }
      </div>
    } @else {
      @let e = current()!;
      <div class="drill">
        <section class="board-col">
          <app-board
            [fen]="fen()"
            [orientation]="e.side"
            [dests]="dests()"
            [lastMove]="lastMove()"
            [check]="check()"
            [shapes]="hintShapes()"
            (moved)="onMove($event)"
          />
          <div class="controls">
            <button type="button" (click)="takeBack()" [disabled]="moves().length === 0">↶ Take back</button>
            <button type="button" (click)="hint()" [disabled]="!yourTurn()">💡 Best move</button>
            <button type="button" (click)="restart()">↺ Restart</button>
            <span class="spacer"></span>
            <button type="button" (click)="back()">← All endgames</button>
          </div>
        </section>
        <section class="side-col">
          <div class="card">
            <h2>{{ e.name }}</h2>
            <p class="goal-line">
              <span class="swatch" [class.black]="e.side === 'black'"></span>
              You play {{ e.side === 'white' ? 'White' : 'Black' }} — {{ goalText(e) }}
            </p>
            @if (outcome(); as o) {
              <p class="result" [class.ok]="o.result === 'success'" [class.bad]="o.result === 'fail'">
                {{ o.result === 'success' ? '✓' : '✗' }} {{ o.reason }}
              </p>
              @if (o.result === 'success' && helps()) {
                <p class="muted small">With {{ helps() }} take-back{{ helps() === 1 ? '' : 's' }} or hint{{ helps() === 1 ? '' : 's' }} — try it clean next time.</p>
              }
              <div class="row-buttons">
                <button type="button" class="primary" (click)="restart()">Try again</button>
                @if (o.result === 'fail') {
                  <button type="button" (click)="takeBack()">Take back and carry on</button>
                }
              </div>
            } @else if (thinking()) {
              <p class="muted">Stockfish is thinking…</p>
            } @else {
              <p>Your move.{{ e.goal === 'draw' && e.holdMoves ? ' Moves held: ' + yourMoves() + ' / ' + e.holdMoves : ' Moves: ' + yourMoves() }}</p>
            }
            @if (note()) {
              <p class="warn small">{{ note() }}</p>
            }
            @if (error()) {
              <p class="error small">{{ error() }}</p>
            }
            <div class="row-buttons">
              <button type="button" class="link" (click)="showHint.set(!showHint())">{{ showHint() ? 'Hide the explanation' : 'How is this done?' }}</button>
            </div>
            @if (showHint()) {
              <div class="md hint" [innerHTML]="hintHtml()"></div>
            }
          </div>
        </section>
      </div>
    }
  `,
  styles: `
    .groups {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
      gap: 0.9rem;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.7rem 0.85rem;
    }
    h2 {
      font-size: 1.05rem;
      margin: 0 0 0.4rem;
    }
    ul {
      list-style: none;
      padding: 0;
      margin: 0;
    }
    li {
      padding: 0.35rem 0;
      border-bottom: 1px solid var(--border);
    }
    li:last-child {
      border-bottom: none;
    }
    button.link {
      border: none;
      background: none;
      padding: 0;
      color: var(--accent);
      font-weight: 600;
    }
    button.link:hover {
      text-decoration: underline;
    }
    .goal {
      font-size: 0.75rem;
      margin-left: 0.4rem;
      padding: 0 0.4rem;
      border-radius: 999px;
      border: 1px solid var(--border-strong);
      color: var(--muted);
    }
    .drill {
      display: grid;
      grid-template-columns: minmax(280px, 620px) minmax(300px, 1fr);
      gap: 1.4rem;
      align-items: start;
    }
    @media (max-width: 900px) {
      .drill {
        grid-template-columns: 1fr;
      }
    }
    .board-col,
    .side-col {
      display: flex;
      flex-direction: column;
      gap: 0.7rem;
      min-width: 0;
    }
    .controls {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
    }
    .controls .spacer {
      flex: 1;
    }
    .goal-line {
      display: flex;
      align-items: center;
      gap: 0.45rem;
    }
    .result {
      font-weight: 600;
    }
    .ok {
      color: #2e9e5b;
      margin-left: 0.4rem;
    }
    .bad {
      color: #d33d3d;
    }
    .warn {
      color: #c98500;
    }
    .row-buttons {
      display: flex;
      flex-wrap: wrap;
      gap: 0.4rem;
      margin-top: 0.5rem;
      align-items: center;
    }
    .hint {
      margin-top: 0.5rem;
      font-size: 0.93rem;
      line-height: 1.5;
    }
    .muted {
      color: var(--muted);
    }
    .small {
      font-size: 0.85rem;
    }
    .error {
      color: var(--danger-text);
    }
  `,
})
export class EndgamesPanel {
  private readonly api = inject(ChessApiService);

  readonly endgames = signal<Endgame[]>([]);
  readonly loaded = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly current = signal<Endgame | null>(null);

  readonly moves = signal<string[]>([]);
  readonly thinking = signal(false);
  readonly outcome = signal<DrillOutcome | null>(null);
  readonly note = signal<string | null>(null);
  readonly error = signal<string | null>(null);
  readonly hintShapes = signal<DrawShape[]>([]);
  /** Take-backs and hints used this attempt. */
  readonly helps = signal(0);
  readonly showHint = signal(false);

  private recorded = false;
  private startedAt = 0;
  private sub: Subscription | null = null;

  constructor() {
    this.load();
    inject(DestroyRef).onDestroy(() => this.sub?.unsubscribe());
  }

  private load(): void {
    this.api.endgames().subscribe({
      next: (list) => {
        this.endgames.set(list);
        this.loaded.set(true);
      },
      error: (err: unknown) => this.loadError.set(errorText(err)),
    });
  }

  readonly groups = computed(() => {
    const out: { name: string; items: Endgame[] }[] = [];
    for (const e of this.endgames()) {
      const g = out.find((x) => x.name === e.group) ?? out[out.push({ name: e.group, items: [] }) - 1]!;
      g.items.push(e);
    }
    return out;
  });

  private readonly position = computed(() => {
    const e = this.current();
    return e ? positionAfter(e.fen, this.moves(), this.moves().length) : null;
  });

  readonly fen = computed(() => {
    const pos = this.position();
    return pos ? makeFen(pos.toSetup()) : '8/8/8/8/8/8/8/8 w - - 0 1';
  });

  /** Every position so far, for threefold repetition. */
  private history(): string[] {
    const e = this.current()!;
    return Array.from({ length: this.moves().length + 1 }, (_, i) => makeFen(positionAfter(e.fen, this.moves(), i).toSetup()));
  }

  readonly lastMove = computed(() => {
    const m = this.moves();
    return m.length ? lastMoveKeys(m[m.length - 1]) : undefined;
  });

  readonly check = computed(() => {
    const pos = this.position();
    return pos ? checkColor(pos) : false;
  });

  readonly yourTurn = computed(() => {
    const e = this.current();
    const pos = this.position();
    return !!e && !!pos && pos.turn === e.side && !this.thinking() && !this.outcome() && !pos.isEnd();
  });

  readonly dests = computed(() => {
    const pos = this.position();
    return this.yourTurn() && pos ? destsFor(pos, false) : null;
  });

  readonly yourMoves = computed(() => Math.ceil(this.moves().length / 2));

  readonly hintHtml = computed(() => renderMarkdown(this.current()?.hint ?? ''));

  goalShort(e: Endgame): string {
    return e.goal === 'mate' ? 'mate' : e.goal === 'promote' ? 'promote' : 'draw';
  }

  goalText(e: Endgame): string {
    if (e.goal === 'mate') return 'checkmate the engine.';
    if (e.goal === 'promote') return 'promote the pawn and keep the win.';
    return e.holdMoves ? `hold the draw for ${e.holdMoves} moves.` : 'hold the draw.';
  }

  open(e: Endgame): void {
    this.current.set(e);
    this.showHint.set(false);
    this.restart();
  }

  back(): void {
    this.sub?.unsubscribe();
    this.current.set(null);
    this.load();
  }

  restart(): void {
    this.sub?.unsubscribe();
    this.moves.set([]);
    this.thinking.set(false);
    this.outcome.set(null);
    this.note.set(null);
    this.error.set(null);
    this.hintShapes.set([]);
    this.helps.set(0);
    this.recorded = false;
    this.startedAt = Date.now();
  }

  onMove(m: BoardMove): void {
    const e = this.current();
    const pos = this.position();
    if (!e || !pos || !this.yourTurn()) return;
    const move = moveFromBoard(pos, m.orig, m.dest, m.promotion);
    if (!move) return;
    this.hintShapes.set([]);
    this.note.set(null);
    this.moves.update((l) => [...l, makeUci(move)]);
    const promoted = 'promotion' in move && !!move.promotion;
    const over = gameOver(this.position()!, this.history());
    const now = drillOutcome(e.goal, { ...this.state(e), over, youMoved: true, promoted, evalForYou: null });
    if (over || now) return this.finish(now!);
    this.reply(e, promoted);
  }

  private state(e: Endgame) {
    return { side: e.side, yourMoves: this.yourMoves(), holdMoves: e.holdMoves };
  }

  /** Stockfish's answer; its eval of the position also tells whether the drill is won or lost. */
  private reply(e: Endgame, promoted: boolean): void {
    this.thinking.set(true);
    this.error.set(null);
    this.sub = this.api.analyse({ fen: e.fen, moves: this.moves(), multipv: 1, moveTimeMs: ENGINE_MS }).subscribe({
      next: (r) => {
        this.thinking.set(false);
        const line = r.lines[0];
        const forYou = line ? evalFor(line.eval, e.side) : null;
        const afterYours = drillOutcome(e.goal, { ...this.state(e), over: null, youMoved: true, promoted, evalForYou: forYou });
        if (afterYours) return this.finish(afterYours);
        if (e.goal !== 'draw' && forYou !== null && forYou < 100) {
          this.note.set(`Stockfish no longer sees a win here (${line!.evalText}). Take back and look for another way?`);
        }
        const uci = line?.uci[0];
        if (!uci) return;
        this.moves.update((l) => [...l, uci]);
        const over = gameOver(this.position()!, this.history());
        const after = drillOutcome(e.goal, { ...this.state(e), over, youMoved: false, promoted: false, evalForYou: forYou });
        if (after) this.finish(after);
      },
      error: (err: unknown) => {
        this.thinking.set(false);
        this.error.set(errorText(err));
      },
    });
  }

  private finish(o: DrillOutcome): void {
    this.outcome.set(o);
    const e = this.current();
    if (!e || this.recorded) return;
    this.recorded = true;
    this.api
      .recordAttempt({ puzzle: `endgame:${e.id}`, solved: o.result === 'success', hints: this.helps(), shown: false, ms: Date.now() - this.startedAt })
      .subscribe({ error: (err: unknown) => this.error.set(`Not saved: ${errorText(err)}`) });
  }

  takeBack(): void {
    const e = this.current();
    if (!e || this.moves().length === 0) return;
    this.sub?.unsubscribe();
    this.thinking.set(false);
    // Back to your last turn: your move, and the reply to it when there was one.
    const pos = this.position()!;
    const drop = pos.turn === e.side ? 2 : 1;
    this.moves.update((l) => l.slice(0, Math.max(0, l.length - drop)));
    this.outcome.set(null);
    this.note.set(null);
    this.hintShapes.set([]);
    this.helps.update((h) => h + 1);
  }

  hint(): void {
    const e = this.current();
    if (!e || !this.yourTurn()) return;
    this.helps.update((h) => h + 1);
    this.api.analyse({ fen: e.fen, moves: this.moves(), multipv: 1, moveTimeMs: ENGINE_MS }).subscribe({
      next: (r) => {
        const keys = lastMoveKeys(r.lines[0]?.uci[0]);
        if (keys) this.hintShapes.set([{ orig: keys[0] as never, dest: keys[1] as never, brush: 'green' }]);
      },
      error: (err: unknown) => this.error.set(errorText(err)),
    });
  }
}
