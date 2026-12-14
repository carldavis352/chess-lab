// After `npm install` in a git checkout: use the repository's hooks (.githooks). Does nothing elsewhere.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

if (existsSync('.git')) {
  try {
    execFileSync('git', ['config', 'core.hooksPath', '.githooks']);
  } catch {
    /* no git: no hooks to set */
  }
}
