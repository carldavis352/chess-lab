import {
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { Chessground } from 'chessground';
import type { Api } from 'chessground/api';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import type { Role } from 'chessops/types';
import { isPromotion } from './logic/board';
import { positionFromFen } from './logic/tree';

export interface BoardMove {
  orig: string;
  dest: string;
  promotion?: Role;
}

const PROMOTIONS: { role: Role; white: string; black: string }[] = [
  { role: 'queen', white: '♕', black: '♛' },
  { role: 'rook', white: '♖', black: '♜' },
  { role: 'bishop', white: '♗', black: '♝' },
  { role: 'knight', white: '♘', black: '♞' },
];

/**
 * The board: Lichess's chessground, driven entirely by inputs. It never keeps
 * game state of its own — every move it reports is checked by the parent and
 * comes back as a new `fen`, so an illegal or cancelled move simply snaps back.
 */
@Component({
  selector: 'app-board',
  template: `
    <div class="board" #board></div>
    @if (promoting(); as p) {
      <div class="promotion" (click)="cancelPromotion()">
        <div class="choices" (click)="$event.stopPropagation()">
          @for (choice of promotions; track choice.role) {
            <button type="button" [title]="choice.role" (click)="promote(choice.role)">
              {{ p.color === 'white' ? choice.white : choice.black }}
            </button>
          }
        </div>
      </div>
    }
  `,
  styles: `
    :host {
      display: block;
      position: relative;
      width: 100%;
      aspect-ratio: 1;
    }
    .board {
      width: 100%;
      height: 100%;
    }
    .promotion {
      position: absolute;
      inset: 0;
      z-index: 10;
      display: grid;
      place-items: center;
      background: rgb(0 0 0 / 45%);
    }
    .choices {
      display: flex;
      gap: 0.5rem;
      padding: 0.6rem;
      border-radius: 8px;
      background: var(--surface);
      box-shadow: 0 6px 24px var(--shadow);
    }
    .choices button {
      font-size: 2.6rem;
      line-height: 1;
      width: 3.6rem;
      height: 3.6rem;
      padding: 0;
    }
  `,
})
export class Board {
  readonly fen = input.required<string>();
  readonly orientation = input<'white' | 'black'>('white');
  /** Legal destinations; null for a board that only displays. */
  readonly dests = input<Map<string, string[]> | null>(null);
  readonly lastMove = input<string[] | undefined>(undefined);
  readonly check = input<'white' | 'black' | false>(false);
  readonly shapes = input<DrawShape[]>([]);
  readonly coordinates = input(true);

  readonly moved = output<BoardMove>();

  readonly promotions = PROMOTIONS;
  readonly promoting = signal<{ orig: string; dest: string; color: 'white' | 'black' } | null>(null);

  private readonly host = viewChild.required<ElementRef<HTMLElement>>('board');
  private cg: Api | null = null;

  constructor() {
    const destroyRef = inject(DestroyRef);
    afterNextRender(() => {
      const config = this.config();
      this.cg = Chessground(this.host().nativeElement, {
        ...config,
        animation: { enabled: true, duration: 150 },
        highlight: { lastMove: true, check: true },
        premovable: { enabled: false },
        drawable: { enabled: true, eraseOnClick: true, autoShapes: this.shapes() },
        // Keep the side to move and its legal moves from the inputs: a board
        // that is movable from its first frame (an endgame drill) gets no later
        // input change to deliver them.
        movable: {
          ...config.movable,
          free: false,
          showDests: true,
          events: { after: (orig, dest) => this.onMove(orig, dest) },
        },
      });
      // Redraw on the next frame: redrawing inside the observer callback
      // resizes the board again and trips the browser's loop guard.
      let frame = 0;
      const resize = new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => this.cg?.redrawAll());
      });
      resize.observe(this.host().nativeElement);
      // chessground caches the board's position and re-measures only on a
      // resize or scroll. A layout shift that moves the board without
      // resizing it (the material strip appearing above it when a game
      // starts) would leave every click landing on the wrong square, so
      // re-measure at the start of each press.
      const host = this.host().nativeElement;
      const remeasure = () => this.cg?.state.dom.bounds.clear();
      host.addEventListener('mousedown', remeasure, { capture: true });
      host.addEventListener('touchstart', remeasure, { capture: true, passive: true });
      destroyRef.onDestroy(() => {
        host.removeEventListener('mousedown', remeasure, { capture: true });
        host.removeEventListener('touchstart', remeasure, { capture: true });
        resize.disconnect();
        cancelAnimationFrame(frame);
        this.cg?.destroy();
        this.cg = null;
      });
    });

    effect(() => {
      const config = this.config();
      const shapes = this.shapes();
      if (!this.cg) return;
      this.cg.set(config);
      this.cg.setAutoShapes(shapes);
    });
  }

  private config() {
    const fen = this.fen();
    const dests = this.dests();
    const turn = fen.split(' ')[1] === 'b' ? 'black' : 'white';
    return {
      fen,
      orientation: this.orientation(),
      turnColor: turn as 'white' | 'black',
      check: this.check(),
      lastMove: this.lastMove() as Key[] | undefined,
      coordinates: this.coordinates(),
      viewOnly: false,
      movable: {
        color: dests ? turn : undefined,
        dests: (dests ?? new Map()) as Map<Key, Key[]>,
      },
    } as const;
  }

  private onMove(orig: string, dest: string): void {
    const pos = positionFromFen(this.fen());
    if (isPromotion(pos, orig, dest)) {
      this.promoting.set({ orig, dest, color: pos.turn });
      return;
    }
    this.moved.emit({ orig, dest });
  }

  promote(role: Role): void {
    const p = this.promoting();
    this.promoting.set(null);
    if (p) this.moved.emit({ orig: p.orig, dest: p.dest, promotion: role });
  }

  cancelPromotion(): void {
    this.promoting.set(null);
    this.cg?.set({ fen: this.fen() });
  }
}
