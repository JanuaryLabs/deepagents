import { z } from 'zod';

export const listedAgentStatusSchema = z.union([
  z.enum(['pending_init', 'running', 'interrupted', 'shutdown', 'not_found']),
  z.object({ completed: z.string().nullable() }).strict(),
  z.object({ errored: z.string() }).strict(),
]);

export type ListedAgentStatus = z.infer<typeof listedAgentStatusSchema>;

export const listedAgentSchema = z
  .object({
    agent_name: z.string(),
    agent_status: listedAgentStatusSchema,
  })
  .strict();

export type ListedAgent = z.infer<typeof listedAgentSchema>;
