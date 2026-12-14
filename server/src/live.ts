import type { Request, Response } from 'express';
import { fenOf, INITIAL_FEN } from './chess/position.js';
import type { EngineRegistry } from './engine/registry.js';
import { prepareLine, toEngineLine } from './engine/search.js';
import type { InfoLine, UciEngine } from './engine/uci.js';

/**
 * Live analysis for the board: a Server-Sent Events stream of the engine's
 * thinking, deepening until the client moves on (closes the stream) or the
 * depth cap is reached. Each stream gets its own engine process — an infinite
 * search cannot share a pooled one — and only a few may run at once: opening a
 * new stream past the cap ends the oldest, which is always the one the user
 * has already navigated away from.
 */

const MAX_STREAMS = 3;
const THROTTLE_MS = 250;
const MAX_SECONDS = 180;

interface Stream {
  engine: UciEngine | null;
  close: () => void;
}

export class LiveAnalysis {
  private readonly streams: Stream[] = [];

  constructor(private readonly registry: EngineRegistry) {}

  async handle(req: Request, res: Response): Promise<void> {
    const q = req.query as Record<string, string | undefined>;
    const moves = (q.moves ?? '').split(/[\s,]+/).filter(Boolean);
    const line = prepareLine(q.fen || INITIAL_FEN, moves, q.variant);
    const engineId = q.engine || this.registry.defaultAnalysisEngine();
    const multiPv = Math.min(Math.max(Number(q.multipv) || 3, 1), 5);
    const maxDepth = Math.min(Math.max(Number(q.depth) || 30, 8), 60);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: string, data: unknown) => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    if (line.pos.isEnd()) {
      send('done', { fen: fenOf(line.pos), depth: 0, lines: [], reason: 'game over' });
      res.end();
      return;
    }

    let closed = false;
    const stream: Stream = {
      engine: null,
      close: () => {
        if (closed) return;
        closed = true;
        const i = this.streams.indexOf(stream);
        if (i !== -1) this.streams.splice(i, 1);
        if (stream.engine) {
          stream.engine.stopSearch();
          void this.registry.releaseDedicated(stream.engine);
        }
        if (!res.writableEnded) res.end();
      },
    };
    this.streams.push(stream);
    while (this.streams.length > MAX_STREAMS) this.streams[0]!.close();
    req.on('close', stream.close);

    try {
      const engine = await this.registry.spawnDedicated(engineId);
      stream.engine = engine;
      if (closed) {
        await this.registry.releaseDedicated(engine);
        return;
      }
      const info = await this.registry.info(engineId);
      engine.setOptions({
        ...this.registry.baseline(engine, { chess960: line.chess960, multiPv }),
        ...(engine.supports('UCI_AnalyseMode') ? { UCI_AnalyseMode: true } : {}),
      });
      await engine.isReady();

      const latest = new Map<number, InfoLine>();
      let lastSent = 0;
      let lastDepth = 0;
      const flush = (final: boolean) => {
        const lines = [...latest.values()]
          .filter((l) => l.depth >= lastDepth - 1)
          .sort((a, b) => a.multipv - b.multipv)
          .map((l) => toEngineLine(line.pos, l));
        const top = latest.get(1);
        send(final ? 'done' : 'info', {
          fen: fenOf(line.pos),
          engine: engineId,
          version: info.version,
          depth: top?.depth ?? 0,
          nodes: top?.nodes ?? null,
          nps: top?.nps ?? null,
          lines,
        });
      };
      const timer = setTimeout(() => engine.stopSearch(), MAX_SECONDS * 1000);
      await engine.search(line.uci, 'infinite', (l) => {
        latest.set(l.multipv, l);
        if (l.multipv === 1) lastDepth = l.depth;
        if (l.multipv === 1 && l.depth >= maxDepth) engine.stopSearch();
        const now = Date.now();
        if (now - lastSent >= THROTTLE_MS) {
          lastSent = now;
          flush(false);
        }
      });
      clearTimeout(timer);
      if (!closed) flush(true);
    } catch (err) {
      if (!closed) send('error', { error: (err as Error).message });
    } finally {
      stream.close();
    }
  }
}
