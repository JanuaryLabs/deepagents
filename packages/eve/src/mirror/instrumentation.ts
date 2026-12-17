import {
  type InstrumentationProvider,
  defineInstrumentation,
} from 'eve/instrumentation';

import type { SessionMirror } from './session-mirror.ts';

/**
 * The mirror's leader in every eve process (ADR 0006: every process runs
 * `run`; one leads), as the default export of a file under
 * `agent/instrumentation/`. eve runs `setup` once per server process before
 * it listens: it opens the mirror, so an open that fails stops eve's startup,
 * and starts `run`. `shutdown`, which eve awaits when the process stops, ends
 * `run`. `mirror` is the host's memoized handle, the one its channel and team
 * use.
 *
 * A `run` that rejects (`RetentionNotDefaultError`) leaves the process
 * without the mirror it serves, so it ends the process as a failed startup
 * does: the error is printed, the exit code is 1, and the process stops
 * gracefully through eve's own SIGTERM path.
 */
export function mirrorInstrumentation(
  mirror: () => Promise<SessionMirror>,
): InstrumentationProvider {
  const stopping = new AbortController();
  let running: Promise<void> | undefined;
  return defineInstrumentation({
    async setup() {
      const opened = await mirror();
      running = opened.run(stopping.signal).catch((error: unknown) => {
        console.error('[@deepagents/eve] The mirror leader stopped:', error);
        process.exitCode = 1;
        process.kill(process.pid, 'SIGTERM');
      });
    },
    async shutdown() {
      stopping.abort();
      await running;
    },
  });
}
