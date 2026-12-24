import { type UIMessage, validateUIMessages } from 'ai';
import { z } from 'zod';

const turnBody = z.object({ message: z.unknown() });

/** The user message a POST carried. */
export async function postedMessage<Metadata = unknown>(
  request: Request,
): Promise<UIMessage<Metadata>> {
  const { message } = turnBody.parse(await request.clone().json());
  const [posted] = await validateUIMessages<UIMessage<Metadata>>({
    messages: [message],
  });
  return posted;
}
