import {
  type Context,
  type Span,
  type TextMapGetter,
  type TextMapPropagator,
  context,
  createContextKey,
  trace,
} from '@opentelemetry/api';

export { recordToolCalls } from './record-tool-calls.ts';

/** The value of each span attribute. */
export type CallerFacts = Readonly<Record<string, string>>;

/** The `_meta` keys that can hold each span attribute; the first match wins. */
export type CallerKeys = Readonly<Record<string, readonly string[]>>;

// The caller chooses the value, and each span of the request stores a copy.
const longestValue = 256;

class Caller {
  // Not baggage: OpenTelemetry sends baggage on to every service that is called.
  static readonly #key = createContextKey('@deepagents/mcp-server.caller');

  readonly facts: CallerFacts;

  constructor(facts: CallerFacts) {
    this.facts = facts;
  }

  static from(ctx: Context): Caller {
    const held = ctx.getValue(Caller.#key);
    return held instanceof Caller ? held : new Caller({});
  }

  into(ctx: Context): Context {
    return ctx.setValue(Caller.#key, this);
  }
}

/** Reads what a client says about itself in the `_meta` of its request. */
export class CallerPropagator implements TextMapPropagator {
  readonly #keys: CallerKeys;

  constructor(keys: CallerKeys) {
    this.#keys = keys;
  }

  inject(): void {}

  extract(ctx: Context, carrier: unknown, getter: TextMapGetter): Context {
    const sent = Object.entries(this.#keys).flatMap(([attribute, keys]) => {
      const value = keys
        .map((key) => getter.get(carrier, key))
        .find(isStorable);
      return value === undefined ? [] : [[attribute, value] as const];
    });
    return new Caller({
      ...Object.fromEntries(sent),
      ...Caller.from(ctx).facts,
    }).into(ctx);
  }

  fields(): string[] {
    return [];
  }
}

/** Writes the facts of the caller on each span at its start. */
export class CallerSpanProcessor {
  onStart(span: Span, parentContext: Context): void {
    span.setAttributes(Caller.from(parentContext).facts);
  }

  onEnd(): void {}

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {}
}

/** Runs `run` with facts that the server knows itself; they win over what the client sends. */
export function withCaller<T>(facts: CallerFacts, run: () => T): T {
  trace.getActiveSpan()?.setAttributes(facts);
  const active = context.active();
  const caller = new Caller({ ...Caller.from(active).facts, ...facts });
  return context.with(caller.into(active), run);
}

function isStorable(value: string | string[] | undefined): value is string {
  return (
    typeof value === 'string' && value !== '' && value.length <= longestValue
  );
}
