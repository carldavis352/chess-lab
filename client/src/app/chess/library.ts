import { Component, computed, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { ChessApiService, errorText } from './chess-api.service';
import { nextSort, readSort, sortGames, type GameSort, type SortKey } from './logic/library';
import { isResumable } from './logic/resume';
import type { GameSummary, ImportResult } from './models';

const SORT_KEY = 'chess.librarySort';

/**
 * The game library: every PGN in the data folder's `games/` folder, plus an import
 * box for chess.com / Lichess downloads (files or pasted text — a whole
 * archive splits into one file per game, duplicates skipped).
 */
@Component({
  selector: 'app-library',
  imports: [RouterLink],
  templateUrl: './library.html',
  styleUrl: './library.css',
})
export class LibraryPage {
  private readonly api = inject(ChessApiService);
  private readonly router = inject(Router);

  readonly games = signal<GameSummary[]>([]);
  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly filter = signal('');
  readonly pasted = signal('');
  readonly importing = signal(false);
  readonly importResult = signal<ImportResult | null>(null);
  readonly importError = signal<string | null>(null);
  readonly dragging = signal(false);
  readonly columns: { key: SortKey; label: string }[] = [
    { key: 'date', label: 'Date' },
    { key: 'white', label: 'White' },
    { key: 'black', label: 'Black' },
    { key: 'result', label: 'Result' },
    { key: 'opening', label: 'Opening' },
    { key: 'moves', label: 'Moves' },
  ];
  /** The column the list is sorted by; remembered in the browser. */
  readonly sort = signal<GameSort>(storedSort());

  readonly shown = computed(() => {
    const f = this.filter().trim().toLowerCase();
    const matching = f
      ? this.games().filter((g) =>
          [g.white, g.black, g.event, g.opening, g.eco, g.date, g.id].some((v) => v?.toLowerCase().includes(f)),
        )
      : this.games();
    return sortGames(matching, this.sort());
  });

  sortBy(key: SortKey): void {
    this.sort.set(nextSort(this.sort(), key));
    try {
      localStorage.setItem(SORT_KEY, JSON.stringify(this.sort()));
    } catch {
      /* the choice just won't persist */
    }
  }

  /** aria-sort for a header: screen readers announce the sorted column. */
  ariaSort(key: SortKey): 'ascending' | 'descending' | null {
    const s = this.sort();
    return s.key === key ? (s.dir === 'asc' ? 'ascending' : 'descending') : null;
  }

  constructor() {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.api.games().subscribe({
      next: (games) => {
        this.games.set(games);
        this.loading.set(false);
        this.error.set(null);
      },
      error: (err: unknown) => {
        this.loading.set(false);
        this.error.set(errorText(err));
      },
    });
  }

  open(g: GameSummary): void {
    void this.router.navigate(['/game', g.id]);
  }

  readonly isResumable = isResumable;

  /** Carry on an unfinished game against the engine (the row itself opens the review). */
  resume(g: GameSummary, e: Event): void {
    e.stopPropagation();
    void this.router.navigate(['/play'], { queryParams: { resume: g.id } });
  }

  importText(text: string): void {
    if (!text.trim()) return;
    this.importing.set(true);
    this.importError.set(null);
    this.importResult.set(null);
    this.api.importPgn(text).subscribe({
      next: (r) => {
        this.importing.set(false);
        this.importResult.set(r);
        this.pasted.set('');
        this.load();
      },
      error: (err: unknown) => {
        this.importing.set(false);
        this.importError.set(errorText(err));
      },
    });
  }

  async importFiles(files: FileList | null): Promise<void> {
    if (!files || files.length === 0) return;
    const texts = await Promise.all([...files].map((f) => f.text()));
    this.importText(texts.join('\n\n'));
  }

  onDrop(e: DragEvent): void {
    e.preventDefault();
    this.dragging.set(false);
    void this.importFiles(e.dataTransfer?.files ?? null);
  }

  onDragOver(e: DragEvent): void {
    e.preventDefault();
    this.dragging.set(true);
  }

  inputValue(e: Event): string {
    return (e.target as HTMLInputElement | HTMLTextAreaElement).value;
  }

  files(e: Event): FileList | null {
    return (e.target as HTMLInputElement).files;
  }

  moves(g: GameSummary): number {
    return Math.ceil(g.plies / 2);
  }
}

function storedSort(): GameSort {
  try {
    return readSort(JSON.parse(localStorage.getItem(SORT_KEY) ?? 'null'));
  } catch {
    return readSort(null);
  }
}
