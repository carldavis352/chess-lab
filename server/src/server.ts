import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { configPath, ConfigError, loadConfig, locateDataDir, type Config } from './config.js';
import { EngineRegistry, resolveEngines } from './engine/registry.js';
import { awaitTailscaleAddress, isTailscaleAddress, resolveBinds, wantsTailscale } from './platform/net.js';

/** Chess Lab's entry point. Where its settings come from: see `config.ts`. */

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** The built web app, beside the server. */
function detectClientDir(): string | undefined {
  const candidate = join(appDir, 'client/dist/client/browser');
  return existsSync(join(candidate, 'index.html')) ? candidate : undefined;
}

function readConfig(path: string): Config {
  try {
    return loadConfig(path);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(`[chess-lab] ${err.message}`);
    process.exit(1);
  }
}

function main(): void {
  const settingsFile = configPath(appDir);
  const config = readConfig(settingsFile);
  const port = Number(process.env.CHESS_LAB_PORT);
  if (Number.isInteger(port) && port > 0 && port < 65536) config.port = port;

  if (config.dataDir) {
    const found = locateDataDir(config.dataDir);
    if (found !== config.dataDir) console.warn(`[chess-lab] the data folder moved to ${found} (its drive letter changed)`);
    else if (!existsSync(found)) console.warn(`[chess-lab] data folder ${found} not found; games show as empty until it is there`);
    config.dataDir = found;
  } else {
    console.log('[chess-lab] no data folder yet: open the app to choose one');
  }
  config.clientDir ??= detectClientDir();
  if (!config.clientDir) console.warn('[chess-lab] web app not built: run `npm run build` (the API is still served)');

  const engines = resolveEngines(config.engines);
  if (engines.length === 0) console.warn('[chess-lab] no chess engine found: install Stockfish, then restart (see docs/install)');
  for (const e of engines) console.log(`[chess-lab] engine ${e.id}: ${e.path}${e.detected ? ' (detected)' : ''}`);
  const registry = new EngineRegistry(engines, config.analysis);

  const binds = resolveBinds(config.bind);
  if (binds.length === 0) {
    console.error('[chess-lab] no usable address to listen on (check "bind" in the settings, or that Tailscale is up)');
    process.exit(1);
  }
  const app = createApp(config, registry, undefined, settingsFile);
  const listen = (bind: string): void => {
    const server = app.listen(config.port, bind, () => {
      console.log(`[chess-lab] open http://${bind.includes(':') ? `[${bind}]` : bind}:${config.port}`);
    });
    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`[chess-lab] port ${config.port} is already in use on ${bind}. Is Chess Lab already running?`);
        process.exit(1);
      }
      console.error(`[chess-lab] could not listen on ${bind}:${config.port}: ${err.message}`);
    });
  };
  for (const bind of binds) listen(bind);
  // tailscaled often assigns the tailnet IP after boot; bind it when it appears.
  if (wantsTailscale(config.bind) && !binds.some(isTailscaleAddress)) awaitTailscaleAddress(listen);

  // Engine processes are children: stop them with the server.
  const shutdown = () => {
    void registry.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // The Windows tray app holds this pipe open: when it goes, however it goes, so does the server.
  if (process.env.CHESS_LAB_PARENT === 'stdin') process.stdin.on('end', shutdown).on('error', shutdown).resume();
}

main();
