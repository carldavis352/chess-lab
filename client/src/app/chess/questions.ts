import { Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { renderMarkdown } from '../core/markdown';
import { Board } from './board';
import { ChessApiService, errorText } from './chess-api.service';
import type { Question } from './models';

/**
 * Every question pinned to a position, open ones first. Answers are written by
 * an AI over MCP (or by hand) into the question's file; this page shows
 * them on refresh.
 */
@Component({
  selector: 'app-questions',
  imports: [Board, RouterLink],
  template: `
    <div class="head">
      <h1>Questions</h1>
      <button type="button" (click)="load()">Refresh</button>
    </div>
    <p class="muted">
      Ask from any position on the review board. With the MCP server connected, tell your AI app
      <em>"answer my chess questions"</em> (or run the <code>answer-questions</code> prompt) and the answers land here.
    </p>
    @if (error()) {
      <p class="error">{{ error() }}</p>
    }
    @if (!error() && questions().length === 0) {
      <p class="muted">No questions yet.</p>
    }
    @for (q of sorted(); track q.id) {
      <article class="card" [class.open]="q.status === 'open'">
        <div class="mini">
          <app-board [fen]="q.fen" [coordinates]="false" [orientation]="q.fen.split(' ')[1] === 'b' ? 'black' : 'white'" />
        </div>
        <div class="body">
          <div class="meta">
            <span class="status">{{ q.status }}</span>
            @if (q.game) {
              <a [routerLink]="['/game', q.game]" [queryParams]="q.moves.length ? { line: q.moves.join(' ') } : { ply: q.ply }">
                {{ q.game }}{{ q.lastMove ? ' · after ' + q.lastMove : '' }}
              </a>
            } @else {
              <a routerLink="/analysis" [queryParams]="{ fen: q.fen }">Open position</a>
            }
            <span class="muted">{{ q.asked.slice(0, 16).replace('T', ' ') }}</span>
          </div>
          <p class="question">{{ q.question }}</p>
          @if (q.answer) {
            <div class="md answer" [innerHTML]="html(q.answer)"></div>
            <p class="muted small">— {{ q.coach ?? 'answer' }}, {{ q.answered?.slice(0, 10) }}</p>
          }
        </div>
      </article>
    }
  `,
  styles: `
    .head {
      display: flex;
      align-items: center;
      gap: 1rem;
    }
    h1 {
      margin: 0;
      font-size: 1.4rem;
    }
    .card {
      display: flex;
      gap: 1rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.8rem;
      margin-bottom: 0.8rem;
    }
    .card.open {
      border-left: 3px solid var(--accent);
    }
    .mini {
      width: 180px;
      flex: none;
    }
    .body {
      flex: 1;
      min-width: 0;
    }
    .meta {
      display: flex;
      flex-wrap: wrap;
      gap: 0.6rem;
      font-size: 0.86rem;
    }
    .status {
      font-weight: 700;
      text-transform: uppercase;
      font-size: 0.75rem;
      letter-spacing: 0.04em;
    }
    .question {
      white-space: pre-wrap;
      font-weight: 500;
    }
    .answer {
      border-top: 1px solid var(--border);
      padding-top: 0.5rem;
    }
    .muted {
      color: var(--muted);
    }
    .small {
      font-size: 0.82rem;
    }
    .error {
      color: var(--danger-text);
    }
    @media (max-width: 600px) {
      .card {
        flex-direction: column;
      }
    }
  `,
})
export class QuestionsPage {
  private readonly api = inject(ChessApiService);
  readonly questions = signal<Question[]>([]);
  readonly error = signal<string | null>(null);
  readonly sorted = computed(() =>
    [...this.questions()].sort((a, b) => (a.status === b.status ? b.asked.localeCompare(a.asked) : a.status === 'open' ? -1 : 1)),
  );

  constructor() {
    this.load();
  }

  load(): void {
    this.api.questions().subscribe({
      next: (qs) => {
        this.questions.set(qs);
        this.error.set(null);
      },
      error: (err: unknown) => this.error.set(errorText(err)),
    });
  }

  html(md: string): string {
    return renderMarkdown(md);
  }
}
