import { z } from 'zod';

/**
 * What every tool, a declaration's `providerOptions` and a plugin's
 * `telemetry` get about the turn they run in. A tool declares the part it
 * reads as its AI SDK `contextSchema`, such as
 * `turnContextSchema.pick({ conversation: true })`.
 */
export const turnContextSchema = z.object({
  conversation: z.object({ chatId: z.string(), userId: z.string() }),
  /** Root conversation id of this agent tree, which is the session id per-conversation plugin state is scoped by. */
  treeId: z.string(),
  streamId: z.string(),
  agentName: z.string(),
  agentPath: z.string(),
});

export type TurnContext = z.infer<typeof turnContextSchema>;
