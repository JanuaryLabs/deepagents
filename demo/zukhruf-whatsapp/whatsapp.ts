import { Client, type ClientSession } from 'eve/client';
import { calls, emptySessionView, foldEvents } from 'eve/events';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { replyToGroupInput } from './agent/lib/reply-to-group.ts';

export interface WhatsAppMessage {
  id: string;
  author: string;
  content: string;
}

export interface WhatsAppGroupOptions {
  /** The eve server that runs the app in `agent/`. */
  baseUrl: string;
  /** The operator credentials the app's channels admit. */
  credentials: { username: string; password: string };
  /** The members' names, each one of the app's participants. */
  participants: readonly string[];
  onMessage?: (message: WhatsAppMessage) => void | Promise<void>;
}

const HUMAN_AUTHOR = 'user';

const receipt = z.object({ sessionId: z.string(), deliveryId: z.string() });

/**
 * A WhatsApp-style group host: each new public message wakes every other
 * member concurrently. Each member of the group is the eve session at its own
 * whatsapp address. A member is publicly silent unless it calls
 * `reply_to_group`, which the host reads from the member's session stream;
 * ordinary assistant text remains private to that member.
 */
export class WhatsAppGroup implements AsyncDisposable {
  readonly #options: WhatsAppGroupOptions;
  readonly #client: Client;
  readonly #group = randomUUID();
  /** Ends each member's session once the group closes. */
  readonly #resources = new AsyncDisposableStack();
  readonly #members = new Set<string>();
  readonly #messages: WhatsAppMessage[] = [];

  private constructor(options: WhatsAppGroupOptions) {
    this.#options = options;
    this.#client = new Client({
      baseUrl: options.baseUrl,
      auth: { basic: options.credentials },
    });
  }

  static async create(options: WhatsAppGroupOptions): Promise<WhatsAppGroup> {
    validate(options);
    return new WhatsAppGroup(options);
  }

  async send(content: string): Promise<readonly WhatsAppMessage[]> {
    if (this.#resources.disposed) throw new Error('WhatsAppGroup is closed');
    const message = content.trim();
    if (!message) throw new Error('WhatsAppGroup message cannot be empty');

    let pending: WhatsAppMessage[] = [
      { id: randomUUID(), author: HUMAN_AUTHOR, content: message },
    ];
    await this.#publish(pending);

    while (pending.length > 0) {
      const batch = pending;
      const replies = await Promise.all(
        this.#options.participants.map(async (member) => {
          const notifications = batch.filter(({ author }) => author !== member);
          if (notifications.length === 0) return [];
          return this.#notify(member, notification(notifications));
        }),
      );
      pending = replies.flat();
      await this.#publish(pending);
    }

    return this.#messages;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    // A disposed stack ignores a second disposeAsync().
    await this.#resources.disposeAsync();
  }

  /** Delivers a notification to a member's inbox and returns what its turn posted to the group. */
  async #notify(member: string, text: string): Promise<WhatsAppMessage[]> {
    const { username, password } = this.#options.credentials;
    const response = await fetch(
      new URL(
        `/eve/v1/whatsapp/groups/${this.#group}/members/${encodeURIComponent(member)}/messages`,
        this.#options.baseUrl,
      ),
      {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ message: text }),
      },
    );
    if (response.status !== 202) {
      throw new Error(
        `WhatsAppGroup could not notify ${member}: ${response.status} ${await response.text()}`,
      );
    }
    const { sessionId, deliveryId } = receipt.parse(await response.json());
    const session = this.#client.sessions.attach(sessionId);
    if (!this.#members.has(member)) {
      this.#members.add(member);
      this.#resources.defer(async () => {
        await session.end({ reason: 'The group closed.' });
      });
    }

    const turnId = await settledTurn(session, deliveryId);
    if (turnId === undefined) return [];
    const { events } = await session.snapshot();
    const view = foldEvents(emptySessionView(), events);
    return calls(view, { name: 'reply_to_group', turnId }).flatMap((call) =>
      call.state === 'completed'
        ? [
            {
              id: call.callId,
              author: member,
              content: replyToGroupInput.parse(call.input).message,
            },
          ]
        : [],
    );
  }

  async #publish(messages: WhatsAppMessage[]): Promise<void> {
    for (const message of messages) {
      this.#messages.push(message);
      await this.#options.onMessage?.(message);
    }
  }
}

/** The turn that answered the delivery, read from the session stream once the delivery settles. */
async function settledTurn(
  session: ClientSession,
  deliveryId: string,
): Promise<string | undefined> {
  for await (const event of session.stream()) {
    if (
      event.type === 'delivery.settled' &&
      event.data.deliveryId === deliveryId
    ) {
      return event.data.turnId;
    }
  }
  throw new Error(
    `The stream of session ${session.id} ended before delivery ${deliveryId} settled`,
  );
}

function notification(messages: WhatsAppMessage[]): string {
  return [
    'New WhatsApp group messages:',
    '',
    ...messages.flatMap(({ author, content }) => [`${author}:`, content, '']),
    'Reply only through reply_to_group when you have something useful to add.',
  ].join('\n');
}

function validate(options: WhatsAppGroupOptions): void {
  if (options.participants.length === 0) {
    throw new Error('WhatsAppGroup requires at least one participant');
  }
  const names = new Set<string>();
  for (const name of options.participants) {
    if (!name.trim() || name !== name.trim()) {
      throw new Error(
        'WhatsAppGroup participant names must be non-empty and unpadded',
      );
    }
    if (name === HUMAN_AUTHOR) {
      throw new Error(
        `WhatsAppGroup participant name "${HUMAN_AUTHOR}" is reserved for the human author`,
      );
    }
    if (names.has(name)) {
      throw new Error(`WhatsAppGroup participant name "${name}" is duplicated`);
    }
    names.add(name);
  }
}
