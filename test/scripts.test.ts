import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { readPin, versionInfo } from '../scripts/build-installer.ts';
import { problems, slug } from '../scripts/check-docs.ts';
import { parseDenylist } from '../scripts/check-private.ts';
import { licenceText, packagesIn } from '../scripts/package.ts';
import { cleanVersion, stampVersion } from '../scripts/stamp-version.ts';

const root = resolve(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const temp = () => mkdtempSync(join(tmpdir(), 'chess-scripts-'));

/** The privacy check on a text, as the hooks and CI run it. Only the general patterns matter here. */
function privateCheck(text: string): number {
  return spawnSync(process.execPath, [join(root, 'scripts/check-private.ts'), '--stdin'], { input: text }).status!;
}

describe('the privacy check', () => {
  // Put together here, so this file passes the check itself.
  const at = '@';
  it('refuses home folders, private addresses and email addresses', () => {
    for (const text of [
      ['C:', 'Users', 'somebody', 'games'].join('\\'),
      ['', 'home', 'somebody', 'chess'].join('/'),
      ['100', '101', '102', '103'].join('.'),
      ['192', '168', '1', '20'].join('.'),
      `someone${at}mail-provider.net`,
      ['box', 'tail1234', 'ts', 'net'].join('.'),
    ]) {
      assert.notEqual(privateCheck(`see ${text} for more`), 0, text);
    }
  });

  it('allows the invented ones the documentation uses', () => {
    assert.equal(privateCheck(`C:\\Users\\you\\Documents 100.64.0.10 127.0.0.1 me${at}example.com`), 0);
  });

  it('reads a private list, with exceptions', () => {
    const list = parseDenylist('x\n<!-- denylist:start -->\n# note\nmy-laptop\n!my-laptop-game\n\n<!-- denylist:end -->\nafter');
    assert.deepEqual(list, { deny: ['my-laptop'], allow: ['my-laptop-game'] });
  });
});

describe('commit messages', () => {
  const check = (text: string) => {
    const file = join(temp(), 'msg');
    writeFileSync(file, text);
    return spawnSync(process.execPath, [join(root, 'scripts/check-commit-msg.ts'), file]).status;
  };
  it('must be conventional, and link to no private conversation', () => {
    assert.equal(check('feat: add a thing\n\nWhy.\n'), 0);
    assert.notEqual(check('Added a thing\n'), 0);
    assert.notEqual(check('feat: add a thing\n\nClaude-Session: https://claude.ai/code/session_x\n'), 0);
  });
});

describe('versions', () => {
  it('come from the tag', () => {
    assert.equal(cleanVersion('v1.2.3'), '1.2.3');
    assert.throws(() => cleanVersion('latest'));
    assert.equal(versionInfo('1.2.3-beta.1'), '1.2.3.0');
    const dir = temp();
    writeFileSync(join(dir, 'package.json'), '{\n  "version": "0.0.0"\n}\n');
    stampVersion(dir, 'v2.0.1');
    assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version, '2.0.1');
  });
});

describe('what a release is made of', () => {
  it('names the files the workflows build', () => {
    const config = JSON.parse(read('.releaserc.json'));
    const github = config.plugins.find((p: unknown[]) => p[0] === '@semantic-release/github')[1];
    assert.deepEqual(github.assets.map((a: { path: string }) => a.path), [
      'release-assets/chess-lab-setup-*.exe',
      'release-assets/chess-lab-v*.tar.gz',
      'release-assets/SHA256SUMS',
    ]);
    // No plugin commits to master.
    assert.ok(!JSON.stringify(config).includes('@semantic-release/git"'));
  });

  it('pins every action to a commit', () => {
    for (const file of ['ci', 'installer', 'release']) {
      for (const [, uses] of read(`.github/workflows/${file}.yml`).matchAll(/uses: (\S+)/g)) {
        assert.ok(uses!.startsWith('./') || /@[0-9a-f]{40}$/.test(uses!), `${file}.yml: ${uses}`);
      }
    }
  });

  it('bundles a pinned Node.js', () => {
    assert.equal(readPin(read('installer/node.json')).version.split('.')[0], '24');
    assert.throws(() => readPin('{"version":"24.1.0","url":"https://example.com/node.zip","sha256":""}'));
  });

  it("carries every package's licence", () => {
    const dir = temp();
    for (const [name, files] of [
      ['one', { LICENSE: 'One licence' }],
      ['@scope/two', {}],
    ] as const) {
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(join(dir, name, 'package.json'), JSON.stringify({ name, version: '1.0.0', license: 'MIT' }));
      for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, name, f), text as string);
    }
    assert.equal(packagesIn(dir).length, 2);
    assert.match(licenceText(dir), /@scope\/two 1\.0\.0 \(MIT\)[\s\S]*One licence/);
  });

  it('asks for the games folder, keeps it on update, and needs no administrator', () => {
    const iss = read('installer/chess-lab.iss');
    assert.match(iss, /CreateInputDirPage\(wpSelectDir/);
    assert.match(iss, /PrivilegesRequired=lowest/);
    assert.match(iss, /PageID = DataPage\.ID\) and HasDataFolder/);
    const deleted = iss.slice(iss.indexOf('[UninstallDelete]'), iss.indexOf('[Code]'));
    assert.deepEqual([...deleted.matchAll(/Name: "(.*?)"/g)].map(m => m[1]), ['{localappdata}\\Chess Lab']);
  });
});

describe('the documentation check', () => {
  it('finds broken links and headings', () => {
    const dir = temp();
    writeFileSync(join(dir, 'a.md'), '# One two\n[ok](#one-two) [no](#three) [gone](b.md) [web](https://example.com) `[code](x.md)`\n');
    assert.deepEqual(problems(dir, ['a.md']), ['a.md: #three has no such heading', 'a.md: b.md does not exist']);
    assert.equal(slug('"Why?" and `code`'), 'why-and-code');
  });
});
