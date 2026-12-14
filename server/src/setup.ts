import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { normalizeConfig, readRawConfig, userConfigPath } from './config.js';
import { installStockfish } from './engine/install.js';
import { resolveEngines } from './engine/registry.js';
import { saveSettings } from './settings.js';

/**
 * First-time setup from a command line; the Windows installer runs it.
 *
 *   node server/dist/setup.js --data-dir "D:\Chess"     choose (and create) the data folder
 *   node server/dist/setup.js --install-stockfish       download Stockfish if none is found (Windows)
 *
 * Settings that are already there are kept.
 */
async function main(): Promise<void> {
  const { values } = parseArgs({ options: { 'data-dir': { type: 'string' }, 'install-stockfish': { type: 'boolean' } } });
  if (!values['data-dir'] && !values['install-stockfish']) throw new Error('nothing to do: give --data-dir <folder> and/or --install-stockfish');

  const path = process.env.CHESS_LAB_CONFIG ?? userConfigPath();
  const dataDir = values['data-dir'];
  if (dataDir) {
    const config = saveSettings(normalizeConfig({}, process.cwd()), path, { dataDir });
    console.log(`Games and analysis are kept in ${config.dataDir}`);
  }
  if (values['install-stockfish']) {
    const configured = existsSync(path) ? normalizeConfig(readRawConfig(path), process.cwd()).engines : [];
    const found = resolveEngines(configured);
    if (found.length > 0) console.log(`Chess engine: ${found[0]!.path}`);
    else if (process.platform !== 'win32') console.log('No chess engine found. Install Stockfish with your package manager (apt install stockfish, brew install stockfish).');
    else {
      console.log('Downloading Stockfish (about 80 MB)...');
      console.log(`Chess engine: ${await installStockfish()}`);
    }
  }
}

main().catch((err: unknown) => {
  console.error(`Setup: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
