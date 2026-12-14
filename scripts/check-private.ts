// Refuses personal details in what would be published. Two layers:
//
//   1. General patterns, always on (here and in CI): home folders, private network addresses and
//      names, and email addresses that are not examples or noreply ones.
//   2. Your own denylist (names, hosts, private project names), which is never committed: the lines
//      between `<!-- denylist:start -->` and `<!-- denylist:end -->` in CLAUDE.local.md (gitignored).
//      A line starting with `!` is allowed even where an entry would match it (a public user name).
//
// Usage:
//   node scripts/check-private.ts             every tracked file
//   node scripts/check-private.ts --staged    the staged version of each staged file (pre-commit)
//   node scripts/check-private.ts --message F the commit message in file F (commit-msg)
//   node scripts/check-private.ts --stdin     text on stdin (a PR body, release notes)
//   node scripts/check-private.ts --range A..B commit messages and file names in a range
//   node scripts/check-private.ts --identity  the email address the next commit would carry
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

export interface Denylist {
  deny: string[];
  allow: string[];
}

export interface Hit {
  where: string;
  line: number;
  /** What kind of detail it is. The text itself is never printed: logs are public too. */
  what: string;
}

export function parseDenylist(markdown: string): Denylist {
  const block = /<!--\s*denylist:start\s*-->([\s\S]*?)<!--\s*denylist:end\s*-->/.exec(markdown)?.[1] ?? '';
  const lines = block.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  return {
    deny: [...new Set(lines.filter((l) => !l.startsWith('!')))],
    allow: lines.filter((l) => l.startsWith('!')).map((l) => l.slice(1).trim()).filter(Boolean),
  };
}

export function loadDenylist(dir = root): Denylist {
  const local = join(dir, 'CLAUDE.local.md');
  return existsSync(local) ? parseDenylist(readFileSync(local, 'utf8')) : { deny: [], allow: [] };
}

/** Invented names that may stand where a user name would. */
const SAMPLE_USER = /^(me|you|user|name|example|public|runner|runneradmin|<[^>]*>|%\w+%|\$\w+|\{[^}]*\}|…|\.\.\.)$/i;

const PATTERNS: { what: string; find: RegExp; ok?: (m: RegExpExecArray) => boolean }[] = [
  { what: 'a home folder path', find: /(?:[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)|\/(?:home|Users)\/)([^\\/\s"'`)]+)/g, ok: (m) => SAMPLE_USER.test(m[1]!) },
  { what: 'a private network address', find: /\b(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b(?!\/)/g, ok: (m) => m[0] === '100.64.0.10' },
  { what: 'a tailnet name', find: /\b[\w-]+(?:\.[\w-]+)*\.ts\.net\b/g, ok: (m) => /(^|\.)example\.ts\.net$/.test(m[0]) },
  {
    what: 'an email address',
    find: /[\w.+-]+@(?:[\w-]+\.)+[a-z]{2,}\b/gi,
    ok: (m) => /@(?:[\w-]+\.)*example\.(?:com|org|net)$|@users\.noreply\.github\.com$|^noreply@|^git@github\.com$/i.test(m[0]),
  },
];

export function findHits(text: string, list: Denylist, where: string): Hit[] {
  const hits: Hit[] = [];
  const allow = list.allow.map((a) => a.toLowerCase());
  const deny = list.deny.map((d) => d.toLowerCase());
  text.split(/\r?\n/).forEach((raw, i) => {
    let lowered = raw.toLowerCase();
    for (const a of allow) lowered = lowered.replaceAll(a, '\u0000');
    deny.forEach((entry, j) => {
      if (lowered.includes(entry)) hits.push({ where, line: i + 1, what: `denylist entry #${j + 1}` });
    });
    for (const p of PATTERNS) {
      for (const m of raw.matchAll(p.find)) if (!p.ok?.(m as RegExpExecArray)) hits.push({ where, line: i + 1, what: p.what });
    }
  });
  return hits;
}

/** Whether an address is safe to publish in a commit. */
export function isNoreply(email: string): boolean {
  return /@users\.noreply\.github\.com$|^noreply@/i.test(email.trim());
}

const git = (...args: string[]) => execFileSync('git', args, { cwd: root, maxBuffer: 256 * 1024 * 1024 });

function scanFiles(paths: string[], read: (path: string) => Buffer, list: Denylist): Hit[] {
  const hits: Hit[] = [];
  for (const path of paths) {
    hits.push(...findHits(path, list, `${path} (file name)`));
    let content: Buffer;
    try {
      content = read(path);
    } catch {
      continue; // deleted in the working tree
    }
    if (content.subarray(0, 8000).includes(0)) continue; // binary
    hits.push(...findHits(content.toString('utf8'), list, path));
  }
  return hits;
}

const list0 = (out: Buffer) => out.toString('utf8').split('\0').filter(Boolean);

function checkIdentity(): number {
  const optedIn = (() => {
    try {
      return git('config', '--get', 'chesslab.allowEmail').toString().trim() === 'true';
    } catch {
      return false;
    }
  })();
  if (optedIn) return 0;
  const idents = ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT'].map((v) => /<([^>]*)>/.exec(git('var', v).toString())?.[1] ?? '');
  if (idents.every(isNoreply)) return 0;
  console.error(
    [
      'check-private: this commit would publish your real email address. Use GitHub\'s noreply address for this repository:',
      '  git config user.email "<id>+<you>@users.noreply.github.com"   (see github.com/settings/emails)',
      'or, if you are happy to publish it: git config chesslab.allowEmail true',
    ].join('\n'),
  );
  return 1;
}

function main(argv: string[]): number {
  const [mode, arg = ''] = argv;
  if (mode === '--identity') return checkIdentity();
  if ((mode === '--message' || mode === '--range') && !arg) {
    console.error(`check-private: ${mode} needs an argument.`);
    return 2;
  }
  const list = loadDenylist();
  let hits: Hit[];
  if (mode === '--staged') {
    hits = scanFiles(list0(git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z')), (p) => git('show', `:${p}`), list);
  } else if (mode === '--message') {
    hits = findHits(readFileSync(arg, 'utf8'), list, 'commit message');
  } else if (mode === '--stdin') {
    hits = findHits(readFileSync(0, 'utf8'), list, 'stdin');
  } else if (mode === '--range') {
    hits = findHits(git('log', '--format=%B', arg).toString(), list, `commit messages in ${arg}`);
    hits.push(...findHits(git('log', '--format=', '--name-only', arg).toString(), list, `file names in ${arg}`));
  } else if (mode) {
    console.error(`check-private: unknown option ${mode}`);
    return 2;
  } else {
    hits = scanFiles(list0(git('ls-files', '-z')), (p) => readFileSync(join(root, p)), list);
  }
  if (hits.length > 0) {
    console.error('check-private: personal details found. Remove them before committing or publishing:');
    for (const h of hits) console.error(`  ${h.where}:${h.line}  ${h.what}`);
    return 1;
  }
  const own = list.deny.length ? `${list.deny.length} denylist entries` : 'NO personal denylist (see CONTRIBUTING.md)';
  console.log(`check-private: clean (general patterns, ${own}).`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2));
