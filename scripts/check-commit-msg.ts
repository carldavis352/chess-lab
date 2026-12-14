// Checks a commit message: conventional-commit header, and no links to private AI conversations.
// Used by .githooks/commit-msg and by CI over a range of commits.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const TYPES = ['feat', 'fix', 'perf', 'refactor', 'docs', 'test', 'build', 'ci', 'chore', 'style', 'revert'] as const;

const HEADER = new RegExp(`^(${TYPES.join('|')})(\\([a-z0-9-]+\\))?!?: \\S.{0,98}$`);

/** Problems with a commit message; empty when it is fine. */
export function checkCommitMessage(message: string): string[] {
  const lines = message
    .split(/\r?\n/)
    .filter(line => !line.startsWith('#')); // git's comment lines
  const header = lines.find(line => line.trim() !== '') ?? '';
  const problems: string[] = [];
  // Merges and reverts made by git keep their own wording.
  if (/^(Merge|Revert) /.test(header)) return problems;
  if (!HEADER.test(header)) {
    problems.push(`The first line must look like "type(scope): summary" (types: ${TYPES.join(', ')}; at most 100 characters).`);
  }
  if (lines.some(line => /^Claude-Session:/i.test(line) || /claude\.ai\/(code\/)?(session|chat)/i.test(line))) {
    problems.push('Remove links to AI conversations (Claude-Session and similar): this repository is public.');
  }
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: node scripts/check-commit-msg.ts <message-file>');
    process.exitCode = 2;
  } else {
    const problems = checkCommitMessage(readFileSync(file, 'utf8'));
    for (const p of problems) console.error(`commit message: ${p}`);
    process.exitCode = problems.length ? 1 : 0;
  }
}
