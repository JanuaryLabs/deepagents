import type { Clock } from '@sinonjs/fake-timers';
import { AsyncLocalStorage } from 'node:async_hooks';

// The engine stamps each message with Date.now(), and the temporal reminders
// read the time with new Date(). The tests of a file run at the same time
// (ADR 0026 of @zukhruf/nx), so a process-wide fake Date such as
// mock.timers.enable({ apis: ['Date'] }) gives every test the time of the test
// that set it last, and a second enable throws "Date is already being mocked".
// Here Date.now() and new Date() read the clock of the scope that calls them,
// with each callback and promise started in it, and the real time outside any.
// The same idea as zukhruf's DateFollowsClock (packages/sqlite/queue,
// a3df9bd7), which needs only Date.now.
const clocks = new AsyncLocalStorage<Clock>();
const RealDate = Date;
const realNow = RealDate.now;
RealDate.now = () => clocks.getStore()?.now ?? realNow();
/** The real Date, with the current time read from the scope at each call. */
function dateOfTheScope(): DateConstructor {
  return new Proxy(RealDate, {
    construct(target, args, newTarget) {
      const clock = clocks.getStore();
      const date: unknown = Reflect.construct(
        target,
        clock && args.length === 0 ? [clock.now] : args,
        newTarget,
      );
      if (date instanceof RealDate) return date;
      throw new TypeError('Date constructed no Date');
    },
    // Date() without new ignores its arguments and gives the time as text.
    apply(target) {
      const clock = clocks.getStore();
      return clock ? new target(clock.now).toString() : target();
    },
  });
}
globalThis.Date = dateOfTheScope();

export const DateFollowsClock = {
  run<T>(clock: Clock, scope: () => T): T {
    return clocks.run(clock, scope);
  },
};
