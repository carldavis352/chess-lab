import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { Router, type Express, type NextFunction, type Request, type Response } from 'express';
import { Assistants } from './assistants/registry.js';
import type { Config } from './config.js';
import type { EngineRegistry } from './engine/registry.js';
import { BadRequest, EngineUnavailable, TooBusy } from './errors.js';
import { guard, isLocal } from './platform/guard.js';
import { storeErrorStatus, StoreError } from './platform/pathSafety.js';
import { chessRouter, machineRoutes } from './routes.js';
import { saveSettings, settingsView } from './settings.js';

/** The release's version (its tag), or the development placeholder. */
export function appVersion(): string {
  try {
    const path = resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json');
    return (JSON.parse(readFileSync(path, 'utf-8')) as { version: string }).version;
  } catch {
    return 'unknown';
  }
}

/**
 * Build the Express app from a config and an engine registry. Separate from
 * `server.ts` so tests can drive it over HTTP (supertest) against a temp
 * folder and a fake engine. `configPath` is where the Settings page saves;
 * null keeps changes in memory.
 */
export function createApp(
  initial: Config,
  registry: EngineRegistry,
  assistants: Assistants = Assistants.fromConfig(initial),
  configPath: string | null = null,
): Express {
  let config = initial;
  const app = express();
  app.disable('x-powered-by');
  app.use(guard(() => config.allowedHosts));
  // A whole Lichess or chess.com archive is a few MB of PGN.
  app.use(express.json({ limit: '25mb' }));

  const version = appVersion();
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, app: 'chess-lab', version, configured: config.dataDir !== null });
  });

  // The chess API is rebuilt when the settings change: it holds the data folder and the coaches.
  let chess = buildChess();
  function buildChess(): Router {
    if (config.dataDir) return chessRouter(config, registry, assistants);
    const router = Router();
    machineRoutes(router, registry, assistants);
    router.use((_req, res) => {
      res.status(409).json({ error: 'Choose a data folder on the Settings page first.', code: 'SETUP' });
    });
    return router;
  }
  app.use('/api/chess', (req, res, next) => chess(req, res, next));

  app.get('/api/settings', (req, res) => {
    res.json(settingsView(config, configPath, isLocal(req)));
  });
  app.put('/api/settings', (req, res) => {
    if (!isLocal(req)) throw new StoreError('Settings can only be changed on the computer Chess Lab runs on', 'FORBIDDEN');
    const saved = saveSettings(config, configPath, (req.body ?? {}) as Record<string, unknown>);
    // Where it listens was settled at the start, and can't change while it runs.
    config = { ...saved, port: config.port, bind: config.bind, clientDir: config.clientDir };
    assistants = Assistants.fromConfig(config);
    chess = buildChess();
    res.json(settingsView(config, configPath, true));
  });

  // Serve the built client from the same process (one port, no proxy), with an
  // SPA fallback so client-side routes resolve to index.html.
  if (config.clientDir && existsSync(join(config.clientDir, 'index.html'))) {
    const clientDir = config.clientDir;
    app.use(express.static(clientDir));
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== 'GET' || req.path.startsWith('/api')) return next();
      res.sendFile(join(clientDir, 'index.html'));
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (err instanceof StoreError) {
      res.status(storeErrorStatus(err.code)).json({ error: err.message, code: err.code });
      return;
    }
    if (err instanceof BadRequest) {
      res.status(400).json({ error: err.message, code: 'BAD_REQUEST' });
      return;
    }
    if (err instanceof TooBusy) {
      res.status(429).json({ error: err.message, code: 'BUSY' });
      return;
    }
    if (err instanceof EngineUnavailable) {
      res.status(503).json({ error: err.message, code: 'ENGINE_UNAVAILABLE' });
      return;
    }
    // express.json's parse/size errors carry their own status.
    const status = (err as { status?: number }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ error: (err as Error).message });
      return;
    }
    // Anything else is a fault here; its message may name a path, so it goes to the log, not the page.
    console.error('[chess-lab]', err);
    res.status(500).json({ error: 'Something went wrong in the Chess Lab server. Its log has the details.' });
  });
  return app;
}
