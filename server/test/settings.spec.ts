import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { configPath, ConfigError, normalizeConfig, userConfigPath } from '../src/config.js';
import { downloadedStockfish, installStockfish, readPin } from '../src/engine/install.js';
import { EngineRegistry } from '../src/engine/registry.js';
import { hostAllowed, isForeign } from '../src/platform/guard.js';
import { positionFromFen } from '../src/chess/position.js';
import { listEndgames } from '../src/puzzles/files.js';

/** First run, the Settings page, who may call the API, and the Stockfish download. */

const temp = () => mkdtempSync(join(tmpdir(), 'chess-settings-'));

function makeApp(raw: object = {}, file: string | null = null) {
  const config = normalizeConfig(raw, tmpdir());
  return createApp(config, new EngineRegistry([], config.analysis), undefined, file);
}

const PGN = '[White "Ann"]\n[Black "Ben"]\n[Result "1-0"]\n\n1. e4 e5 1-0\n';

describe('the first run', () => {
  it('asks for a folder, then works from it at once and remembers it', async () => {
    const dir = temp();
    const file = join(dir, 'settings', 'config.json');
    const games = join(dir, 'My chess games');
    const app = makeApp({}, file);

    expect((await request(app).get('/api/health')).body).toMatchObject({ ok: true, configured: false });
    const locked = await request(app).get('/api/chess/games');
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe('SETUP');
    expect((await request(app).get('/api/chess/engines')).status).toBe(200);

    const saved = await request(app).put('/api/settings').send({ dataDir: games });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ configured: true, dataDir: games, missing: false, canEdit: true });
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ dataDir: games });

    expect((await request(app).post('/api/chess/games').send({ pgn: PGN })).status).toBe(201);
    expect(readdirSync(join(games, 'games'))).toHaveLength(1);
    expect((await request(app).get('/api/chess/endgames')).body.length).toBeGreaterThan(5);
  });

  it('keeps what is already in a folder, and other settings', async () => {
    const dir = temp();
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ port: 9001, engines: [], assistants: { grok: false } }));
    mkdirSync(join(dir, 'chess', 'endgames'), { recursive: true });
    writeFileSync(join(dir, 'chess', 'endgames', 'mine.md'), 'mine');
    const app = makeApp({}, file);
    await request(app).put('/api/settings').send({ dataDir: join(dir, 'chess'), local: false });
    expect(readdirSync(join(dir, 'chess', 'endgames'))).toEqual(['mine.md']);
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toMatchObject({ port: 9001, assistants: { grok: false, local: false } });
  });

  it('refuses a relative path, a whole drive and a file', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'file.txt'), '');
    const app = makeApp({}, join(dir, 'config.json'));
    for (const dataDir of ['chess', parse(dir).root, join(dir, 'file.txt'), 7]) {
      expect((await request(app).put('/api/settings').send({ dataDir })).status).toBe(400);
    }
    expect(existsSync(join(dir, 'config.json'))).toBe(false);
  });
});

describe('the AI settings', () => {
  it('never shows a key, and does not send a saved one to another address', async () => {
    const dir = temp();
    const file = join(dir, 'config.json');
    const api = { name: 'Mine', baseUrl: 'https://api.example.com/v1', apiKey: 'file-key-value' };
    writeFileSync(file, JSON.stringify({ dataDir: dir, assistants: { api } }));
    const app = makeApp({ dataDir: dir, assistants: { api } }, file);
    const view = await request(app).get('/api/settings');
    expect(view.body.api).toMatchObject({ name: 'Mine', hasKey: true });
    expect(view.text).not.toContain('file-key-value');

    const put = (change: object) => request(app).put('/api/settings').send({ api: change });
    const key = () => JSON.parse(readFileSync(file, 'utf-8')).assistants.api?.apiKey;
    expect((await put({ baseUrl: api.baseUrl, apiKey: 'x' })).status).toBe(400);
    await put({ baseUrl: api.baseUrl, model: 'small' });
    expect(key()).toBe('file-key-value');
    await put({ baseUrl: 'https://other.example.com/v1' });
    expect(key()).toBeUndefined();
  });

  it('saves a coach’s model and effort, and keeps everything else', async () => {
    const dir = temp();
    const file = join(dir, 'config.json');
    const raw = { dataDir: dir, assistants: { local: false, grok: false, claude: { path: '/opt/claude' }, api: { baseUrl: 'https://api.example.com/v1', apiKey: 'k' } } };
    writeFileSync(file, JSON.stringify(raw));
    const app = makeApp(raw, file);
    const put = (coach: unknown) => request(app).put('/api/settings').send({ coach });
    const saved = () => JSON.parse(readFileSync(file, 'utf-8')).assistants;

    expect((await put({ id: 'claude', model: 'sonnet', effort: 'low' })).status).toBe(200);
    expect(saved().claude).toEqual({ path: '/opt/claude', model: 'sonnet', effort: 'low' });
    await put({ id: 'claude', model: null, effort: null });
    expect(saved()).toEqual(raw.assistants);

    await put({ id: 'lmstudio', model: 'phi-4', effort: 'low' });
    expect(saved().lmstudio).toEqual({ model: 'phi-4' });
    await put({ id: 'lmstudio', model: null });
    expect(saved().lmstudio).toBeUndefined();
    await put({ id: 'api', model: 'small' });
    expect(saved().api).toEqual({ ...raw.assistants.api, model: 'small' });

    const before = saved();
    for (const bad of [{ id: 'grok', model: 'x' }, { id: 'stockfish', model: 'x' }, { id: '__proto__', model: 'x' }, { id: 'claude', model: 'a b; c' }, { id: 'claude', model: 7 }, null]) {
      expect((await put(bad)).status).toBe(400);
    }
    expect(saved()).toEqual(before);
  });

  it('refuses addresses that are not plain http', () => {
    for (const baseUrl of ['file:///etc', 'https://user:pass@example.com/v1', 'nonsense', 'https://example.com/v1?key=x']) {
      expect(() => normalizeConfig({ assistants: { api: { baseUrl } } }, tmpdir())).toThrow(ConfigError);
    }
  });
});

describe('who may call', () => {
  it('refuses other websites, and unknown host names', async () => {
    const app = makeApp({ dataDir: temp(), allowedHosts: ['chess.example.com'] });
    const get = (h: Record<string, string>) => request(app).get('/api/chess/games').set(h);
    expect((await get({})).status).toBe(200);
    expect((await get({ 'Sec-Fetch-Site': 'same-origin' })).status).toBe(200);
    expect((await get({ 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    expect((await get({ 'Sec-Fetch-Site': 'same-site' })).status).toBe(403);
    expect((await get({ Origin: 'https://evil.example' })).status).toBe(403);
    expect((await get({ Origin: 'null' })).status).toBe(403);
    expect((await get({ Host: 'evil.example' })).status).toBe(403);
    expect((await get({ Host: 'chess.example.com' })).status).toBe(200);
  });

  it('shows and changes settings only on this computer', async () => {
    const dir = temp();
    const app = makeApp({ dataDir: dir, allowedHosts: ['chess.example.com'] });
    for (const h of [{ 'X-Forwarded-For': '100.64.0.10' }, { Host: 'chess.example.com' }]) {
      const view = await request(app).get('/api/settings').set(h);
      expect(view.body).toEqual({ configured: true, canEdit: false });
      expect((await request(app).put('/api/settings').set(h).send({ dataDir: dir })).status).toBe(403);
    }
  });

  it('reads Host and Origin headers as browsers send them', () => {
    expect(hostAllowed('[::1]:8960', [])).toBe(true);
    expect(hostAllowed('localhost:8960', [])).toBe(true);
    expect(hostAllowed('localhost.evil.example', [])).toBe(false);
    expect(hostAllowed(undefined, [])).toBe(false);
    expect(isForeign({ headers: { origin: 'http://localhost:8960', host: 'localhost:8960' } })).toBe(false);
    expect(isForeign({ headers: { origin: 'http://localhost:3000', host: 'localhost:8960' } })).toBe(true);
  });

  it('does not reveal the data folder', async () => {
    const dir = temp();
    const app = makeApp({ dataDir: dir });
    expect((await request(app).get('/api/health')).text).not.toContain(parse(dir).base);
  });
});

describe('where the settings file is', () => {
  it('follows each system’s habit, and CHESS_LAB_CONFIG over it', () => {
    expect(userConfigPath({ APPDATA: 'C:\\Roaming' }, 'win32').replaceAll('\\', '/')).toBe('C:/Roaming/Chess Lab/config.json');
    expect(userConfigPath({ XDG_CONFIG_HOME: '/cfg' }, 'linux').replaceAll('\\', '/')).toBe('/cfg/chess-lab/config.json');
    const file = join(temp(), 'other.json');
    expect(configPath(tmpdir(), { CHESS_LAB_CONFIG: file })).toBe(file);
  });
});

describe('the starter endgames', () => {
  it('are legal positions with a goal and an explanation', () => {
    const list = listEndgames(join(import.meta.dirname, '..', 'starter'));
    expect(list).toHaveLength(11);
    for (const e of list) {
      expect(() => positionFromFen(e.fen)).not.toThrow();
      expect(e.summary.length).toBeGreaterThan(10);
      expect(e.hint.length).toBeGreaterThan(80);
    }
  });
});

describe('downloading Stockfish', () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const unzip = async (_zip: string, dest: string) => {
    mkdirSync(join(dest, 'stockfish'), { recursive: true });
    writeFileSync(join(dest, 'stockfish', 'stockfish-windows-x86-64.exe'), '');
  };

  it('is pinned to an official build', () => {
    const pin = readPin();
    expect(pin.url).toMatch(/^https:\/\/github\.com\/official-stockfish\/Stockfish\/releases\/download\//);
    expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('unpacks a file that matches, once', async () => {
    const dir = temp();
    let downloads = 0;
    const tools = { download: async () => (downloads++, bytes), unzip };
    const path = await installStockfish({ version: '19', url: 'x', sha256 }, dir, tools);
    expect(downloadedStockfish(dir)).toEqual([path]);
    await installStockfish({ version: '19', url: 'x', sha256 }, dir, tools);
    expect(downloads).toBe(1);
  });

  it('never unpacks a file that does not match', async () => {
    const dir = temp();
    const pin = { version: '19', url: 'x', sha256: '0'.repeat(64) };
    const tools = { download: async () => bytes, unzip: async () => expect.unreachable() };
    await expect(installStockfish(pin, dir, tools)).rejects.toThrow(/not the expected file/);
    expect(downloadedStockfish(dir)).toEqual([]);
  });
});
