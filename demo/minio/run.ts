import { pkg } from '@deepagents/sandbox';
import { createDockerSandbox } from '@deepagents/sandbox/docker';
import { withStraceFileChanges } from '@deepagents/sandbox/strace';

import { report, timed } from './profile.ts';

const bucket = process.env.MINIO_BUCKET ?? 'agent-storage';

// The `agent-storage` rclone volume is created by `docker compose up` (its
// driver_opts carry the MinIO config); run.ts just attaches to it.
await using sandbox = await timed('createDockerSandbox', () =>
  createDockerSandbox({
    image: 'alpine:latest',
    installers: [pkg(['strace'])],
    volumes: [
      {
        type: 'volume',
        name: 'agent-storage',
        containerPath: '/workspace/storage',
        readOnly: false,
        lifecycle: 'external',
      },
    ],
  }),
);

const tracked = await timed('withStraceFileChanges', () =>
  withStraceFileChanges(sandbox, {
    include: ['/workspace/storage', '/workspace/storage/**'],
    onFileChanges: (changes) => {
      for (const change of changes) {
        console.log(`[strace] ${change.op} ${change.path}`);
      }
    },
  }),
);

const name = `from-sandbox-${Date.now()}.txt`;
await timed('run (write)', async () =>
  tracked.run({
    command: `echo 'written by the deepagents sandbox' > /workspace/storage/${name}`,
  }),
);

const readback = await timed('run (read)', async () =>
  tracked.run({ command: `cat /workspace/storage/${name}` }),
);
console.log(`[run] readback: ${readback.stdout.trim()}`);
console.log(
  `[run] now an object in MinIO — open http://localhost:9001 -> "${bucket}" -> ${name}`,
);

report();
