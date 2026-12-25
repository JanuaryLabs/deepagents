import { type WriteStream, constants, createWriteStream } from 'node:fs';
import {
  type FileHandle,
  mkdir,
  open,
  stat,
  writeFile,
} from 'node:fs/promises';
import * as path from 'node:path';
import { finished } from 'node:stream/promises';
import { v7 } from 'uuid';
import z from 'zod';

import { type Text2SqlIndexProgressHandler } from '../../lib/adapter-index.ts';
import { type Text2Sql } from '../../lib/sql.ts';
import {
  type ExecutionContext,
  OUT_DIR_OPTION,
  SqlCommand,
  cliWord,
  errorMessage,
  resolveOutputDir,
} from '../command.ts';
import { type VerboseFormat, formatPretty } from './indexing-formatter.ts';

/** The positional arguments of `[...adapters]`. */
const indexArgs = z.tuple([z.array(cliWord)]);

/** What each accepted value of --verbose prints; null prints nothing. */
const VERBOSE_FORMATS: ReadonlyMap<unknown, VerboseFormat | null> = new Map<
  unknown,
  VerboseFormat | null
>([
  [undefined, null],
  [false, null],
  [true, 'pretty'],
  ['', 'pretty'],
  ['pretty', 'pretty'],
  ['json', 'json'],
]);

interface IndexManifest {
  fragmentsPath: string;
  eventsPath: string;
  adapters: string[];
}

export class IndexCommand extends SqlCommand {
  readonly name = 'index';
  readonly description = 'Index adapter schemas and write context artifacts';
  readonly args = '[...adapters]';
  readonly usage = '[--all] [--verbose [pretty|json]] [adapter ...]';
  override readonly helpDisplay = '[--all] [--verbose] [adapter ...]';
  override readonly options = [
    { flag: '--all', description: 'Index all adapters (default)' },
    {
      flag: '-v, --verbose [format]',
      description:
        'Mirror progress events to stderr (format: pretty (default) | json)',
    },
    OUT_DIR_OPTION,
  ];

  async execute(
    ctx: ExecutionContext,
    args: unknown[],
    options: Record<string, unknown>,
  ): Promise<number> {
    const [adapterNames] = indexArgs.parse(args);
    const all = Boolean(options.all);
    const requested = all ? [] : adapterNames;
    const names = this.resolveNames(ctx.text2Sql, requested);
    const verbose = this.resolveVerbose(options.verbose);

    const outputDir = resolveOutputDir(ctx, options);
    const id = v7();
    const fragmentsPath = path.join(outputDir, `index-${id}.json`);
    const explicitEventsPath = resolveExplicitEventsPath(ctx);
    const eventsPath =
      explicitEventsPath ?? path.join(outputDir, `index-${id}.events.ndjson`);

    try {
      await mkdir(outputDir, { recursive: true });
      if (explicitEventsPath !== null && explicitEventsPath !== '') {
        await mkdir(path.dirname(explicitEventsPath), { recursive: true });
      }
      const eventsStream = await openEventsWriter(
        eventsPath,
        explicitEventsPath,
        ctx.stderr,
      );
      await using events = new AsyncDisposableStack();
      events.defer(async () => {
        eventsStream.end();
        await finished(eventsStream);
      });
      const fragments = await ctx.text2Sql.index({
        names,
        onProgress: createProgressHandler(eventsStream, verbose, ctx.stderr),
      });

      await writeFile(fragmentsPath, JSON.stringify(fragments, null, 2));

      const manifest: IndexManifest = {
        fragmentsPath,
        eventsPath,
        adapters: names,
      };

      ctx.stdout.write(JSON.stringify(manifest, null, 2) + '\n');
      return 0;
    } catch (error) {
      this.fail(errorMessage(error));
    }
  }

  private resolveNames(text2Sql: Text2Sql, requested: string[]): string[] {
    const availableNames = text2Sql.adapterNames();
    const available = availableNames.join(', ') || '(none configured)';
    const names = requested.length === 0 ? availableNames : dedupe(requested);

    for (const name of names) {
      if (!text2Sql.hasAdapter(name)) {
        this.fail(`unknown adapter "${name}". Available: ${available}`);
      }
    }
    return names;
  }

  private resolveVerbose(value: unknown): VerboseFormat | null {
    const format = VERBOSE_FORMATS.get(value);
    if (format === undefined) {
      this.fail(
        `invalid --verbose value "${String(value)}". Expected "pretty" or "json".`,
      );
    }
    return format;
  }
}

function createProgressHandler(
  eventsStream: NodeJS.WritableStream,
  verbose: VerboseFormat | null,
  stderr: NodeJS.WritableStream,
): Text2SqlIndexProgressHandler {
  return (event) => {
    const stamped = { ...event, timestampMs: event.timestampMs ?? Date.now() };
    const json = JSON.stringify(stamped) + '\n';
    eventsStream.write(json);
    if (verbose === 'pretty') stderr.write(formatPretty(stamped) + '\n');
    else if (verbose === 'json') stderr.write(json);
  };
}

function resolveExplicitEventsPath(ctx: ExecutionContext): string | null {
  const explicit = ctx.env.TEXT2SQL_INDEX_EVENTS_PATH?.trim();
  return explicit !== undefined && explicit !== ''
    ? path.resolve(ctx.cwd, explicit)
    : null;
}

async function openEventsWriter(
  eventsPath: string,
  explicitEventsPath: string | null,
  stderr: NodeJS.WritableStream,
): Promise<WriteStream> {
  const probe =
    explicitEventsPath !== null && explicitEventsPath !== ''
      ? await probeFifoWriter(explicitEventsPath, stderr)
      : null;
  await using cleanup = new AsyncDisposableStack();
  if (probe) cleanup.defer(() => probe.close());
  const stream = createWriteStream(eventsPath, {
    flags: 'a',
    encoding: 'utf-8',
  });
  try {
    await waitForOpen(stream);
    return stream;
  } catch (err) {
    stream.destroy();
    throw err;
  }
}

async function probeFifoWriter(
  eventsPath: string,
  stderr: NodeJS.WritableStream,
): Promise<FileHandle | null> {
  let stats;
  try {
    stats = await stat(eventsPath);
  } catch (err) {
    if (hasErrorCode(err, 'ENOENT')) return null;
    throw err;
  }
  if (!stats.isFIFO()) return null;
  try {
    return await open(eventsPath, constants.O_WRONLY | constants.O_NONBLOCK);
  } catch (err) {
    if (hasErrorCode(err, 'ENXIO')) {
      stderr.write(`sql index: waiting for reader on FIFO ${eventsPath}...\n`);
      return null;
    }
    throw err;
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return Error.isError(error) && 'code' in error && error.code === code;
}

function waitForOpen(stream: WriteStream): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!stream.pending) {
      resolve();
      return;
    }
    const onOpen = () => {
      stream.off('error', onError);
      resolve();
    };
    const onError = (err: Error) => {
      stream.off('open', onOpen);
      reject(err);
    };
    stream.once('open', onOpen);
    stream.once('error', onError);
  });
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}
