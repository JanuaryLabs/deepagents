import { openai } from '@ai-sdk/openai';
import { open } from '@zukhruf/sqlite-open';

import { input, printer } from '@deepagents/agent';

import { agent } from './agent.ts';
import { chat } from './chat.ts';
import { ContextEngine } from './engine.ts';
import { user } from './fragments/message/user.ts';
import { afterTurn, once, or, reminder } from './fragments/reminders/index.ts';
import { createBashTool } from './sandbox/bash-tool.ts';
import {
  MICROSANDBOX_DEFAULT_DESTINATION,
  createMicrosandboxSandbox,
} from './sandbox/microsandbox-sandbox.ts';
import { SqliteContextStore } from './store/sqlite.store.ts';
import { createFileTelemetry } from './telemetry/file/file-telemetry.ts';

await using backend = await createMicrosandboxSandbox({
  configure: (builder) => builder.image('node:lts-alpine'),
});
const sandbox = await createBashTool({
  sandbox: backend,
  workingDirectory: MICROSANDBOX_DEFAULT_DESTINATION,
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.once(signal, () => {
    backend[Symbol.asyncDispose]().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      },
    );
  });
}

using db = open('./demo-context.sqlite');
SqliteContextStore.declaration.apply(db, { rows: 'keep' });
SqliteContextStore.searchDeclaration.apply(db, { rows: 'replace' });

const context = new ContextEngine({
  chatId: 'demo-chat',
  userId: 'demo-user',
  store: new SqliteContextStore(db),
});
context.set(
  reminder('make sure to list learn about available file system tools', {
    when: or(afterTurn(1), once('just-once')),
    target: 'tool-output',
  }),
);

const ai = agent({
  name: 'Assistant',
  model: openai('gpt-5.6-luna'),
  context,
  sandbox,
  telemetry: {
    integrations: createFileTelemetry({
      path: './telemetry.json',
      clock: globalThis,
    }),
  },
});

async function* prompts() {
  yield 'List the files in /tmp using bash, then tell me your name.';
  while (true) yield await input();
}

for await (const text of prompts()) {
  console.log('Turn: ', await context.getTurnCount());
  await context.continue(user(text));
  const stream = await chat(ai);
  await printer.readableStream(stream);
}
