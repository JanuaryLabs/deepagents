import { z } from 'zod';

/** The input of `reply_to_group`: the tool takes it from the model, the group host reads it back from the session stream. */
export const replyToGroupInput = z.object({
  message: z.string().trim().min(1),
});
