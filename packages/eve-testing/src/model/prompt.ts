import type {
  LanguageModelV4Message,
  LanguageModelV4Prompt,
} from '@ai-sdk/provider';

/**
 * How eve's team shows mail to a model, read back from a prompt. The text
 * is `renderInterAgentCommunication`'s in @deepagents/eve
 * (src/team/team-mail-envelope.ts); where mail joins the history is
 * `teamInstructions`' (src/team/team-instructions.ts).
 */

const types = ['MESSAGE', 'NEW_TASK', 'FINAL_ANSWER'] as const;

/** One mail envelope as a model reads it. */
export interface Envelope {
  readonly type: (typeof types)[number];
  readonly taskName: string;
  readonly sender: string;
  /** Everything after `Payload:`, over as many lines as it takes. */
  readonly payload: string;
  /** The envelope as the model read it. */
  readonly text: string;
}

const envelope =
  /^Message Type: (?<type>MESSAGE|NEW_TASK|FINAL_ANSWER)\nTask name: (?<taskName>.*)\nSender: (?<sender>.*)\nPayload:\n(?<payload>[\s\S]*)$/;

/** The joined text parts of a user message; any other message has none. */
export function userText(message: LanguageModelV4Message | undefined): string {
  return message?.role === 'user'
    ? message.content
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('')
    : '';
}

/** An envelope's payload; text that is no envelope is its own payload. */
function payload(text: string): string {
  return envelope.exec(text)?.groups?.payload ?? text;
}

/**
 * Whether a user message is queue-only mail the team handed a model call:
 * MESSAGE or FINAL_ANSWER envelopes, which never start a turn. A NEW_TASK
 * envelope is a turn's input.
 */
function isMail(message: LanguageModelV4Message): boolean {
  return /^Message Type: (?:MESSAGE|FINAL_ANSWER)\n/.test(userText(message));
}

/**
 * Where the turn's input sits: the last user message that is not mail, since
 * mail joins the history ahead of the input on a turn's first model call and
 * after the latest tool result on later ones; -1 when the prompt has none.
 */
export function turnInputAt(prompt: LanguageModelV4Prompt): number {
  return prompt.findLastIndex(
    (message) => message.role === 'user' && !isMail(message),
  );
}

/** The turn's input; a NEW_TASK envelope gives its payload. */
export function turnInput(prompt: LanguageModelV4Prompt): string {
  return payload(userText(prompt[turnInputAt(prompt)]));
}

/** The latest user message, mail included; an envelope gives its payload. */
export function latestInput(prompt: LanguageModelV4Prompt): string {
  return payload(userText(prompt.findLast(({ role }) => role === 'user')));
}

/**
 * Every envelope of the mail the messages hold, in order. One mail message
 * holds the envelopes of one drain, a blank line apart.
 */
export function envelopes(
  messages: readonly LanguageModelV4Message[],
): Envelope[] {
  return messages
    .filter(isMail)
    .flatMap((message) => userText(message).split(/\n\n(?=Message Type: )/))
    .flatMap((text) => {
      const groups = envelope.exec(text)?.groups;
      const type = types.find((known) => known === groups?.type);
      return type === undefined
        ? []
        : [
            {
              type,
              taskName: groups?.taskName ?? '',
              sender: groups?.sender ?? '',
              payload: groups?.payload ?? '',
              text,
            },
          ];
    });
}

/** The envelopes handed to this model call: the mail after its latest assistant or tool message. */
export function handedMail(prompt: LanguageModelV4Prompt): Envelope[] {
  return envelopes(
    prompt.slice(
      prompt.findLastIndex(
        ({ role }) => role === 'assistant' || role === 'tool',
      ) + 1,
    ),
  );
}
