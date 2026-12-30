import type {
  HttpInit,
  ModelCompleteRequest,
  ModelCompleteResult,
  Register,
} from 'claude-code';

const TEN_MINUTES = 600_000;

type Call = { readonly id: string; readonly ask: ModelCompleteRequest };

/** What the model call gave, or why Claude Code refused to send it. */
type Reply =
  | ModelCompleteResult
  | {
      readonly isAnswered: false;
      readonly reason: 'refused';
      readonly error: string;
    };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const isCall = (value: unknown): value is Call =>
  isRecord(value) &&
  typeof value['id'] === 'string' &&
  isRecord(value['ask']) &&
  typeof value['ask']['model'] === 'string' &&
  typeof value['ask']['prompt'] === 'string';

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const socketPath = await $.env.get('DEEPAGENTS_CLAUDE_CODE_SOCKET');
    if (socketPath === undefined) return next(e);

    const complete = async (ask: ModelCompleteRequest): Promise<Reply> => {
      try {
        return await $.model.complete({ ...ask, timeoutMs: TEN_MINUTES });
      } catch (error) {
        return { isAnswered: false, reason: 'refused', error: String(error) };
      }
    };
    const fetched = async (path: string, init: HttpInit) => {
      const url = `http://caller/${path}`;
      const response = await $.http.fetch(url, { ...init, socketPath });
      if (!response.ok)
        throw new Error(`${url} answered HTTP ${response.status}`);
      return response;
    };
    const post = (path: string, value: unknown) =>
      fetched(path, { method: 'POST', body: JSON.stringify(value) });

    // The caller ends the session when it hears of a failure. When it cannot
    // hear, it ends a session that asks for no more requests, or it is gone and
    // the session ends with its stdin.
    const failed = new AbortController();
    const giveUp = async (error: unknown) => {
      failed.abort();
      try {
        await post('failed', String(error));
      } catch (unheard) {
        $.ui.log(`claude-code-mod: ${String(error)}, then ${String(unheard)}`, {
          to: 'debug',
        });
      }
    };
    const work = async () => {
      while (!failed.signal.aborted) {
        const { status, text } = await fetched('', { timeoutMs: TEN_MINUTES });
        // The caller had no request for some minutes.
        if (status === 204) continue;
        const call: unknown = JSON.parse(text);
        if (!isCall(call)) throw new TypeError('The call has another shape');
        void complete(call.ask)
          .then((reply) => post(call.id, reply))
          .catch(giveUp);
      }
    };
    // Before the start hooks of other plugins, which can be slow: the caller
    // ends a session that asks for nothing.
    void work().catch(giveUp);
    return next(e);
  });
};
