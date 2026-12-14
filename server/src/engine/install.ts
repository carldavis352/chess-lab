import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

/**
 * Fetches the official Stockfish build for Windows when the computer has
 * none. The version, address and SHA-256 are pinned in `stockfish.json`: a
 * file that doesn't match is deleted, never run. Linux and macOS have
 * Stockfish in their package managers, so nothing is downloaded there.
 */

export interface StockfishPin {
  version: string;
  url: string;
  sha256: string;
}

export function readPin(): StockfishPin {
  const path = resolve(dirname(fileURLToPath(import.meta.url)), '../../stockfish.json');
  return JSON.parse(readFileSync(path, 'utf-8')) as StockfishPin;
}

/** Where a downloaded Stockfish lives (Windows): the user's own, so no admin rights are needed. */
export function enginesDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Chess Lab', 'engines');
}

/** Every `stockfish*.exe` in a folder of downloaded engines, newest folder name first. */
export function downloadedStockfish(dir = enginesDir()): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^stockfish-[\w.]+$/.test(entry.name)) continue;
    const inner = join(dir, entry.name, 'stockfish');
    if (!existsSync(inner)) continue;
    for (const file of readdirSync(inner)) if (/^stockfish.*\.exe$/i.test(file)) out.push(join(inner, file));
  }
  return out.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
}

export interface InstallTools {
  download(url: string): Promise<Uint8Array>;
  unzip(zip: string, dest: string): Promise<void>;
}

export const realTools: InstallTools = {
  async download(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
    if (!res.ok) throw new Error(`the download answered ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  },
  async unzip(zip, dest) {
    // Windows' own tar reads zip files; by its full path, as another tar on PATH may not.
    const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    await promisify(execFile)(tar, ['-xf', zip, '-C', dest], { windowsHide: true });
  },
};

/** Download, check, unpack. Returns the engine's path. */
export async function installStockfish(pin = readPin(), dir = enginesDir(), tools = realTools): Promise<string> {
  const target = join(dir, `stockfish-${pin.version}`);
  const there = () => downloadedStockfish(dir).find((p) => p.startsWith(target));
  const existing = there();
  if (existing) return existing;

  const bytes = await tools.download(pin.url);
  const got = createHash('sha256').update(bytes).digest('hex');
  if (got !== pin.sha256) throw new Error(`the Stockfish download is not the expected file (SHA-256 ${got}); it was not used`);

  // Unpacked beside its final place and moved in whole, so a stop halfway leaves nothing that looks installed.
  const staging = `${target}.part`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const zip = join(staging, 'download.zip');
  writeFileSync(zip, bytes);
  await tools.unzip(zip, staging);
  rmSync(zip, { force: true });
  rmSync(target, { recursive: true, force: true });
  renameSync(staging, target);
  const path = there();
  if (!path) throw new Error('the Stockfish download holds no engine where one was expected');
  return path;
}
