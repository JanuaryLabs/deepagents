import type { SqlServerDeclaration } from '@zukhruf/schema-drift/sqlserver';
import type {
  SqlServerParameter,
  SqlServerQueryable,
} from '@zukhruf/sql/sqlserver';
import type {
  BufferEncoding,
  CpOptions,
  FileContent,
  FsStat,
  IFileSystem,
  MkdirOptions,
  RmOptions,
} from 'just-bash';
import * as path from 'node:path';
import z from 'zod';

import { bigintColumn, entryType } from '../columns.ts';
import { declaration } from './ddl.mssql-fs.ts';

interface ReadFileOptions {
  encoding?: BufferEncoding | null;
}

interface WriteFileOptions {
  encoding?: BufferEncoding;
}

interface DirentEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
}

export interface MssqlFsOptions {
  /**
   * Where the file system runs its SQL: a `MssqlDataSource` of
   * `@zukhruf/sql/mssql`, or another implementation of the
   * `SqlServerQueryable` port of `@zukhruf/sql/sqlserver`. The
   * host owns it and disposes of it.
   */
  queryable: SqlServerQueryable;
  /** Root path prefix for all operations */
  root: string;
  /** Chunk size for large files in bytes (default: 1MB) */
  chunkSize?: number;
  /**
   * SQL Server schema to scope all tables under.
   * Defaults to 'dbo'.
   */
  schema?: string;
}

// Row shapes as @zukhruf/sql (mssql over tedious) returns them for ddl.mssql-fs.ts: INT as a number,
// BIGINT as a string (see bigintColumn), NVARCHAR as a string and VARBINARY as
// a Buffer.

const entryRow = z.object({
  path: z.string(),
  type: entryType,
  mode: z.number(),
  size: bigintColumn,
  mtime: bigintColumn,
  symlinkTarget: z.string().nullable(),
});

const typeRow = entryRow.pick({ type: true });

const pathRow = entryRow.pick({ path: true });

const pathTypeRow = entryRow.pick({ path: true, type: true });

// symlink() always stores a target. A file or directory keeps NULL, or the
// target of the symlink it replaced: writeFile and appendFile change the type
// of an existing path without clearing it.
const linkRow = z.discriminatedUnion('type', [
  z.object({ type: z.literal('symlink'), symlinkTarget: z.string() }),
  z.object({
    type: z.enum(['file', 'directory']),
    symlinkTarget: z.string().nullable(),
  }),
]);

// SELECT CASE WHEN EXISTS(...) THEN 1 ELSE 0 END
const existsRow = z.object({ exists: z.union([z.literal(0), z.literal(1)]) });

const chunkRow = z.object({
  chunkIndex: z.number(),
  data: z.instanceof(Buffer),
});

const dataRow = chunkRow.pick({ data: true });

function rowsOf<Row extends z.ZodType>(
  row: Row,
  rows: readonly unknown[],
): z.output<Row>[] {
  return z.array(row).parse(rows);
}

export class MssqlFs implements IFileSystem {
  #queryable: SqlServerQueryable;
  #chunkSize: number;
  #root: string;
  #schema: string;

  private constructor(options: MssqlFsOptions, schema: string) {
    this.#chunkSize = options.chunkSize ?? 1024 * 1024;
    this.#schema = schema;
    const normalizedRoot = this.#normalizeRoot(options.root);
    this.#root = normalizedRoot === '/' ? '' : normalizedRoot;
    this.#queryable = options.queryable;
  }

  #t(name: string): string {
    return `[${this.#schema}].[${name}]`;
  }

  /**
   * The tables of the file system in `schema`. The host applies them with
   * rows 'keep' before it opens a file system.
   */
  static declaration(schema = 'dbo'): SqlServerDeclaration {
    return declaration(schema);
  }

  /**
   * Opens the file system: checks its tables and writes its root directories.
   * Throws SchemaDriftError when the schema does not store the declaration.
   */
  static async open(options: MssqlFsOptions): Promise<MssqlFs> {
    const schema = options.schema ?? 'dbo';
    const tables = MssqlFs.declaration(schema);
    const fs = new MssqlFs(options, schema);
    await fs.#initialize(tables);
    return fs;
  }

  async #initialize(tables: SqlServerDeclaration): Promise<void> {
    await tables.check(this.#queryable);

    await this.#ensureDirectory('/');

    if (this.#root) {
      await this.#createParentDirs(this.#root);
      await this.#ensureDirectory(this.#root);
    }
  }

  async #createParentDirs(p: string): Promise<void> {
    const segments = p.split('/').filter(Boolean);
    let currentPath = '/';

    for (let i = 0; i < segments.length - 1; i++) {
      currentPath = path.posix.join(currentPath, segments[i]);
      await this.#ensureDirectory(currentPath);
    }
  }

  // UPDLOCK, HOLDLOCK holds the key range until the statement ends, so
  // openers that race to write one directory insert it once.
  async #ensureDirectory(p: string): Promise<void> {
    await this.#query(
      `INSERT INTO ${this.#t('fs_entries')} (path, type, mode, size, mtime)
       SELECT @p0, 'directory', 493, 0, @p1
       WHERE NOT EXISTS (SELECT 1 FROM ${this.#t('fs_entries')} WITH (UPDLOCK, HOLDLOCK) WHERE path = @p0)`,
      [p, Date.now()],
    );
  }

  /** Converts positional params to SQL Server named params (@p0, @p1, ...). */
  #query(
    sql: string,
    params: readonly SqlServerParameter[] = [],
  ): Promise<readonly unknown[]> {
    return this.#queryable.query(
      sql,
      Object.fromEntries(params.map((value, index) => [`p${index}`, value])),
    );
  }

  /**
   * Runs `work` in a transaction and gives what it returned. The transaction
   * commits when `work` resolves and rolls back when it throws.
   */
  async #useTransaction<T>(
    work: (transaction: SqlServerQueryable) => Promise<T>,
  ): Promise<T> {
    let result!: T;
    await this.#queryable.transaction(async (transaction) => {
      result = await work(transaction);
    });
    return result;
  }

  #normalizeRoot(root: string): string {
    return path.posix.resolve('/', root.trim());
  }

  #prefixPath(p: string): string {
    if (!this.#root) {
      return p;
    }
    if (p === '/') {
      return this.#root;
    }
    return path.posix.join(this.#root, p);
  }

  #unprefixPath(p: string): string {
    if (!this.#root) {
      return p;
    }
    if (p === this.#root) {
      return '/';
    }
    if (p.startsWith(this.#root + '/')) {
      return p.slice(this.#root.length) || '/';
    }
    // Should not happen unless a symlink escapes the configured root.
    // Return the best-effort canonical path to avoid breaking callers.
    return p;
  }

  #normalizePath(p: string): string {
    return path.posix.resolve('/', p);
  }

  #dirname(p: string): string {
    const dir = path.posix.dirname(p);
    return dir === '' ? '/' : dir;
  }

  async #ensureParentExists(
    filePath: string,
    transaction: SqlServerQueryable,
  ): Promise<void> {
    const parent = this.#dirname(filePath);
    const rootPath = this.#root || '/';
    if (parent === rootPath || parent === '/') return;

    const entry = rowsOf(
      typeRow,
      await transaction.query(
        `SELECT type FROM ${this.#t('fs_entries')} WHERE path = @p0`,
        { p0: parent },
      ),
    ).at(0);

    if (!entry) {
      await this.#ensureParentExists(parent, transaction);
      await transaction.query(
        `INSERT INTO ${this.#t('fs_entries')} (path, type, mode, size, mtime) VALUES (@p0, 'directory', 493, 0, @p1)`,
        { p0: parent, p1: Date.now() },
      );
    } else if (entry.type !== 'directory') {
      throw new Error(`mkdir: parent is not a directory: ${parent}`);
    }
  }

  async #writeChunks(
    filePath: string,
    content: Uint8Array,
    transaction: SqlServerQueryable,
  ): Promise<void> {
    await transaction.query(
      `DELETE FROM ${this.#t('fs_chunks')} WHERE path = @p0`,
      { p0: filePath },
    );

    for (let i = 0; i < content.length; i += this.#chunkSize) {
      const chunk = content.slice(
        i,
        Math.min(i + this.#chunkSize, content.length),
      );
      await transaction.query(
        `INSERT INTO ${this.#t('fs_chunks')} (path, chunkIndex, data) VALUES (@p0, @p1, @p2)`,
        {
          p0: filePath,
          p1: Math.floor(i / this.#chunkSize),
          p2: Buffer.from(chunk),
        },
      );
    }
  }

  async #readChunks(
    filePath: string,
    transaction?: SqlServerQueryable,
  ): Promise<Uint8Array> {
    const sql = `SELECT data FROM ${this.#t('fs_chunks')} WHERE path = @p0 ORDER BY chunkIndex`;
    const rows = rowsOf(
      dataRow,
      transaction
        ? await transaction.query(sql, { p0: filePath })
        : await this.#query(sql, [filePath]),
    );

    if (rows.length === 0) {
      return new Uint8Array(0);
    }

    const totalSize = rows.reduce((sum, row) => sum + row.data.length, 0);
    const result = new Uint8Array(totalSize);
    let offset = 0;

    for (const row of rows) {
      result.set(new Uint8Array(row.data), offset);
      offset += row.data.length;
    }

    return result;
  }

  async #resolveSymlink(p: string, seen = new Set<string>()): Promise<string> {
    if (seen.has(p)) {
      throw new Error(`readFile: circular symlink: ${p}`);
    }

    const entry = rowsOf(
      linkRow,
      await this.#query(
        `SELECT type, symlinkTarget FROM ${this.#t('fs_entries')} WHERE path = @p0`,
        [p],
      ),
    ).at(0);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory: ${p}`);
    }

    if (entry.type !== 'symlink') {
      return p;
    }

    seen.add(p);
    const target = this.#normalizePath(
      path.posix.resolve(this.#dirname(p), entry.symlinkTarget),
    );
    return this.#resolveSymlink(target, seen);
  }

  #toUint8Array(content: FileContent, encoding?: BufferEncoding): Uint8Array {
    if (content instanceof Uint8Array) {
      return content;
    }
    return new Uint8Array(Buffer.from(content, encoding ?? 'utf8'));
  }

  // ============================================================================
  // IFileSystem Implementation
  // ============================================================================

  async readFile(
    filePath: string,
    options?: ReadFileOptions | BufferEncoding,
  ): Promise<string> {
    const normalized = this.#normalizePath(filePath);
    const prefixed = this.#prefixPath(normalized);
    const resolved = await this.#resolveSymlink(prefixed);

    const entry = rowsOf(
      typeRow,
      await this.#query(
        `SELECT type FROM ${this.#t('fs_entries')} WHERE path = @p0`,
        [resolved],
      ),
    ).at(0);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory: ${filePath}`);
    }
    if (entry.type === 'directory') {
      throw new Error(`EISDIR: illegal operation on a directory: ${filePath}`);
    }

    const content = await this.#readChunks(resolved);
    const encoding =
      typeof options === 'string' ? options : (options?.encoding ?? 'utf8');
    return Buffer.from(content).toString(encoding);
  }

  async readFileBuffer(filePath: string): Promise<Uint8Array> {
    const normalized = this.#normalizePath(filePath);
    const prefixed = this.#prefixPath(normalized);
    const resolved = await this.#resolveSymlink(prefixed);

    const entry = rowsOf(
      typeRow,
      await this.#query(
        `SELECT type FROM ${this.#t('fs_entries')} WHERE path = @p0`,
        [resolved],
      ),
    ).at(0);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory: ${filePath}`);
    }
    if (entry.type === 'directory') {
      throw new Error(`EISDIR: illegal operation on a directory: ${filePath}`);
    }

    return this.#readChunks(resolved);
  }

  async writeFile(
    filePath: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    const normalized = this.#normalizePath(filePath);
    const prefixed = this.#prefixPath(normalized);
    const encoding = typeof options === 'string' ? options : options?.encoding;
    const data = this.#toUint8Array(content, encoding);

    await this.#useTransaction(async (transaction) => {
      await this.#ensureParentExists(prefixed, transaction);

      await transaction.query(
        `
        MERGE ${this.#t('fs_entries')} AS target
        USING (SELECT @p0 AS path) AS source
        ON target.path = source.path
        WHEN MATCHED THEN
          UPDATE SET type = 'file', size = @p1, mtime = @p2
        WHEN NOT MATCHED THEN
          INSERT (path, type, mode, size, mtime)
          VALUES (@p0, 'file', 420, @p1, @p2);
      `,
        { p0: prefixed, p1: data.length, p2: Date.now() },
      );

      await this.#writeChunks(prefixed, data, transaction);
    });
  }

  async appendFile(
    filePath: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    const normalized = this.#normalizePath(filePath);
    const prefixed = this.#prefixPath(normalized);
    const encoding = typeof options === 'string' ? options : options?.encoding;
    const newData = this.#toUint8Array(content, encoding);

    await this.#useTransaction(async (transaction) => {
      await this.#ensureParentExists(prefixed, transaction);

      const entry = rowsOf(
        typeRow,
        await transaction.query(
          `SELECT type FROM ${this.#t('fs_entries')} WHERE path = @p0`,
          { p0: prefixed },
        ),
      ).at(0);

      if (entry && entry.type !== 'file') {
        throw new Error(`appendFile: not a file: ${filePath}`);
      }

      const existing = entry
        ? await this.#readChunks(prefixed, transaction)
        : new Uint8Array(0);
      const combined = new Uint8Array(existing.length + newData.length);
      combined.set(existing, 0);
      combined.set(newData, existing.length);

      await transaction.query(
        `
        MERGE ${this.#t('fs_entries')} AS target
        USING (SELECT @p0 AS path) AS source
        ON target.path = source.path
        WHEN MATCHED THEN
          UPDATE SET size = @p1, mtime = @p2
        WHEN NOT MATCHED THEN
          INSERT (path, type, mode, size, mtime)
          VALUES (@p0, 'file', 420, @p1, @p2);
      `,
        { p0: prefixed, p1: combined.length, p2: Date.now() },
      );

      await this.#writeChunks(prefixed, combined, transaction);
    });
  }

  async exists(filePath: string): Promise<boolean> {
    const normalized = this.#normalizePath(filePath);
    const prefixed = this.#prefixPath(normalized);
    const rows = rowsOf(
      existsRow,
      await this.#query(
        `SELECT CASE WHEN EXISTS(SELECT 1 FROM ${this.#t('fs_entries')} WHERE path = @p0) THEN 1 ELSE 0 END as [exists]`,
        [prefixed],
      ),
    );
    return rows[0].exists === 1;
  }

  async stat(filePath: string): Promise<FsStat> {
    const normalized = this.#normalizePath(filePath);
    const prefixed = this.#prefixPath(normalized);
    const resolved = await this.#resolveSymlink(prefixed);

    const entry = rowsOf(
      entryRow,
      await this.#query(
        `SELECT * FROM ${this.#t('fs_entries')} WHERE path = @p0`,
        [resolved],
      ),
    ).at(0);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory: ${filePath}`);
    }

    return {
      isFile: entry.type === 'file',
      isDirectory: entry.type === 'directory',
      isSymbolicLink: false,
      mode: entry.mode,
      size: entry.size,
      mtime: new Date(entry.mtime),
    };
  }

  async lstat(filePath: string): Promise<FsStat> {
    const normalized = this.#normalizePath(filePath);
    const prefixed = this.#prefixPath(normalized);

    const entry = rowsOf(
      entryRow,
      await this.#query(
        `SELECT * FROM ${this.#t('fs_entries')} WHERE path = @p0`,
        [prefixed],
      ),
    ).at(0);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory: ${filePath}`);
    }

    return {
      isFile: entry.type === 'file',
      isDirectory: entry.type === 'directory',
      isSymbolicLink: entry.type === 'symlink',
      mode: entry.mode,
      size: entry.size,
      mtime: new Date(entry.mtime),
    };
  }

  async mkdir(dirPath: string, options?: MkdirOptions): Promise<void> {
    const normalized = this.#normalizePath(dirPath);
    const prefixed = this.#prefixPath(normalized);

    const existing = rowsOf(
      typeRow,
      await this.#query(
        `SELECT type FROM ${this.#t('fs_entries')} WHERE path = @p0`,
        [prefixed],
      ),
    ).at(0);

    if (existing) {
      if (options?.recursive) {
        return;
      }
      throw new Error(`EEXIST: file already exists: ${dirPath}`);
    }

    await this.#useTransaction(async (transaction) => {
      if (options?.recursive) {
        const rootPath = this.#root || '/';
        const relativePath = path.posix.relative(rootPath, prefixed);
        const segments = relativePath.split('/').filter(Boolean);
        let currentPath = rootPath;

        for (const segment of segments) {
          currentPath = path.posix.join(currentPath, segment);
          const exists = rowsOf(
            typeRow,
            await transaction.query(
              `SELECT type FROM ${this.#t('fs_entries')} WHERE path = @p0`,
              { p0: currentPath },
            ),
          ).at(0);

          if (!exists) {
            await transaction.query(
              `INSERT INTO ${this.#t('fs_entries')} (path, type, mode, size, mtime) VALUES (@p0, 'directory', 493, 0, @p1)`,
              { p0: currentPath, p1: Date.now() },
            );
          } else if (exists.type !== 'directory') {
            throw new Error(`mkdir: not a directory: ${currentPath}`);
          }
        }
      } else {
        const parent = this.#dirname(prefixed);
        const parentEntry = rowsOf(
          typeRow,
          await transaction.query(
            `SELECT type FROM ${this.#t('fs_entries')} WHERE path = @p0`,
            { p0: parent },
          ),
        ).at(0);

        if (!parentEntry) {
          throw new Error(`mkdir: parent does not exist: ${parent}`);
        }
        if (parentEntry.type !== 'directory') {
          throw new Error(`mkdir: parent is not a directory: ${parent}`);
        }

        await transaction.query(
          `INSERT INTO ${this.#t('fs_entries')} (path, type, mode, size, mtime) VALUES (@p0, 'directory', 493, 0, @p1)`,
          { p0: prefixed, p1: Date.now() },
        );
      }
    });
  }

  async readdir(dirPath: string): Promise<string[]> {
    const normalized = this.#normalizePath(dirPath);
    const prefixed = this.#prefixPath(normalized);
    const resolved = await this.#resolveSymlink(prefixed);

    const entry = rowsOf(
      typeRow,
      await this.#query(
        `SELECT type FROM ${this.#t('fs_entries')} WHERE path = @p0`,
        [resolved],
      ),
    ).at(0);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory: ${dirPath}`);
    }
    if (entry.type !== 'directory') {
      throw new Error(`ENOTDIR: not a directory: ${dirPath}`);
    }

    const prefix = resolved === '/' ? '/' : resolved + '/';
    const rows = rowsOf(
      pathRow,
      await this.#query(
        `SELECT path FROM ${this.#t('fs_entries')}
       WHERE path LIKE @p0 + '%'
         AND path != @p1
         AND path NOT LIKE @p0 + '%/%'`,
        [prefix, resolved],
      ),
    );

    return rows.map((row) => path.posix.basename(row.path));
  }

  async readdirWithFileTypes(dirPath: string): Promise<DirentEntry[]> {
    const normalized = this.#normalizePath(dirPath);
    const prefixed = this.#prefixPath(normalized);
    const resolved = await this.#resolveSymlink(prefixed);

    const entry = rowsOf(
      typeRow,
      await this.#query(
        `SELECT type FROM ${this.#t('fs_entries')} WHERE path = @p0`,
        [resolved],
      ),
    ).at(0);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory: ${dirPath}`);
    }
    if (entry.type !== 'directory') {
      throw new Error(`ENOTDIR: not a directory: ${dirPath}`);
    }

    const prefix = resolved === '/' ? '/' : resolved + '/';
    const rows = rowsOf(
      pathTypeRow,
      await this.#query(
        `SELECT path, type FROM ${this.#t('fs_entries')}
       WHERE path LIKE @p0 + '%'
         AND path != @p1
         AND path NOT LIKE @p0 + '%/%'`,
        [prefix, resolved],
      ),
    );

    return rows.map((row) => ({
      name: path.posix.basename(row.path),
      isFile: row.type === 'file',
      isDirectory: row.type === 'directory',
      isSymbolicLink: row.type === 'symlink',
    }));
  }

  async rm(filePath: string, options?: RmOptions): Promise<void> {
    const normalized = this.#normalizePath(filePath);
    const prefixed = this.#prefixPath(normalized);

    const entry = rowsOf(
      typeRow,
      await this.#query(
        `SELECT type FROM ${this.#t('fs_entries')} WHERE path = @p0`,
        [prefixed],
      ),
    ).at(0);

    if (!entry) {
      if (options?.force) {
        return;
      }
      throw new Error(`ENOENT: no such file or directory: ${filePath}`);
    }

    await this.#useTransaction(async (transaction) => {
      if (entry.type === 'directory') {
        const children = rowsOf(
          existsRow,
          await transaction.query(
            `SELECT CASE WHEN EXISTS(SELECT 1 FROM ${this.#t('fs_entries')} WHERE path LIKE @p0 + '/%') THEN 1 ELSE 0 END as [exists]`,
            { p0: prefixed },
          ),
        );

        if (children[0].exists === 1 && !options?.recursive) {
          throw new Error(`ENOTEMPTY: directory not empty: ${filePath}`);
        }

        await transaction.query(
          `DELETE FROM ${this.#t('fs_entries')} WHERE path = @p0 OR path LIKE @p0 + '/%'`,
          { p0: prefixed },
        );
      } else {
        await transaction.query(
          `DELETE FROM ${this.#t('fs_entries')} WHERE path = @p0`,
          { p0: prefixed },
        );
      }
    });
  }

  async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    const srcNormalized = this.#normalizePath(src);
    const destNormalized = this.#normalizePath(dest);
    const srcPrefixed = this.#prefixPath(srcNormalized);
    const destPrefixed = this.#prefixPath(destNormalized);

    const srcEntry = rowsOf(
      entryRow,
      await this.#query(
        `SELECT * FROM ${this.#t('fs_entries')} WHERE path = @p0`,
        [srcPrefixed],
      ),
    ).at(0);

    if (!srcEntry) {
      throw new Error(`ENOENT: no such file or directory: ${src}`);
    }

    if (srcEntry.type === 'directory' && !options?.recursive) {
      throw new Error(`cp: -r not specified; omitting directory: ${src}`);
    }

    await this.#useTransaction(async (transaction) => {
      await this.#ensureParentExists(destPrefixed, transaction);

      if (srcEntry.type === 'directory') {
        const allEntries = rowsOf(
          entryRow,
          await transaction.query(
            `SELECT * FROM ${this.#t('fs_entries')} WHERE path = @p0 OR path LIKE @p0 + '/%'`,
            { p0: srcPrefixed },
          ),
        );

        for (const entry of allEntries) {
          const relativePath = path.posix.relative(srcPrefixed, entry.path);
          const newPath = path.posix.join(destPrefixed, relativePath);

          await transaction.query(
            `
            MERGE ${this.#t('fs_entries')} AS target
            USING (SELECT @p0 AS path) AS source
            ON target.path = source.path
            WHEN MATCHED THEN
              UPDATE SET type = @p1, mode = @p2, size = @p3, mtime = @p4, symlinkTarget = @p5
            WHEN NOT MATCHED THEN
              INSERT (path, type, mode, size, mtime, symlinkTarget)
              VALUES (@p0, @p1, @p2, @p3, @p4, @p5);
          `,
            {
              p0: newPath,
              p1: entry.type,
              p2: entry.mode,
              p3: entry.size,
              p4: Date.now(),
              p5: entry.symlinkTarget,
            },
          );

          if (entry.type === 'file') {
            await transaction.query(
              `DELETE FROM ${this.#t('fs_chunks')} WHERE path = @p0`,
              { p0: newPath },
            );

            const chunks = rowsOf(
              chunkRow,
              await transaction.query(
                `SELECT chunkIndex, data FROM ${this.#t('fs_chunks')} WHERE path = @p0`,
                { p0: entry.path },
              ),
            );

            for (const chunk of chunks) {
              await transaction.query(
                `INSERT INTO ${this.#t('fs_chunks')} (path, chunkIndex, data) VALUES (@p0, @p1, @p2)`,
                { p0: newPath, p1: chunk.chunkIndex, p2: chunk.data },
              );
            }
          }
        }
      } else {
        await transaction.query(
          `
          MERGE ${this.#t('fs_entries')} AS target
          USING (SELECT @p0 AS path) AS source
          ON target.path = source.path
          WHEN MATCHED THEN
            UPDATE SET type = @p1, mode = @p2, size = @p3, mtime = @p4, symlinkTarget = @p5
          WHEN NOT MATCHED THEN
            INSERT (path, type, mode, size, mtime, symlinkTarget)
            VALUES (@p0, @p1, @p2, @p3, @p4, @p5);
        `,
          {
            p0: destPrefixed,
            p1: srcEntry.type,
            p2: srcEntry.mode,
            p3: srcEntry.size,
            p4: Date.now(),
            p5: srcEntry.symlinkTarget,
          },
        );

        if (srcEntry.type === 'file') {
          const chunks = rowsOf(
            chunkRow,
            await transaction.query(
              `SELECT chunkIndex, data FROM ${this.#t('fs_chunks')} WHERE path = @p0`,
              { p0: srcPrefixed },
            ),
          );

          await transaction.query(
            `DELETE FROM ${this.#t('fs_chunks')} WHERE path = @p0`,
            { p0: destPrefixed },
          );

          for (const chunk of chunks) {
            await transaction.query(
              `INSERT INTO ${this.#t('fs_chunks')} (path, chunkIndex, data) VALUES (@p0, @p1, @p2)`,
              { p0: destPrefixed, p1: chunk.chunkIndex, p2: chunk.data },
            );
          }
        }
      }
    });
  }

  async mv(src: string, dest: string): Promise<void> {
    const srcNormalized = this.#normalizePath(src);
    const destNormalized = this.#normalizePath(dest);
    const srcPrefixed = this.#prefixPath(srcNormalized);
    const destPrefixed = this.#prefixPath(destNormalized);

    const srcEntry = rowsOf(
      entryRow,
      await this.#query(
        `SELECT * FROM ${this.#t('fs_entries')} WHERE path = @p0`,
        [srcPrefixed],
      ),
    ).at(0);

    if (!srcEntry) {
      throw new Error(`ENOENT: no such file or directory: ${src}`);
    }

    if (srcPrefixed === destPrefixed) {
      return;
    }

    await this.#useTransaction(async (transaction) => {
      await this.#ensureParentExists(destPrefixed, transaction);

      if (srcEntry.type === 'directory') {
        const allEntries = rowsOf(
          entryRow,
          await transaction.query(
            `SELECT * FROM ${this.#t('fs_entries')} WHERE path = @p0 OR path LIKE @p0 + '/%' ORDER BY path DESC`,
            { p0: srcPrefixed },
          ),
        );

        await transaction.query(
          `DELETE FROM ${this.#t('fs_entries')} WHERE path = @dp0 OR path LIKE @dp0 + '/%'`,
          { dp0: destPrefixed },
        );

        for (const entry of allEntries.toReversed()) {
          const relativePath = path.posix.relative(srcPrefixed, entry.path);
          const newPath = path.posix.join(destPrefixed, relativePath);

          await transaction.query(
            `
            MERGE ${this.#t('fs_entries')} AS target
            USING (SELECT @p0 AS path) AS source
            ON target.path = source.path
            WHEN MATCHED THEN
              UPDATE SET type = @p1, mode = @p2, size = @p3, mtime = @p4, symlinkTarget = @p5
            WHEN NOT MATCHED THEN
              INSERT (path, type, mode, size, mtime, symlinkTarget)
              VALUES (@p0, @p1, @p2, @p3, @p4, @p5);
          `,
            {
              p0: newPath,
              p1: entry.type,
              p2: entry.mode,
              p3: entry.size,
              p4: Date.now(),
              p5: entry.symlinkTarget,
            },
          );

          if (entry.type === 'file') {
            await transaction.query(
              `DELETE FROM ${this.#t('fs_chunks')} WHERE path = @p0`,
              { p0: newPath },
            );

            const chunks = rowsOf(
              chunkRow,
              await transaction.query(
                `SELECT chunkIndex, data FROM ${this.#t('fs_chunks')} WHERE path = @p0`,
                { p0: entry.path },
              ),
            );

            for (const chunk of chunks) {
              await transaction.query(
                `INSERT INTO ${this.#t('fs_chunks')} (path, chunkIndex, data) VALUES (@p0, @p1, @p2)`,
                { p0: newPath, p1: chunk.chunkIndex, p2: chunk.data },
              );
            }
          }
        }

        await transaction.query(
          `DELETE FROM ${this.#t('fs_entries')} WHERE path = @p0 OR path LIKE @p0 + '/%'`,
          { p0: srcPrefixed },
        );
      } else {
        await transaction.query(
          `
          MERGE ${this.#t('fs_entries')} AS target
          USING (SELECT @p0 AS path) AS source
          ON target.path = source.path
          WHEN MATCHED THEN
            UPDATE SET type = @p1, mode = @p2, size = @p3, mtime = @p4, symlinkTarget = @p5
          WHEN NOT MATCHED THEN
            INSERT (path, type, mode, size, mtime, symlinkTarget)
            VALUES (@p0, @p1, @p2, @p3, @p4, @p5);
        `,
          {
            p0: destPrefixed,
            p1: srcEntry.type,
            p2: srcEntry.mode,
            p3: srcEntry.size,
            p4: Date.now(),
            p5: srcEntry.symlinkTarget,
          },
        );

        if (srcEntry.type === 'file') {
          await transaction.query(
            `DELETE FROM ${this.#t('fs_chunks')} WHERE path = @p0`,
            { p0: destPrefixed },
          );

          const chunks = rowsOf(
            chunkRow,
            await transaction.query(
              `SELECT chunkIndex, data FROM ${this.#t('fs_chunks')} WHERE path = @p0`,
              { p0: srcPrefixed },
            ),
          );

          for (const chunk of chunks) {
            await transaction.query(
              `INSERT INTO ${this.#t('fs_chunks')} (path, chunkIndex, data) VALUES (@p0, @p1, @p2)`,
              { p0: destPrefixed, p1: chunk.chunkIndex, p2: chunk.data },
            );
          }
        }

        await transaction.query(
          `DELETE FROM ${this.#t('fs_entries')} WHERE path = @p0`,
          { p0: srcPrefixed },
        );
      }
    });
  }

  resolvePath(base: string, relativePath: string): string {
    return path.posix.resolve(base, relativePath);
  }

  getAllPaths(): string[] {
    throw new Error(
      'getAllPaths() is not supported in MssqlFs - use getAllPathsAsync() instead',
    );
  }

  async getAllPathsAsync(): Promise<string[]> {
    const rows = rowsOf(
      pathRow,
      await this.#query(
        `SELECT path FROM ${this.#t('fs_entries')} ORDER BY path`,
      ),
    );
    return rows.map((row) => row.path);
  }

  async realpath(filePath: string): Promise<string> {
    const normalized = this.#normalizePath(filePath);
    const prefixed = this.#prefixPath(normalized);
    const resolved = await this.#resolveSymlink(prefixed);

    const rows = rowsOf(
      existsRow,
      await this.#query(
        `SELECT CASE WHEN EXISTS(SELECT 1 FROM ${this.#t('fs_entries')} WHERE path = @p0) THEN 1 ELSE 0 END as [exists]`,
        [resolved],
      ),
    );
    if (rows[0].exists !== 1) {
      throw new Error(`ENOENT: no such file or directory: ${filePath}`);
    }

    return this.#unprefixPath(resolved);
  }

  async utimes(filePath: string, _atime: Date, mtime: Date): Promise<void> {
    const normalized = this.#normalizePath(filePath);
    const prefixed = this.#prefixPath(normalized);
    const resolved = await this.#resolveSymlink(prefixed);

    const updated = await this.#query(
      `UPDATE ${this.#t('fs_entries')} SET mtime = @p0 OUTPUT INSERTED.path WHERE path = @p1`,
      [mtime.getTime(), resolved],
    );

    if (updated.length === 0) {
      throw new Error(`ENOENT: no such file or directory: ${filePath}`);
    }
  }

  async chmod(filePath: string, mode: number): Promise<void> {
    const normalized = this.#normalizePath(filePath);
    const prefixed = this.#prefixPath(normalized);

    const updated = await this.#query(
      `UPDATE ${this.#t('fs_entries')} SET mode = @p0 OUTPUT INSERTED.path WHERE path = @p1`,
      [mode, prefixed],
    );

    if (updated.length === 0) {
      throw new Error(`ENOENT: no such file or directory: ${filePath}`);
    }
  }

  async symlink(target: string, linkPath: string): Promise<void> {
    const normalized = this.#normalizePath(linkPath);
    const prefixed = this.#prefixPath(normalized);

    const existingRows = rowsOf(
      existsRow,
      await this.#query(
        `SELECT CASE WHEN EXISTS(SELECT 1 FROM ${this.#t('fs_entries')} WHERE path = @p0) THEN 1 ELSE 0 END as [exists]`,
        [prefixed],
      ),
    );
    if (existingRows[0].exists === 1) {
      throw new Error(`EEXIST: file already exists: ${linkPath}`);
    }

    await this.#useTransaction(async (transaction) => {
      await this.#ensureParentExists(prefixed, transaction);

      await transaction.query(
        `INSERT INTO ${this.#t('fs_entries')} (path, type, mode, size, mtime, symlinkTarget)
         VALUES (@p0, 'symlink', 511, 0, @p1, @p2)`,
        { p0: prefixed, p1: Date.now(), p2: target },
      );
    });
  }

  async link(existingPath: string, newPath: string): Promise<void> {
    const srcNormalized = this.#normalizePath(existingPath);
    const destNormalized = this.#normalizePath(newPath);
    const srcPrefixed = this.#prefixPath(srcNormalized);
    const destPrefixed = this.#prefixPath(destNormalized);

    const srcEntry = rowsOf(
      entryRow,
      await this.#query(
        `SELECT * FROM ${this.#t('fs_entries')} WHERE path = @p0`,
        [srcPrefixed],
      ),
    ).at(0);

    if (!srcEntry) {
      throw new Error(`ENOENT: no such file or directory: ${existingPath}`);
    }

    if (srcEntry.type !== 'file') {
      throw new Error(`link: not supported for directories: ${existingPath}`);
    }

    const existingRows = rowsOf(
      existsRow,
      await this.#query(
        `SELECT CASE WHEN EXISTS(SELECT 1 FROM ${this.#t('fs_entries')} WHERE path = @p0) THEN 1 ELSE 0 END as [exists]`,
        [destPrefixed],
      ),
    );
    if (existingRows[0].exists === 1) {
      throw new Error(`EEXIST: file already exists: ${newPath}`);
    }

    await this.#useTransaction(async (transaction) => {
      await this.#ensureParentExists(destPrefixed, transaction);

      await transaction.query(
        `INSERT INTO ${this.#t('fs_entries')} (path, type, mode, size, mtime)
         VALUES (@p0, 'file', @p1, @p2, @p3)`,
        {
          p0: destPrefixed,
          p1: srcEntry.mode,
          p2: srcEntry.size,
          p3: Date.now(),
        },
      );

      const chunks = rowsOf(
        chunkRow,
        await transaction.query(
          `SELECT chunkIndex, data FROM ${this.#t('fs_chunks')} WHERE path = @p0`,
          { p0: srcPrefixed },
        ),
      );

      for (const chunk of chunks) {
        await transaction.query(
          `INSERT INTO ${this.#t('fs_chunks')} (path, chunkIndex, data) VALUES (@p0, @p1, @p2)`,
          { p0: destPrefixed, p1: chunk.chunkIndex, p2: chunk.data },
        );
      }
    });
  }

  async readlink(linkPath: string): Promise<string> {
    const normalized = this.#normalizePath(linkPath);
    const prefixed = this.#prefixPath(normalized);

    const entry = rowsOf(
      linkRow,
      await this.#query(
        `SELECT type, symlinkTarget FROM ${this.#t('fs_entries')} WHERE path = @p0`,
        [prefixed],
      ),
    ).at(0);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory: ${linkPath}`);
    }

    if (entry.type !== 'symlink') {
      throw new Error(`readlink: not a symbolic link: ${linkPath}`);
    }

    return entry.symlinkTarget;
  }
}
