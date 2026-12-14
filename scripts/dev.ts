// The API server for development: port 8961 and its own settings and games in data/dev (gitignored),
// so it never touches a Chess Lab you use. The web app: `npm run dev:client`, on port 4360.
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const tsx = resolve('node_modules/tsx/dist/cli.mjs');
const child = spawn(process.execPath, [tsx, 'watch', 'src/server.ts'], {
  cwd: resolve('server'),
  stdio: 'inherit',
  env: { ...process.env, CHESS_LAB_PORT: '8961', CHESS_LAB_CONFIG: resolve('data/dev/config.json') },
});
child.on('exit', (code) => (process.exitCode = code ?? 1));
