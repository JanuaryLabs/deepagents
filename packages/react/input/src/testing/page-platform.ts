import { AsyncLocalStorage } from 'node:async_hooks';

const platforms = new AsyncLocalStorage<string>();
const pagePlatform = navigator.platform;

Object.defineProperty(navigator, 'platform', {
  configurable: true,
  get: () => platforms.getStore() ?? pagePlatform,
});

/** Runs `test` on a page whose browser names `platform`; the tests beside it keep their own. */
export function onPlatform<Result>(
  platform: string,
  test: () => Result,
): Result {
  return platforms.run(platform, test);
}
