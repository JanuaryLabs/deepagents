import { EventEmitter, once } from 'node:events';
import { type TestContext, getTestContext } from 'node:test';

/**
 * Records the process warnings that the test `t` emits from its construction
 * until it is disposed, as pytest's WarningsRecorder records a test's
 * warnings.
 *
 * The tests of a file run at the same time (ADR 0026 of @zukhruf/nx), and
 * every test's warnings reach process.on('warning'): a listener without a
 * check recorded the warnings of every test beside it, and
 * `once(process, 'warning')` took the warning of whichever test emitted first
 * (#6864). Node emits a warning on a process.nextTick in the async context of
 * its emitter, so getTestContext() names the test that emitted it.
 */
export class WarningsRecorder implements Disposable {
  /** The test's warnings, in the order they were emitted. */
  readonly list: Error[] = [];
  readonly #t: TestContext;
  readonly #recorded = new EventEmitter();
  readonly #listener = (warning: Error) => {
    if (getTestContext() !== this.#t) return;
    this.list.push(warning);
    this.#recorded.emit('warning', warning);
  };

  constructor(t: TestContext) {
    this.#t = t;
    process.on('warning', this.#listener);
  }

  /** The first warning recorded, once the test emits it; rejects when the test ends first. */
  async first(): Promise<Error> {
    const [recorded] = this.list;
    if (recorded) return recorded;
    const [warning] = await once(this.#recorded, 'warning', {
      signal: this.#t.signal,
    });
    return warning;
  }

  [Symbol.dispose](): void {
    process.off('warning', this.#listener);
  }
}
