import { readFile } from 'node:fs/promises';
import { zstdDecompressSync } from 'node:zlib';

import { SessionReadError } from '../errors.ts';

/** A rollout's text, decompressing a `.jsonl.zst`; throws `SessionReadError` when it cannot be read or decoded. */
export async function rolloutText(path: string): Promise<string> {
  try {
    const bytes = await readFile(path);
    return (path.endsWith('.zst') ? zstdDecompressSync(bytes) : bytes).toString(
      'utf8',
    );
  } catch (cause) {
    throw new SessionReadError(path, 'could not read or decode the rollout', {
      cause,
    });
  }
}
