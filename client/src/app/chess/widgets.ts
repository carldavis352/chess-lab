import { Component, ElementRef, NO_ERRORS_SCHEMA, afterRenderEffect, computed, inject, input, output } from '@angular/core';
import { GLYPH, nagGlyph, type Judgement } from './logic/eval';
import type { Material } from './logic/material';
import type { TreeNode } from './logic/tree';

/** Vertical evaluation bar beside the board; white's share fills from white's side. */
@Component({
  selector: 'app-eval-bar',
  template: `
    <div class="fill" [style.height.%]="whiteShare()"></div>
    <span class="text" [class.top]="textOnTop()" [class.on-dark]="!whiteAhead()">{{ text() }}</span>
  `,
  styles: `
    :host {
      position: relative;
      display: block;
      width: 26px;
      align-self: stretch;
      background: #3a3a3a;
      border-radius: 4px;
      overflow: hidden;
    }
    :host(.flipped) .fill {
      top: 0;
      bottom: auto;
    }
    .fill {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      background: #f2f2f2;
      transition: height 0.4s ease;
    }
    .text {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 5px;
      font-size: 0.78rem;
      font-weight: 700;
      line-height: 26px;
      text-align: center;
      color: #222;
      writing-mode: vertical-rl;
      transform: rotate(180deg);
    }
    .text.top {
      bottom: auto;
      top: 5px;
    }
    /* Black's share of the bar is dark, white's is light, whichever end of the board it is on. */
    .text.on-dark {
      color: #f2f2f2;
    }
  `,
  host: { '[class.flipped]': "orientation() === 'black'" },
})
export class EvalBar {
  /** White's win %, 0–100. */
  readonly whiteWin = input(50);
  readonly text = input('');
  readonly orientation = input<'white' | 'black'>('white');
  readonly whiteShare = computed(() => Math.max(2, Math.min(98, this.whiteWin())));
  readonly whiteAhead = computed(() => this.whiteWin() >= 50);
  /**
   * Text sits at the end of whoever is ahead, in their share of the bar, and
   * takes the colour that reads on that share (dark on white's, light on black's).
   */
  readonly textOnTop = computed(() => this.whiteAhead() !== (this.orientation() === 'white'));
}

/**
 * One side's strip above or below the board: its name, the pieces it has
 * taken, and its lead in points when it is ahead. Pieces are chessground's own
 * `<piece>` elements so they match the board's piece set — hence the schema,
 * since Angular rejects unknown element names without a dash.
 */
@Component({
  selector: 'app-material-strip',
  schemas: [NO_ERRORS_SCHEMA],
  template: `
    <span class="label"
      ><span class="swatch" [class.black]="color() === 'black'" role="img" [attr.aria-label]="color()" [attr.title]="color() === 'white' ? 'White' : 'Black'"></span
      >{{ label() }}</span
    >
    <span class="pieces cg-wrap">
      @for (g of groups(); track g.role) {
        <span class="group">
          @for (role of g.pieces; track $index) {
            <piece class="{{ role }} {{ takenColor() }}"></piece>
          }
        </span>
      }
    </span>
    @if (lead() > 0) {
      <span class="lead">+{{ lead() }}</span>
    }
  `,
  styles: `
    :host {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      min-height: 30px;
      font-size: 0.9rem;
    }
    .label {
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }
    .pieces {
      display: flex;
      flex-wrap: wrap;
      gap: 0.3rem;
      box-sizing: border-box;
    }
    .group {
      display: flex;
    }
    .pieces piece {
      position: static;
      display: block;
      width: 22px;
      height: 22px;
      will-change: auto;
      filter: drop-shadow(0 0 1px var(--piece-halo));
    }
    .group piece + piece {
      margin-left: -12px;
    }
    .lead {
      color: var(--muted);
      font-weight: 600;
    }
  `,
})
export class MaterialStrip {
  readonly label = input('');
  /** The side this strip belongs to. */
  readonly color = input<'white' | 'black'>('white');
  readonly material = input.required<Material>();

  readonly takenColor = computed(() => (this.color() === 'white' ? 'black' : 'white'));
  readonly groups = computed(() => {
    const out: { role: string; pieces: string[] }[] = [];
    for (const role of this.material().taken[this.color()]) {
      const last = out.at(-1);
      if (last?.role === role) last.pieces.push(role);
      else out.push({ role, pieces: [role] });
    }
    return out;
  });
  readonly lead = computed(() => (this.color() === 'white' ? 1 : -1) * this.material().balance);
}

export interface GraphPoint {
  ply: number;
  whiteWin: number;
  judgement: Judgement | null;
}

/** White's win % across the game. Click to jump to a move. */
@Component({
  selector: 'app-eval-graph',
  template: `
    <svg [attr.viewBox]="'0 0 ' + W + ' ' + H" preserveAspectRatio="none" (click)="pick($event)">
      <rect [attr.width]="W" [attr.height]="H" class="bg" />
      <path [attr.d]="area()" class="area" />
      <line x1="0" [attr.x2]="W" [attr.y1]="H / 2" [attr.y2]="H / 2" class="mid" />
      @for (d of dots(); track d.ply) {
        <circle [attr.cx]="d.x" [attr.cy]="d.y" r="3.2" [attr.class]="'dot ' + d.judgement" />
      }
      @if (cursor() !== null) {
        <line [attr.x1]="cursor()" [attr.x2]="cursor()" y1="0" [attr.y2]="H" class="cursor" />
      }
    </svg>
  `,
  styles: `
    :host {
      display: block;
      height: 84px;
      cursor: pointer;
    }
    svg {
      width: 100%;
      height: 100%;
      display: block;
      border-radius: 4px;
    }
    .bg {
      fill: #3a3a3a;
    }
    .area {
      fill: #f2f2f2;
    }
    .mid {
      stroke: #999;
      stroke-width: 0.6;
      stroke-dasharray: 3 3;
    }
    .cursor {
      stroke: var(--accent);
      stroke-width: 1.5;
    }
    .dot.inaccuracy {
      fill: #56b4e9;
    }
    .dot.mistake {
      fill: #e69f00;
    }
    .dot.blunder {
      fill: #df5353;
    }
  `,
})
export class EvalGraph {
  readonly W = 600;
  readonly H = 84;
  readonly points = input<GraphPoint[]>([]);
  readonly currentPly = input<number | null>(null);
  readonly selectPly = output<number>();

  private x(ply: number): number {
    const last = Math.max(1, (this.points().at(-1)?.ply ?? 1));
    return (ply / last) * this.W;
  }

  private y(win: number): number {
    return this.H - (win / 100) * this.H;
  }

  readonly area = computed(() => {
    const pts = this.points();
    if (pts.length === 0) return '';
    const line = pts.map((p) => `L${this.x(p.ply).toFixed(1)},${this.y(p.whiteWin).toFixed(1)}`).join(' ');
    return `M0,${this.H} ${line} L${this.x(pts.at(-1)!.ply).toFixed(1)},${this.H} Z`;
  });

  readonly dots = computed(() =>
    this.points()
      .filter((p) => p.judgement === 'inaccuracy' || p.judgement === 'mistake' || p.judgement === 'blunder')
      .map((p) => ({ ply: p.ply, x: this.x(p.ply), y: this.y(p.whiteWin), judgement: p.judgement })),
  );

  readonly cursor = computed(() => {
    const ply = this.currentPly();
    return ply === null ? null : this.x(ply);
  });

  pick(event: MouseEvent): void {
    const box = (event.currentTarget as SVGElement).getBoundingClientRect();
    const last = this.points().at(-1)?.ply ?? 0;
    const ply = Math.round(((event.clientX - box.left) / box.width) * last);
    this.selectPly.emit(Math.max(0, Math.min(last, ply)));
  }
}

interface Token {
  node: TreeNode;
  number: string;
  glyph: string;
  judgement: Judgement | null;
}

/** A variation's moves, inline; `depth` > 0 for a variation inside a variation. */
interface Row {
  depth: number;
  tokens: Token[];
}

/**
 * One entry of the move table: a main-line row (the move number, White's move,
 * Black's move), or, between rows, the variations to the move just above.
 */
interface Entry {
  number: number;
  /** Null when the row starts with Black: the game began with Black to move, or variations split the move. */
  white: Token | null;
  black: Token | null;
  /** Variations come between White's move and Black's reply, so Black's cell shows "…". */
  cut: boolean;
  /** Set (and the rest unused) for a block of variations. */
  variations: Row[] | null;
}

/**
 * The move list as a table, one row per move: the number, White's move, Black's
 * move. Variations sit in a block under the move they replace, inline, nested
 * variations indented; the main line picks up again on the next row.
 */
@Component({
  selector: 'app-move-list',
  template: `
    @if (entries().length === 0) {
      <p class="empty">No moves yet — play one on the board.</p>
    } @else {
      <div class="table">
        @for (e of entries(); track $index) {
          @if (e.variations; as rows) {
            <div class="variations">
              @for (row of rows; track $index) {
                <div class="row" [class.nested]="row.depth > 0" [style.margin-left.rem]="row.depth * 0.9">
                  @for (t of row.tokens; track t.node.id) {
                    <span
                      class="move"
                      [class]="t.judgement ?? ''"
                      [class.current-move]="t.node.id === currentId()"
                      (click)="select.emit(t.node.id)"
                      >@if (t.number) {<span class="num">{{ t.number }}</span>}{{ t.node.san }}{{ t.glyph }}</span
                    >
                  }
                </div>
              }
            </div>
          } @else {
            <span class="index">{{ e.number }}</span>
            @if (e.white; as t) {
              <span
                class="move cell"
                [class]="t.judgement ?? ''"
                [class.current-move]="t.node.id === currentId()"
                (click)="select.emit(t.node.id)"
                >{{ t.node.san }}{{ t.glyph }}</span
              >
            } @else {
              <span class="cell gap">…</span>
            }
            @if (e.black; as t) {
              <span
                class="move cell"
                [class]="t.judgement ?? ''"
                [class.current-move]="t.node.id === currentId()"
                (click)="select.emit(t.node.id)"
                >{{ t.node.san }}{{ t.glyph }}</span
              >
            } @else {
              <span class="cell gap">{{ e.cut ? '…' : '' }}</span>
            }
          }
        }
      </div>
    }
  `,
  styles: `
    :host {
      display: block;
      font-size: 0.95rem;
    }
    .table {
      display: grid;
      grid-template-columns: 2.6rem minmax(0, 1fr) minmax(0, 1fr);
      line-height: 1.85;
    }
    .index {
      color: var(--faint);
      background: var(--toolbar-bg);
      border-right: 1px solid var(--border);
      text-align: center;
      font-size: 0.85em;
    }
    .cell {
      padding: 0 0.55rem;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .gap {
      color: var(--faint);
    }
    .variations {
      grid-column: 1 / -1;
      font-size: 0.86rem;
      color: var(--muted);
      background: var(--toolbar-bg);
      border-top: 1px solid var(--border);
      border-bottom: 1px solid var(--border);
      padding: 0.15rem 0.5rem;
      line-height: 1.7;
    }
    .variations .row.nested {
      border-left: 2px solid var(--border-strong);
      padding-left: 0.5rem;
    }
    .variations .move {
      display: inline-block;
      padding: 0 0.3rem;
      margin-right: 0.1rem;
      border-radius: 4px;
      white-space: nowrap;
    }
    .move {
      cursor: pointer;
    }
    .move:hover {
      background: var(--toolbar-hover);
    }
    .move.current-move {
      background: var(--accent);
      color: var(--accent-contrast);
    }
    .num {
      color: var(--faint);
      margin-right: 0.2rem;
      font-size: 0.85em;
    }
    .move.current-move .num {
      color: inherit;
    }
    .inaccuracy {
      color: #2d8fc4;
    }
    .mistake {
      color: #c98500;
    }
    .blunder {
      color: #d33d3d;
      font-weight: 600;
    }
    .empty {
      color: var(--muted);
      margin: 0;
    }
  `,
})
export class MoveList {
  readonly root = input.required<TreeNode>();
  /** Bumped by the parent when the (mutable) tree changes. */
  readonly version = input(0);
  readonly currentId = input('');
  /** Judgement by main-line ply, from the engine analysis. */
  readonly judgements = input<Map<number, Judgement>>(new Map());
  readonly select = output<string>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  constructor() {
    // Keep the current move in view when the list scrolls inside its card
    // (stepping through a long game with the arrow keys). Only that box
    // scrolls — never the page.
    afterRenderEffect(() => {
      this.currentId();
      this.entries();
      const el = this.host.nativeElement.querySelector<HTMLElement>('.current-move');
      let box = this.host.nativeElement.parentElement;
      while (box && box !== document.body && !['auto', 'scroll'].includes(getComputedStyle(box).overflowY)) box = box.parentElement;
      if (!el || !box || box === document.body || box.scrollHeight <= box.clientHeight) return;
      const r = el.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      if (r.top < b.top) box.scrollTop -= b.top - r.top + 8;
      else if (r.bottom > b.bottom) box.scrollTop += r.bottom - b.bottom + 8;
    });
  }

  readonly entries = computed<Entry[]>(() => {
    this.version();
    const judgements = this.judgements();
    const token = (n: TreeNode, first: boolean): Token => {
      const judgement = n.mainline ? (judgements.get(n.ply) ?? null) : null;
      return {
        node: n,
        number: n.color === 'white' ? `${n.moveNumber}.` : first ? `${n.moveNumber}…` : '',
        glyph: judgement ? GLYPH[judgement] : n.nags.map(nagGlyph).join(''),
        judgement,
      };
    };
    /** A variation inline: a row of moves, with its own variations on indented rows after the move they replace. */
    const inline = (start: TreeNode, depth: number, out: Row[]) => {
      let row: Row = { depth, tokens: [] };
      out.push(row);
      let first = true;
      for (let n: TreeNode | undefined = start; n; n = n.children[0]) {
        row.tokens.push(token(n, first));
        first = false;
        const parent: TreeNode | null = n.parent;
        if (parent && parent.children[0] === n && parent.children.length > 1) {
          for (const alt of parent.children.slice(1)) inline(alt, depth + 1, out);
          row = { depth, tokens: [] };
          out.push(row);
          first = true;
        }
      }
    };

    const entries: Entry[] = [];
    // The row holding White's move, until Black's reply fills it.
    let open: Entry | null = null;
    for (let n: TreeNode | undefined = this.root().children[0]; n; n = n.children[0]) {
      const t = token(n, false);
      if (n.color === 'white') {
        open = { number: n.moveNumber, white: t, black: null, cut: false, variations: null };
        entries.push(open);
      } else if (open) {
        open.black = t;
        open = null;
      } else {
        entries.push({ number: n.moveNumber, white: null, black: t, cut: false, variations: null });
      }
      const alternatives = n.parent ? n.parent.children.slice(1) : [];
      if (alternatives.length > 0) {
        const rows: Row[] = [];
        for (const alt of alternatives) inline(alt, 0, rows);
        if (open) open.cut = true;
        open = null;
        entries.push({ number: 0, white: null, black: null, cut: false, variations: rows.filter((r) => r.tokens.length > 0) });
      }
    }
    return entries;
  });
}
