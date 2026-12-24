import assert from 'node:assert/strict';
import { z } from 'zod';

/** The owner events of a GET /events response, one per SSE data frame, until the stream ends. */
export async function* ownerEvents(
  response: Response,
): AsyncGenerator<Record<string, unknown>, undefined> {
  assert.ok(response.body);
  let buffered = '';
  for await (const chunk of response.body.pipeThrough(
    new TextDecoderStream(),
  )) {
    buffered += chunk;
    const frames = buffered.split('\n\n');
    buffered = frames.pop() ?? '';
    for (const frame of frames) {
      if (frame.startsWith('data: ')) {
        yield z
          .record(z.string(), z.unknown())
          .parse(JSON.parse(frame.slice('data: '.length)));
      }
    }
  }
  return undefined;
}
