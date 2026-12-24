import type { TestContext, getTestContext } from 'node:test';

/**
 * A value that each test sets for itself, as Java's ThreadLocal and .NET's
 * AsyncLocal<T> hold one per thread or async flow. `get(getTestContext())` gives
 * the value of the test that calls it: getTestContext() follows the test's
 * async context into every callback and promise it starts.
 *
 * The tests of a file run at the same time (ADR 0026 of @zukhruf/nx), so a
 * t.mock of a value the whole process shares reached the tests beside it
 * (#6864). A test file replaces such a value once at load by one that reads
 * the calling test's value here, or the real one when `get` gives undefined:
 * outside a test, and in a test that set none.
 */
export class TestLocal<T> {
  readonly #values = new WeakMap<object, T>();

  set(t: TestContext, value: T): void {
    this.#values.set(t, value);
  }

  get(t: ReturnType<typeof getTestContext>): T | undefined {
    return t && this.#values.get(t);
  }
}
