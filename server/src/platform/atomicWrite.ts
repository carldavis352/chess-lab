import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Atomic file writes: they protect the game PGNs, analyses, reviews and questions.
 *
 * The data folder may be synced by a cloud drive, and the process can be killed — or
 * the sync client can grab a file — at any instant. A plain `writeFileSync`
 * truncates the target to zero and then streams the new bytes, leaving a
 * half-written file if interrupted. That torn file is exactly the corruption
 * the store has to defend against.
 */

/** Infix marker on the temp file a write streams into before the rename. Exposed
 *  so directory listings can ignore a temp left behind by a crashed write. */
export const ATOMIC_TMP_MARKER = '.tmp~';

let counter = 0;

/**
 * Write `data` to `path` atomically: stream into a sibling temp file in the SAME
 * directory (so it shares the target's volume), fsync it, then rename onto the
 * target. A rename over an existing file is atomic on NTFS and POSIX, so a
 * reader (or the sync client) only ever sees the complete old bytes or the
 * complete new bytes — never a truncated mix. The temp is removed on any failure.
 */
export function writeFileAtomic(path: string, data: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}${ATOMIC_TMP_MARKER}${process.pid}.${counter++}`;
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf-8') : data;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, 'w');
    writeSync(fd, buf);
    fsyncSync(fd); // flush the bytes to disk before they become the live file
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
    }
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* best effort — don't mask the original error */
    }
    throw err;
  }
}
