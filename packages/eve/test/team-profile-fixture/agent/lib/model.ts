import {
  commandAnswer,
  handedMail,
  latestInput,
  scriptedModel,
  text,
} from '@deepagents/eve-testing/model';

/**
 * A scripted model that names itself, by the latest input: `whoami` replies
 * the model's id, the profile instructions (`<role>` system messages) and the
 * tools it was offered, with `spawn_agent`'s description; the command
 * protocol's `CMD <tool> <json>` and `RESULT <output>`; `inbox` replies the
 * mail envelopes handed to this turn, joined by `|`.
 */
export function scripted(modelId: string) {
  return scriptedModel({
    modelId,
    answer: (call) => {
      const command = commandAnswer(call);
      if (command !== undefined) return command;
      const { prompt, tools = [] } = call;
      const input = latestInput(prompt);
      if (input === 'whoami') {
        return text(
          JSON.stringify({
            model: modelId,
            instructions: prompt.flatMap((message) =>
              message.role === 'system' && message.content.startsWith('<role>')
                ? [message.content]
                : [],
            ),
            tools: tools.map((offered) => offered.name).sort(),
            spawn: tools.flatMap((offered) =>
              offered.type === 'function' && offered.name === 'spawn_agent'
                ? [offered.description]
                : [],
            )[0],
          }),
        );
      }
      if (input === 'inbox') {
        return text(
          handedMail(prompt)
            .map((envelope) => envelope.text)
            .join('|') || 'empty',
        );
      }
      return text('ok');
    },
  });
}
