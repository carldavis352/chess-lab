import { existsSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

/**
 * Path-safety primitives. All access to the data folder goes
 * through `safeResolve` against it, so a hand-edited or
 * malicious key can never escape the folder it belongs to.
 */

export class StoreError extends Error {
  constructor(
    message: string,
    readonly code: 'INVALID_ID' | 'NOT_FOUND' | 'EXISTS' | 'BAD_PATH' | 'FORBIDDEN',
  ) {
    super(message);
    this.name = 'StoreError';
  }
}

// A folder/file key (deck slug, card id): a single path segment of safe
// characters (no separators, no traversal) so it can't escape the root.
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}$/;

/** Whether a key is a safe single path segment. */
export function isValidKey(key: string): boolean {
  return KEY_RE.test(key) && !key.includes('..');
}

export function assertValidKey(key: string): void {
  if (!isValidKey(key)) {
    throw new StoreError(`Invalid id "${key}"`, 'INVALID_ID');
  }
}

/** Turn a free-text name into a filesystem-safe folder slug. */
export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
  return slug || 'entry';
}

/** A non-colliding folder key for `base`, appending "-2", "-3", … if needed. */
export function uniqueKey(root: string, base: string): string {
  if (!existsSync(join(root, base))) return base;
  let i = 2;
  while (existsSync(join(root, `${base}-${i}`))) i++;
  return `${base}-${i}`;
}

/** Resolve a path under `base`, refusing anything that escapes it. */
export function safeResolve(base: string, ...parts: string[]): string {
  const target = resolve(base, ...parts);
  const rel = relative(base, target);
  if (rel === '') return target;
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new StoreError(`Path "${parts.join('/')}" escapes its folder`, 'BAD_PATH');
  }
  return target;
}

/** Map a StoreError code to an HTTP status. */
export function storeErrorStatus(code: StoreError['code']): number {
  switch (code) {
    case 'NOT_FOUND':
      return 404;
    case 'EXISTS':
      return 409;
    case 'FORBIDDEN':
      return 403;
    case 'INVALID_ID':
    case 'BAD_PATH':
      return 400;
    default:
      return 500;
  }
}
