/** Whether an adapter's options hold an execute function. A JavaScript host can pass none. */
export function hasExecute(
  options: { execute?: unknown } | null | undefined,
): boolean {
  return typeof options?.execute === 'function';
}
