// Stages the built app as it is released: the compiled server, web app and MCP server, the
// documentation, the production packages, and everybody's licences. The Windows installer
// (scripts/build-installer.ts) and the archive for Linux and macOS are both made from it.
//
//   npm run build
//   node scripts/package.ts [v1.2.3]     release-assets/chess-lab-v1.2.3.tar.gz
//
// Run it on Linux or macOS for a release: Windows does not record that start.sh may be executed.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { chmod, cp, mkdir, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanVersion, stampVersion } from './stamp-version.ts';

export const root = resolve(fileURLToPath(import.meta.url), '../..');

/** What goes in, from the repository. Nothing else does: no settings, no games, no local notes. */
const PARTS = [
  'package.json',
  'package-lock.json',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'README.md',
  'config.example.json',
  'docs',
  'server/package.json',
  'server/stockfish.json',
  'server/dist',
  'server/starter',
  'client/package.json',
  'client/dist/client/browser',
  'mcp/package.json',
  'mcp/dist',
];

export function run(file: string, args: string[], cwd = root): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(file, args, { cwd, stdio: 'inherit', windowsHide: true });
    child.once('error', fail);
    child.once('exit', code => (code === 0 ? done() : fail(new Error(`${file} ${args[0] ?? ''} failed (exit code ${code})`))));
  });
}

/** npm's own script, run with this Node (no shell, no .cmd). */
function npmCli(): string {
  const given = process.env.npm_execpath;
  if (given?.endsWith('.js')) return given;
  const beside = [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')];
  const found = beside.find(p => existsSync(p));
  if (!found) throw new Error('npm was not found beside Node.js: run this through npm (npm run package)');
  return found;
}

/** Every package in a node_modules folder, nested ones too. */
export function packagesIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith('.'))
    .flatMap(e => {
      const path = join(dir, e.name);
      if (e.name.startsWith('@')) return packagesIn(path);
      return existsSync(join(path, 'package.json')) ? [path, ...packagesIn(join(path, 'node_modules'))] : [];
    });
}

/** Name, version, licence and licence text of each package, as one document. */
export function licenceText(nodeModules: string): string {
  const parts = packagesIn(nodeModules).map(dir => {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name: string; version: string; license?: string };
    const files = readdirSync(dir).filter(f => /^(licen[cs]e|copying|notice)/i.test(f) && statSync(join(dir, f)).isFile());
    const text = files.map(f => readFileSync(join(dir, f), 'utf8').trim()).join('\n\n') || 'The package holds no licence file.';
    return `${'='.repeat(78)}\n${pkg.name} ${pkg.version} (${pkg.license ?? 'see below'})\n${'='.repeat(78)}\n\n${text}\n`;
  });
  return parts.sort().join('\n');
}

/** Stage the app in `dir`. `version` is stamped into its package.json. */
export async function stageApp(dir: string, version: string): Promise<void> {
  for (const need of ['server/dist/server.js', 'client/dist/client/browser/index.html', 'mcp/dist/index.js']) {
    if (!existsSync(join(root, need))) throw new Error(`${need} is missing: run npm run build first`);
  }
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  for (const part of PARTS) await cp(join(root, part), join(dir, part), { recursive: true });

  // Installing here must not run the repository's own setup (git hooks), and needs no build scripts.
  stampVersion(dir, version);
  await run(process.execPath, [npmCli(), 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], dir);
  // Links from the workspaces to themselves: nothing loads them, and an installer would copy them twice.
  await rm(join(dir, 'node_modules/@chess-lab'), { recursive: true, force: true });

  const licences = join(dir, 'licenses');
  await mkdir(licences, { recursive: true });
  await cp(join(root, 'node_modules/chessground/LICENSE'), join(licences, 'GPL-3.0.txt'));
  await cp(join(root, 'client/dist/client/3rdpartylicenses.txt'), join(licences, 'web-app.txt'));
  writeFileSync(join(licences, 'server-packages.txt'), licenceText(join(dir, 'node_modules')));
}

const START = `#!/bin/sh
# Starts Chess Lab. Open the address it prints; Ctrl+C stops it.
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 24 ]; then
  echo "Chess Lab needs Node.js 24 or newer: https://nodejs.org" >&2
  exit 1
fi
exec node server/dist/server.js "$@"
`;

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const version = cleanVersion(process.argv[2] ?? '0.0.0-development');
  const name = `chess-lab-v${version}`;
  const out = join(root, 'release-assets');
  const stage = join(out, name);
  await stageApp(stage, version);
  writeFileSync(join(stage, 'start.sh'), START);
  await chmod(join(stage, 'start.sh'), 0o755);
  const archive = join(out, `${name}.tar.gz`);
  await run('tar', ['-czf', relative(out, archive), name], out);
  await rm(stage, { recursive: true, force: true });
  console.log(`Built ${relative(root, archive)}`);
}
