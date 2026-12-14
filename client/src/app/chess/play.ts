import { Component, DestroyRef, HostListener, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { EMPTY, catchError, debounceTime, distinctUntilChanged, of, switchMap, timeout, TimeoutError, type Subscription } from 'rxjs';
import type { DrawShape } from 'chessground/draw';
import { Board, type BoardMove } from './board';
import { ChessApiService, errorText } from './chess-api.service';
import { CoachChat } from './coach-chat';
import type { ChatContext } from './logic/chat';
import { checkColor, destsFor, gameOver, lastMoveKeys, moveFromBoard } from './logic/board';
import { backRank, chess960Fen, randomChess960, STANDARD_POSITION } from './logic/chess960';
import {
  COACH_SETTINGS,
  coachComment,
  coachShapes,
  isSlip,
  JUDGEMENT_LABEL,
  JUDGEMENT_NAG,
  moveLabel,
  shouldStop,
  winChange,
  type CoachVerdict,
} from './logic/coach';
import {
  commentText,
  describeTimeControl,
  flagged,
  formatClock,
  moved,
  newClock,
  parseTimeControl,
  remaining,
  run,
  TIME_PRESETS,
  type ClockState,
  type Side,
  type TimeControl,
} from './logic/clock';
import { formatEval, GLYPH, whiteWinPercent, type Judgement } from './logic/eval';
import { material } from './logic/material';
import {
  aidsFromSettings,
  changeText,
  parseAssistance,
  ratingText,
  unratedReasons,
  withAid,
  type Aid,
} from './logic/rating';
import { loadPlayPrefs, savePlayPrefs, type PlayPrefs } from './logic/play-prefs';
import { noteClocks, savedGameHeaders, startsFromSetUp } from './logic/saved-game';
import { enginePlayerName, isResumable, resumePlan, type ResumePlan } from './logic/resume';
import { GameTree, isValidFen, positionFromFen, START_FEN, type TreeNode } from './logic/tree';
import type { EngineInfo, GameDetail, Level, LiveUpdate, PlayerRating, RatedGame } from './models';
import { EvalBar, MaterialStrip, MoveList } from './widgets';

/** Longest the game waits on the coach before carrying on without it. */
const COACH_WAIT_MS = 15_000;
/** How deep the evaluation bar's engine looks at each position. */
const EVAL_DEPTH = 18;
const PRESET_IDS = TIME_PRESETS.flatMap((g) => g.ids);

const PIECES: Record<string, string> = { R: '♖', N: '♘', B: '♗', Q: '♕', K: '♔' };

/**
 * Play an engine at a chosen strength — standard chess, Freestyle (Chess960)
 * from any of the 960 start positions, or onward from a position sent over
 * from the review board. Every finished game is saved to the library as PGN,
 * ready to analyse and review.
 *
 * With the coach on, each of your moves is judged at full strength before the
 * engine replies. A move bad enough pauses the game: the coach says why (read
 * off Stockfish's lines), draws the threat, and lets you take it back and try
 * again. A taken-back move stays in the saved PGN as a variation, with the
 * coach's note on it.
 *
 * Games are unlimited or on a clock ("3+2": minutes + seconds a move). A
 * clock runs only while its side is to move: yours when the board is yours,
 * the engine's while it thinks — not while the coach checks a move or the
 * game is paused on one. Nobody's clock starts before the first move, and a
 * takeback gives no time back. The engine is told its time left so it never
 * thinks past it. Each move's clock goes into the saved PGN as `[%clk]`.
 */
@Component({
  selector: 'app-play',
  imports: [Board, CoachChat, EvalBar, MaterialStrip, MoveList, RouterLink],
  templateUrl: './play.html',
  styleUrl: './play.css',
})
export class PlayPage {
  private readonly api = inject(ChessApiService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);

  readonly prefs = signal<PlayPrefs>(loadPlayPrefs());
  readonly engines = signal<EngineInfo[]>([]);
  readonly enginesError = signal<string | null>(null);

  /** A start position handed over by "Play from here". */
  readonly customFen = signal<string | null>(null);
  readonly frcNumber = signal<number>(randomChess960());

  readonly phase = signal<'setup' | 'playing' | 'over'>('setup');
  readonly tree = signal<GameTree>(GameTree.fromFen());
  readonly version = signal(0);
  readonly currentId = signal('');
  /**
   * An earlier position you are looking at during the game (a move clicked in
   * the list, or ← / →), or null for the game itself. Only the board follows
   * it: the game, the clocks and the engine carry on from the real position.
   */
  readonly viewId = signal<string | null>(null);
  readonly playerColor = signal<'white' | 'black'>('white');
  readonly thinking = signal(false);
  readonly error = signal<string | null>(null);
  readonly result = signal<{ result: string; reason: string } | null>(null);
  readonly savedId = signal<string | null>(null);
  readonly saveError = signal<string | null>(null);
  /** The engine and level this game is being played against (frozen at start). */
  readonly opponent = signal<{ engine: EngineInfo; level: Level } | null>(null);

  /** The coach is judging the move just played. */
  readonly checking = signal(false);
  readonly coachError = signal<string | null>(null);
  /** The game is paused on a coached move; `view` picks what the board shows. */
  readonly card = signal<{ nodeId: string; view: 'threat' | 'better' } | null>(null);
  /**
   * The coach's verdicts this game, by node id. Ids are the UCI path from the
   * start, so a verdict belongs to exactly one position + move; replaying a
   * taken-back move reuses it. Read through `version()` like the tree.
   */
  private readonly verdicts = new Map<string, CoachVerdict>();
  /** The coach request in flight, cancelled when its game ends. */
  private coachSub: Subscription | null = null;

  /** This game's time control (frozen at start); null = unlimited. */
  readonly timeControl = signal<TimeControl | null>(null);
  readonly clock = signal<ClockState | null>(null);
  /** Ticks while a clock runs, so the clocks redraw. */
  private readonly now = signal(Date.now());
  private ticker: ReturnType<typeof setInterval> | null = null;
  /** The saved game being continued: saves go back into its file, keeping its headers. */
  private resumeOf: { id: string; headers: Map<string, string> } | null = null;
  /** A saved game fetched for resuming, waiting for the engine list. */
  private readonly pendingResume = signal<GameDetail | null>(null);
  readonly resumeLoading = signal(false);
  readonly resumeError = signal<string | null>(null);
  /** A paused game that needs its engine level (or side) picked before it resumes. */
  readonly resumeSetup = signal<{ id: string; title: string; after: string; tree: GameTree; plan: ResumePlan } | null>(null);

  /** Each move's clock just after it was played, by node id — the PGN's `[%clk]`. */
  private readonly clockAfter = new Map<string, number>();
  /** The custom time fields are open in the setup. */
  readonly customTimeOpen = signal(false);

  /** The evaluation bar's engine, following the position on the board. */
  readonly live = signal<LiveUpdate | null>(null);

  // ---- your rating ------------------------------------------------------------
  /** Your rating (GET /rating), refreshed after each saved game. */
  readonly rating = signal<PlayerRating | null>(null);
  /** The help this game has had so far; saved as its `Assistance` header. Only a game with none is rated. */
  readonly aids = signal<Aid[]>([]);
  /** The game began from a position set up on the board (not the normal or a Chess960 start). */
  readonly setUpStart = signal(false);
  /** How the game just saved moved the rating, once the server has replayed it. */
  readonly ratedGame = signal<RatedGame | null>(null);

  readonly engine = computed(() => {
    const list = this.engines().filter((e) => e.available);
    return list.find((e) => e.id === this.prefs().engine) ?? list[0] ?? null;
  });
  readonly levels = computed(() => this.engine()?.levels ?? []);
  readonly level = computed(() => {
    const levels = this.levels();
    return levels.find((l) => l.id === this.prefs().level) ?? levels.find((l) => l.elo === 1500) ?? levels.at(0) ?? null;
  });

  readonly startFen = computed(() => {
    const custom = this.customFen();
    if (custom) return custom;
    return this.prefs().variant === 'chess960' ? chess960Fen(this.frcNumber()) : START_FEN;
  });
  readonly frcRank = computed(() => [...backRank(this.frcNumber())].map((p) => PIECES[p] ?? p).join(' '));

  readonly current = computed<TreeNode>(() => {
    this.version();
    return this.tree().get(this.currentId()) ?? this.tree().root;
  });
  readonly pos = computed(() => positionFromFen(this.current().fen));
  /** The earlier position being looked at mid-game, if any (see `viewId`). */
  readonly viewing = computed<TreeNode | null>(() => {
    this.version();
    const id = this.viewId();
    if (id === null || this.phase() !== 'playing') return null;
    const node = this.tree().get(id);
    return node && node !== this.current() ? node : null;
  });
  /** "the position after 12… Nf6" for the position being looked at. */
  readonly viewLabel = computed(() => {
    const n = this.viewing();
    if (!n) return '';
    return n.san ? `the position after ${n.moveNumber}${n.color === 'white' ? '.' : '…'} ${n.san}` : 'the start position';
  });
  readonly myTurn = computed(
    () =>
      this.phase() === 'playing' &&
      !this.thinking() &&
      !this.checking() &&
      !this.card() &&
      this.pos().turn === this.playerColor(),
  );
  // Moves are made on the game's position, so the board takes none while you look back.
  readonly dests = computed(() => (this.myTurn() && !this.viewing() ? destsFor(this.pos(), this.tree().chess960) : null));

  /** The coached move the game is paused on, with its verdict. */
  readonly paused = computed(() => {
    this.version();
    const c = this.card();
    const node = c ? this.tree().get(c.nodeId) : undefined;
    const verdict = c ? this.verdicts.get(c.nodeId) : undefined;
    return c && node && verdict ? { node, verdict, view: c.view } : null;
  });
  /**
   * What the board shows: an earlier position you are looking at, else the
   * current one — or the one before, while the coach shows the better move.
   */
  readonly shown = computed<TreeNode>(() => {
    const v = this.viewing();
    if (v) return v;
    const p = this.paused();
    return p?.view === 'better' && p.node.parent ? p.node.parent : this.current();
  });
  /** The move the list highlights: the one looked at, else the game's latest. */
  readonly listId = computed(() => (this.viewing() ?? this.current()).id);
  readonly shapes = computed<DrawShape[]>(() => {
    const p = this.paused();
    if (!p?.node.parent || this.viewing()) return [];
    return coachShapes(p.verdict, p.view, positionFromFen(p.node.parent.fen), positionFromFen(p.node.fen));
  });
  /** Coach judgements on the main line, for the move list's ?! ? ?? marks. */
  readonly judgements = computed(() => {
    this.version();
    const out = new Map<number, Judgement>();
    for (const n of this.tree().mainline()) {
      const v = this.verdicts.get(n.id);
      if (v && isSlip(v)) out.set(n.ply, v.judgement);
    }
    return out;
  });
  /** The coach's word on your latest move, when it did not stop the game. */
  readonly lastNote = computed(() => {
    this.version();
    if (this.card() || this.phase() !== 'playing') return null;
    for (let n: TreeNode | null = this.current(); n?.parent; n = n.parent) {
      if (n.color !== this.playerColor()) continue;
      const verdict = this.verdicts.get(n.id);
      return verdict ? { node: n, verdict } : null;
    }
    return null;
  });
  readonly coachBlurb = computed(() => COACH_SETTINGS.find((s) => s.id === this.prefs().coach)?.blurb ?? '');

  private readonly chat = viewChild(CoachChat);
  /** What the coach chat is asked about: the position on the board, and the verdict on your latest move. */
  readonly chatContext = computed<ChatContext | null>(() => {
    if (this.phase() === 'setup') return null;
    this.version();
    const tree = this.tree();
    const node = this.viewing() ?? this.current();
    const player = this.playerColor();
    const mine = node.color === player ? node : node.parent?.color === player ? node.parent : null;
    return {
      fen: tree.startFen,
      moves: tree.ucis(node),
      variant: tree.chess960 ? 'chess960' : 'standard',
      player,
      verdict: mine ? (this.verdicts.get(mine.id) ?? null) : null,
      label: node.san ? `after ${node.moveNumber}${node.color === 'white' ? '.' : '…'} ${node.san}` : 'at the start',
    };
  });

  /**
   * Why this game won't move your rating (empty = it will): before it starts,
   * from the settings it would start with; once it is on, from the help it
   * has had.
   */
  readonly unrated = computed(() => {
    if (this.phase() === 'setup') {
      const resume = this.resumeSetup();
      const aids = [...(resume ? parseAssistance(resume.tree.headers.get('Assistance')) : []), ...aidsFromSettings(this.prefs())];
      return unratedReasons(
        { aids, levelElo: this.level()?.elo ?? null, setUpPosition: resume ? startsFromSetUp(resume.tree) : this.customFen() !== null },
        true,
      );
    }
    return unratedReasons({ aids: this.aids(), levelElo: this.opponent()?.level.elo ?? null, setUpPosition: this.setUpStart() });
  });

  /** The time control picked in the setup; null = unlimited. */
  readonly chosenTime = computed(() => parseTimeControl(this.prefs().time));
  /** The setup's time select: "unlimited", a preset, or "custom". */
  readonly timeSelect = computed(() => {
    const t = this.chosenTime();
    if (this.customTimeOpen() || (t && !PRESET_IDS.includes(t.id))) return 'custom';
    return t?.id ?? 'unlimited';
  });

  /** The side whose clock should be running now, if any. */
  private readonly clockSide = computed<Side | null>(() => {
    if (this.phase() !== 'playing' || !this.timeControl()) return null;
    if (!this.current().parent) return null; // nobody's clock runs before the first move
    if (this.myTurn()) return this.playerColor();
    if (this.thinking()) return this.engineColor();
    return null;
  });
  /** What each clock shows. */
  readonly clocks = computed(() => {
    const c = this.clock();
    const tc = this.timeControl();
    if (!c || !tc) return null;
    const now = this.now();
    const low = Math.max(10_000, Math.min(30_000, tc.initialMs / 10));
    const show = (side: Side) => {
      const ms = remaining(c, side, now);
      return { text: formatClock(ms), running: c.running === side, low: ms < low };
    };
    return { white: show('white'), black: show('black') };
  });

  /** The evaluation bar: the live engine's score for the position on the board (no moves shown). */
  readonly evalView = computed(() => {
    const node = this.shown();
    const over = gameOver(positionFromFen(node.fen));
    if (over) {
      return { whiteWin: over.result === '1-0' ? 100 : over.result === '0-1' ? 0 : 50, text: over.result === '1/2-1/2' ? '½' : over.result };
    }
    const l = this.live();
    // Until this position's first line arrives, the last position's score stays up rather than jumping to even.
    const ev = l?.lines[0]?.eval ?? null;
    return { whiteWin: whiteWinPercent(ev), text: ev ? formatEval(ev) : '' };
  });
  /** The comments on the move shown, as read (without `[%clk]`). */
  readonly commentLine = computed(() => {
    this.version();
    return this.current().comments.map(commentText).filter(Boolean).join(' ');
  });

  readonly lastMove = computed(() => lastMoveKeys(this.shown().uci));
  readonly check = computed(() => checkColor(positionFromFen(this.shown().fen)));
  readonly material = computed(() => material(this.tree().path(this.viewing() ?? this.current()).map((n) => n.fen)));
  readonly engineColor = computed(() => (this.playerColor() === 'white' ? 'black' : 'white'));
  readonly previewFen = computed(() => this.startFen());
  readonly status = computed(() => {
    const r = this.result();
    if (r) return `${r.result} — ${r.reason}`;
    if (this.checking()) return 'The coach is checking your move…';
    if (this.card()) return 'Paused by the coach — take the move back, or play on.';
    if (this.thinking()) return `${this.opponent()?.engine.version ?? 'The engine'} is thinking…`;
    if (this.phase() === 'playing') return this.myTurn() ? 'Your move.' : '';
    return '';
  });

  constructor() {
    const q = this.route.snapshot.queryParamMap;
    const resumeId = q.get('resume');
    if (resumeId) this.loadResume(resumeId);
    const fen = q.get('fen');
    if (fen && isValidFen(fen)) {
      this.customFen.set(fen);
      this.updatePrefs({ variant: q.get('variant') === 'chess960' ? 'chess960' : 'standard' });
    }
    this.api
      .engines()
      .pipe(takeUntilDestroyed())
      .subscribe({
        next: (r) => this.engines.set(r.engines),
        error: (err: unknown) => this.enginesError.set(errorText(err)),
      });
    this.customTimeOpen.set(this.timeSelect() === 'custom');

    // A game to resume waits for the engine list (to find its engine and level).
    effect(() => {
      const detail = this.pendingResume();
      const engines = this.engines();
      if (!detail || engines.length === 0) return;
      untracked(() => {
        this.pendingResume.set(null);
        this.prepareResume(detail, engines);
      });
    });

    // Turning the coach or the eval bar on mid-game is help: the game won't be rated.
    effect(() => {
      const prefs = this.prefs();
      if (this.phase() !== 'playing') return;
      untracked(() => {
        for (const aid of aidsFromSettings(prefs)) this.addAid(aid);
      });
    });
    this.refreshRating();

    // Start and stop the clocks as the turn passes.
    effect(() => {
      const side = this.clockSide();
      untracked(() => this.clock.update((c) => (c ? run(c, side, Date.now()) : c)));
    });

    // The evaluation bar's engine: one stream per position, restarted on every move.
    const evalParams = computed(() => {
      if (!this.prefs().evalBar || this.phase() === 'setup') return null;
      const node = this.shown();
      const tree = this.tree();
      return {
        key: `${tree.startFen}|${node.fen}`,
        fen: tree.startFen,
        moves: tree.ucis(node),
        multipv: 1,
        depth: EVAL_DEPTH,
        variant: tree.chess960 ? 'chess960' : 'standard',
      };
    });
    toObservable(evalParams)
      .pipe(
        distinctUntilChanged((a, b) => a?.key === b?.key),
        debounceTime(80),
        switchMap((p) => (p ? this.api.live(p).pipe(catchError(() => EMPTY)) : of(null))),
        takeUntilDestroyed(),
      )
      .subscribe((update) => this.live.set(update));

    inject(DestroyRef).onDestroy(() => this.stopTicker());
  }

  /** The setup's time select changed. */
  pickTime(value: string): void {
    if (value === 'custom') {
      this.customTimeOpen.set(true);
      if (!this.chosenTime()) this.updatePrefs({ time: '20+0' });
      return;
    }
    this.customTimeOpen.set(false);
    this.updatePrefs({ time: value });
  }

  /** The custom time fields: minutes, and seconds added per move. */
  setCustomTime(minutes: string, increment: string): void {
    const tc = parseTimeControl(`${Number(minutes)}+${Math.round(Number(increment))}`);
    if (tc) this.updatePrefs({ time: tc.id });
  }

  updatePrefs(change: Partial<PlayPrefs>): void {
    this.prefs.update((p) => ({ ...p, ...change }));
    savePlayPrefs(this.prefs());
  }

  setFrcNumber(value: string): void {
    const n = Number(value);
    if (Number.isInteger(n) && n >= 0 && n <= 959) this.frcNumber.set(n);
  }

  randomFrc(): void {
    this.frcNumber.set(randomChess960());
  }

  clearCustom(): void {
    this.customFen.set(null);
    void this.router.navigate([], { queryParams: {} });
  }

  start(): void {
    const engine = this.engine();
    const level = this.level();
    if (!engine || !level) return;
    const choice = this.prefs().color;
    const color = choice === 'random' ? (Math.random() < 0.5 ? 'white' : 'black') : choice;
    const chess960 = this.prefs().variant === 'chess960' && !this.customFen();
    this.resumeOf = null;
    this.tree.set(GameTree.fromFen(this.startFen(), chess960 || undefined));
    this.version.update((v) => v + 1);
    this.currentId.set('');
    this.playerColor.set(color);
    this.opponent.set({ engine, level });
    const tc = this.chosenTime();
    this.beginGame(tc, tc ? newClock(tc, Date.now()) : null);
  }

  /**
   * Everything a game (new or resumed) starts with, once the board and players
   * are set. `aids`: help a resumed game already had.
   */
  private beginGame(tc: TimeControl | null, clock: ClockState | null, aids: Aid[] = []): void {
    this.aids.set([...aids, ...aidsFromSettings(this.prefs())].reduce<Aid[]>(withAid, []));
    this.setUpStart.set(startsFromSetUp(this.tree()));
    this.ratedGame.set(null);
    this.viewId.set(null);
    this.result.set(null);
    this.savedId.set(null);
    this.saveError.set(null);
    this.error.set(null);
    this.coachSub?.unsubscribe();
    this.coachSub = null;
    this.verdicts.clear();
    this.card.set(null);
    this.checking.set(false);
    this.coachError.set(null);
    this.timeControl.set(tc);
    this.clock.set(clock);
    this.clockAfter.clear();
    this.live.set(null);
    if (tc) this.startTicker();
    else this.stopTicker();
    this.phase.set('playing');
    this.afterMove();
  }

  // ---- resuming a paused game ------------------------------------------------

  private loadResume(id: string): void {
    this.resumeLoading.set(true);
    this.api.game(id).subscribe({
      next: (detail) => this.pendingResume.set(detail),
      error: (err: unknown) => {
        this.resumeLoading.set(false);
        this.resumeError.set(`Couldn't open that game: ${errorText(err)}`);
      },
    });
  }

  /** Straight back into the game when its engine, level and side are known; else ask for them. */
  private prepareResume(detail: GameDetail, engines: EngineInfo[]): void {
    this.resumeLoading.set(false);
    const title = `${detail.white ?? '?'} vs ${detail.black ?? '?'}`;
    if (!isResumable(detail)) {
      this.resumeError.set(`${title} is finished (${detail.result}), so it can't be resumed.`);
      return;
    }
    const tree = GameTree.fromPgn(detail.pgn);
    const plan = resumePlan(tree.headers, tree.mainline(), engines);
    const last = tree.mainline().at(-1);
    const after = last ? `after ${last.moveNumber}${last.color === 'white' ? '.' : '...'} ${last.san}` : 'before the first move';
    if (plan.side && plan.engine && plan.level) this.startResume(detail.id, tree, plan.side, plan.engine, plan.level, plan);
    else this.resumeSetup.set({ id: detail.id, title, after, tree, plan });
  }

  /** The Resume button on the setup, once the engine level (and side, if unknown) are picked. */
  resumeFromSetup(): void {
    const r = this.resumeSetup();
    const engine = this.engine();
    const level = this.level();
    if (!r || !engine || !level) return;
    const side = r.plan.side ?? (this.prefs().color === 'black' ? 'black' : 'white');
    this.startResume(r.id, r.tree, side, engine, level, r.plan);
  }

  private startResume(id: string, tree: GameTree, side: Side, engine: EngineInfo, level: Level, plan: ResumePlan): void {
    this.resumeSetup.set(null);
    this.resumeError.set(null);
    this.resumeOf = { id, headers: new Map(tree.headers) };
    this.tree.set(tree);
    this.version.update((v) => v + 1);
    this.currentId.set((tree.mainline().at(-1) ?? tree.root).id);
    this.playerColor.set(side);
    this.opponent.set({ engine, level });
    if (plan.coach) this.updatePrefs({ coach: plan.coach });
    // The address no longer says to resume: a reload shouldn't restart the game from its last save.
    void this.router.navigate([], { queryParams: {}, replaceUrl: true });
    const tc = plan.timeControl;
    const clocks = plan.clocks;
    // Help it had before the pause still counts; a game from before help was tracked stays unrated.
    this.beginGame(
      tc,
      tc && clocks ? { white: clocks.white, black: clocks.black, running: null, since: Date.now() } : null,
      parseAssistance(tree.headers.get('Assistance')),
    );
  }

  private startTicker(): void {
    this.stopTicker();
    this.ticker = setInterval(() => {
      const now = Date.now();
      this.now.set(now);
      const c = this.clock();
      const out = c && this.phase() === 'playing' ? flagged(c, now) : null;
      if (out) this.timeOut(out);
    }, 100);
  }

  private stopTicker(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  /** `side` has moved: its clock stops, gains the increment, and is noted for the PGN. */
  private clockMove(side: Side, node: TreeNode): void {
    const tc = this.timeControl();
    if (!tc) return;
    this.clock.update((c) => (c ? moved(c, side, tc.incrementMs, Date.now()) : c));
    const c = this.clock();
    if (c) this.clockAfter.set(node.id, c[side]);
  }

  /** A flag fell: the other side wins — unless it has nothing left to mate with. */
  private timeOut(side: Side): void {
    const winner: Side = side === 'white' ? 'black' : 'white';
    if (this.pos().hasInsufficientMaterial(winner)) this.finish('1/2-1/2', `${side} ran out of time; ${winner} cannot mate`);
    else this.finish(winner === 'white' ? '1-0' : '0-1', `${side} ran out of time`);
  }

  onBoardMove(m: BoardMove): void {
    if (!this.myTurn()) return;
    const move = moveFromBoard(this.pos(), m.orig, m.dest, m.promotion);
    const next = move ? this.tree().play(this.current(), move) : null;
    // A retried move becomes the game; the one taken back stays as a variation.
    if (next) this.tree().promote(next);
    this.version.update((v) => v + 1);
    if (!next) return;
    this.clockMove(this.playerColor(), next);
    this.currentId.set(next.id);
    if (this.prefs().coach === 'off') this.afterMove();
    else this.coachCheck(next);
  }

  /** Ask the coach about the move just played; pause on a bad one, else carry on. */
  private coachCheck(node: TreeNode): void {
    const tree = this.tree();
    const over = gameOver(this.pos(), tree.path(node).map((n) => n.fen));
    // A mate you gave needs no coach, nor does a draw by repetition or the
    // fifty-move rule. Stalemate does: it is the classic way to lose a win.
    if (over && over.reason !== 'stalemate' && over.reason !== 'insufficient material') {
      this.afterMove();
      return;
    }
    // A move replayed after a takeback is the same position and move: the
    // verdict stands, but the replayed node is new and needs its note again.
    const known = this.verdicts.get(node.id);
    if (known) {
      this.annotate(node, known);
      this.onVerdict(node, known);
      return;
    }
    this.checking.set(true);
    this.coachError.set(null);
    this.coachSub?.unsubscribe();
    this.coachSub = this.api
      .coachMove({
        fen: tree.startFen,
        moves: tree.ucis(node.parent!),
        move: node.uci!,
        variant: tree.chess960 ? 'chess960' : 'standard',
      })
      .pipe(timeout({ first: COACH_WAIT_MS }))
      .subscribe({
        next: (v) => {
          this.coachSub = null;
          this.checking.set(false);
          this.verdicts.set(node.id, v);
          this.annotate(node, v);
          if (this.current() === node) this.onVerdict(node, v);
        },
        error: (err: unknown) => {
          this.coachSub = null;
          this.checking.set(false);
          this.coachError.set(err instanceof TimeoutError ? 'it took too long to answer, so the game went on.' : errorText(err));
          // The coach is help, not a gate: the game goes on without it.
          if (this.current() === node) this.afterMove();
        },
      });
  }

  /** The verdict onto the move itself (?! ? ?? and the coach's note), so the saved PGN carries it. */
  private annotate(node: TreeNode, v: CoachVerdict): void {
    const nag = JUDGEMENT_NAG[v.judgement];
    const comment = coachComment(v);
    if (nag) node.nags = [nag];
    if (comment) node.comments = [comment];
    this.version.update((x) => x + 1);
  }

  private onVerdict(node: TreeNode, v: CoachVerdict): void {
    if (shouldStop(v, this.prefs().coach)) this.card.set({ nodeId: node.id, view: 'threat' });
    else this.afterMove();
  }

  /** Back to the position before the coached move, to find a better one. */
  retryMove(): void {
    const p = this.paused();
    if (!p?.node.parent) return;
    this.addAid('takeback');
    this.card.set(null);
    this.viewId.set(null);
    this.currentId.set(p.node.parent.id);
    this.version.update((v) => v + 1);
  }

  /** Keep the coached move; the engine replies. */
  playOn(): void {
    if (!this.paused()) return;
    this.card.set(null);
    this.afterMove();
  }

  /** Hand the coached move to the chat as a question. */
  askAbout(v: CoachVerdict): void {
    this.chat()?.prefill(`Why is ${moveLabel(v)} a ${v.judgement}, and how do I spot this kind of move next time?`);
  }

  toggleCardView(): void {
    this.card.update((c) => (c ? { ...c, view: c.view === 'threat' ? 'better' : 'threat' } : c));
  }

  /** Check for the end of the game; otherwise let the engine reply if it is its turn. */
  private afterMove(): void {
    const history = this.tree().path(this.current()).map((n) => n.fen);
    const over = gameOver(this.pos(), history);
    if (over) {
      this.finish(over.result, over.reason);
      return;
    }
    if (this.pos().turn !== this.playerColor()) this.engineReply();
  }

  private engineReply(): void {
    const opp = this.opponent();
    if (!opp) return;
    const tree = this.tree();
    const node = this.current();
    this.thinking.set(true);
    this.error.set(null);
    const tc = this.timeControl();
    const c = this.clock();
    this.api
      .engineMove({
        engine: opp.engine.id,
        level: opp.level.id,
        fen: tree.startFen,
        moves: tree.ucis(node),
        variant: tree.chess960 ? 'chess960' : 'standard',
        clock: tc && c ? { ms: Math.max(0, Math.round(remaining(c, this.engineColor(), Date.now()))), incMs: tc.incrementMs } : undefined,
      })
      .subscribe({
        next: (reply) => {
          this.thinking.set(false);
          // The user may have taken back or resigned while the engine thought.
          if (this.phase() !== 'playing' || this.current() !== node) return;
          const next = tree.playUci(node, reply.uci);
          this.version.update((v) => v + 1);
          if (!next) {
            this.error.set(`The engine played ${reply.uci}, which is not legal here.`);
            return;
          }
          this.clockMove(this.engineColor(), next);
          this.currentId.set(next.id);
          this.afterMove();
        },
        error: (err: unknown) => {
          this.thinking.set(false);
          this.error.set(errorText(err));
        },
      });
  }

  retryEngine(): void {
    if (this.phase() === 'playing' && this.pos().turn !== this.playerColor()) this.engineReply();
  }

  /** Undo back to your previous turn. On a coached move, the same as "try again". */
  takeback(): void {
    if (this.card()) {
      this.retryMove();
      return;
    }
    if (this.phase() !== 'playing' || this.thinking() || this.checking()) return;
    let node = this.current();
    do {
      if (!node.parent) break;
      node = node.parent;
    } while (node.parent && positionFromFen(node.fen).turn !== this.playerColor());
    if (positionFromFen(node.fen).turn !== this.playerColor()) return;
    this.addAid('takeback');
    this.tree().truncate(node);
    this.viewId.set(null);
    this.version.update((v) => v + 1);
    this.currentId.set(node.id);
  }

  resign(): void {
    if (this.phase() !== 'playing') return;
    this.finish(this.playerColor() === 'white' ? '0-1' : '1-0', `${this.playerColor()} resigned`);
  }

  /** Stop without a result; the unfinished game is still saved. */
  stop(): void {
    if (this.phase() !== 'playing') return;
    this.finish('*', 'unfinished');
  }

  private finish(result: string, reason: string): void {
    this.coachSub?.unsubscribe();
    this.coachSub = null;
    // Ended straight after "Take back & try again": the move taken back was
    // never played, so it cannot stand in the game as the last move. Its
    // note moves onto the position it was taken back from.
    const node = this.current();
    if (node.children.length > 0) {
      node.comments = [
        ...node.comments,
        ...node.children.flatMap((c) =>
          c.comments.map((text) => `Taken back: ${c.moveNumber}${c.color === 'white' ? '.' : '...'} ${c.san}. ${text}`),
        ),
      ];
      this.tree().truncate(node);
      this.version.update((v) => v + 1);
    }
    this.stopTicker();
    this.clock.update((c) => (c ? run(c, null, Date.now()) : c));
    this.viewId.set(null);
    this.phase.set('over');
    this.thinking.set(false);
    this.checking.set(false);
    this.card.set(null);
    this.result.set({ result, reason });
    if (this.tree().root.children.length > 0) this.save(result, reason);
  }

  private save(result: string, reason: string): void {
    const opp = this.opponent();
    if (!opp) return;
    // A resumed game is saved back into its own file.
    const resumed = this.resumeOf;
    const headers = savedGameHeaders({
      tree: this.tree(),
      result,
      reason,
      playerName: this.prefs().name.trim() || 'Me',
      playerSide: this.playerColor(),
      engineName: enginePlayerName(opp.engine, opp.level),
      engineId: opp.engine.id,
      level: opp.level,
      coach: this.prefs().coach,
      verdict: this.verdicts.values().next().value,
      aids: this.aids(),
      timeControl: this.timeControl(),
      resumed: resumed?.headers ?? null,
      now: new Date(),
    });
    if (this.timeControl()) {
      noteClocks(this.tree(), this.clockAfter);
      this.version.update((v) => v + 1);
    }
    const pgn = this.tree().toPgn(headers);
    const saved = (id: string | null) => {
      this.savedId.set(id);
      this.refreshRating(id);
    };
    if (resumed) {
      this.api.continueGame(resumed.id, pgn).subscribe({
        next: (g) => saved(g.id),
        error: (err: unknown) => this.saveError.set(errorText(err)),
      });
      return;
    }
    this.api.importPgn(pgn).subscribe({
      next: (r) => saved(r.imported[0]?.id ?? r.duplicates[0]?.id ?? null),
      error: (err: unknown) => this.saveError.set(errorText(err)),
    });
  }

  /** Reload your rating; after a save, find how that game moved it. */
  private refreshRating(savedId: string | null = null): void {
    this.api.rating().subscribe({
      next: (r) => {
        this.rating.set(r);
        if (savedId) this.ratedGame.set(r.history.find((g) => g.id === savedId) ?? null);
      },
      // The rating is extra: if it can't be read, it just isn't shown.
      error: () => {},
    });
  }

  /** Help counts only while a game is being played. */
  private addAid(aid: Aid): void {
    if (this.phase() === 'playing') this.aids.update((a) => withAid(a, aid));
  }

  /** The coach chat was asked something. */
  onChatAsked(): void {
    this.addAid('coach chat');
  }

  newGame(): void {
    this.resumeOf = null;
    this.resumeSetup.set(null);
    this.resumeError.set(null);
    this.stopTicker();
    this.viewId.set(null);
    this.phase.set('setup');
    this.result.set(null);
    this.opponent.set(null);
    this.card.set(null);
    this.clock.set(null);
    this.timeControl.set(null);
  }

  /**
   * A move clicked in the list. During the game the board shows that position
   * while the game carries on; after it, the game is simply browsed.
   */
  select(id: string): void {
    const node = this.tree().get(id);
    if (node) this.goTo(node);
  }

  // ---- looking back through the moves (◀ ▶, ← →) ------------------------------

  /** What the step buttons start from: the position on the board. */
  private here(): TreeNode {
    return this.phase() === 'playing' ? (this.viewing() ?? this.current()) : this.current();
  }

  private goTo(node: TreeNode): void {
    if (this.phase() === 'over') this.currentId.set(node.id);
    else if (this.phase() === 'playing') this.viewId.set(node === this.current() ? null : node.id);
  }

  first(): void {
    if (this.phase() !== 'setup') this.goTo(this.tree().root);
  }

  prev(): void {
    const parent = this.here().parent;
    if (parent && this.phase() !== 'setup') this.goTo(parent);
  }

  /** One move on: towards the game's latest move, or down a side line you clicked into. */
  next(): void {
    if (this.phase() === 'setup') return;
    const here = this.here();
    let step: TreeNode | null = null;
    if (this.phase() === 'playing') {
      for (let n: TreeNode | null = this.current(); n?.parent; n = n.parent) {
        if (n.parent === here) step = n;
      }
    }
    step ??= here.children[0] ?? null;
    if (step) this.goTo(step);
  }

  /** Back to the game: its latest move (or, once it is over, the last move played). */
  last(): void {
    if (this.phase() === 'playing') this.viewId.set(null);
    else if (this.phase() === 'over') this.goTo(this.tree().mainline().at(-1) ?? this.tree().root);
  }

  @HostListener('window:keydown', ['$event'])
  onKey(e: KeyboardEvent): void {
    if (this.phase() === 'setup') return;
    const target = e.target as HTMLElement | null;
    if (target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)) return;
    const actions: Record<string, () => void> = {
      ArrowLeft: () => this.prev(),
      ArrowRight: () => this.next(),
      ArrowUp: () => this.first(),
      ArrowDown: () => this.last(),
      Home: () => this.first(),
      End: () => this.last(),
    };
    const action = actions[e.key];
    if (action) {
      e.preventDefault();
      action();
    }
  }

  review(): void {
    const id = this.savedId();
    if (id) void this.router.navigate(['/game', id]);
  }

  inputValue(e: Event): string {
    return (e.target as HTMLInputElement | HTMLSelectElement).value;
  }

  readonly STANDARD_POSITION = STANDARD_POSITION;
  readonly TIME_PRESETS = TIME_PRESETS;
  readonly describeTimeControl = describeTimeControl;
  readonly parseTimeControl = parseTimeControl;
  readonly COACH_SETTINGS = COACH_SETTINGS;
  readonly JUDGEMENT_LABEL = JUDGEMENT_LABEL;
  readonly GLYPH = GLYPH;
  readonly moveLabel = moveLabel;
  readonly isSlip = isSlip;
  readonly winChange = winChange;
  readonly ratingText = ratingText;
  readonly changeText = changeText;
}
