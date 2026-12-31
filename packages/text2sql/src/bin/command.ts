import * as path from 'node:path';
import type { Writable } from 'node:stream';
import z from 'zod';

import { errors } from '../error-scope.ts';
import { rejectionText } from '../lib/adapters/sql-rejection.ts';
import { Text2Sql, Text2SqlValidationError } from '../lib/sql.ts';

/**
 * A positional word as cac passes it: a string, or a number when mri reads the
 * word after a boolean flag (such as `--all 2`) and it looks numeric.
 */
export const cliWord = z.union([z.string(), z.number()]).transform(String);

/** The options object cac passes as an action's last argument. */
export const cliOptions = z.record(z.string(), z.unknown());

/** The positional arguments of `<db> <...sql>`. */
const queryArgs = z.tuple([cliWord, z.array(cliWord)]);

export interface ExecutionContext {
  text2Sql: Text2Sql;
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: Writable;
  stderr: Writable;
}

export interface SqlCommandOption {
  flag: string;
  description: string;
}

export const OUT_DIR_OPTION: SqlCommandOption = {
  flag: '--out-dir <path>',
  description: 'Output directory (default: $TEXT2SQL_OUT_DIR or ./sql)',
};

export function resolveOutputDir(
  ctx: ExecutionContext,
  options: Record<string, unknown>,
): string {
  const explicit =
    typeof options.outDir === 'string' ? options.outDir : undefined;
  return path.resolve(ctx.cwd, explicit ?? ctx.env.TEXT2SQL_OUT_DIR ?? './sql');
}

export class CommandError extends Error {
  override readonly name = 'CommandError';
  static {
    errors.brand(this, 'CommandError');
  }
  public readonly exitCode: number;
  constructor(command: string, reason: string, exitCode = 1) {
    super(`sql ${command}: ${reason}`);
    this.exitCode = exitCode;
  }
}

export function renderCommandError(
  error: CommandError,
  stderr: Writable,
): void {
  stderr.write(`${error.message}\n`);
}

export function errorMessage(error: unknown): string {
  return Error.isError(error) ? error.message : String(error);
}

export abstract class SqlCommand {
  abstract readonly name: string;
  abstract readonly description: string;
  abstract readonly args: string;
  abstract readonly usage: string;
  readonly options: readonly SqlCommandOption[] = [];
  readonly helpDisplay?: string;

  abstract execute(
    ctx: ExecutionContext,
    args: unknown[],
    options: Record<string, unknown>,
  ): Promise<number>;

  protected fail(message: string, exitCode = 1): never {
    throw new CommandError(this.name, message, exitCode);
  }

  protected resolveAdapterName(text2Sql: Text2Sql, db: string): string {
    try {
      return text2Sql.resolveAdapterName(db);
    } catch (error) {
      this.fail(errorMessage(error));
    }
  }
}

export abstract class SqlQueryCommand extends SqlCommand {
  readonly args = '<db> <...sql>';

  async execute(
    ctx: ExecutionContext,
    args: unknown[],
    options: Record<string, unknown>,
  ): Promise<number> {
    const [db, sqlParts] = queryArgs.parse(args);
    const name = this.resolveAdapterName(ctx.text2Sql, db);
    const sql = sqlParts.join(' ').trim();
    if (!sql) this.fail('no query provided');

    try {
      return await this.runQuery(ctx, name, sql, options);
    } catch (error) {
      if (error instanceof CommandError) throw error;
      if (Text2SqlValidationError.isInstance(error))
        this.fail(rejectionText(error.rejection));
      this.fail(errorMessage(error));
    }
  }

  protected abstract runQuery(
    ctx: ExecutionContext,
    name: string,
    sql: string,
    options: Record<string, unknown>,
  ): Promise<number>;
}
