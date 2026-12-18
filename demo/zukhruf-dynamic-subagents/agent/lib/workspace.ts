import bash from 'eve/tools/bash';
import readFile from 'eve/tools/read_file';
import writeFile from 'eve/tools/write_file';
import { realpathSync, statSync } from 'node:fs';
import { parse } from 'node:path';

import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

import dockerfile from '../../Dockerfile?raw';

/** Every agent's tools over its sandbox. */
export const tools = { bash, read_file: readFile, write_file: writeFile };

/**
 * One Docker container per session, each with the server's
 * `DYNAMIC_SUBAGENTS_WORKSPACE` mounted read-write at `/agent/workspace`. The
 * directory is read when a session's container is created, since `eve build`
 * runs this module without one.
 */
export const workspace = new DockerSandboxEnvironment({
  namespace: 'zukhruf-dynamic-subagents',
  dockerfile,
  workdir: '/agent',
  container: {
    HostConfig: {
      Memory: 1024 ** 3,
      NanoCpus: 2e9,
      SecurityOpt: ['no-new-privileges'],
    },
  },
  volumes: () => [
    {
      type: 'bind',
      hostPath: existingDirectory(process.env.DYNAMIC_SUBAGENTS_WORKSPACE),
      containerPath: '/agent/workspace',
      readOnly: false,
    },
  ],
});

function existingDirectory(value: string | undefined): string {
  if (value === undefined) {
    throw new Error('DYNAMIC_SUBAGENTS_WORKSPACE is required');
  }
  const directory = realpathSync(value);
  if (!statSync(directory).isDirectory()) {
    throw new Error('DYNAMIC_SUBAGENTS_WORKSPACE must be a directory');
  }
  if (directory === parse(directory).root) {
    throw new Error(
      'DYNAMIC_SUBAGENTS_WORKSPACE cannot be the filesystem root',
    );
  }
  return directory;
}
