/**
 * Throws unless `value` is a plain SQL identifier (a letter or `_`, then
 * letters, digits or `_`), the only names the stores quote into DDL and
 * queries.
 */
export function assertSqlIdentifier(value: string, label: string): void {
  if (!/^[a-zA-Z_]\w*$/.test(value)) {
    throw new Error(`Invalid ${label} name: "${value}"`);
  }
}
