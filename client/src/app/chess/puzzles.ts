import { Component, DestroyRef, computed, inject, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import type { DrawShape } from 'chessground/draw';
import { makeUci } from 'chessops/util';
import { Board, type BoardMove } from './board';
import { ChessApiService, errorText } from './chess-api.service';
import { CoachChat } from './coach-chat';
import { EndgamesPanel } from './endgames';
import type { ChatContext } from './logic/chat';
import { checkColor, destsFor, lastMoveKeys, moveFromBoard } from './logic/board';
import { checkMove, fenAfter, IMPORT_THEMES, numberedSans, positionAfter, themeLabel } from './logic/puzzle';
import { of } from 'rxjs';
import type { AttemptResult, LichessImportState, NextPuzzle, Puzzle, PuzzleStats, ScanState } from './models';

type Tab = 'solve' | 'endgames' | 'sources';
type Source = 'all' | 'games' | 'lichess';
type Side = 'any' | 'you' | 'opponent' | 'missed';

const FILTER_KEY = 'chess.puzzleFilter';

interface Filter {
  source: Source;
  side: Side;
  theme: string | null;
}

function readFilter(): Filter {
  try {
    const f = JSON.parse(localStorage.getItem(FILTER_KEY) ?? 'null') as Partial<Filter> | null;
    return {
      source: f?.source === 'games' || f?.source === 'lichess' ? f.source : 'all',
      side: f?.side === 'you' || f?.side === 'opponent' || f?.side === 'missed' ? f.side : 'any',
      theme: typeof f?.theme === 'string' ? f.theme : null,
    };
  } catch {
    return { source: 'all', side: 'any', theme: null };
  }
}

/**
 * Puzzles: positions from your own games where one move wins (found by the
 * server's scan, Lichess's rules), and puzzles imported from the Lichess
 * database. You play the side to move after the opponent's move; a wrong
 * move counts as a miss, and missed puzzles come back for review. Endgame
 * drills and the puzzle sources live in the other two tabs.
 */
@Component({
  selector: 'app-puzzles-page',
  imports: [Board, CoachChat, EndgamesPanel, RouterLink],
  templateUrl: './puzzles.html',
  styleUrl: './puzzles.css',
})
export class PuzzlesPage {
  private readonly api = inject(ChessApiService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);

  readonly tab = signal<Tab>('solve');
  readonly filter = signal<Filter>(readFilter());
  readonly mode = signal<'new' | 'review'>('new');
  /** Working through one game's puzzles (`?game=`), in order. */
  readonly gameSet = signal<{ game: string; puzzles: Puzzle[]; index: number } | null>(null);

  readonly stats = signal<PuzzleStats | null>(null);
  readonly puzzle = signal<Puzzle | null>(null);
  readonly pick = signal<{ reason: 'new' | 'review' | null; due: number; unseen: number } | null>(null);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly empty = signal<string | null>(null);

  /** The moves on the board so far (the puzzle's line, or your alternative mate at the end). */
  readonly line = signal<string[]>([]);
  readonly phase = signal<'intro' | 'play' | 'solved' | 'failed'>('intro');
  readonly mistakes = signal(0);
  readonly hints = signal(0);
  readonly shown = signal(false);
  readonly feedback = signal<'good' | 'wrong' | null>(null);
  /** The board's outline: a moment of green or red after each move. */
  readonly glow = signal<'good' | 'wrong' | null>(null);
  /** A wrong move, shown for a moment before it is taken back. */
  readonly flash = signal<{ fen: string; uci: string } | null>(null);
  readonly result = signal<AttemptResult | null>(null);
  readonly recordError = signal<string | null>(null);

  readonly IMPORT_THEMES = IMPORT_THEMES;
  readonly themeLabel = themeLabel;

  private recorded = false;
  private handledQuery: string | null = null;
  private startedAt = 0;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private readonly chat = viewChild(CoachChat);

  // ---- sources tab ----------------------------------------------------------
  readonly scan = signal<ScanState | null>(null);
  readonly lichess = signal<LichessImportState | null>(null);
  readonly sourceError = signal<string | null>(null);
  readonly importCount = signal(500);
  readonly importMin = signal(1000);
  readonly importMax = signal(2000);
  readonly importThemes = signal<string[]>([]);
  private poll: ReturnType<typeof setInterval> | null = null;

  constructor() {
    this.route.queryParamMap.pipe(takeUntilDestroyed()).subscribe((q) => {
      const tab = q.get('tab');
      this.tab.set(tab === 'endgames' || tab === 'sources' ? tab : 'solve');
      const id = q.get('id');
      const game = q.get('game');
      // Only a new puzzle or game in the address loads one: switching tabs keeps the board.
      const key = `${id ?? ''}|${game ?? ''}`;
      if (key === this.handledQuery) return;
      this.handledQuery = key;
      if (game) this.openGame(game);
      else if (id) this.openPuzzle(id);
      else if (!this.puzzle()) this.fetchNext();
    });
    this.refreshStats();
    this.refreshSources();
    inject(DestroyRef).onDestroy(() => {
      this.clearTimers();
      this.stopPolling();
    });
  }

  // ---- what's on the board --------------------------------------------------

  readonly boardFen = computed(() => {
    const p = this.puzzle();
    if (!p) return '8/8/8/8/8/8/8/8 w - - 0 1';
    return this.flash()?.fen ?? fenAfter(p.fen, this.line(), this.line().length);
  });

  private readonly position = computed(() => {
    const p = this.puzzle();
    return p ? positionAfter(p.fen, this.line(), this.line().length) : null;
  });

  readonly lastMove = computed(() => {
    const f = this.flash();
    if (f) return lastMoveKeys(f.uci);
    const l = this.line();
    return l.length ? lastMoveKeys(l[l.length - 1]) : undefined;
  });

  readonly check = computed(() => {
    const pos = this.position();
    return pos && !this.flash() ? checkColor(pos) : false;
  });

  readonly yourTurn = computed(() => {
    const p = this.puzzle();
    const pos = this.position();
    return !!p && !!pos && this.phase() === 'play' && !this.flash() && pos.turn === p.solver && !pos.isEnd();
  });

  readonly dests = computed(() => {
    const pos = this.position();
    return this.yourTurn() && pos ? destsFor(pos, this.puzzle()!.variant === 'chess960') : null;
  });

  readonly hintShapes = signal<DrawShape[]>([]);

  readonly ended = computed(() => this.phase() === 'solved' || this.phase() === 'failed');

  /** "23... Bxe5", then the solution: "24. Nf5", "exf5", "25. Qxd5". */
  readonly sans = computed(() => {
    const p = this.puzzle();
    return p ? numberedSans(p.fen, p.moves) : [];
  });

  readonly setupMove = computed(() => this.sans()[0] ?? '');
  /** "23... Bxf7 24. Qd8+": numbered from its first move, whoever is to play. */
  readonly solution = computed(() => {
    const p = this.puzzle();
    return p ? numberedSans(p.fen, p.moves, 1).slice(1).join(' ') : '';
  });

  readonly prompt = computed(() => {
    const p = this.puzzle();
    if (!p) return '';
    const side = p.solver === 'white' ? 'White' : 'Black';
    if (p.game?.you === 'opponent') return `Your opponent's chance: find the best move for ${side}.`;
    return `Find the best move for ${side}.`;
  });

  readonly title = computed(() => {
    const p = this.puzzle();
    if (!p) return '';
    if (p.game) {
      const g = p.game;
      const vs = g.you === 'solver' || g.you === 'opponent' ? (p.solver === 'white') === (g.you === 'solver') ? g.black : g.white : null;
      return vs ? `From your game against ${vs}` : `From ${g.white ?? '?'} – ${g.black ?? '?'}`;
    }
    return 'Lichess puzzle';
  });

  readonly chatContext = computed<ChatContext | null>(() => {
    const p = this.puzzle();
    if (!p) return null;
    return {
      fen: p.fen,
      moves: p.moves.slice(0, 1),
      variant: p.variant,
      player: p.solver,
      verdict: null,
      label: `puzzle: after ${this.setupMove()}`,
    };
  });

  readonly explainQuestion = computed(
    () => `Explain this puzzle: after ${this.setupMove()}, the solution is ${this.solution()}. Why does it work, and what idea should I look for next time?`,
  );

  readonly themeOptions = computed(() => {
    const s = this.stats();
    return s ? s.themes.filter((t) => t.puzzles > 0) : [];
  });

  // ---- choosing puzzles -----------------------------------------------------

  setFilter(change: Partial<Filter>): void {
    this.filter.update((f) => ({ ...f, ...change }));
    try {
      localStorage.setItem(FILTER_KEY, JSON.stringify(this.filter()));
    } catch {
      /* the choice just won't persist */
    }
    this.gameSet.set(null);
    this.fetchNext();
  }

  setMode(mode: 'new' | 'review'): void {
    this.mode.set(mode);
    this.gameSet.set(null);
    this.fetchNext();
  }

  next(): void {
    const set = this.gameSet();
    if (set && set.index + 1 < set.puzzles.length) {
      this.gameSet.set({ ...set, index: set.index + 1 });
      this.begin(set.puzzles[set.index + 1]!);
      return;
    }
    if (set) this.clearQuery();
    this.gameSet.set(null);
    this.fetchNext();
  }

  private clearQuery(): void {
    void this.router.navigate([], { relativeTo: this.route, queryParams: { tab: this.tab() === 'solve' ? null : this.tab() }, replaceUrl: true });
  }

  /** The next pick, fetched while the last puzzle's result was on screen (`key` = the filter it was fetched for). */
  private prefetched: { key: string; next: NextPuzzle } | null = null;

  private filterKey(): string {
    return JSON.stringify([this.filter(), this.mode(), this.puzzle()?.id ?? null]);
  }

  /** Fetch the next puzzle in the background once the attempt is saved, so "Next" is instant. */
  private prefetch(): void {
    if (this.gameSet()) return;
    const key = this.filterKey();
    this.api.nextPuzzle({ ...this.filter(), mode: this.mode(), exclude: this.puzzle()?.id ?? null }).subscribe({
      next: (r) => {
        if (key === this.filterKey()) this.prefetched = { key, next: r };
      },
      error: () => undefined,
    });
  }

  private fetchNext(): void {
    const f = this.filter();
    const ready = this.prefetched?.key === this.filterKey() ? this.prefetched.next : null;
    this.prefetched = null;
    this.loading.set(true);
    this.error.set(null);
    const source = ready ? of(ready) : this.api.nextPuzzle({ ...f, mode: this.mode(), exclude: this.puzzle()?.id ?? null });
    source.subscribe({
      next: (r) => {
        this.loading.set(false);
        this.pick.set({ reason: r.reason, due: r.due, unseen: r.unseen });
        if (r.puzzle) {
          this.empty.set(null);
          this.begin(r.puzzle);
        } else {
          this.puzzle.set(null);
          this.empty.set(
            this.mode() === 'review'
              ? 'No missed puzzles are due right now.'
              : this.stats()?.pools.games.total || this.stats()?.pools.lichess.total
                ? "You've tried every puzzle that matches these filters."
                : 'No puzzles yet — find some in your games, or import some from Lichess.',
          );
        }
      },
      error: (err: unknown) => {
        this.loading.set(false);
        this.error.set(errorText(err));
      },
    });
  }

  private openPuzzle(id: string): void {
    this.loading.set(true);
    this.api.puzzle(id).subscribe({
      next: (r) => {
        this.loading.set(false);
        this.begin(r.puzzle);
      },
      error: (err: unknown) => {
        this.loading.set(false);
        this.error.set(errorText(err));
      },
    });
  }

  private openGame(game: string): void {
    this.loading.set(true);
    this.api.gamePuzzles(game).subscribe({
      next: (r) => {
        this.loading.set(false);
        if (r.puzzles.length === 0) {
          this.empty.set(r.scanned ? 'No puzzles were found in that game.' : "That game hasn't been searched for puzzles yet.");
          this.puzzle.set(null);
          return;
        }
        this.gameSet.set({ game, puzzles: r.puzzles, index: 0 });
        this.begin(r.puzzles[0]!);
      },
      error: (err: unknown) => {
        this.loading.set(false);
        this.error.set(errorText(err));
      },
    });
  }

  // ---- solving --------------------------------------------------------------

  private begin(p: Puzzle, retry = false): void {
    this.clearTimers();
    this.puzzle.set(p);
    this.line.set([]);
    this.phase.set('intro');
    this.mistakes.set(0);
    this.hints.set(0);
    this.shown.set(false);
    this.feedback.set(null);
    this.flash.set(null);
    this.hintShapes.set([]);
    if (!retry) {
      this.recorded = false;
      this.result.set(null);
      this.recordError.set(null);
    }
    // The opponent's move that sets the puzzle, after a beat to see the position.
    this.later(700, () => {
      this.line.set([p.moves[0]!]);
      this.phase.set('play');
      this.startedAt = Date.now();
    });
  }

  retry(): void {
    const p = this.puzzle();
    if (p) this.begin(p, true);
  }

  onMove(m: BoardMove): void {
    const p = this.puzzle();
    const pos = this.position();
    if (!p || !pos || !this.yourTurn()) return;
    const move = moveFromBoard(pos, m.orig, m.dest, m.promotion);
    if (!move) return;
    const uci = makeUci(move);
    const n = this.line().length;
    const verdict = checkMove(p.fen, p.moves, n, uci);
    this.hintShapes.set([]);
    if (verdict === 'wrong') {
      this.mistakes.update((x) => x + 1);
      this.feedback.set('wrong');
      this.flashGlow('wrong');
      this.flash.set({ fen: fenAfter(p.fen, [...this.line(), uci], n + 1), uci });
      this.later(650, () => this.flash.set(null));
      this.record(false);
      return;
    }
    this.line.update((l) => [...l, uci]);
    this.feedback.set('good');
    this.flashGlow('good');
    if (verdict === 'solved') {
      this.phase.set('solved');
      this.record(this.mistakes() === 0 && this.hints() === 0);
      return;
    }
    this.later(450, () => {
      this.line.update((l) => [...l, p.moves[n + 1]!]);
      this.feedback.set(null);
    });
  }

  hint(): void {
    const p = this.puzzle();
    const pos = this.position();
    if (!p || !pos || !this.yourTurn()) return;
    const expected = p.moves[this.line().length];
    const keys = expected ? lastMoveKeys(expected) : undefined;
    if (!keys) return;
    this.hints.update((h) => h + 1);
    // First hint: the piece to move. Second: the move itself.
    this.hintShapes.set(
      this.hints() === 1 ? [{ orig: keys[0] as never, brush: 'green' }] : [{ orig: keys[0] as never, dest: keys[1] as never, brush: 'green' }],
    );
  }

  showSolution(): void {
    const p = this.puzzle();
    if (!p || this.ended()) return;
    this.shown.set(true);
    this.record(false);
    this.phase.set('failed');
    this.flash.set(null);
    this.hintShapes.set([]);
    const step = () => {
      if (this.line().length >= p.moves.length) return;
      this.line.update((l) => [...l, p.moves[l.length]!]);
      this.later(600, step);
    };
    this.later(200, step);
  }

  /** One attempt per puzzle shown: the first miss, a look at the answer, or a clean solve. */
  private record(solved: boolean): void {
    const p = this.puzzle();
    if (!p || this.recorded) return;
    this.recorded = true;
    this.api
      .recordAttempt({ puzzle: p.id, solved, hints: this.hints(), shown: this.shown(), ms: Math.max(0, Date.now() - this.startedAt) })
      .subscribe({
        next: (r) => {
          if (this.puzzle()?.id === p.id) this.result.set(r);
          this.refreshStats();
          if (this.puzzle()?.id === p.id) this.prefetch();
        },
        error: (err: unknown) => this.recordError.set(`Not saved: ${errorText(err)}`),
      });
  }

  explain(): void {
    this.chat()?.ask(this.explainQuestion());
  }

  analyseParams(): Record<string, string> {
    const p = this.puzzle();
    return p ? { fen: fenAfter(p.fen, p.moves, 1) } : {};
  }

  private glowTimer: ReturnType<typeof setTimeout> | null = null;

  private flashGlow(kind: 'good' | 'wrong'): void {
    this.glow.set(kind);
    if (this.glowTimer) clearTimeout(this.glowTimer);
    this.glowTimer = setTimeout(() => this.glow.set(null), 900);
  }

  private later(ms: number, fn: () => void): void {
    this.timers.push(setTimeout(fn, ms));
  }

  private clearTimers(): void {
    this.timers.forEach(clearTimeout);
    this.timers = [];
  }

  // ---- stats and sources ----------------------------------------------------

  refreshStats(): void {
    this.api.puzzleStats().subscribe({ next: (s) => this.stats.set(s), error: () => undefined });
  }

  setTab(tab: Tab): void {
    this.tab.set(tab);
    void this.router.navigate([], { relativeTo: this.route, queryParams: { tab: tab === 'solve' ? null : tab }, queryParamsHandling: 'merge', replaceUrl: true });
    if (tab === 'sources') this.refreshSources();
  }

  refreshSources(): void {
    this.api.scanState().subscribe({ next: (s) => this.scan.set(s), error: (err: unknown) => this.sourceError.set(errorText(err)) });
    this.api.lichessState().subscribe({ next: (s) => this.lichess.set(s), error: (err: unknown) => this.sourceError.set(errorText(err)) });
    this.watchJobs();
  }

  private running(state: { job: { status: string } } | null): boolean {
    return state?.job.status === 'running' || state?.job.status === 'stopping';
  }

  /** Poll the jobs while one runs; stop when both are idle. */
  private watchJobs(): void {
    if (this.poll) return;
    this.poll = setInterval(() => {
      const scanning = this.running(this.scan());
      const importing = this.running(this.lichess());
      if (scanning) {
        this.api.scanState().subscribe({
          next: (s) => {
            this.scan.set(s);
            if (!this.running(s)) this.refreshStats();
          },
        });
      }
      if (importing) {
        this.api.lichessState().subscribe({
          next: (s) => {
            this.lichess.set(s);
            if (!this.running(s)) this.refreshStats();
          },
        });
      }
      if (!scanning && !importing) this.stopPolling();
    }, 1000);
  }

  private stopPolling(): void {
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
  }

  startScan(): void {
    this.sourceError.set(null);
    this.api.startScan().subscribe({
      next: (s) => {
        this.scan.update((old) => ({ ...old, ...s }));
        this.watchJobs();
      },
      error: (err: unknown) => this.sourceError.set(errorText(err)),
    });
  }

  stopScan(): void {
    this.api.stopScan().subscribe({ next: (s) => this.scan.update((old) => ({ ...old, ...s })) });
  }

  startImport(): void {
    this.sourceError.set(null);
    this.api
      .startLichessImport({ count: this.importCount(), minRating: this.importMin(), maxRating: this.importMax(), themes: this.importThemes() })
      .subscribe({
        next: (s) => {
          this.lichess.update((old) => ({ ...old, ...s }));
          this.watchJobs();
        },
        error: (err: unknown) => this.sourceError.set(errorText(err)),
      });
  }

  stopImport(): void {
    this.api.stopLichessImport().subscribe({ next: (s) => this.lichess.update((old) => ({ ...old, ...s })) });
  }

  toggleImportTheme(theme: string): void {
    this.importThemes.update((t) => (t.includes(theme) ? t.filter((x) => x !== theme) : [...t, theme]));
  }

  /** "about 12 minutes left", once enough games are done to tell. */
  readonly scanEta = computed(() => {
    const j = this.scan()?.job;
    if (!j || j.status !== 'running' || !j.startedAt || j.done < 3) return null;
    const elapsed = Date.now() - new Date(j.startedAt).getTime();
    const left = (elapsed / j.done) * (j.total - j.done);
    const min = Math.round(left / 60_000);
    return min < 1 ? 'under a minute left' : `about ${min} minute${min === 1 ? '' : 's'} left`;
  });

  percent(done: number, total: number | null | undefined): number {
    return total ? Math.min(100, Math.round((done / total) * 100)) : 0;
  }

  mb(bytes: number | null | undefined): string {
    return bytes ? `${(bytes / 1_048_576).toFixed(bytes < 10_485_760 ? 1 : 0)} MB` : '0 MB';
  }

  number(v: string): number {
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n) : 0;
  }

  solvedPercent(solved: number, attempts: number): string {
    return attempts ? `${Math.round((solved / attempts) * 100)}%` : '–';
  }

  puzzleLabel(id: string): string {
    if (id.startsWith('lichess:')) return `Lichess ${id.slice(8)}`;
    const m = /^game:(.+):(\d+)$/.exec(id);
    return m ? `${m[1]} · ply ${m[2]}` : id;
  }

  inputValue(e: Event): string {
    return (e.target as HTMLInputElement | HTMLSelectElement).value;
  }
}
