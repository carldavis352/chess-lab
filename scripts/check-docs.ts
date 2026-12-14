// Checks the documentation (npm run docs:check): every relative link, picture and #anchor in the
// Markdown files must lead somewhere. Addresses on the web are not fetched.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** GitHub's anchor for a heading. */
export function slug(heading: string): string {
  return heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s/g, '-');
}

const withoutCode = (text: string) => text.replace(/^```[\s\S]*?^```/gm, '').replace(/`[^`\n]*`/g, '');
const anchors = (text: string) => new Set([...text.replace(/^```[\s\S]*?^```/gm, '').matchAll(/^#{1,6}\s+(.+)$/gm)].map(m => slug(m[1]!)));

/** What is broken in these files, one line each. */
export function problems(root: string, files: string[]): string[] {
  const out: string[] = [];
  for (const file of files) {
    for (const m of withoutCode(readFileSync(join(root, file), 'utf8')).matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const href = m[1]!;
      // "../../releases" is a page on GitHub beside the repository's files.
      if (/^[a-z]+:/i.test(href) || href.startsWith('../../')) continue;
      const [path, anchor] = href.split('#') as [string, string | undefined];
      const target = path ? resolve(root, dirname(file), path) : join(root, file);
      if (!existsSync(target)) out.push(`${file}: ${href} does not exist`);
      else if (anchor && !anchors(readFileSync(target, 'utf8')).has(anchor)) out.push(`${file}: ${href} has no such heading`);
    }
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const root = resolve(fileURLToPath(import.meta.url), '../..');
  const markdown = (dir: string) => readdirSync(dir).filter(f => f.endsWith('.md') && !f.endsWith('.local.md')).map(f => relative(root, join(dir, f)));
  const files = [...markdown(root), ...markdown(join(root, 'docs'))];
  const found = problems(root, files);
  for (const p of found) console.error(p);
  console.log(`${files.length} documents, ${found.length} broken links`);
  if (found.length > 0) process.exitCode = 1;
}
