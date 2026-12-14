import { Component, DestroyRef, HostListener, computed, effect, inject, signal } from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import type { DrawShape } from 'chessground/draw';
import { EMPTY, catchError, debounceTime, distinctUntilChanged, of, switchMap } from 'rxjs';
import { renderMarkdown } from '../core/markdown';
import { Board, type BoardMove } from './board';
import { BoardEditor } from './board-editor';
import { ChessApiService, errorText } from './chess-api.service';
import { CoachChat } from './coach-chat';
import type { ChatContext } from './logic/chat';
import { arrowFor, checkColor, destsFor, lastMoveKeys, moveFromBoard } from './logic/board';
import { clockOf, commentText, formatClock } from './logic/clock';
import {
  CASTLING_RIGHTS,
  EMPTY_PLACEMENT,
  START_PLACEMENT,
  castlingAllowed,
  setupFen,
  setupFromFen,
  setupProblem,
  type EditorSetup,
} from './logic/editor';
import { formatEval, lineArrowWidths, whiteWinPercent, type Evaluation, type Judgement } from './logic/eval';
import { isResumable } from './logic/resume';
import { GameTree, isValidFen, positionFromFen, type TreeNode } from './logic/tree';
import type { AnalysisState, EngineInfo, GameDetail, LiveUpdate, Question, Review } from './models';
import { material } from './logic/material';
import { EvalBar, EvalGraph, MaterialStrip, MoveList, type GraphPoint } from './widgets';

const LIVE_KEY = 'chess.liveEngine';
const DEPTHS = [
  { depth: 14, label: 'Quick (depth 14)' },
  { depth: 18, label: 'Standard (depth 18)' },
  { depth: 22, label: 'Deep (depth 22)' },
];

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeFlag(key: string, on: boolean): void {
  try {
    localStorage.setItem(key, on ? '1' : '0');
  } catch {
    /* storage unavailable — the toggle still works for this visit */
  }
}

/**
 * Review a game, or explore a position: the board, the move tree, the engine
 * (live, as you move), the full-game analysis with its graph and judgements,
 * and the two AI hooks — the written review and position questions — which an
 * AI writes into the data folder over MCP and this page shows.
 *
 * `/game/:id` reviews a stored game; `/analysis` is a free board (paste a FEN
 * or PGN, or arrive with `?fen=`).
 */
@Component({
  selector: 'app-review',
  imports: [Board, BoardEditor, CoachChat, EvalBar, EvalGraph, MaterialStrip, MoveList, RouterLink],
  templateUrl: './review.html',
  styleUrl: './review.css',
})
export class ReviewPage {
  private readonly api = inject(ChessApiService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  readonly depths = DEPTHS;

  // ---- the game and the tree ---------------------------------------------
  readonly gameId = signal<string | null>(null);
  readonly game = signal<GameDetail | null>(null);
  readonly tree = signal<GameTree>(GameTree.fromFen());
  /** The tree is mutable (explored lines); bump this to recompute views of it. */
  readonly version = signal(0);
  readonly currentId = signal('');
  readonly orientation = signal<'white' | 'black'>('white');
  readonly loadError = signal<string | null>(null);
  readonly loading = signal(false);

  // ---- engines -------------------------------------------------------------
  readonly engines = signal<EngineInfo[]>([]);
  readonly engineId = signal<string | null>(null);
  readonly liveOn = signal(readFlag(LIVE_KEY));
  readonly multipv = signal(3);
  readonly live = signal<LiveUpdate | null>(null);
  readonly liveError = signal<string | null>(null);

  // ---- analysis, review, questions ----------------------------------------
  readonly analysisState = signal<AnalysisState | null>(null);
  readonly analysisDepth = signal(18);
  readonly analysisError = signal<string | null>(null);
  readonly review = signal<Review | null>(null);
  readonly questions = signal<Question[]>([]);
  readonly tab = signal<'moves' | 'review' | 'questions'>('moves');
  readonly draft = signal('');
  readonly asking = signal(false);
  readonly notice = signal<string | null>(null);

  // ---- free board input ----------------------------------------------------
  readonly pasteText = signal('');

  // ---- position editor (free board) ----------------------------------------
  readonly CASTLING_RIGHTS = CASTLING_RIGHTS;
  readonly editing = signal(false);
  /** Puzzles the scan found in this game (links to the Puzzles page). */
  readonly puzzleCount = signal(0);
  readonly setup = signal<EditorSetup>({ placement: START_PLACEMENT, turn: 'white', castling: 'KQkq' });
  readonly setupFenText = computed(() => setupFen(this.setup()));
  readonly setupError = computed(() => setupProblem(this.setup()));
  /** A FEN typed into the editor that couldn't be read (the board keeps its position). */
  readonly setupFenError = signal<string | null>(null);
  /** Rights whose king and rook are on their squares; the others can't be ticked. */
  readonly castlingOk = computed(() => castlingAllowed(this.setup().placement));
  readonly saving = signal(false);

  readonly current = computed<TreeNode>(() => {
    this.version();
    const tree = this.tree();
    return tree.get(this.currentId()) ?? tree.root;
  });
  readonly pos = computed(() => positionFromFen(this.current().fen));
  readonly dests = computed(() => (this.pos().isEnd() ? new Map<string, string[]>() : destsFor(this.pos(), this.tree().chess960)));
  readonly lastMove = computed(() => lastMoveKeys(this.current().uci));
  readonly check = computed(() => checkColor(this.pos()));
  /** The side at the top of the board, so each strip sits by its own pieces. */
  readonly top = computed<'white' | 'black'>(() => (this.orientation() === 'white' ? 'black' : 'white'));
  readonly material = computed(() => {
    this.version();
    return material(this.tree().path(this.current()).map((n) => n.fen));
  });

  /** A player's name and rating for their strip; "White" / "Black" on the free board. */
  player(color: 'white' | 'black'): string {
    const g = this.game();
    const name = (color === 'white' ? g?.white : g?.black) ?? (color === 'white' ? 'White' : 'Black');
    const elo = color === 'white' ? g?.whiteElo : g?.blackElo;
    return elo && elo !== '?' ? `${name} (${elo})` : name;
  }

  readonly analysis = computed(() => {
    const s = this.analysisState();
    return s && (s.status === 'done' || s.status === 'stale') ? s.analysis : null;
  });
  readonly judgements = computed(() => {
    const map = new Map<number, Judgement>();
    for (const m of this.analysis()?.moves ?? []) map.set(m.ply, m.judgement);
    return map;
  });
  /** Stored analysis of the current position (main line only). */
  readonly stored = computed(() => {
    const node = this.current();
    const a = this.analysis();
    return node.mainline && a && this.analysisState()?.status === 'done' ? (a.positions[node.ply] ?? null) : null;
  });
  /** Stored judgement of the move that led here. */
  readonly moveVerdict = computed(() => {
    const node = this.current();
    const a = this.analysis();
    if (!node.mainline || node.ply === 0 || !a || this.analysisState()?.status !== 'done') return null;
    return a.moves[node.ply - 1] ?? null;
  });
  readonly liveHere = computed(() => {
    const l = this.live();
    return this.liveOn() && l && l.fen === this.current().fen ? l : null;
  });
  readonly shownEval = computed<Evaluation | null>(() => {
    const live = this.liveHere()?.lines[0]?.eval;
    if (live) return live;
    const stored = this.stored();
    if (!stored) return null;
    if (stored.terminal && stored.eval.mate === 0) return { cp: null, mate: this.pos().turn === 'white' ? -1 : 1 };
    return stored.eval;
  });
  readonly evalText = computed(() => {
    const stored = this.stored();
    if (!this.liveHere() && stored?.terminal) return stored.evalText;
    return formatEval(this.shownEval());
  });
  readonly whiteWin = computed(() => whiteWinPercent(this.shownEval()));

  readonly shapes = computed<DrawShape[]>(() => {
    const pos = this.pos();
    const shapes: DrawShape[] = [];
    const live = this.liveHere();
    if (live) {
      // Only near-best lines get an arrow, thinner the worse they are.
      const lines = live.lines.slice(0, 3);
      const widths = lineArrowWidths(lines.map((l) => l.eval), pos.turn);
      lines.forEach((line, i) => {
        const lineWidth = widths[i];
        const arrow = line.uci[0] ? arrowFor(pos, line.uci[0]) : null;
        if (arrow && lineWidth) shapes.push({ ...arrow, brush: i === 0 ? 'blue' : 'paleBlue', modifiers: { lineWidth } });
      });
    } else {
      const best = this.stored()?.best;
      const arrow = best ? arrowFor(pos, best) : null;
      if (arrow) shapes.push({ ...arrow, brush: 'green' });
    }
    const verdict = this.moveVerdict();
    const keys = this.lastMove();
    if (verdict && keys && ['inaccuracy', 'mistake', 'blunder'].includes(verdict.judgement)) {
      const fill = { inaccuracy: '#2d8fc4', mistake: '#c98500', blunder: '#d33d3d' }[verdict.judgement as 'inaccuracy'];
      shapes.push({ orig: keys[1] as DrawShape['orig'], label: { text: { inaccuracy: '?!', mistake: '?', blunder: '??' }[verdict.judgement as 'inaccuracy'], fill } });
    }
    return shapes;
  });

  readonly graph = computed<GraphPoint[]>(() => {
    const a = this.analysis();
    if (!a) return [];
    return a.positions.map((p) => ({ ply: p.ply, whiteWin: p.whiteWin, judgement: a.moves[p.ply - 1]?.judgement ?? null }));
  });

  readonly reviewHtml = computed(() => renderMarkdown(this.review()?.markdown));
  readonly openQuestions = computed(() => this.questions().filter((q) => q.status === 'open').length);
  readonly currentLabel = computed(() => this.labelFor(this.current()));
  /** The shown move's comments as read, and the clock they record (`[%clk]`, from chess.com, Lichess or Play). */
  readonly moveNote = computed(() => {
    this.version();
    const comments = this.current().comments;
    const text = comments.map(commentText).filter(Boolean).join(' ');
    const ms = clockOf(comments);
    return text || ms !== null ? { text, clock: ms !== null ? formatClock(ms) : null } : null;
  });
  /** What the coach chat is asked about: the position on the board, with the analysis's verdict on the move that led here. */
  readonly chatContext = computed<ChatContext>(() => {
    const tree = this.tree();
    const node = this.current();
    const m = this.moveVerdict();
    const before = m ? this.analysis()?.positions[node.ply - 1] : undefined;
    return {
      fen: tree.startFen,
      moves: tree.ucis(node),
      variant: tree.chess960 ? 'chess960' : 'standard',
      player: null,
      verdict: m
        ? {
            san: m.san,
            moveNumber: m.moveNumber,
            color: m.color,
            judgement: m.judgement,
            winBefore: m.winBefore,
            winAfter: m.winAfter,
            note: m.note,
            facts: [],
            best: m.best ? { text: m.bestLine.join(' '), evalText: before?.evalText ?? '' } : null,
            reply: null,
            terminal: null,
          }
        : null,
      label: node.san ? `after ${this.currentLabel()}` : 'at the start',
    };
  });
  readonly title = computed(() => {
    const g = this.game();
    if (!g) return 'Analysis board';
    return `${g.white ?? '?'} vs ${g.black ?? '?'}`;
  });
  readonly variantLabel = computed(() => (this.tree().chess960 ? 'Chess960 / Freestyle' : null));
  readonly engineInfo = computed(() => this.engines().find((e) => e.id === this.engineId()) ?? null);

  constructor() {
    this.api
      .engines()
      .pipe(takeUntilDestroyed())
      .subscribe({
        next: (r) => {
          this.engines.set(r.engines);
          this.engineId.set(r.analysisEngine);
          this.analysisDepth.set(r.analysisDepth);
        },
        error: () => this.engines.set([]),
      });

    this.route.paramMap.pipe(takeUntilDestroyed()).subscribe((params) => {
      const id = params.get('id');
      this.gameId.set(id);
      if (id) this.loadGame(id, Number(this.route.snapshot.queryParamMap.get('ply') ?? 0), this.route.snapshot.queryParamMap.get('line'));
      else this.loadFree(this.route.snapshot.queryParamMap.get('fen'));
    });

    // Live engine: follow the current position, restarting the stream on every move.
    const liveParams = computed(() => {
      if (!this.liveOn() || this.editing()) return null;
      const node = this.current();
      const tree = this.tree();
      return {
        key: `${node.fen}|${this.engineId()}|${this.multipv()}`,
        fen: tree.startFen,
        moves: tree.ucis(node),
        engine: this.engineId() ?? undefined,
        multipv: this.multipv(),
        variant: tree.chess960 ? 'chess960' : 'standard',
      };
    });
    toObservable(liveParams)
      .pipe(
        distinctUntilChanged((a, b) => a?.key === b?.key),
        debounceTime(120),
        switchMap((p) => {
          this.liveError.set(null);
          if (!p) return of(null);
          return this.api.live(p).pipe(
            catchError((err: unknown) => {
              this.liveError.set(errorText(err));
              return EMPTY;
            }),
          );
        }),
        takeUntilDestroyed(),
      )
      .subscribe((update) => this.live.set(update));

    effect(() => writeFlag(LIVE_KEY, this.liveOn()));
    this.destroyRef.onDestroy(() => {
      if (this.pollTimer) clearTimeout(this.pollTimer);
    });
  }

  // ---- loading -------------------------------------------------------------

  private loadGame(id: string, ply: number, line: string | null): void {
    this.loading.set(true);
    this.loadError.set(null);
    this.api.game(id).subscribe({
      next: (game) => {
        this.loading.set(false);
        this.game.set(game);
        const tree = GameTree.fromPgn(game.pgn);
        this.tree.set(tree);
        this.version.update((v) => v + 1);
        this.currentId.set(this.nodeFor(tree, ply, line).id);
        this.refreshAnalysis();
        if (game.reviewed) this.fetchReview(id);
        else this.review.set(null);
        this.refreshQuestions();
        this.puzzleCount.set(0);
        this.api.gamePuzzles(id).subscribe({ next: (r) => this.gameId() === id && this.puzzleCount.set(r.puzzles.length), error: () => undefined });
      },
      error: (err: unknown) => {
        this.loading.set(false);
        this.loadError.set(errorText(err));
      },
    });
  }

  /** The node for a main-line ply, or for an explicit UCI line (re-created if needed). */
  private nodeFor(tree: GameTree, ply: number, line: string | null): TreeNode {
    if (line) {
      let node: TreeNode | null = tree.root;
      for (const uci of line.split(/[\s,]+/).filter(Boolean)) {
        node = node ? tree.playUci(node, uci) : null;
      }
      if (node) return node;
    }
    const main = tree.mainline();
    return ply > 0 ? (main[Math.min(ply, main.length) - 1] ?? tree.root) : tree.root;
  }

  private loadFree(fen: string | null): void {
    this.game.set(null);
    this.analysisState.set(null);
    this.review.set(null);
    this.questions.set([]);
    const tree = fen && isValidFen(fen) ? GameTree.fromFen(fen) : GameTree.fromFen();
    this.tree.set(tree);
    this.version.update((v) => v + 1);
    this.currentId.set('');
    this.orientation.set(tree.root.fen.split(' ')[1] === 'b' ? 'black' : 'white');
    this.refreshQuestions();
  }

  /** Paste a FEN or a PGN onto the free board. */
  loadPasted(): void {
    const text = this.pasteText().trim();
    if (!text) return;
    if (isValidFen(text)) {
      this.tree.set(GameTree.fromFen(text));
    } else {
      const tree = GameTree.fromPgn(text);
      if (tree.root.children.length === 0 && !text.includes('[FEN')) {
        this.notice.set('That is neither a FEN nor a PGN with moves.');
        return;
      }
      this.tree.set(tree);
    }
    this.version.update((v) => v + 1);
    this.currentId.set('');
    this.notice.set(null);
  }

  /** Open the editor on the position now on the board. */
  openEditor(): void {
    const from = setupFromFen(this.current().fen);
    if (from) this.setup.set(from);
    this.setupFenError.set(null);
    this.editing.set(true);
    this.notice.set(null);
  }

  editorChanged(placement: string): void {
    this.setup.update((s) => ({ ...s, placement }));
    this.setupFenError.set(null);
  }

  setTurn(turn: 'white' | 'black'): void {
    this.setup.update((s) => ({ ...s, turn }));
  }

  toggleCastling(right: string, on: boolean): void {
    this.setup.update((s) => ({ ...s, castling: on ? s.castling + right : s.castling.replaceAll(right, '') }));
  }

  editorStart(): void {
    this.setup.set({ placement: START_PLACEMENT, turn: 'white', castling: 'KQkq' });
  }

  editorClear(): void {
    this.setup.update((s) => ({ ...s, placement: EMPTY_PLACEMENT, castling: '' }));
  }

  /** A FEN typed or pasted into the editor's box. */
  editorFen(text: string): void {
    const from = setupFromFen(text);
    if (from) this.setup.set(from);
    this.setupFenError.set(from ? null : 'That FEN can’t be read — the board is unchanged.');
  }

  /**
   * Analyse the edited position: it becomes the free board's start. On a
   * game's page the game is left alone and the position opens on the
   * analysis board instead.
   */
  applySetup(): void {
    if (this.setupError()) return;
    if (this.gameId()) {
      this.editing.set(false);
      void this.router.navigate(['/analysis'], { queryParams: { fen: this.setupFenText() } });
      return;
    }
    this.tree.set(GameTree.fromFen(this.setupFenText()));
    this.version.update((v) => v + 1);
    this.currentId.set('');
    this.editing.set(false);
  }

  playSetup(): void {
    if (this.setupError()) return;
    void this.router.navigate(['/play'], { queryParams: { fen: this.setupFenText(), variant: 'standard' } });
  }

  /** Store the free board's moves as a game in the library. */
  saveToLibrary(): void {
    const tree = this.tree();
    if (tree.root.children.length === 0) return;
    const headers = new Map(tree.headers);
    const today = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    if (!headers.get('Event') || headers.get('Event') === '?') headers.set('Event', 'Analysis');
    if (!headers.get('Date') || headers.get('Date')?.includes('?')) headers.set('Date', `${today.getFullYear()}.${p(today.getMonth() + 1)}.${p(today.getDate())}`);
    this.saving.set(true);
    this.api.importPgn(tree.toPgn(headers)).subscribe({
      next: (r) => {
        this.saving.set(false);
        const id = r.imported[0]?.id ?? r.duplicates[0]?.id;
        if (id) void this.router.navigate(['/game', id]);
        else this.notice.set(r.rejected[0]?.reason ?? 'Nothing was saved.');
      },
      error: (err: unknown) => {
        this.saving.set(false);
        this.notice.set(errorText(err));
      },
    });
  }

  // ---- analysis ------------------------------------------------------------

  private pollTimer: ReturnType<typeof setTimeout> | null = null;

  refreshAnalysis(): void {
    const id = this.gameId();
    if (!id) return;
    this.api.analysis(id).subscribe({
      next: (state) => {
        this.analysisState.set(state);
        if (state.status === 'running') this.schedulePoll();
        if (state.status === 'done') this.refreshGameFlags();
      },
      error: (err: unknown) => this.analysisError.set(errorText(err)),
    });
  }

  private schedulePoll(): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => this.refreshAnalysis(), 1000);
  }

  private refreshGameFlags(): void {
    const id = this.gameId();
    if (id) this.api.game(id).subscribe((g) => this.game.set(g));
  }

  startAnalysis(): void {
    const id = this.gameId();
    if (!id) return;
    this.analysisError.set(null);
    this.api.startAnalysis(id, { engine: this.engineId() ?? undefined, depth: this.analysisDepth() }).subscribe({
      next: (state) => {
        this.analysisState.set(state);
        if (state.status === 'running') this.schedulePoll();
      },
      error: (err: unknown) => this.analysisError.set(errorText(err)),
    });
  }

  goToPly(ply: number): void {
    const main = this.tree().mainline();
    this.currentId.set(ply === 0 ? '' : (main[ply - 1]?.id ?? ''));
  }

  // ---- review and questions ------------------------------------------------

  refreshReview(): void {
    const id = this.gameId();
    if (!id) return;
    // Ask the game first: a missing review is a 404, which browsers log as an error.
    this.api.game(id).subscribe((g) => {
      this.game.set(g);
      if (g.reviewed) this.fetchReview(id);
      else this.review.set(null);
    });
  }

  private fetchReview(id: string): void {
    this.api.review(id).subscribe({
      next: (r) => this.review.set(r),
      error: () => this.review.set(null),
    });
  }

  refreshQuestions(): void {
    const id = this.gameId();
    if (!id) {
      this.questions.set([]);
      return;
    }
    this.api.questions({ game: id }).subscribe({
      next: (qs) => this.questions.set(qs.slice().reverse()),
      error: () => this.questions.set([]),
    });
  }

  labelFor(node: TreeNode): string {
    if (!node.san || !node.color) return 'the start position';
    return `${node.moveNumber}${node.color === 'white' ? '.' : '...'} ${node.san}`;
  }

  /** The SAN line from the main line's branch point to `node`, for a variation. */
  private explorationText(node: TreeNode): string | null {
    if (node.mainline) return null;
    const path = this.tree().path(node);
    const branch = path.findIndex((n) => !n.mainline);
    return path
      .slice(branch)
      .map((n, i) => (n.color === 'white' ? `${n.moveNumber}. ${n.san}` : i === 0 ? `${n.moveNumber}... ${n.san}` : n.san))
      .join(' ');
  }

  ask(): void {
    const text = this.draft().trim();
    if (!text) return;
    const node = this.current();
    const explored = this.explorationText(node);
    this.asking.set(true);
    this.api
      .ask({
        game: this.gameId(),
        ply: node.mainline ? node.ply : null,
        fen: node.fen,
        lastMove: node.san ? this.labelFor(node) : null,
        moves: this.tree().ucis(node),
        question: explored ? `${text}\n\n(Position after the line ${explored}.)` : text,
      })
      .subscribe({
        next: () => {
          this.asking.set(false);
          this.draft.set('');
          this.tab.set('questions');
          this.notice.set('Saved. Ask your AI app to "answer my chess questions", then refresh.');
          this.refreshQuestions();
          this.refreshGameFlags();
        },
        error: (err: unknown) => {
          this.asking.set(false);
          this.notice.set(errorText(err));
        },
      });
  }

  /** A ready-to-paste prompt about the current position. */
  copyPrompt(kind: 'position' | 'review'): void {
    const id = this.gameId();
    const node = this.current();
    let text: string;
    if (kind === 'review' && id) {
      text = `Using the chess MCP tools, review my game \`${id}\`: analyse it with the engine, explain the key moments, and save the review.`;
    } else {
      const where = id ? `game \`${id}\` at ply ${node.mainline ? node.ply : '?'} (after ${this.labelFor(node)})` : 'this position';
      const explored = this.explorationText(node);
      text =
        `Using the chess MCP tools, look at ${where}.\nFEN: ${node.fen}` +
        (explored ? `\nLine explored: ${explored}` : '') +
        `\n\n${this.draft().trim() || 'What is going on in this position, and what should the side to move do?'}`;
    }
    void navigator.clipboard?.writeText(text).then(
      () => this.notice.set('Prompt copied — paste it into any AI chat.'),
      () => this.notice.set(text),
    );
  }

  openQuestion(q: Question): void {
    const node = q.moves.length ? this.nodeFor(this.tree(), 0, q.moves.join(' ')) : this.nodeFor(this.tree(), q.ply ?? 0, null);
    this.version.update((v) => v + 1);
    this.currentId.set(node.id);
  }

  answerHtml(q: Question): string {
    return renderMarkdown(q.answer);
  }

  // ---- board interaction ---------------------------------------------------

  onBoardMove(m: BoardMove): void {
    const node = this.current();
    const move = moveFromBoard(this.pos(), m.orig, m.dest, m.promotion);
    if (!move) {
      this.version.update((v) => v + 1);
      return;
    }
    const next = this.tree().play(node, move);
    this.version.update((v) => v + 1);
    if (next) this.currentId.set(next.id);
  }

  /** Play the first move of an engine line. */
  playLine(uci: string[]): void {
    const next = uci[0] ? this.tree().playUci(this.current(), uci[0]) : null;
    this.version.update((v) => v + 1);
    if (next) this.currentId.set(next.id);
  }

  select(id: string): void {
    this.currentId.set(id);
  }

  first(): void {
    this.currentId.set('');
  }

  prev(): void {
    const parent = this.current().parent;
    if (parent) this.currentId.set(parent.id);
  }

  next(): void {
    const child = this.current().children[0];
    if (child) this.currentId.set(child.id);
  }

  last(): void {
    this.currentId.set(this.tree().lineEnd(this.current()).id);
  }

  flip(): void {
    this.orientation.update((o) => (o === 'white' ? 'black' : 'white'));
  }

  deleteLine(): void {
    const parent = this.tree().deleteLine(this.current());
    if (parent) {
      this.version.update((v) => v + 1);
      this.currentId.set(parent.id);
    }
  }

  /** An unfinished game played in this app can be carried on where it was paused. */
  readonly resumable = computed(() => {
    const g = this.game();
    return !!g && isResumable(g);
  });

  resumeGame(): void {
    const g = this.game();
    if (g) void this.router.navigate(['/play'], { queryParams: { resume: g.id } });
  }

  playFromHere(): void {
    void this.router.navigate(['/play'], {
      queryParams: { fen: this.current().fen, variant: this.tree().chess960 ? 'chess960' : 'standard' },
    });
  }

  copyFen(): void {
    void navigator.clipboard?.writeText(this.current().fen).then(() => this.notice.set('FEN copied.'));
  }

  copyPgn(): void {
    void navigator.clipboard?.writeText(this.tree().toPgn()).then(() => this.notice.set('PGN copied (with your explored lines).'));
  }

  toggleLive(): void {
    this.liveOn.update((on) => !on);
    if (!this.liveOn()) this.live.set(null);
  }

  @HostListener('window:keydown', ['$event'])
  onKey(e: KeyboardEvent): void {
    const target = e.target as HTMLElement | null;
    if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
    if (this.editing()) {
      if (e.key === 'f') this.flip();
      return;
    }
    const actions: Record<string, () => void> = {
      ArrowLeft: () => this.prev(),
      ArrowRight: () => this.next(),
      ArrowUp: () => this.first(),
      ArrowDown: () => this.last(),
      Home: () => this.first(),
      End: () => this.last(),
      f: () => this.flip(),
      l: () => this.toggleLive(),
      e: () => this.openEditor(),
    };
    const action = actions[e.key];
    if (action) {
      e.preventDefault();
      action();
    }
  }

  inputValue(e: Event): string {
    return (e.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value;
  }
}
