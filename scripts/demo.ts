// A throw-away Chess Lab with invented games: its own folder, port and settings, deleted when it
// stops. For trying a change by hand (npm run demo) and for the documentation's pictures.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(import.meta.url), '../..');

export interface Demo {
  base: string;
  /** The folder it keeps its games in. */
  dataDir: string;
  api<T = any>(method: string, path: string, body?: unknown): Promise<T>;
  stop(): Promise<void>;
}

const freePort = () =>
  new Promise<number>((done, fail) => {
    const s = createServer().on('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => done(port));
    });
  });

/** Needs a built app (npm run build). `games: false` starts it as a new user sees it. */
export async function startDemo({ games = true } = {}): Promise<Demo> {
  const folder = mkdtempSync(join(tmpdir(), 'chess-lab-demo-'));
  const dataDir = join(folder, 'Chess Lab');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child: ChildProcess = spawn(process.execPath, [join(root, 'server/dist/server.js')], {
    env: { ...process.env, CHESS_LAB_CONFIG: join(folder, 'config.json'), CHESS_LAB_PORT: String(port), CHESS_LAB_PARENT: 'stdin' },
    stdio: ['pipe', 'ignore', 'inherit'],
  });
  const stop = async () => {
    const gone = new Promise((r) => child.once('exit', r));
    child.stdin?.end();
    if (child.exitCode === null) await gone;
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res.json() as Promise<any>;
  };
  try {
    for (let i = 0; ; i++) {
      if (child.exitCode !== null) throw new Error('the demo server stopped');
      if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) break;
      if (i > 100) throw new Error('the demo server did not start');
      await new Promise((r) => setTimeout(r, 100));
    }
    if (games) {
      await api('PUT', '/settings', { dataDir });
      const { imported } = await api('POST', '/chess/games', { pgn: readFileSync(join(root, 'scripts/demo/games.pgn'), 'utf8') });
      for (const game of imported) await analyse(api, game.id);
    }
  } catch (e) {
    await stop();
    throw e;
  }
  return { base, dataDir, api, stop };
}

async function analyse(api: Demo['api'], id: string): Promise<void> {
  const path = `/chess/games/${encodeURIComponent(id)}/analysis`;
  await api('POST', path, { depth: 18 });
  for (let i = 0; i < 600; i++) {
    const state = await api('GET', path);
    if (state.status === 'done') return;
    if (state.status === 'failed' || state.status === 'error') throw new Error(`analysis failed: ${JSON.stringify(state)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('analysis took too long');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  console.log('Starting a demo with invented games...');
  const demo = await startDemo();
  console.log(`${demo.base}\nCtrl+C stops it and deletes its folder.`);
  process.on('SIGINT', () => void demo.stop().then(() => process.exit(0)));
}
