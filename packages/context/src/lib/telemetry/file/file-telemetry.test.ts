import { createClock } from '@sinonjs/fake-timers';
import { untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import {
  type Telemetry,
  embed,
  generateText,
  isStepCount,
  rerank,
  streamText,
  tool,
} from 'ai';
import {
  MockEmbeddingModelV4,
  MockLanguageModelV4,
  MockRerankingModelV4,
  convertArrayToReadableStream,
} from 'ai/test';
import assert from 'node:assert';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

import { createFileTelemetry } from '@deepagents/context/telemetry/file';

const temporaryFiles = new TemporaryFiles();

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
} as const;

const telemetryRecord = z.object({
  timestamp: z.string(),
  event: z.string(),
  data: z.unknown(),
});

const objectTelemetryRecord = telemetryRecord.extend({
  data: z.record(z.string(), z.unknown()),
});

function createTextModel(text = 'file output'): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider: 'test-provider',
    modelId: 'test-model',
    doGenerate: {
      content: [{ type: 'text', text }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage,
      warnings: [],
    },
  });
}

async function readRecords(path: string) {
  return (await readFile(path, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => objectTelemetryRecord.parse(JSON.parse(line)));
}

/**
 * Runs real AI SDK operations that, together, fire every telemetry callback:
 * a two-step generateText with a tool call, embed, rerank, a
 * streamText aborted before it starts, and a generateText whose model fails.
 */
async function triggerEveryTelemetryCallback(
  telemetry: Telemetry,
): Promise<void> {
  await generateText({
    model: new MockLanguageModelV4({
      doGenerate: [
        {
          content: [
            {
              type: 'tool-call',
              toolCallId: 'echo-call',
              toolName: 'echo',
              input: JSON.stringify({ text: 'tool input' }),
            },
          ],
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage,
          warnings: [],
        },
        {
          content: [{ type: 'text', text: 'final answer' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage,
          warnings: [],
        },
      ],
    }),
    prompt: 'use the tool',
    tools: {
      echo: tool({
        inputSchema: z.object({ text: z.string() }),
        execute: async ({ text }) => ({ echoed: text }),
      }),
    },
    stopWhen: isStepCount(2),
    telemetry: { integrations: telemetry },
  });
  await embed({
    model: new MockEmbeddingModelV4({
      doEmbed: { embeddings: [[0.1, 0.2]], warnings: [] },
    }),
    value: 'embed me',
    telemetry: { integrations: telemetry },
  });
  await rerank({
    model: new MockRerankingModelV4({
      doRerank: async () => ({
        ranking: [{ index: 0, relevanceScore: 0.9 }],
      }),
    }),
    documents: ['only document'],
    query: 'rank me',
    telemetry: { integrations: telemetry },
  });
  await streamText({
    model: new MockLanguageModelV4({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
        ]),
      },
    }),
    prompt: 'aborted before it starts',
    abortSignal: AbortSignal.abort(),
    telemetry: { integrations: telemetry },
  }).consumeStream();
  await assert.rejects(
    generateText({
      model: new MockLanguageModelV4({
        doGenerate: () => Promise.reject(new Error('model failure')),
      }),
      prompt: 'fail',
      maxRetries: 0,
      telemetry: { integrations: telemetry },
    }),
    { message: 'model failure' },
  );
}

describe('createFileTelemetry()', () => {
  it('writes the timestamped generateText lifecycle as JSONL', async () => {
    const timestamp = '2026-07-12T10:00:00.000Z';
    await using directory = await temporaryFiles.directory(
      'deepagents-telemetry-',
    );
    const path = join(directory.path, 'nested', 'ai.jsonl');
    const telemetry = createFileTelemetry({
      path,
      clock: createClock(Date.parse(timestamp)),
    });
    assert.deepStrictEqual(telemetry.traces, {
      path: pathToFileURL(path).href,
    });

    await generateText({
      model: createTextModel(),
      prompt: 'file input',
      telemetry: { integrations: telemetry },
    });

    const records = (await readFile(path, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => telemetryRecord.parse(JSON.parse(line)));
    assert.deepStrictEqual(
      [...new Set(records.map((record) => record.timestamp))],
      [timestamp],
    );
    assert.deepStrictEqual(
      records.map(({ event }) => event),
      [
        'onStart',
        'onStepStart',
        'onLanguageModelCallStart',
        'onLanguageModelCallEnd',
        'onStepEnd',
        'onEnd',
      ],
    );
    assert.match(JSON.stringify(records), /file input/);
    assert.match(JSON.stringify(records), /file output/);
  });

  it('writes no runtime context the host did not include, and no prompt when inputs are not recorded', async () => {
    await using directory = await temporaryFiles.directory(
      'deepagents-telemetry-',
    );
    const path = join(directory.path, 'nested', 'ai.jsonl');
    const telemetry = createFileTelemetry({ path, clock: createClock() });

    await generateText({
      model: createTextModel(),
      prompt: 'SECRET_PROMPT',
      runtimeContext: { private: { secret: 'SECRET_CONTEXT' } },
      telemetry: {
        integrations: telemetry,
        recordInputs: false,
        recordOutputs: false,
      },
    });

    const [{ event, data }] = await readRecords(path);
    assert.strictEqual(event, 'onStart');
    assert.deepStrictEqual(data.runtimeContext, {});
    assert.doesNotMatch(await readFile(path, 'utf8'), /SECRET_/);
  });

  it('writes a step that fails before its result as onStepError, before onError', async () => {
    await using directory = await temporaryFiles.directory(
      'deepagents-telemetry-',
    );
    const path = join(directory.path, 'nested', 'ai.jsonl');
    const telemetry = createFileTelemetry({ path, clock: createClock() });

    await assert.rejects(
      generateText({
        model: new MockLanguageModelV4({
          doGenerate: () => Promise.reject(new Error('provider failure')),
        }),
        prompt: 'fail the step',
        maxRetries: 0,
        telemetry: { integrations: telemetry },
      }),
      { message: 'provider failure' },
    );

    const records = await readRecords(path);
    assert.deepStrictEqual(
      records.map(({ event }) => event),
      [
        'onStart',
        'onStepStart',
        'onLanguageModelCallStart',
        'onStepError',
        'onError',
      ],
    );
    assert.match(
      JSON.stringify(records.find(({ event }) => event === 'onStepError')),
      /provider failure/,
    );
  });

  it('writes every AI SDK telemetry lifecycle callback', async () => {
    await using directory = await temporaryFiles.directory(
      'deepagents-telemetry-',
    );
    const path = join(directory.path, 'nested', 'ai.jsonl');
    const telemetry = createFileTelemetry({ path, clock: createClock() });
    const callbackNames = [
      'onStart',
      'onStepStart',
      'onLanguageModelCallStart',
      'onLanguageModelCallEnd',
      'onToolExecutionStart',
      'onToolExecutionEnd',
      'onStepEnd',
      'onStepError',
      'onEmbedStart',
      'onEmbedEnd',
      'onRerankStart',
      'onRerankEnd',
      'onEnd',
      'onAbort',
      'onError',
    ] as const satisfies readonly (keyof Telemetry)[];

    await triggerEveryTelemetryCallback(telemetry);

    const records = await readRecords(path);
    assert.deepStrictEqual(
      new Set(records.map(({ event }) => event)),
      new Set(callbackNames),
    );
    assert.strictEqual(Object.hasOwn(telemetry, 'onStepFinish'), false);
  });

  it('preserves existing records and serializes concurrent writes', async () => {
    await using directory = await temporaryFiles.directory(
      'deepagents-telemetry-',
    );
    const path = join(directory.path, 'nested', 'ai.jsonl');
    await generateText({
      model: createTextModel(),
      prompt: 'before-restart',
      telemetry: {
        integrations: createFileTelemetry({ path, clock: createClock() }),
      },
    });
    const telemetry = createFileTelemetry({ path, clock: createClock() });

    const model = createTextModel();
    await Promise.all(
      Array.from({ length: 100 }, (_, sequence) =>
        generateText({
          model,
          prompt: `sequence-${sequence}`,
          telemetry: { integrations: telemetry },
        }),
      ),
    );

    const lines = (await readFile(path, 'utf8')).trim().split('\n');
    assert.strictEqual(lines.length, 606);
    const starts = lines
      .map((line) => objectTelemetryRecord.parse(JSON.parse(line)))
      .filter(({ event }) => event === 'onStart');
    assert.strictEqual(starts.length, 101);
    assert.ok(
      starts.some(({ data }) =>
        JSON.stringify(data).includes('before-restart'),
      ),
    );
    assert.deepStrictEqual(
      Array.from(
        { length: 100 },
        (_, sequence) => `sequence-${sequence}`,
      ).filter(
        (prompt) =>
          !starts.some(({ data }) => JSON.stringify(data).includes(prompt)),
      ),
      [],
      'every prompt written before the restart has its onStart line',
    );
  });

  it('reports write failures without rejecting telemetry callbacks', async () => {
    await using directory = await temporaryFiles.directory(
      'deepagents-telemetry-',
    );
    const blockingFile = join(directory.path, 'not-a-directory');
    await writeFile(blockingFile, 'content');
    const errors: unknown[] = [];
    const telemetry = createFileTelemetry({
      clock: createClock(),
      path: join(blockingFile, 'ai.jsonl'),
      onWriteError: (error) => {
        errors.push(error);
      },
    });

    await generateText({
      model: createTextModel(),
      prompt: 'write-error',
      telemetry: { integrations: telemetry },
    });
    assert.ok(errors.length > 0);
    assert.ok(Error.isError(errors[0]));
  });

  it('handles initialization failures before any telemetry event', async (t) => {
    await using directory = await temporaryFiles.directory(
      'deepagents-telemetry-',
    );
    const blockingFile = join(directory.path, 'not-a-directory');
    await writeFile(blockingFile, 'content');
    const { promise: errorReported, resolve: reportError } =
      Promise.withResolvers<unknown>();

    createFileTelemetry({
      clock: createClock(),
      path: join(blockingFile, 'ai.jsonl'),
      onWriteError: (error) => reportError(error),
    });

    const error = await untilAborted(errorReported, t.signal);
    assert.ok(Error.isError(error));
  });
});
