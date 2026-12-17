import type { InterAgentCommunication } from '@deepagents/team';

/**
 * One mail as the model reads it, Codex's envelope.
 *
 * Ledger (#8799, strike 2): the source is
 * `AgentTurnExecutor#renderInterAgentCommunication` in
 * packages/agent/src/runtime/agent-turn-executor.ts; this copy is the same
 * text. ADR 0001 forbids importing the old engine, and both engines stay, so
 * this copy ends only by extraction at a third consumer. Mirror every fix in
 * both copies and name both files in the commit.
 */
export function renderInterAgentCommunication(
  communication: InterAgentCommunication,
): string {
  const recipientPath = communication.metadata?.recipientPath;
  const authorPath = communication.metadata?.authorPath;
  const taskName =
    typeof recipientPath === 'string'
      ? recipientPath
      : communication.recipient.chatId;
  const sender =
    typeof authorPath === 'string' ? authorPath : communication.author.chatId;
  return `Message Type: ${communication.type}\nTask name: ${taskName}\nSender: ${sender}\nPayload:\n${communication.content}`;
}
