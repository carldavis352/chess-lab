import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { parseSseFrame, takeSseFrames, type AskEvent, type AssistantInfo, type ChatVerdict, type SavedChatEntry } from './logic/chat';
import type { CoachVerdict } from './logic/coach';
import type {
  AnalysisState,
  AttemptResult,
  Endgame,
  EngineMove,
  EnginesResponse,
  GameDetail,
  GameSummary,
  ImportResult,
  LichessImportState,
  LiveUpdate,
  NextPuzzle,
  PlayerRating,
  PositionLines,
  Puzzle,
  PuzzleAttempt,
  PuzzleStats,
  Question,
  Review,
  ScanState,
} from './models';

/**
 * Typed wrapper over `/api/chess`. Games,
 * analyses, reviews and questions are files in the data folder; the engines run on the
 * server. The browser only shows the board.
 */
@Injectable({ providedIn: 'root' })
export class ChessApiService {
  private readonly http = inject(HttpClient);
  /** Same-origin in prod (Express serves the app); proxied to the dev server in `npm run dev:client`. */
  private readonly base = '/api/chess';

  engines(): Observable<EnginesResponse> {
    return this.http.get<EnginesResponse>(`${this.base}/engines`);
  }

  games(): Observable<GameSummary[]> {
    return this.http.get<GameSummary[]>(`${this.base}/games`);
  }

  game(id: string): Observable<GameDetail> {
    return this.http.get<GameDetail>(`${this.base}/games/${encodeURIComponent(id)}`);
  }

  importPgn(pgn: string): Observable<ImportResult> {
    return this.http.post<ImportResult>(`${this.base}/games`, { pgn });
  }

  /** Save a resumed (unfinished) game back over its own file. */
  continueGame(id: string, pgn: string): Observable<GameDetail> {
    return this.http.put<GameDetail>(`${this.base}/games/${encodeURIComponent(id)}`, { pgn });
  }

  analysis(id: string): Observable<AnalysisState> {
    return this.http.get<AnalysisState>(`${this.base}/games/${encodeURIComponent(id)}/analysis`);
  }

  startAnalysis(id: string, opts: { engine?: string; depth?: number }): Observable<AnalysisState> {
    return this.http.post<AnalysisState>(`${this.base}/games/${encodeURIComponent(id)}/analysis`, opts);
  }

  review(id: string): Observable<Review> {
    return this.http.get<Review>(`${this.base}/games/${encodeURIComponent(id)}/review`);
  }

  questions(filter: { game?: string; status?: string } = {}): Observable<Question[]> {
    const params: Record<string, string> = {};
    if (filter.game) params['game'] = filter.game;
    if (filter.status) params['status'] = filter.status;
    return this.http.get<Question[]>(`${this.base}/questions`, { params });
  }

  ask(input: {
    game: string | null;
    ply: number | null;
    fen: string;
    lastMove: string | null;
    moves: string[];
    question: string;
  }): Observable<Question> {
    return this.http.post<Question>(`${this.base}/questions`, input);
  }

  /** `clock`, in a timed game: the engine's time left and increment (ms), so it never thinks past them. */
  engineMove(input: {
    engine: string;
    level: string;
    fen: string;
    moves: string[];
    variant: string;
    clock?: { ms: number; incMs: number };
  }): Observable<EngineMove> {
    return this.http.post<EngineMove>(`${this.base}/move`, input);
  }

  /**
   * The play coach's verdict on one move: `moves` lead from `fen` to the
   * position the move was played in. Judged at full strength by the analysis
   * engine, whoever the opponent is.
   */
  coachMove(input: { fen: string; moves: string[]; move: string; variant: string }): Observable<CoachVerdict> {
    return this.http.post<CoachVerdict>(`${this.base}/coach/move`, input);
  }

  /** The best lines in a position, at full strength (a fixed think time). */
  analyse(input: { fen: string; moves: string[]; multipv?: number; moveTimeMs?: number; variant?: string }): Observable<PositionLines> {
    return this.http.post<PositionLines>(`${this.base}/analyse`, input);
  }

  // ---- puzzles ---------------------------------------------------------------

  nextPuzzle(filter: { source: string; side: string; theme: string | null; mode: string; exclude: string | null }): Observable<NextPuzzle> {
    const params: Record<string, string> = { source: filter.source, side: filter.side, mode: filter.mode };
    if (filter.theme) params['theme'] = filter.theme;
    if (filter.exclude) params['exclude'] = filter.exclude;
    return this.http.get<NextPuzzle>(`${this.base}/puzzles/next`, { params });
  }

  puzzle(id: string): Observable<{ puzzle: Puzzle; attempts: PuzzleAttempt[] }> {
    return this.http.get<{ puzzle: Puzzle; attempts: PuzzleAttempt[] }>(`${this.base}/puzzles/${encodeURIComponent(id)}`);
  }

  gamePuzzles(gameId: string): Observable<{ game: string; scanned: boolean; puzzles: Puzzle[] }> {
    return this.http.get<{ game: string; scanned: boolean; puzzles: Puzzle[] }>(`${this.base}/puzzles/game/${encodeURIComponent(gameId)}`);
  }

  puzzleStats(): Observable<PuzzleStats> {
    return this.http.get<PuzzleStats>(`${this.base}/puzzles/stats`);
  }

  /** Your rating from unassisted games against rated engine levels. */
  rating(): Observable<PlayerRating> {
    return this.http.get<PlayerRating>(`${this.base}/rating`);
  }

  recordAttempt(input: { puzzle: string; solved: boolean; hints: number; shown: boolean; ms: number }): Observable<AttemptResult> {
    return this.http.post<AttemptResult>(`${this.base}/puzzles/attempts`, input);
  }

  scanState(): Observable<ScanState> {
    return this.http.get<ScanState>(`${this.base}/puzzles/scan`);
  }

  startScan(): Observable<ScanState> {
    return this.http.post<ScanState>(`${this.base}/puzzles/scan`, {});
  }

  stopScan(): Observable<ScanState> {
    return this.http.delete<ScanState>(`${this.base}/puzzles/scan`);
  }

  lichessState(): Observable<LichessImportState> {
    return this.http.get<LichessImportState>(`${this.base}/puzzles/lichess`);
  }

  startLichessImport(filter: { count: number; minRating: number; maxRating: number; themes: string[] }): Observable<LichessImportState> {
    return this.http.post<LichessImportState>(`${this.base}/puzzles/lichess`, filter);
  }

  stopLichessImport(): Observable<LichessImportState> {
    return this.http.delete<LichessImportState>(`${this.base}/puzzles/lichess`);
  }

  endgames(): Observable<Endgame[]> {
    return this.http.get<Endgame[]>(`${this.base}/endgames`);
  }

  /** A game's saved coach-chat conversation, oldest first. */
  chat(gameId: string): Observable<{ game: string; entries: SavedChatEntry[] }> {
    return this.http.get<{ game: string; entries: SavedChatEntry[] }>(`${this.base}/games/${encodeURIComponent(gameId)}/chat`);
  }

  /** The coaches on offer: local models, a configured API, the AI CLIs, and Stockfish alone. */
  assistants(): Observable<{ assistants: AssistantInfo[] }> {
    return this.http.get<{ assistants: AssistantInfo[] }>(`${this.base}/assistants`);
  }

  /**
   * Ask the coach chat one question. The server streams progress (`status`)
   * and then one `answer` or `error`; unsubscribing stops the assistant.
   * fetch rather than HttpClient: the answer arrives as a stream.
   */
  askAssistant(
    assistant: string,
    input: {
      fen: string;
      moves: string[];
      variant: string;
      player: string | null;
      verdict: ChatVerdict | null;
      history: { question: string; answer: string }[];
      question: string;
      /** null = the assistant's default. */
      model: string | null;
      effort: string | null;
      /** A saved game: the answered exchange is added to its chat file. */
      game: string | null;
      /** "after 14. Nf3" — saved with the exchange. */
      at: string;
    },
  ): Observable<AskEvent> {
    return new Observable<AskEvent>((sub) => {
      const ctrl = new AbortController();
      void (async () => {
        try {
          const res = await fetch(`${this.base}/assistants/${encodeURIComponent(assistant)}/ask`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(input),
            signal: ctrl.signal,
          });
          if (!res.ok || !res.body) {
            const body = (await res.json().catch(() => null)) as { error?: string } | null;
            throw new Error(body?.error ?? `The server answered ${res.status}.`);
          }
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            const { frames, rest } = takeSseFrames(buffer + decoder.decode(value, { stream: true }));
            buffer = rest;
            for (const frame of frames) {
              const event = parseSseFrame(frame);
              if (event) sub.next(event);
            }
          }
          sub.complete();
        } catch (err) {
          if (ctrl.signal.aborted) return;
          sub.error(err instanceof TypeError ? new Error('Cannot reach Chess Lab. Is it running?') : err);
        }
      })();
      return () => ctrl.abort();
    });
  }

  /**
   * Live analysis of a position, as the engine deepens. Unsubscribing closes
   * the stream, which stops the engine on the server.
   */
  live(input: { fen: string; moves: string[]; engine?: string; multipv: number; variant: string; depth?: number }): Observable<LiveUpdate> {
    return new Observable<LiveUpdate>((sub) => {
      const params = new URLSearchParams({
        fen: input.fen,
        moves: input.moves.join(','),
        multipv: String(input.multipv),
        variant: input.variant,
      });
      if (input.engine) params.set('engine', input.engine);
      if (input.depth) params.set('depth', String(input.depth));
      const source = new EventSource(`${this.base}/live?${params}`);
      const parse = (e: MessageEvent, done: boolean) => {
        try {
          sub.next({ ...(JSON.parse(e.data as string) as Omit<LiveUpdate, 'done'>), done });
        } catch {
          /* ignore a malformed frame */
        }
      };
      source.addEventListener('info', (e) => parse(e as MessageEvent, false));
      source.addEventListener('done', (e) => {
        parse(e as MessageEvent, true);
        source.close();
        sub.complete();
      });
      source.addEventListener('error', (e) => {
        const data = (e as MessageEvent).data as string | undefined;
        source.close();
        if (data) {
          try {
            sub.error(new Error((JSON.parse(data) as { error: string }).error));
            return;
          } catch {
            /* fall through */
          }
        }
        sub.error(new Error('The engine stream closed. Is Chess Lab running?'));
      });
      return () => source.close();
    });
  }
}

/** The message from an HttpErrorResponse or Error, for display. */
export function errorText(err: unknown): string {
  const e = err as { error?: { error?: string }; message?: string; status?: number };
  if (e?.status === 0) return 'Cannot reach Chess Lab. Is it running?';
  return e?.error?.error ?? e?.message ?? 'Something went wrong.';
}
