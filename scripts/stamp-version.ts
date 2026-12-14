// Writes a release version into package.json and package-lock.json (the app's own entry), so a
// copy made from a release tag knows its version. The repository keeps "0.0.0-development": the
// version of a release is its tag (v1.2.3), and a release makes no commit to master.
//
//   node scripts/stamp-version.ts v1.2.3 [folder]
//
// scripts/package.ts runs it on the copy it makes for a release. A name that is not a version is refused, and so is a missing package.json.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]{1,40})?$/;

/** v1.2.3 or 1.2.3 as 1.2.3; throws for anything else. */
export function cleanVersion(tag: string): string {
  const version = tag.trim().replace(/^v/, '');
  if (!VERSION.test(version)) throw new Error(`"${tag.slice(0, 40)}" is not a version like v1.2.3`);
  return version;
}

function rewrite(file: string, change: (json: Record<string, any>) => void, required: boolean): void {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if (required) throw new Error(`${file} cannot be read`);
    return;
  }
  const json = JSON.parse(text) as Record<string, any>;
  change(json);
  const indent = /^\{\r?\n( +)"/.exec(text)?.[1]?.length ?? 2;
  writeFileSync(file, `${JSON.stringify(json, null, indent)}\n`);
}

/** Stamps the version into <folder>/package.json and package-lock.json; returns the version. */
export function stampVersion(folder: string, tag: string): string {
  const version = cleanVersion(tag);
  rewrite(join(folder, 'package.json'), json => { json.version = version; }, true);
  rewrite(join(folder, 'package-lock.json'), json => {
    json.version = version;
    if (json.packages?.['']) json.packages[''].version = version;
  }, false);
  return version;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [tag, folder = '.'] = process.argv.slice(2);
  if (!tag) {
    console.error('usage: node scripts/stamp-version.ts v1.2.3 [folder]');
    process.exitCode = 2;
  } else {
    try {
      console.log(`Version ${stampVersion(folder, tag)}`);
    } catch (e) {
      console.error(`stamp-version: ${(e as Error).message}`);
      process.exitCode = 1;
    }
  }
}
