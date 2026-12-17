import {
  commandAnswer,
  handedMail,
  latestInput,
  scriptedModel,
  text,
  toolCall,
} from '@deepagents/eve-testing/model';

/**
 * The scripted agent, root and children alike, by the latest input: the
 * command protocol's `CMD <tool> <json>` and `RESULT <output>`, but a nap's
 * result replies `napped`; `nap <ms>` naps; `inbox` replies with the mail
 * envelopes handed to this turn, joined by `|`; `echo <text>` replies the text.
 */
export const model = scriptedModel({
  answer: (call) => {
    const last = call.prompt.at(-1);
    if (
      last?.role === 'tool' &&
      last.content.some(
        (part) => part.type === 'tool-result' && part.toolName === 'nap',
      )
    ) {
      return text('napped');
    }
    const command = commandAnswer(call);
    if (command !== undefined) return command;
    const input = latestInput(call.prompt);
    if (input.startsWith('nap ')) {
      return toolCall('nap', { ms: Number(input.slice('nap '.length)) });
    }
    if (input === 'inbox') {
      return text(
        handedMail(call.prompt)
          .map((envelope) => envelope.text)
          .join('|') || 'empty',
      );
    }
    if (input.startsWith('echo ')) return text(input.slice('echo '.length));
    return text('ok');
  },
});
