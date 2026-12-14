import {
  Component,
  DestroyRef,
  ElementRef,
  NO_ERRORS_SCHEMA,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { Chessground } from 'chessground';
import type { Api } from 'chessground/api';
import { getKeyAtDomPos, whitePov } from 'chessground/board';
import { dragNewPiece } from 'chessground/drag';
import type { Key, MouchEvent, Piece, Role } from 'chessground/types';
import { eventPosition } from 'chessground/util';

type Color = 'white' | 'black';
/** What a press on the board does: move pieces, remove them, or place this piece. */
export type EditorTool = 'move' | 'remove' | Piece;

const ROLES: Role[] = ['king', 'queen', 'rook', 'bishop', 'knight', 'pawn'];

/**
 * The position editor's board: chessground with free movement. Pieces come
 * from the rows above and below the board — drag one onto a square, or click
 * it and then click squares. Drag a piece off the board, right-click it, or
 * use the remove tool to take it away. Reports every change as the board part
 * of a FEN; the parent owns everything else (whose move, castling).
 */
@Component({
  selector: 'app-board-editor',
  schemas: [NO_ERRORS_SCHEMA],
  template: `
    <div class="spares cg-wrap" [attr.aria-label]="top() + ' pieces'">
      @for (role of roles; track role) {
        <div
          class="spare"
          [class.selected]="isTool(top(), role)"
          [title]="top() + ' ' + role"
          (mousedown)="grab($event, top(), role)"
          (touchstart)="grab($event, top(), role)"
        >
          <piece class="{{ role }} {{ top() }}"></piece>
        </div>
      }
    </div>
    <div class="board" [class.placing]="tool() !== 'move'" #board></div>
    <div class="spares cg-wrap" [attr.aria-label]="bottom() + ' pieces'">
      @for (role of roles; track role) {
        <div
          class="spare"
          [class.selected]="isTool(bottom(), role)"
          [title]="bottom() + ' ' + role"
          (mousedown)="grab($event, bottom(), role)"
          (touchstart)="grab($event, bottom(), role)"
        >
          <piece class="{{ role }} {{ bottom() }}"></piece>
        </div>
      }
      <button type="button" class="tool" [class.selected]="tool() === 'move'" title="Move pieces (drag them)" (click)="tool.set('move')">
        ✥
      </button>
      <button type="button" class="tool" [class.selected]="tool() === 'remove'" title="Remove pieces (click them)" (click)="tool.set('remove')">
        ✕
      </button>
    </div>
  `,
  styles: `
    :host {
      display: block;
      width: 100%;
    }
    .board {
      width: 100%;
      aspect-ratio: 1;
    }
    .board.placing {
      cursor: crosshair;
    }
    .spares {
      display: flex;
      align-items: center;
      gap: 2px;
      margin: 4px 0;
    }
    .spare,
    .tool {
      width: calc(12.5% - 2px);
      aspect-ratio: 1;
      border-radius: 6px;
      border: 2px solid transparent;
      box-sizing: border-box;
      background: var(--surface);
    }
    .spare {
      cursor: grab;
      touch-action: none;
    }
    .spare piece {
      position: static;
      display: block;
      width: 100%;
      height: 100%;
      will-change: auto;
      pointer-events: none;
    }
    .tool {
      padding: 0;
      font-size: 1.4rem;
      line-height: 1;
      color: var(--muted);
      border-color: var(--border);
    }
    .selected {
      border-color: var(--accent);
      background: var(--toolbar-hover);
    }
  `,
})
export class BoardEditor {
  /** The board part of a FEN. */
  readonly placement = input.required<string>();
  readonly orientation = input<Color>('white');
  readonly changed = output<string>();

  readonly roles = ROLES;
  readonly tool = signal<EditorTool>('move');
  readonly top = computed<Color>(() => (this.orientation() === 'white' ? 'black' : 'white'));
  readonly bottom = computed<Color>(() => this.orientation());

  private readonly host = viewChild.required<ElementRef<HTMLElement>>('board');
  private cg: Api | null = null;

  constructor() {
    const destroyRef = inject(DestroyRef);
    afterNextRender(() => {
      this.cg = Chessground(this.host().nativeElement, {
        fen: this.placement(),
        orientation: this.orientation(),
        coordinates: true,
        autoCastle: false,
        highlight: { lastMove: false, check: false },
        animation: { enabled: true, duration: 120 },
        movable: { free: true, color: 'both', showDests: false },
        premovable: { enabled: false },
        selectable: { enabled: false },
        draggable: { enabled: true, showGhost: true, deleteOnDropOff: true },
        drawable: { enabled: false },
        events: { change: () => this.report() },
      });
      const host = this.host().nativeElement;
      // A press while placing or removing is ours, not chessground's: it
      // would otherwise start dragging the piece under the pointer.
      const press = (e: MouseEvent | TouchEvent) => {
        if (this.tool() === 'move' || (e instanceof MouseEvent && e.button !== 0)) return;
        e.preventDefault();
        e.stopPropagation();
        const key = this.keyAt(e);
        if (key) this.apply(key);
      };
      const context = (e: MouseEvent) => {
        e.preventDefault();
        const key = this.keyAt(e);
        if (key) this.setPiece(key, undefined);
      };
      const remeasure = () => this.cg?.state.dom.bounds.clear();
      host.addEventListener('mousedown', remeasure, { capture: true });
      host.addEventListener('touchstart', remeasure, { capture: true, passive: true });
      host.addEventListener('mousedown', press, { capture: true });
      host.addEventListener('touchstart', press, { capture: true, passive: false });
      host.addEventListener('contextmenu', context);
      let frame = 0;
      const resize = new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => this.cg?.redrawAll());
      });
      resize.observe(host);
      destroyRef.onDestroy(() => {
        host.removeEventListener('mousedown', remeasure, { capture: true });
        host.removeEventListener('touchstart', remeasure, { capture: true });
        host.removeEventListener('mousedown', press, { capture: true });
        host.removeEventListener('touchstart', press, { capture: true });
        host.removeEventListener('contextmenu', context);
        resize.disconnect();
        cancelAnimationFrame(frame);
        this.cg?.destroy();
        this.cg = null;
      });
    });

    // A placement from outside (start position, clear, a typed FEN) redraws
    // the board; one the board itself reported is already there.
    effect(() => {
      const placement = this.placement();
      const orientation = this.orientation();
      if (!this.cg) return;
      if (this.cg.getFen() !== placement) this.cg.set({ fen: placement });
      if (this.cg.state.orientation !== orientation) this.cg.set({ orientation });
    });
  }

  isTool(color: Color, role: Role): boolean {
    const t = this.tool();
    return typeof t === 'object' && t.color === color && t.role === role;
  }

  /**
   * Pressing a spare piece starts dragging it onto the board. Let go without
   * moving (a click) and it becomes the piece that clicks on squares place.
   */
  grab(e: Event, color: Color, role: Role): void {
    const ev = e as MouchEvent;
    if (e instanceof MouseEvent && e.button !== 0) return;
    e.preventDefault();
    if (!this.cg) return;
    const start = eventPosition(ev);
    const previous = this.tool();
    this.tool.set({ color, role });
    this.cg.state.dom.bounds.clear();
    dragNewPiece(this.cg.state, { color, role }, ev, true);
    const up = (u: Event) => {
      // A lifted finger is in changedTouches; targetTouches is already empty.
      const touch = (u as TouchEvent).changedTouches?.[0];
      const end = touch ? ([touch.clientX, touch.clientY] as const) : (eventPosition(u as MouchEvent) ?? start);
      const moved = start && end ? Math.hypot(end[0] - start[0], end[1] - start[1]) > 6 : false;
      if (moved) this.tool.set(previous); // a drag drops one piece and leaves the tool as it was
    };
    document.addEventListener(e.type === 'touchstart' ? 'touchend' : 'mouseup', up, { once: true });
  }

  private keyAt(e: MouseEvent | TouchEvent): Key | undefined {
    if (!this.cg) return undefined;
    const pos = eventPosition(e as MouchEvent);
    return pos ? getKeyAtDomPos(pos, whitePov(this.cg.state), this.cg.state.dom.bounds()) : undefined;
  }

  /** Place the picked piece (pressing a square that already holds it takes it away), or remove. */
  private apply(key: Key): void {
    const t = this.tool();
    if (t === 'move' || !this.cg) return;
    if (t === 'remove') return this.setPiece(key, undefined);
    const here = this.cg.state.pieces.get(key);
    this.setPiece(key, here && here.role === t.role && here.color === t.color ? undefined : { ...t });
  }

  private setPiece(key: Key, piece: Piece | undefined): void {
    if (!this.cg) return;
    this.cg.setPieces(new Map([[key, piece]]));
    this.report();
  }

  private report(): void {
    if (this.cg) this.changed.emit(this.cg.getFen());
  }
}
