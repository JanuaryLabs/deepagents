import { lstat, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';

import { HostSandboxError } from './host-sandbox-errors.ts';

/** The links followed while resolving one path before it counts as a loop, as Linux's MAXSYMLINKS. */
const MAX_LINKS = 40;

/** `path` with every link followed, its missing tail kept as written. */
export async function realTarget(path: string, links = 0): Promise<string> {
  if (links > MAX_LINKS) {
    throw new HostSandboxError(`Too many symbolic links in ${path}.`);
  }
  try {
    return await realpath(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  try {
    if ((await lstat(path)).isSymbolicLink()) {
      return await realTarget(
        resolve(dirname(path), await readlink(path)),
        links + 1,
      );
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const parent = dirname(path);
  if (parent === path) return path;
  return join(await realTarget(parent, links), basename(path));
}

export function within(path: string, root: string): boolean {
  return (
    path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
  );
}

export function errorCode(error: unknown): string | undefined {
  return Error.isError(error) &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

/** A missing path, or a path under a file, as a read reports it. */
export function isMissing(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}
