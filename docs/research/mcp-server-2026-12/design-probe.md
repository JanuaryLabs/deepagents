# Does the thin-layer design over `@modelcontextprotocol/server` 2.6.0 hold, in types and at runtime?

Verdict: Mostly yes: 12 of 16 claims hold as written, three hold only in part (R3, R4, R7), and R10 is a cost, now measured. R4 is the serious one: Node's `tracePromise` writes the call's result and error on the event, so the event as designed leaks result text, error messages and client-supplied names. The fix is a few lines. R3 needs a placeholder registration beside the capability, R4 also needs a seventh outcome, and R7 needs the host to write both MCP Apps keys. The layer with one subscriber costs about 1.8 µs a call, against 0.7 for `use` alone. With the small changes below, all probes pass on the in-memory transport and on both protocol eras of `createMcpHandler`.
Inferred: "stdio" was not run; the in-memory transport stands for a long-lived connection. The HTTP rounds call `handler.fetch` in process, with no socket.

Everything ran in the probe's scratch folder on Node 26.15.0, SDK server and client 2.6.0, ext-apps 2.2.0, zod 4.6.7, TypeScript 5.9.3 and 7.1.2. The prototype is `layer.ts` (168 lines).

## Plan

1. T1 to T5: one file that must compile, one where each line must fail. Done.
2. R1 to R9: raw wire recorder, three transports. Done.
3. R10: paired benchmark, 5 processes. Done.
4. R11: published types, and pull 3427 at its head commit. Done.

## Claims

| Claim                                            | Result   | Evidence                                                                                                                                                                                                                                           |
| ------------------------------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1 inference from one literal, any order         | PROVEN   | `types.ok.ts` compiles; `types.bad.ts` E1 (wrong `structuredContent`), E2 and E3 fail on both compilers                                                                                                                                            |
| T2 `description: (c) =>` gets the narrowed type  | PROVEN   | exact-type check in `types.ok.ts`; E4 fails with the unnarrowed rule                                                                                                                                                                               |
| T3 the set infers and guards the base context    | PROVEN   | E10 to E15 fail. A definition that needs more than an explicitly declared base (E16) is refused only because `admit` is a property; as a method it compiles. A rule written for a smaller context joins the set, and the set infers the larger one |
| T4 config derived from the SDK's types           | PROVEN   | `icons`, `_meta`, `scopeChallenge`, `cacheHint` accepted unnamed; typos refused (E8, E9). Tool and prompt configs are not exported and need `Parameters<…>`                                                                                        |
| T5 `#private` classes under `erasableSyntaxOnly` | PROVEN   | compiles, and Node runs the file directly                                                                                                                                                                                                          |
| R1 not admitted equals never existed             | PROVEN   | 33 of 33 answers and 3 of 3 handshakes identical, byte for byte                                                                                                                                                                                    |
| R2 completion side door                          | PROVEN   | "Prompt tips not found", or -32601 when no admitted prompt has a completer; no values                                                                                                                                                              |
| R3 capabilities for an unadmitted kind           | PARTLY   | `registerCapabilities` alone declares it, but `prompts/list` then answers -32601                                                                                                                                                                   |
| R4 outcomes, and nothing private on the event    | PARTLY   | the six outcomes are right; the literal `tracePromise` put `LEAK-result`, `LEAK-error` and `LEAK-name` on the event                                                                                                                                |
| R5 isolation                                     | PROVEN   | 25 and 25 events with no cross-talk; 50 of 50 calls saw their own context, on each transport                                                                                                                                                       |
| R6 `calls.start.bindStore`                       | PROVEN   | the handler's writes are read at `asyncEnd`, for ok, error and not-found                                                                                                                                                                           |
| R7 MCP Apps `_meta`                              | PARTLY   | same bytes when the host writes both keys, different with `ui` only; no pure helper exists                                                                                                                                                         |
| R8 no channel, no middleware                     | PROVEN   | 0 middleware entries, 0 `AsyncLocalStorage` calls; 3 entries with a channel                                                                                                                                                                        |
| R9 `access` throws                               | PROVEN   | HTTP 500 "Internal server error" on both eras; `onerror` gets the same error object                                                                                                                                                                |
| R10 overhead                                     | MEASURED | layer+subscriber p50 19.49 p95 36.61 ; over bare p50 1.76 [1.65..1.90] p95 5.53 ; over use p50 1.12 p95 3.38 (µs)                                                                                                                                  |
| R11 `server.server.use` and pull 3427            | PROVEN   | signature below; the pull is open and unmerged                                                                                                                                                                                                     |

## Smallest changes

- **R3**: declare the capability with `listChanged: false` first, then, for a kind with nobody admitted, register one placeholder and `.remove()` it before connecting. Both are public API. `registerX` keeps a `listChanged` that is already set and otherwise writes `true`, so this also answers "can it avoid `true`": yes. Alternative without a placeholder: the host passes `capabilities: { prompts: { listChanged: false } }` to `new McpServer`; an empty `{}` there turns into `true`.
- **R4, leak**: trace a promise that resolves to nothing. The middleware keeps the real result or error in a local variable, sets `outcome`, and returns or rethrows after `tracePromise` settles. Consequence: `error` never fires; subscribers read `outcome` at `asyncEnd`. The literal design fires `error` for a throwing prompt but not for a throwing tool, because the SDK turns that into a result, so the event was already uneven. Variant that keeps `error`: reject with a constant message-free error and rethrow the real one outside (probed on the channel alone, not in the layer).
- **R4, seventh outcome**: a handler may return `input_required` (ask the user, then call again). Add `input-required`. On the modern era one tool use is then two events, `input-required` and `ok`; on the 2025 era it is one `ok` event with the handler run twice.
- **R7**: the host writes `_meta: { ui: { resourceUri }, 'ui/resourceUri': resourceUri }`. ext-apps exports only `RESOURCE_URI_META_KEY` (`ui/resourceUri`), `RESOURCE_MIME_TYPE` (`text/html;profile=mcp-app`), `EXTENSION_ID`, `getUiCapability`, `registerAppTool` and `registerAppResource` from `/server`. The layer needs no dependency on it. The second key is marked deprecated by ext-apps.
- **R10**: state the measured cost. Of it, about 1.55 µs is paid even when nobody subscribes; one added line, `if (!calls.hasSubscribers) return next(request, mcp)`, cuts it to about 0.5 µs (probed in `short/`, 5 processes; not in the `layer.ts` below).

## Traps for the paper

1. **Two sets on one server.** Every set's middleware sees every call, so each call gives a second, nameless event with outcome `ok`. With one `AsyncLocalStorage` shared by all sets it was worse: a successful call was reported as `invalid-input`. The prototype now has one store per set. The nameless duplicate stays: say "one set with a channel per server".
2. **Items registered on the server without the layer** also give nameless events; their failures can read as `not-found` or `tool-error`.
3. **A subscriber that throws ends the process** (exit 1, after the client got its answer). This is Node's behaviour for `diagnostics_channel`.
4. **No event at all** for refusals before the middleware: a `scopeChallenge` 403 (probed), a throwing `access` and a throwing factory.
5. **`registerAll` must run before `connect`**: afterwards the SDK throws "Cannot register capabilities after connecting to transport".
6. **Some labels are coarse.** `input_required` toward a client without that capability reads `invalid-output`; an invalid resource URI reads `not-found`; a malformed prompt result reads `ok`, because the SDK sends it unchecked.
7. **The `completions` capability varies by caller**: it appears only when an admitted prompt has a completer.
8. **Thrown messages still reach the client word for word** (`LEAK-error` on the wire for tools, prompts and resources). The event is clean; the answer is not.
9. **`access` must be declared as a type guard.** A plain `boolean` or async rule does not compile (E6, E7), which also stops a promise from counting as "admitted".
10. **Resource names on events** need the URI compared as the SDK does, by `new URL(uri).href`; `TEST://r` matches `test://r`. The duplicate check uses the same key.
11. The event object carries a `result` key whose value is `undefined`, written by Node.
12. `handler` takes `(uri, extra)`, so a resource template's variables have no place in this design.

## Findings

| Finding                                                                                                                                                                                                                                                                                                                                                                                            | Evidence                                                                                                           | Proof  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------ |
| Node sets `context.result` and `context.error` on the traced object                                                                                                                                                                                                                                                                                                                                | printed source of `tracePromise` on Node 26.15.0; second source: `r4.out`, "literal design"                        | probed |
| Event order is `start`, `end`, (`error` when it rejects), `asyncStart`, `asyncEnd`                                                                                                                                                                                                                                                                                                                 | `r4.out`                                                                                                           | probed |
| With the change, 54 events (18 cases on 3 transports) hold no client or host text                                                                                                                                                                                                                                                                                                                  | `r4.out`: "events holding client or host text: 0"                                                                  | probed |
| `use(method, middleware: RequestMiddleware<ContextT>): () => void`, marked experimental                                                                                                                                                                                                                                                                                                            | `@modelcontextprotocol/server/dist/index-Bw6eohQt.d.mts:2393`                                                      | read   |
| `RequestMiddleware` is `(request, ctx, next: (request, ctx) => Promise<Result>)`, and returns a result or a promise of one                                                                                                                                                                                                                                                                         | `@modelcontextprotocol/server/dist/index-Bw6eohQt.d.mts:1895`                                                      | read   |
| `registerCapabilities` is a public method of `Server`                                                                                                                                                                                                                                                                                                                                              | `@modelcontextprotocol/server/dist/extension-CgxFc4Af.d.mts:186`                                                   | read   |
| Pull 3427 is open, unmerged and behind main, updated 2026-12-24T08:08Z. It adds `useIncoming` and `useOutgoing` and marks `use` `@deprecated Use useIncoming`; `use` keeps its signature and still works. In `useIncoming`, `next`'s `ctx` becomes optional, so `next(request, ctx)` stays valid. Everything stays experimental. One outside reviewer asked for changes; no maintainer review yet. | [pull 3427](https://github.com/modelcontextprotocol/typescript-sdk/pull/3427), read with `gh api` at head 568f486b | read   |
| The prototype needs eight type assertions, all where a generic schema meets the SDK's overloads                                                                                                                                                                                                                                                                                                    | `layer.ts:57`                                                                                                      | read   |

T4 sources. Exported by the SDK: `ResourceMetadata`, `CacheHint`, `ToolResultFor`, `InputRequiredResult`, `GetPromptResult`, `ReadResourceResult`, `ServerContext`, `StandardSchemaWithJSON`. Through `Parameters<…>`: `registerTool`[1], `registerPrompt`[1], `registerResource`[2]. `Parameters` reads the last overload; for tools and prompts that is the deprecated raw-shape one, which carries the same fields once the schemas are omitted.

## Conflicts

- Cost of a tracing channel: the behaviour report says 0.5 µs a call; this run says 1.8 for the whole layer. Both hold: that one wrapped a handler only, this one adds middleware, an `AsyncLocalStorage` run and one more promise. Bare calls were also slower here (17.7 against 8 to 9 µs) because the recorder serialises each answer, so use the differences, not the totals.

## Not a fit and dead ends

- Registering all items and calling `.disable()` on the unadmitted ones: the SDK's source answers "disabled", not "not found", which reveals the name (read, 2026-12-24).
- Registering all and removing the unadmitted ones: `description(context)` would run with a context the rule refused (unproven, reasoned).

## Terms

- TracingChannel: Node's built-in event emitter for one operation, with `start`, `asyncEnd` and `error`; libraries publish, hosts subscribe.
- `bindStore`: gives every traced call its own `AsyncLocalStorage` value, like a request-scoped variable.
- Protocol era: "legacy" is 2025-11-25 with a handshake; "modern" is 2026-07-28, where each request stands alone.
- Bivariant: TypeScript accepts a method parameter that is too narrow; for a property that holds a function it does not.

## Searched

- Read fully: the SDK's `McpServer` implementation (`mcp-BsZdsxbD.mjs` from its constructor on), its tool, prompt and resource types, ext-apps `/server`, Node's `tracePromise`. Read in part: both prior reports, the `createMcpHandler` flow, the diff of pull 3427.
- Searched and absent: `RequestMiddleware` in the exports of the server's `index.d.mts` (0 matches); a `_meta` builder in the runtime exports of ext-apps `/server` (6 names, listed above).
- The repo's ADRs and backlog were not searched: the brief fixed the design.
- Failed: the first HTTP run also recorded the client's GET (405); the recorder now keeps POST only, and the run was repeated.

## Open

- stdio itself — next probe: the `r4.ts` cases over `StdioServerTransport`.

## File: layer.ts

<!-- prettier-ignore -->
```ts
import { AsyncLocalStorage } from 'node:async_hooks';
import type { TracingChannel } from 'node:diagnostics_channel';
import {
  isInputRequiredResult,
  type CacheHint, type GetPromptResult, type InputRequiredResult, type McpServer, type ReadResourceResult,
  type ResourceMetadata, type ServerContext, type StandardSchemaWithJSON, type ToolResultFor,
} from '@modelcontextprotocol/server';

type Kind = 'tool' | 'prompt' | 'resource';
type Outcome = 'ok' | 'tool-error' | 'error' | 'invalid-input' | 'invalid-output' | 'not-found' | 'input-required';
export type McpCall = { kind: Kind; name?: string; outcome?: Outcome };

type Schema = StandardSchemaWithJSON | undefined;
type Input<S extends Schema> = S extends StandardSchemaWithJSON ? StandardSchemaWithJSON.InferOutput<S> : undefined;
type Rule<Base, Admitted extends Base> = (context: Base) => context is Admitted;
type Extra<Admitted> = { context: Admitted; mcp: ServerContext };
type Answer<T> = T | InputRequiredResult | Promise<T | InputRequiredResult>;
type Own<Base, Admitted extends Base> = { name: string; access: Rule<Base, Admitted>; description?: string | ((context: Admitted) => string) };

// The SDK does not export its tool and prompt config types, so they come from the method (last overload), minus what the layer types itself.
type SdkTool = Omit<Parameters<McpServer['registerTool']>[1], 'inputSchema' | 'outputSchema' | 'description'>;
type SdkPrompt = Omit<Parameters<McpServer['registerPrompt']>[1], 'argsSchema' | 'description'>;
type SdkResource = Omit<Parameters<McpServer['registerResource']>[2], 'description'>;

export type McpServerToolConfig<Base, Admitted extends Base, I extends Schema, O extends Schema> = SdkTool & Own<Base, Admitted> & {
  inputSchema?: I; outputSchema?: O; handler: (input: Input<I>, extra: Extra<Admitted>) => Answer<ToolResultFor<O>>;
};
export type McpServerPromptConfig<Base, Admitted extends Base, A extends Schema> = SdkPrompt & Own<Base, Admitted> & {
  argsSchema?: A; handler: (args: Input<A>, extra: Extra<Admitted>) => Answer<GetPromptResult>;
};
export type McpServerResourceConfig<Base, Admitted extends Base> = SdkResource & Own<Base, Admitted> & {
  uri: string; handler: (uri: URL, extra: Extra<Admitted>) => Answer<ReadResourceResult>;
};

type Watch = <A extends unknown[], R>(handler: (...args: A) => R | Promise<R>) => (...args: A) => R | Promise<R>;
type Register = (server: McpServer, watch: Watch) => void;
const text = <C>(d: string | ((c: C) => string) | undefined, c: C) => (typeof d === 'function' ? d(c) : d);

export abstract class McpServerPrimitive<Base> {
  abstract readonly kind: Kind;
  abstract readonly name: string;
  /** what a request names: the name, or a resource's URI as the SDK compares it */
  abstract readonly key: string;
  // a property, not a method: a method parameter is bivariant, so a wrong base context would pass
  abstract readonly admit: (context: Base) => Register | undefined;
}
export class McpServerTool<Base, Admitted extends Base, I extends Schema = undefined, O extends Schema = undefined> extends McpServerPrimitive<Base> {
  readonly kind = 'tool'; readonly name: string; readonly key: string;
  readonly #config: McpServerToolConfig<Base, Admitted, I, O>;
  constructor(config: McpServerToolConfig<Base, Admitted, I, O>) { super(); this.#config = config; this.name = this.key = config.name; }
  readonly admit = (context: Base): Register | undefined => {
    const { name, access, description, inputSchema, outputSchema, handler, ...sdk } = this.#config;
    if (!access(context)) return undefined;
    const config = { ...sdk, description: text(description, context), ...(outputSchema && { outputSchema }) };
    return (server, watch) => {
      const run = watch((input: Input<I>, mcp: ServerContext) => handler(input, { context, mcp }));
      if (inputSchema) server.registerTool(name, { ...config, inputSchema: inputSchema as StandardSchemaWithJSON }, (input, mcp) => run(input as Input<I>, mcp) as never);
      else server.registerTool(name, config, (mcp: ServerContext) => run(undefined as Input<I>, mcp) as never);
    };
  };
}
export class McpServerPrompt<Base, Admitted extends Base, A extends Schema = undefined> extends McpServerPrimitive<Base> {
  readonly kind = 'prompt'; readonly name: string; readonly key: string;
  readonly #config: McpServerPromptConfig<Base, Admitted, A>;
  constructor(config: McpServerPromptConfig<Base, Admitted, A>) { super(); this.#config = config; this.name = this.key = config.name; }
  readonly admit = (context: Base): Register | undefined => {
    const { name, access, description, argsSchema, handler, ...sdk } = this.#config;
    if (!access(context)) return undefined;
    const config = { ...sdk, description: text(description, context) };
    return (server, watch) => {
      const run = watch((args: Input<A>, mcp: ServerContext) => handler(args, { context, mcp }));
      if (argsSchema) server.registerPrompt(name, { ...config, argsSchema: argsSchema as StandardSchemaWithJSON }, (args, mcp) => run(args as Input<A>, mcp));
      else server.registerPrompt(name, config, (mcp) => run(undefined as Input<A>, mcp));
    };
  };
}
export class McpServerResource<Base, Admitted extends Base> extends McpServerPrimitive<Base> {
  readonly kind = 'resource'; readonly name: string; readonly key: string;
  readonly #config: McpServerResourceConfig<Base, Admitted>;
  constructor(config: McpServerResourceConfig<Base, Admitted>) { super(); this.#config = config; this.name = config.name; this.key = new URL(config.uri).href; }
  readonly admit = (context: Base): Register | undefined => {
    const { name, uri, access, description, handler, ...sdk } = this.#config;
    if (!access(context)) return undefined;
    return (server, watch) => {
      server.registerResource(name, uri, { ...sdk, description: text(description, context) }, watch((url: URL, mcp: ServerContext) => handler(url, { context, mcp })));
    };
  };
}

const METHOD = { tool: 'tools/call', prompt: 'prompts/get', resource: 'resources/read' } as const;
const CAPABILITY = { tool: 'tools', prompt: 'prompts', resource: 'resources' } as const;
const PLACEHOLDER = 'placeholder';
type Mark = { handler?: 'returned' | 'returned-error' | 'threw' };
const isError = (r: object) => 'isError' in r && r.isError === true;

const watchedBy = (marks: AsyncLocalStorage<Mark>): Watch => (handler) => async (...args) => {
  const mark = marks.getStore();
  try {
    const result = await handler(...args);
    if (mark) mark.handler = typeof result === 'object' && result !== null && isError(result) ? 'returned-error' : 'returned';
    return result;
  } catch (error) { if (mark) mark.handler = 'threw'; throw error; }
};

export class McpServerPrimitives<Base> {
  readonly #primitives: readonly McpServerPrimitive<Base>[];
  readonly #calls: TracingChannel<McpCall, McpCall> | undefined;
  // one store per set: a second set on the same server would otherwise replace this set's mark
  readonly #marks = new AsyncLocalStorage<Mark>();
  constructor(primitives: readonly McpServerPrimitive<Base>[], options: { calls?: TracingChannel<McpCall, McpCall> } = {}) {
    const seen = new Set<string>();
    for (const { kind, name, key } of primitives) for (const id of new Set([`${kind} name ${name}`, `${kind} key ${key}`])) {
      if (seen.has(id)) throw new Error(`Duplicate ${id}`);
      seen.add(id);
    }
    this.#primitives = primitives; this.#calls = options.calls;
  }
  registerAll(server: McpServer, context: Base): void {
    const watch: Watch = this.#calls ? watchedBy(this.#marks) : (handler) => handler;
    const admitted = this.#primitives.flatMap((primitive) => { const register = primitive.admit(context); return register ? [{ primitive, register }] : []; });
    for (const kind of new Set(this.#primitives.map((p) => p.kind))) {
      const mine = admitted.filter((a) => a.primitive.kind === kind);
      if (!server.server.getCapabilities()[CAPABILITY[kind]]) server.server.registerCapabilities({ [CAPABILITY[kind]]: { listChanged: false } });
      if (mine.length === 0) this.#serveEmpty(server, kind);
      if (this.#calls) this.#trace(server, kind, new Map(mine.map((a) => [a.primitive.key, a.primitive.name])), this.#calls);
    }
    for (const { register } of admitted) register(server, watch);
  }
  /** a declared capability needs its list and call handlers, which the SDK installs on the first registration only */
  #serveEmpty(server: McpServer, kind: Kind) {
    if (kind === 'tool') server.registerTool(PLACEHOLDER, {}, () => ({ content: [] })).remove();
    else if (kind === 'prompt') server.registerPrompt(PLACEHOLDER, {}, () => ({ messages: [] })).remove();
    else server.registerResource(PLACEHOLDER, 'placeholder:', {}, () => ({ contents: [] })).remove();
  }
  #trace(server: McpServer, kind: Kind, names: Map<string, string>, calls: TracingChannel<McpCall, McpCall>) {
    server.server.use(METHOD[kind], async (request, mcp, next) => {
      const name = names.get(keyOf(kind, request.params));
      const call: McpCall = name === undefined ? { kind } : { kind, name };
      const mark: Mark = {};
      let settle: (() => Awaited<ReturnType<typeof next>>) | undefined;
      // tracePromise writes the promise's value and error on the traced context, so the traced promise carries neither
      await calls.tracePromise(async () => {
        try {
          const result = await this.#marks.run(mark, () => next(request, mcp));
          settle = () => result;
          call.outcome = isInputRequiredResult(result) ? 'input-required' : outcomeOf(mark, name !== undefined, isError(result));
        } catch (error) {
          settle = () => { throw error; };
          call.outcome = outcomeOf(mark, name !== undefined, true);
        }
      }, call);
      return settle!();
    });
  }
}
function keyOf(kind: Kind, params: Record<string, unknown> | undefined): string {
  const raw = kind === 'resource' ? params?.uri : params?.name;
  if (typeof raw !== 'string') return '';
  return kind === 'resource' ? (URL.parse(raw)?.href ?? '') : raw;
}
function outcomeOf(mark: Mark, known: boolean, failed: boolean): Outcome {
  if (mark.handler === 'threw') return 'error';
  if (mark.handler === 'returned-error') return 'tool-error';
  if (mark.handler === 'returned') return failed ? 'invalid-output' : 'ok';
  if (known) return 'invalid-input';
  return failed ? 'not-found' : 'ok'; // 'ok' here: something registered on the server without the layer
}
export type { CacheHint, ResourceMetadata };
```

## File: host.ts

<!-- prettier-ignore -->
```ts
import { completable } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { McpServerPrompt, McpServerResource, McpServerTool } from './layer.ts';
export type Ctx = { user?: { email: string }; level: 'everyone' | 'staff' | 'admin'; db: { id: number } };
export type Staff = Ctx & { user: { email: string } };
export const staff = (c: Ctx): c is Staff => c.level !== 'everyone' && c.user !== undefined;
export const everyone = (c: Ctx): c is Ctx => true;
export const nobody: Ctx = { level: 'everyone', db: { id: 0 } };
export const ana: Ctx = { level: 'staff', user: { email: 'ana@host' }, db: { id: 1 } };
export const whoami = new McpServerTool({
  name: 'whoami', access: staff, title: 'Who am I', description: (c) => `for ${c.user.email}`,
  inputSchema: z.object({ verbose: z.boolean() }), outputSchema: z.object({ email: z.string() }),
  annotations: { readOnlyHint: true }, _meta: { 'x/y': 1 }, icons: [{ src: 'https://x/i.png' }],
  handler: (input, { context }) => ({ structuredContent: { email: context.user.email } }),
});
export const tips = new McpServerPrompt({ name: 'tips', access: staff,
  argsSchema: z.object({ topic: completable(z.string(), () => ['SECRET-TOPIC']) }),
  handler: (args) => ({ messages: [{ role: 'user', content: { type: 'text', text: args.topic } }] }) });
export const cards = new McpServerResource({ name: 'cards', uri: 'ui://app/cards.html', access: staff, mimeType: 'text/html',
  handler: (uri) => ({ contents: [{ uri: uri.href, text: '<p>' }] }) });
```

## File: types.ok.ts

<!-- prettier-ignore -->
```ts
import { McpServer } from '@modelcontextprotocol/server';
import { tracingChannel } from 'node:diagnostics_channel';
import { z } from 'zod';
import { McpServerPrimitives, McpServerPrompt, McpServerResource, McpServerTool, type McpCall } from './layer.ts';
import { cards, everyone, nobody, staff, tips, whoami, type Ctx, type Staff } from './host.ts';
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const same = <A, B>(_: Equal<A, B>) => {};
const i = z.object({ verbose: z.boolean() }), o = z.object({ email: z.string() });
// T1: handler first, access and schemas last
export const reversed = new McpServerTool({
  handler: async (input, { context, mcp }) => { same<typeof input, { verbose: boolean }>(true); same<typeof context, Staff>(true); mcp.mcpReq.signal; return { structuredContent: { email: context.user.email } }; },
  description: (c) => { same<typeof c, Staff>(true); return c.user.email; },
  outputSchema: o, inputSchema: i, access: staff, name: 'r',
});
// T1: method shorthand, rule written inline
export const inline = new McpServerTool({ name: 'x', handler(input, { context }) { same<typeof input, undefined>(true); context.user.email; return { content: [] }; }, access: (c: Ctx): c is Staff => c.user !== undefined });
export const failing = new McpServerTool({ name: 'f', access: everyone, outputSchema: o, handler: () => ({ isError: true, content: [] }) });
export const args = new McpServerPrompt({ handler: (a, { context }) => { same<typeof a, undefined>(true); same<typeof context, Ctx>(true); return { messages: [] }; }, name: 'p', access: everyone });
export const icon = new McpServerPrompt({ name: 'p2', access: everyone, icons: [{ src: 'x' }], _meta: { a: 1 }, title: 't', handler: () => ({ messages: [] }) });
export const hint = new McpServerResource({ name: 'c', uri: 'x://y', access: everyone, cacheHint: { ttlMs: 0, cacheScope: 'private' }, _meta: {}, annotations: { priority: 1 }, icons: [], title: 't', handler: (uri) => ({ contents: [{ uri: uri.href, text: '' }] }) });
export const scoped = new McpServerTool({ name: 's', access: everyone, scopeChallenge: () => undefined, handler: () => ({ content: [] }) });
// T3
const set = new McpServerPrimitives([whoami, tips, cards, reversed], { calls: tracingChannel<McpCall>('t') });
same<typeof set, McpServerPrimitives<Ctx>>(true);
set.registerAll(new McpServer({ name: 'x', version: '1' }), nobody);
// a rule written for a smaller context joins a set of the full one
type Small = Pick<Ctx, 'level'>;
const small = new McpServerTool({ name: 'small', access: (c: Small): c is Small => true, handler: () => ({ content: [] }) });
const mixed = new McpServerPrimitives([small, whoami]);
same<typeof mixed, McpServerPrimitives<Ctx>>(true);
```

## File: types.bad.ts

<!-- prettier-ignore -->
```ts
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { McpServerPrimitives, McpServerResource, McpServerTool } from './layer.ts';
import { everyone, staff, whoami, type Ctx } from './host.ts';
const o = z.object({ email: z.string() });
const server = new McpServer({ name: 'x', version: '1' });
export const wrongOutput = new McpServerTool({ name: 'a', access: staff, outputSchema: o, handler: () => ({ structuredContent: { email: 1 } }) }); // E1
export const noNarrow = new McpServerTool({ name: 'b', access: everyone, handler: (_, { context }) => ({ content: [{ type: 'text', text: context.user.email }] }) }); // E2
export const noInput = new McpServerTool({ name: 'c', access: staff, handler: (input) => ({ content: [], x: input.verbose }) }); // E3
export const descNarrow = new McpServerTool({ name: 'd', access: everyone, description: (c) => c.user.email, handler: () => ({ content: [] }) }); // E4
export const noAccess = new McpServerTool({ name: 'e', handler: () => ({ content: [] }) }); // E5
export const asyncAccess = new McpServerTool({ name: 'f', access: async (c: Ctx) => true, handler: () => ({ content: [] }) }); // E6
export const boolAccess = new McpServerTool({ name: 'g', access: (c: Ctx): boolean => true, handler: () => ({ content: [] }) }); // E7
export const typo = new McpServerTool({ name: 'h', access: staff, titel: 'x', handler: () => ({ content: [] }) }); // E8
export const typoResource = new McpServerResource({ name: 'h', uri: 'x://y', access: staff, mimetype: 'x', handler: () => ({ contents: [] }) }); // E9
type Other = { tenant: string };
const other = new McpServerTool({ name: 'o', access: (c: Other): c is Other => true, handler: () => ({ content: [] }) });
export const mixed = new McpServerPrimitives([whoami, other]); // E10
export const mixedReversed = new McpServerPrimitives([other, whoami]); // E11
export const mixedExplicit = new McpServerPrimitives<Ctx>([whoami, other]); // E12
new McpServerPrimitives([whoami]).registerAll(server, { tenant: 'x' }); // E13
new McpServerPrimitives([whoami]).registerAll(server, { level: 'staff' }); // E14
new McpServerTool({ name: 'z', access: staff, handler: () => ({ content: [] }) }).admit({ tenant: 'x' }); // E15
```

## File: types.more.ts

<!-- prettier-ignore -->
```ts
import { McpServerPrimitives } from './layer.ts';
import { whoami, type Ctx } from './host.ts';
export const tooSmall = new McpServerPrimitives<Pick<Ctx, 'level'>>([whoami]); // E16: whoami needs user and db, the set promises level only
```

## File: tsconfig.json

<!-- prettier-ignore -->
```ts
{"compilerOptions":{"strict":true,"noEmit":true,"module":"nodenext","target":"esnext","lib":["esnext"],"types":["node"],"skipLibCheck":true,"erasableSyntaxOnly":true,"verbatimModuleSyntax":true,"allowImportingTsExtensions":true},"files":["types.ok.ts"]}
```

## File: wire.ts

<!-- prettier-ignore -->
```ts
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
export type Era = 'memory' | 'http-legacy' | 'http-modern';
export const ERAS: Era[] = ['memory', 'http-legacy', 'http-modern'];
/** a client on `build`; wire holds every raw server answer (status + body, or the JSON-RPC message) */
export async function dial(era: Era, build: () => McpServer, onerror: (e: Error) => void = () => {}, capabilities = {}) {
  const wire: string[] = [];
  const client = new Client({ name: 'c', version: '1' }, { capabilities, versionNegotiation: { mode: era === 'http-modern' ? { pin: '2026-07-28' } : 'legacy' } });
  if (era === 'memory') {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const send = b.send.bind(b); b.send = (m, o) => { wire.push(JSON.stringify(m)); return send(m, o); };
    await Promise.all([build().connect(b), client.connect(a)]);
  } else {
    const handler = createMcpHandler(build, { onerror });
    await client.connect(new StreamableHTTPClientTransport(new URL('http://probe.test/mcp'), { fetch: async (url, init) => {
      const r = await handler.fetch(new Request(url, init)); const body = await r.text();
      if (body && init?.method === 'POST') wire.push(`${r.status} ${body.trim()}`);
      return new Response(body || null, { status: r.status, headers: r.headers });
    } }));
  }
  return { client, wire, take: () => wire.splice(0) };
}
export const swallow = (p: Promise<unknown>) => p.then((v) => v, (e) => e);
```

## File: r123.ts

<!-- prettier-ignore -->
```ts
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { McpServerPrimitives, McpServerTool } from './layer.ts';
import { ana, cards, everyone, nobody, tips, whoami, type Ctx } from './host.ts';
import { dial, ERAS, swallow } from './wire.ts';
setTimeout(() => { console.log('TIMEOUT'); process.exit(9); }, 30_000).unref();
const open = new McpServerTool({ name: 'open', access: everyone, handler: () => ({ content: [] }) });
const full = new McpServerPrimitives([open, whoami, tips, cards]);
const build = (set: { registerAll(s: McpServer, c: Ctx): void }, c: Ctx) => () => { const s = new McpServer({ name: 'x', version: '1' }); set.registerAll(s, c); return s; };
const ops = (c: any) => ({
  'tools/list': () => c.listTools(), 'prompts/list': () => c.listPrompts(), 'resources/list': () => c.listResources(), 'templates/list': () => c.listResourceTemplates(),
  'tools/call': () => c.callTool({ name: 'whoami', arguments: { verbose: true } }), 'tools/call bad args': () => c.callTool({ name: 'whoami', arguments: {} }),
  'prompts/get': () => c.getPrompt({ name: 'tips', arguments: { topic: 'a' } }), 'prompts/get bad args': () => c.getPrompt({ name: 'tips' }),
  'resources/read': () => c.readResource({ uri: 'ui://app/cards.html' }),
  'completion/complete': () => c.complete({ ref: { type: 'ref/prompt', name: 'tips' }, argument: { name: 'topic', value: '' } }),
});
// the reference: the same kinds held, with other names, so the three staff items never existed anywhere
import { McpServerPrompt, McpServerResource } from './layer.ts';
import { staff } from './host.ts';
const never = new McpServerPrimitives([open, new McpServerPrompt({ name: 'zz', access: staff, handler: () => ({ messages: [] }) }), new McpServerResource({ name: 'zz', uri: 'zz://zz', access: staff, handler: () => ({ contents: [] }) })]);
for (const era of ERAS) {
  console.log(`\n##### ${era}`);
  const a = await dial(era, build(full, nobody)), b = await dial(era, build(never, nobody)), s = await dial(era, build(full, ana));
  const hello = [a.take(), b.take(), s.take()];
  console.log('handshake, not admitted:', hello[0]![0]);
  console.log('handshake, staff       :', hello[2]![0]);
  console.log('handshake equal to never-existed:', JSON.stringify(hello[0]) === JSON.stringify(hello[1]));
  for (const label of Object.keys(ops(a.client)) as (keyof ReturnType<typeof ops>)[]) {
    await swallow(ops(a.client)[label]()); await swallow(ops(b.client)[label]()); await swallow(ops(s.client)[label]());
    const [x, y, z_] = [a.take().join('\n'), b.take().join('\n'), s.take().join('\n')];
    console.log(`${label.padEnd(20)} same bytes as never-existed: ${x === y && x !== ''}\n    not admitted: ${x.slice(0, 260) || '(no request sent by client)'}\n    staff       : ${z_.slice(0, 200)}`);
  }
}
// R2 with another completable prompt admitted, so the completion handler IS installed
import { completable } from '@modelcontextprotocol/server';
const pub = new McpServerPrompt({ name: 'pub', access: everyone, argsSchema: z.object({ a: completable(z.string(), () => ['public']) }), handler: () => ({ messages: [] }) });
console.log('\n##### R2, completion handler installed by an admitted prompt');
for (const era of ERAS) {
  const c = await dial(era, build(new McpServerPrimitives([pub, tips]), nobody)); c.take();
  for (const [name, arg] of [['pub', 'a'], ['tips', 'topic'], ['nope', 'topic']] as const) { await swallow(c.client.complete({ ref: { type: 'ref/prompt', name }, argument: { name: arg, value: '' } })); console.log(era, name, c.take()[0]); }
}
// R3 alternatives, straight on the SDK
console.log('\n##### R3 on the bare SDK');
const show = async (label: string, make: () => McpServer) => { const c = await dial('memory', make); const caps = c.client.getServerCapabilities(); c.take(); await swallow(c.client.request({ method: 'prompts/list' })); console.log(label.padEnd(52), JSON.stringify(caps), c.take()[0]?.slice(0, 120)); };
const I = { name: 'x', version: '1' };
await show('nothing registered', () => new McpServer(I));
await show('registerCapabilities only', () => { const s = new McpServer(I); s.server.registerCapabilities({ prompts: { listChanged: false } }); return s; });
await show('constructor capabilities {prompts:{listChanged:false}}', () => new McpServer(I, { capabilities: { prompts: { listChanged: false } } }));
await show('constructor capabilities {prompts:{}}', () => new McpServer(I, { capabilities: { prompts: {} } }));
await show('register + remove, no capability first', () => { const s = new McpServer(I); s.registerPrompt('p', {}, () => ({ messages: [] })).remove(); return s; });
await show('registerCapabilities, then register + remove', () => { const s = new McpServer(I); s.server.registerCapabilities({ prompts: { listChanged: false } }); s.registerPrompt('p', {}, () => ({ messages: [] })).remove(); return s; });
{ const s = new McpServer(I); const c = await dial('memory', () => s); try { full.registerAll(s, nobody); console.log('registerAll after connect: accepted'); } catch (e: any) { console.log('registerAll after connect throws:', e.name, e.message); } await c.client.close(); }
for (const dup of [[whoami, whoami], [cards, new McpServerResource({ name: 'other', uri: 'UI://app/cards.html', access: everyone, handler: () => ({ contents: [] }) })], [tips, tips]]) try { new McpServerPrimitives<Ctx>(dup); console.log('dup accepted'); } catch (e: any) { console.log('constructor:', e.message); }
new McpServerPrimitives<Ctx>([open, new McpServerPrompt({ name: 'open', access: everyone, handler: () => ({ messages: [] }) })]); console.log('a tool and a prompt of one name: accepted');
process.exit(0);
```

## File: r4.ts

<!-- prettier-ignore -->
```ts
import { tracingChannel } from 'node:diagnostics_channel';
import { inputRequired, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { McpServerPrimitives, McpServerPrompt, McpServerResource, McpServerTool, type McpCall } from './layer.ts';
import { ana, everyone, nobody, type Ctx } from './host.ts';
import { dial, ERAS, swallow } from './wire.ts';
setTimeout(() => { console.log('TIMEOUT'); process.exit(9); }, 30_000).unref();
const admins = (c: Ctx): c is Ctx => c.level === 'admin';
const access = everyone, a = z.object({ a: z.string() });
const set = [
  new McpServerTool({ name: 'ok', access, inputSchema: a, handler: () => ({ content: [{ type: 'text', text: 'LEAK-result' }] }) }),
  new McpServerTool({ name: 'returns-error', access, handler: () => ({ isError: true, content: [{ type: 'text', text: 'LEAK-result' }] }) }),
  new McpServerTool({ name: 'throws', access, handler: () => { throw new Error('LEAK-error'); } }),
  new McpServerTool({ name: 'badout', access, outputSchema: z.object({ n: z.number() }), handler: () => JSON.parse('{"structuredContent":{"n":"LEAK-result"}}') }),
  new McpServerTool({ name: 'badcontent', access, handler: () => JSON.parse('{"content":[{"type":"LEAK-result"}]}') }),
  new McpServerTool({ name: 'hidden', access: admins, handler: () => ({ content: [] }) }),
  new McpServerTool({ name: 'asks', access, handler: (_, { mcp }) => mcp.mcpReq.inputResponses?.who ? { content: [] } : inputRequired({ inputRequests: { who: inputRequired.elicit({ message: 'LEAK-result', requestedSchema: { type: 'object', properties: {} } }) } }) }),
  new McpServerPrompt({ name: 'p', access, argsSchema: a, handler: () => ({ messages: [] }) }),
  new McpServerPrompt({ name: 'p-throws', access, handler: () => { throw new Error('LEAK-error'); } }),
  new McpServerPrompt({ name: 'p-badout', access, handler: () => JSON.parse('{"messages":"LEAK-result"}') }),
  new McpServerResource({ name: 'r', uri: 'test://r', access, handler: (u) => ({ contents: [{ uri: u.href, text: 'LEAK-result' }] }) }),
  new McpServerResource({ name: 'r-throws', uri: 'test://r-throws', access, handler: () => { throw new Error('LEAK-error'); } }),
];
let leaked = 0;
for (const era of ERAS) {
  const calls = tracingChannel<McpCall>(`r4:${era}`), log: string[] = [];
  const primitives = new McpServerPrimitives(set, { calls });
  const snap = (e: string) => (c: McpCall) => { const s = JSON.stringify(c, (_, v) => (v === undefined ? '(undefined)' : v instanceof Error ? `Error ${v.message}` : v)); if (/LEAK/.test(s) || Object.values(c).some((v) => v !== undefined && typeof v !== 'string')) leaked++; log.push(e === 'asyncEnd' ? `asyncEnd ${s}` : e); };
  calls.subscribe({ start: snap('start'), end: snap('end'), asyncStart: snap('asyncStart'), asyncEnd: snap('asyncEnd'), error: snap('error') });
  const { client: c, take } = await dial(era, () => { const s = new McpServer({ name: 'x', version: '1' }); primitives.registerAll(s, nobody); return s; });
  take();
  console.log(`\n##### ${era}`);
  const t = async (label: string, p: Promise<unknown>) => { const r: any = await swallow(p); await new Promise((r) => setTimeout(r, 5)); const w = take()[0] ?? `(client-side refusal: ${r?.message})`; console.log(`${label.padEnd(24)} ${log.splice(0).join(' ') || 'NO EVENT'}\n    wire ${w.replace(/event: message\ndata: /, '').slice(0, 230)}`); };
  const call = (name: string, args?: any) => c.callTool({ name, arguments: args });
  await t('tool ok', call('ok', { a: 'LEAK-input' }));
  await t('tool returns isError', call('returns-error'));
  await t('tool throws', call('throws'));
  await t('tool invalid input', call('ok', { a: 1 }));
  await t('tool invalid output', call('badout'));
  await t('tool malformed content', call('badcontent'));
  await t('tool unknown', call('LEAK-name'));
  await t('tool not admitted', call('hidden'));
  await t('tool input_required', call('asks'));
  await t('prompt ok', c.getPrompt({ name: 'p', arguments: { a: 'LEAK-input' } }));
  await t('prompt bad arguments', c.getPrompt({ name: 'p' }));
  await t('prompt throws', c.getPrompt({ name: 'p-throws' }));
  await t('prompt malformed result', c.getPrompt({ name: 'p-badout' }));
  await t('prompt unknown', c.getPrompt({ name: 'LEAK-name' }));
  await t('resource ok', c.readResource({ uri: 'TEST://r' }));
  await t('resource throws', c.readResource({ uri: 'test://r-throws' }));
  await t('resource unknown', c.readResource({ uri: 'test://LEAK-name' }));
  await t('resource invalid URI', c.readResource({ uri: 'LEAK name' }));
}
console.log('\nevents holding client or host text:', leaked);

// the design taken literally: tracePromise around next, rejection and all
console.log('\n##### the literal design: calls.tracePromise(() => next(request, mcp), call)');
const lit = tracingChannel<any>('literal'); const ev: string[] = [];
const cap = (e: string) => (c: any) => ev.push(`${e} result=${JSON.stringify(c.result)?.slice(0, 80)} error=${c.error?.message}`);
lit.subscribe({ start: cap('start'), end: cap('end'), asyncStart: cap('asyncStart'), asyncEnd: cap('asyncEnd'), error: cap('error') });
const { client } = await dial('memory', () => { const s = new McpServer({ name: 'x', version: '1' }); new McpServerPrimitives(set).registerAll(s, ana); for (const m of ['tools/call', 'prompts/get'] as const) s.server.use(m, (req, ctx, next) => lit.tracePromise(() => next(req, ctx), { kind: m }) as any); return s; });
for (const [l, p] of [['tool ok', () => client.callTool({ name: 'ok', arguments: { a: 'x' } })], ['tool throws', () => client.callTool({ name: 'throws' })], ['prompt throws', () => client.getPrompt({ name: 'p-throws' })], ['tool unknown', () => client.callTool({ name: 'LEAK-name' })]] as const) { await swallow(p()); console.log(l); for (const e of ev.splice(0)) console.log('   ', e); }
process.exit(0);
```

## File: r5.ts

<!-- prettier-ignore -->
```ts
import { AsyncLocalStorage } from 'node:async_hooks';
import { tracingChannel } from 'node:diagnostics_channel';
import { setTimeout as wait } from 'node:timers/promises';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { inputRequired, McpServer } from '@modelcontextprotocol/server';
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE, RESOURCE_URI_META_KEY } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { McpServerPrimitives, McpServerResource, McpServerTool, type McpCall } from './layer.ts';
import { ana, cards, everyone, staff, tips, whoami, type Ctx } from './host.ts';
import { dial, ERAS, swallow } from './wire.ts';
globalThis.setTimeout(() => { console.log('TIMEOUT'); process.exit(9); }, 40_000).unref();
const I = { name: 'x', version: '1' };
const mount = (p: { registerAll(s: McpServer, c: Ctx): void }, c: () => Ctx) => () => { const s = new McpServer(I); p.registerAll(s, c()); return s; };
const logTo = (calls: ReturnType<typeof tracingChannel<McpCall>>, log: string[]) => calls.subscribe({ start() {}, end() {}, asyncStart() {}, error() { log.push('error-event'); }, asyncEnd(c: any) { log.push(`${c.kind}:${c.name ?? '-'}:${c.outcome}`); } });
const count = (l: string[]) => JSON.stringify(Object.fromEntries(Object.entries(Object.groupBy(l, (x) => x)).map(([k, v]) => [k, v!.length])));

console.log('##### R5a two sets, two channels, two servers');
const one = tracingChannel<McpCall>('one'), two = tracingChannel<McpCall>('two'), l1: string[] = [], l2: string[] = []; logTo(one, l1); logTo(two, l2);
const T = (name: string) => new McpServerTool({ name, access: everyone, handler: async () => { await wait(1); return { content: [] }; } });
const [c1, c2] = [await dial('memory', mount(new McpServerPrimitives([T('a')], { calls: one }), () => ana)), await dial('memory', mount(new McpServerPrimitives([T('b')], { calls: two }), () => ana))];
await Promise.all(Array.from({ length: 50 }, (_, i) => (i % 2 ? c1.client.callTool({ name: 'a' }) : c2.client.callTool({ name: 'b' }))));
console.log('one:', count(l1), ' two:', count(l2));

console.log('##### R5b one set, a server per caller, 50 interleaved calls');
const who = new McpServerTool({ name: 'who', access: staff, inputSchema: z.object({ expect: z.string() }), description: (c) => c.user.email, handler: async ({ expect }, { context }) => { await wait(Math.random() * 5); return { content: [{ type: 'text', text: `${context.user.email === expect}` }] }; } });
const cw = tracingChannel<McpCall>('who'), lw: string[] = []; logTo(cw, lw);
const shared = new McpServerPrimitives([who], { calls: cw });
for (const era of ERAS) {
  const clients = await Promise.all(Array.from({ length: 5 }, (_, i) => dial(era, mount(shared, () => ({ ...ana, user: { email: `u${i}@h` } })))));
  const r = await Promise.all(Array.from({ length: 50 }, (_, i) => clients[i % 5]!.client.callTool({ name: 'who', arguments: { expect: `u${i % 5}@h` } })));
  console.log(era.padEnd(12), 'own context:', r.filter((x) => (x.content[0] as any).text === 'true').length, '/ 50, events', count(lw.splice(0)));
}

console.log('##### R6 bindStore');
type Timing = { t0: number; db: number }; const als = new AsyncLocalStorage<Timing>();
for (const era of ERAS) {
  const calls = tracingChannel<McpCall>(`bind:${era}`); const out: string[] = [];
  calls.start.bindStore(als, () => ({ t0: performance.now(), db: 0 }));
  calls.asyncEnd.subscribe((c: any) => { const s = als.getStore(); out.push(`asyncEnd ${c.name ?? '-'} ${c.outcome} db=${s?.db} ms=${s && performance.now() - s.t0 > 0 ? 'measured' : 'NO STORE'}`); });
  const q = new McpServerTool({ name: 'q', access: everyone, inputSchema: z.object({ n: z.number() }), handler: async ({ n }) => { for (let i = 0; i < n; i++) { await wait(1); als.getStore()!.db++; } return { content: [] }; } });
  const boom = new McpServerTool({ name: 'boom', access: everyone, handler: async () => { await wait(1); als.getStore()!.db = 7; throw new Error('x'); } });
  const { client } = await dial(era, mount(new McpServerPrimitives([q, boom], { calls }), () => ana));
  await Promise.all([1, 2, 3].map((n) => client.callTool({ name: 'q', arguments: { n } }))); await client.callTool({ name: 'boom' }); await swallow(client.callTool({ name: 'gone' }));
  console.log(era.padEnd(12), out.join(' | '), '| outside:', als.getStore());
}

console.log('##### R7 MCP Apps');
const ui = 'ui://app/w.html', cfg = { title: 'W', description: 'd', inputSchema: z.object({ a: z.string() }) }, html = () => ({ contents: [{ uri: ui, mimeType: RESOURCE_MIME_TYPE, text: '<p>' }] });
const app = await dial('memory', () => { const s = new McpServer(I, { capabilities: { tools: { listChanged: false }, resources: { listChanged: false } } }); registerAppTool(s, 'w', { ...cfg, _meta: { ui: { resourceUri: ui } } }, async () => ({ content: [] })); registerAppResource(s, 'w', ui, { _meta: { ui: { prefersBorder: true } } }, async () => html()); return s; });
const via = (meta: Record<string, unknown>) => dial('memory', mount(new McpServerPrimitives([
  new McpServerTool({ name: 'w', access: everyone, ...cfg, _meta: meta, handler: () => ({ content: [] }) }),
  new McpServerResource({ name: 'w', uri: ui, access: everyone, mimeType: RESOURCE_MIME_TYPE, _meta: { ui: { prefersBorder: true } }, handler: html })]), () => ana));
const lists = async (d: Awaited<ReturnType<typeof dial>>) => { d.take(); await d.client.listTools(); await d.client.listResources(); await d.client.readResource({ uri: ui }); return d.take(); };
const A = await lists(app), B = await lists(await via({ ui: { resourceUri: ui }, [RESOURCE_URI_META_KEY]: ui })), C = await lists(await via({ ui: { resourceUri: ui } }));
console.log('ext-apps  :', A[0]!.slice(0, 420)); console.log('layer     :', B[0]!.slice(0, 420)); console.log('tools/list, resources/list, resources/read same bytes, both keys:', A.map((x, i) => x === B[i]).join(' '), '; ui key only:', A.map((x, i) => x === C[i]).join(' ')); console.log(A[1]);

console.log('##### R8 no channel');
{ let run = 0, get = 0; const P = AsyncLocalStorage.prototype as any, r0 = P.run, g0 = P.getStore; P.run = function (...a: any[]) { run++; return r0.apply(this, a); }; P.getStore = function () { get++; return g0.call(this); };
  for (const [l, o] of [['no calls', {}], ['calls', { calls: tracingChannel<McpCall>('r8') }]] as const) { const s = new McpServer(I); new McpServerPrimitives([whoami, tips, cards], o).registerAll(s, ana); const n = (s.server as any)._requestMiddleware.length; const d = await dial('memory', () => s); run = get = 0; await d.client.callTool({ name: 'whoami', arguments: { verbose: true } }); console.log(l.padEnd(9), 'middleware', n, '| AsyncLocalStorage.run', run, 'getStore', get); }
  P.run = r0; P.getStore = g0; }

console.log('##### R9 access throws');
const err = new Error('SECRET rule text'); const bad = new McpServerPrimitives([new McpServerTool({ name: 'z', access: (c: Ctx): c is Ctx => { throw err; }, handler: () => ({ content: [] }) })]);
try { mount(bad, () => ana)(); } catch (e) { console.log('in-memory/stdio: registerAll throws to the host, same error object:', e === err); }
import { createMcpHandler } from '@modelcontextprotocol/server';
{ const seen: unknown[] = []; const h = createMcpHandler(mount(bad, () => ana), { onerror: (e) => seen.push(e) });
  const post = async (l: string, body: any, headers = {}) => { const r = await h.fetch(new Request('http://p.test/', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) })); console.log(l, r.status, await r.text(), '| onerror same object:', seen.splice(0).map((e) => e === err)); };
  await post('legacy', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  await post('modern', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'c', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' }); }

console.log('##### traps');
{ const ca = tracingChannel<McpCall>('ta'), cb = tracingChannel<McpCall>('tb'), la: string[] = [], lb: string[] = []; logTo(ca, la); logTo(cb, lb);
  const d = await dial('memory', () => { const s = new McpServer(I); new McpServerPrimitives([T('a')], { calls: ca }).registerAll(s, ana); new McpServerPrimitives([T('b')], { calls: cb }).registerAll(s, ana); s.registerTool('foreign', {}, () => ({ content: [] })); return s; });
  for (const name of ['a', 'b', 'foreign']) { await d.client.callTool({ name }); console.log(`two sets on ONE server, call ${name}:`, 'set A', la.splice(0).join(), '| set B', lb.splice(0).join()); } }
for (const era of ERAS) { const calls = tracingChannel<McpCall>(`ask:${era}`), l: string[] = []; logTo(calls, l); let runs = 0;
  const asks = new McpServerTool({ name: 'asks', access: everyone, handler: (_, { mcp }) => { runs++; return mcp.mcpReq.inputResponses?.who ? { content: [] } : inputRequired({ inputRequests: { who: inputRequired.elicit({ message: 'm', requestedSchema: { type: 'object', properties: {} } }) } }); } });
  if (era === 'http-legacy') continue;
  const d = await dial(era, mount(new McpServerPrimitives([asks], { calls }), () => ana), undefined, { elicitation: { form: {} } });
  d.client.setRequestHandler('elicitation/create', async () => ({ action: 'accept', content: {} }));
  const r: any = await swallow(d.client.callTool({ name: 'asks' })); console.log(`input_required, capable client, ${era}: handler runs ${runs}, events ${l.join(' ')}, answer ${JSON.stringify(r?.content ?? r?.message)}`); }
{ const calls = tracingChannel<McpCall>('scope'), l: string[] = []; logTo(calls, l);
  const s = new McpServerTool({ name: 's', access: everyone, scopeChallenge: () => ({ scopes: ['w'] }) as any, handler: () => ({ content: [] }) });
  const d = await dial('http-modern', mount(new McpServerPrimitives([s], { calls }), () => ana)); d.take(); const r: any = await swallow(d.client.callTool({ name: 's' })); console.log('scopeChallenge refusal: events', l.length, '| wire', d.take()[0]?.slice(0, 160) ?? r?.message); }
{ // keeping the `error` event: reject the traced promise with a constant error
  const calls = tracingChannel<any>('constant'), l: string[] = []; const S = new Error('call failed'); S.stack = undefined; calls.subscribe({ start() {}, end() {}, asyncStart() {}, error(c: any) { l.push(`error(${c.error.message})`); }, asyncEnd(c: any) { l.push(`asyncEnd(${c.outcome},${c.error?.message})`); } });
  let real: unknown; await swallow(calls.tracePromise(async () => { try { throw new Error('LEAK'); } catch (e) { real = e; throw S; } }, { outcome: 'error' })); console.log('constant-error variant:', l.join(' '), '| real error kept outside:', (real as Error).message); }
process.exit(0);
```

## File: crash.ts

<!-- prettier-ignore -->
```ts
import { tracingChannel } from 'node:diagnostics_channel';
import { McpServer } from '@modelcontextprotocol/server';
import { McpServerPrimitives, McpServerTool } from './layer.ts';
import { ana, everyone } from './host.ts';
import { dial } from './wire.ts';
setTimeout(() => process.exit(9), 5000).unref();
const calls = tracingChannel<any>('crash'); calls.asyncEnd.subscribe(() => { throw new Error('subscriber bug'); });
const d = await dial('memory', () => { const s = new McpServer({ name: 'x', version: '1' }); new McpServerPrimitives([new McpServerTool({ name: 'a', access: everyone, handler: () => ({ content: [] }) })], { calls }).registerAll(s, ana); return s; });
console.log('answer', JSON.stringify(await d.client.callTool({ name: 'a' }))); await new Promise((r) => setTimeout(r, 50)); console.log('process survived');
process.exit(0);
```

## File: bench.ts

<!-- prettier-ignore -->
```ts
// one process, one call of each per round in rotating order, so machine noise hits all alike
import { tracingChannel } from 'node:diagnostics_channel';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { McpServerPrimitives, McpServerTool, type McpCall } from './layer.ts';
import { ana, everyone } from './host.ts';
import { dial } from './wire.ts';
setTimeout(() => { console.log('TIMEOUT'); process.exit(9); }, 60_000).unref();
const cfg = { description: 'x', inputSchema: z.object({ a: z.string() }) }, I = { name: 'x', version: '1' }, seen: Record<string, number> = {};
const hit = (o: string) => { seen[o] = (seen[o] ?? 0) + 1; };
const bare = () => { const s = new McpServer(I); s.registerTool('noop', cfg, async () => ({ content: [] })); return s; };
const layer = (options = {}) => () => { const s = new McpServer(I); new McpServerPrimitives([new McpServerTool({ name: 'noop', access: everyone, ...cfg, handler: async () => ({ content: [] }) })], options).registerAll(s, ana); return s; };
const calls = tracingChannel<McpCall>('bench'), idle = tracingChannel<McpCall>('idle'); calls.asyncEnd.subscribe(() => hit('layer+subscriber'));
const O = { bare, use: () => { const s = bare(); s.server.use('tools/call', async (r, c, next) => { const t = performance.now(); try { return await next(r, c); } finally { performance.now() - t; hit('use'); } }); return s; }, 'layer, no channel': layer(), 'layer, idle channel': layer({ calls: idle }), 'layer+subscriber': layer({ calls }) };
const names = Object.keys(O) as (keyof typeof O)[], WARM = 3000, N = 10_000, L = names.length;
const cs = []; for (const n of names) cs.push((await dial('memory', O[n])));
const d = names.map(() => new Float64Array(N)), req = { name: 'noop', arguments: { a: 'x' } };
for (let i = -WARM; i < N; i++) for (let k = 0; k < L; k++) { const j = (i + WARM + k) % L; const t = performance.now(); await cs[j]!.client.callTool(req); if (i >= 0) d[j]![i] = performance.now() - t; cs[j]!.wire.length = 0; }
const q = (a: Float64Array, p: number) => +(a.toSorted()[Math.floor(a.length * p)]! * 1e3).toFixed(2);
console.log(JSON.stringify({ r: Object.fromEntries(names.map((n, j) => [n, [q(d[j]!, .5), q(d[j]!, .95)]])), seen }));
process.exit(0);
```

## Output: types.out

```
Version 5.9.3
ok-file exit 0
types.bad.ts(7,130): error TS2322: Type 'number' is not assignable to type 'string'.
types.bad.ts(8,138): error TS18048: 'context.user' is possibly 'undefined'.
types.bad.ts(9,109): error TS18048: 'input' is possibly 'undefined'.
types.bad.ts(10,96): error TS18048: 'c.user' is possibly 'undefined'.
types.bad.ts(11,43): error TS2345: Argument of type '{ name: string; handler: () => { content: never[]; }; }' is not assignable to parameter of type 'McpServerToolConfig<unknown, unknown, undefined, undefined>'.
types.bad.ts(12,59): error TS2322: Type '(c: Ctx) => Promise<boolean>' is not assignable to type 'Rule<Ctx, Ctx>'.
types.bad.ts(13,58): error TS2322: Type '(c: Ctx) => boolean' is not assignable to type 'Rule<Ctx, Ctx>'.
types.bad.ts(14,67): error TS2561: Object literal may only specify known properties, but 'titel' does not exist in type 'McpServerToolConfig<Ctx, Staff, undefined, undefined>'. Did you mean to write 'title'?
types.bad.ts(15,93): error TS2561: Object literal may only specify known properties, but 'mimetype' does not exist in type 'McpServerResourceConfig<Ctx, Staff>'. Did you mean to write 'mimeType'?
types.bad.ts(18,55): error TS2322: Type 'McpServerTool<Other, Other, undefined, undefined>' is not assignable to type 'McpServerPrimitive<Ctx>'.
types.bad.ts(19,55): error TS2322: Type 'McpServerTool<Other, Other, undefined, undefined>' is not assignable to type 'McpServerPrimitive<Ctx>'.
types.bad.ts(20,68): error TS2322: Type 'McpServerTool<Other, Other, undefined, undefined>' is not assignable to type 'McpServerPrimitive<Ctx>'.
types.bad.ts(21,57): error TS2353: Object literal may only specify known properties, and 'tenant' does not exist in type 'Ctx'.
types.bad.ts(22,55): error TS2345: Argument of type '{ level: "staff"; }' is not assignable to parameter of type 'Ctx'.
types.bad.ts(23,91): error TS2353: Object literal may only specify known properties, and 'tenant' does not exist in type 'Ctx'.
Version 7.1.2
ok-file exit 0
types.bad.ts(7,130): error TS2322: Type 'number' is not assignable to type 'string'.
types.bad.ts(8,138): error TS18048: 'context.user' is possibly 'undefined'.
types.bad.ts(9,109): error TS18048: 'input' is possibly 'undefined'.
types.bad.ts(10,96): error TS18048: 'c.user' is possibly 'undefined'.
types.bad.ts(11,43): error TS2345: Argument of type '{ name: string; handler: () => { content: never[]; }; }' is not assignable to parameter of type 'McpServerToolConfig<unknown, unknown, undefined, undefined>'.
types.bad.ts(12,59): error TS2322: Type '(c: Ctx) => Promise<boolean>' is not assignable to type 'Rule<Ctx, Ctx>'.
types.bad.ts(13,58): error TS2322: Type '(c: Ctx) => boolean' is not assignable to type 'Rule<Ctx, Ctx>'.
types.bad.ts(14,67): error TS2561: Object literal may only specify known properties, but 'titel' does not exist in type 'McpServerToolConfig<Ctx, Staff, undefined, undefined>'. Did you mean to write 'title'?
types.bad.ts(15,93): error TS2561: Object literal may only specify known properties, but 'mimetype' does not exist in type 'McpServerResourceConfig<Ctx, Staff>'. Did you mean to write 'mimeType'?
types.bad.ts(18,55): error TS2322: Type 'McpServerTool<Other, Other, undefined, undefined>' is not assignable to type 'McpServerPrimitive<Ctx>'.
types.bad.ts(19,55): error TS2322: Type 'McpServerTool<Other, Other, undefined, undefined>' is not assignable to type 'McpServerPrimitive<Ctx>'.
types.bad.ts(20,68): error TS2322: Type 'McpServerTool<Other, Other, undefined, undefined>' is not assignable to type 'McpServerPrimitive<Ctx>'.
types.bad.ts(21,57): error TS2353: Object literal may only specify known properties, and 'tenant' does not exist in type 'Ctx'.
types.bad.ts(22,55): error TS2741: Property 'db' is missing in type '{ level: "staff"; }' but required in type 'Ctx'.
types.bad.ts(23,91): error TS2353: Object literal may only specify known properties, and 'tenant' does not exist in type 'Ctx'.
```

## Output: more.out

```
form: property, Version 5.9.3
types.more.ts(3,70): error TS2322: Type 'McpServerTool<Ctx, Staff, ZodObject<{ verbose: ZodBoolean; }, $strip>, ZodObject<{ email: ZodString; }, $strip>>' is not assignab
exit 2
form: property, Version 7.1.2
types.more.ts(3,70): error TS2322: Type 'McpServerTool<Ctx, Staff, ZodObject<{ verbose: ZodBoolean; }, $strip>, ZodObject<{ email: ZodString; }, $strip>>' is not assignab
exit 2
form: method, Version 5.9.3
exit 0
form: method, Version 7.1.2
exit 0
```

## Output: r123.out

```

##### memory
handshake, not admitted: {"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{"listChanged":false},"prompts":{"listChanged":false},"resources":{"listChanged":false}},"serverInfo":{"name":"x","version":"1"}},"jsonrpc":"2.0","id":0}
handshake, staff       : {"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{"listChanged":false},"prompts":{"listChanged":false},"resources":{"listChanged":false},"completions":{}},"serverInfo":{"name":"x","version":"1"}},"jsonrpc":"2.0","id":0}
handshake equal to never-existed: true
tools/list           same bytes as never-existed: true
    not admitted: {"result":{"tools":[{"name":"open","inputSchema":{"type":"object","properties":{}}}]},"jsonrpc":"2.0","id":1}
    staff       : {"result":{"tools":[{"name":"open","inputSchema":{"type":"object","properties":{}}},{"name":"whoami","title":"Who am I","description":"for ana@host","inputSchema":{"type":"object","$schema":"https://j
prompts/list         same bytes as never-existed: true
    not admitted: {"result":{"prompts":[]},"jsonrpc":"2.0","id":2}
    staff       : {"result":{"prompts":[{"name":"tips","arguments":[{"name":"topic","required":true}]}]},"jsonrpc":"2.0","id":2}
resources/list       same bytes as never-existed: true
    not admitted: {"result":{"resources":[]},"jsonrpc":"2.0","id":3}
    staff       : {"result":{"resources":[{"uri":"ui://app/cards.html","name":"cards","mimeType":"text/html"}]},"jsonrpc":"2.0","id":3}
templates/list       same bytes as never-existed: true
    not admitted: {"result":{"resourceTemplates":[]},"jsonrpc":"2.0","id":4}
    staff       : {"result":{"resourceTemplates":[]},"jsonrpc":"2.0","id":4}
tools/call           same bytes as never-existed: true
    not admitted: {"jsonrpc":"2.0","id":5,"error":{"code":-32602,"message":"Tool whoami not found"}}
    staff       : {"result":{"content":[{"type":"text","text":"{\"email\":\"ana@host\"}"}],"structuredContent":{"email":"ana@host"}},"jsonrpc":"2.0","id":5}
tools/call bad args  same bytes as never-existed: true
    not admitted: {"jsonrpc":"2.0","id":6,"error":{"code":-32602,"message":"Tool whoami not found"}}
    staff       : {"result":{"content":[{"type":"text","text":"Input validation error: Invalid arguments for tool whoami: verbose: Invalid input: expected boolean, received undefined"}],"isError":true},"jsonrpc":"2.0",
prompts/get          same bytes as never-existed: true
    not admitted: {"jsonrpc":"2.0","id":7,"error":{"code":-32602,"message":"Prompt tips not found"}}
    staff       : {"result":{"messages":[{"role":"user","content":{"type":"text","text":"a"}}]},"jsonrpc":"2.0","id":7}
prompts/get bad args same bytes as never-existed: true
    not admitted: {"jsonrpc":"2.0","id":8,"error":{"code":-32602,"message":"Prompt tips not found"}}
    staff       : {"jsonrpc":"2.0","id":8,"error":{"code":-32602,"message":"Invalid arguments for prompt tips: topic: Invalid input: expected string, received undefined"}}
resources/read       same bytes as never-existed: true
    not admitted: {"jsonrpc":"2.0","id":9,"error":{"code":-32602,"message":"Resource not found: ui://app/cards.html","data":{"uri":"ui://app/cards.html"}}}
    staff       : {"result":{"contents":[{"uri":"ui://app/cards.html","text":"<p>"}]},"jsonrpc":"2.0","id":9}
completion/complete  same bytes as never-existed: true
    not admitted: {"jsonrpc":"2.0","id":10,"error":{"code":-32601,"message":"Method not found"}}
    staff       : {"result":{"completion":{"values":["SECRET-TOPIC"],"total":1,"hasMore":false}},"jsonrpc":"2.0","id":10}

##### http-legacy
handshake, not admitted: 200 event: message
data: {"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{"listChanged":false},"prompts":{"listChanged":false},"resources":{"listChanged":false}},"serverInfo":{"name":"x","version":"1"}},"jsonrpc":"2.0","id":0}
handshake, staff       : 200 event: message
data: {"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{"listChanged":false},"prompts":{"listChanged":false},"resources":{"listChanged":false},"completions":{}},"serverInfo":{"name":"x","version":"1"}},"jsonrpc":"2.0","id":0}
handshake equal to never-existed: true
tools/list           same bytes as never-existed: true
    not admitted: 200 event: message
data: {"result":{"tools":[{"name":"open","inputSchema":{"type":"object","properties":{}}}]},"jsonrpc":"2.0","id":1}
    staff       : 200 event: message
data: {"result":{"tools":[{"name":"open","inputSchema":{"type":"object","properties":{}}},{"name":"whoami","title":"Who am I","description":"for ana@host","inputSchema":{"type":"obj
prompts/list         same bytes as never-existed: true
    not admitted: 200 event: message
data: {"result":{"prompts":[]},"jsonrpc":"2.0","id":2}
    staff       : 200 event: message
data: {"result":{"prompts":[{"name":"tips","arguments":[{"name":"topic","required":true}]}]},"jsonrpc":"2.0","id":2}
resources/list       same bytes as never-existed: true
    not admitted: 200 event: message
data: {"result":{"resources":[]},"jsonrpc":"2.0","id":3}
    staff       : 200 event: message
data: {"result":{"resources":[{"uri":"ui://app/cards.html","name":"cards","mimeType":"text/html"}]},"jsonrpc":"2.0","id":3}
templates/list       same bytes as never-existed: true
    not admitted: 200 event: message
data: {"result":{"resourceTemplates":[]},"jsonrpc":"2.0","id":4}
    staff       : 200 event: message
data: {"result":{"resourceTemplates":[]},"jsonrpc":"2.0","id":4}
tools/call           same bytes as never-existed: true
    not admitted: 200 event: message
data: {"jsonrpc":"2.0","id":5,"error":{"code":-32602,"message":"Tool whoami not found"}}
    staff       : 200 event: message
data: {"result":{"content":[{"type":"text","text":"{\"email\":\"ana@host\"}"}],"structuredContent":{"email":"ana@host"}},"jsonrpc":"2.0","id":5}
tools/call bad args  same bytes as never-existed: true
    not admitted: 200 event: message
data: {"jsonrpc":"2.0","id":6,"error":{"code":-32602,"message":"Tool whoami not found"}}
    staff       : 200 event: message
data: {"result":{"content":[{"type":"text","text":"Input validation error: Invalid arguments for tool whoami: verbose: Invalid input: expected boolean, received undefined"}],"isErro
prompts/get          same bytes as never-existed: true
    not admitted: 200 event: message
data: {"jsonrpc":"2.0","id":7,"error":{"code":-32602,"message":"Prompt tips not found"}}
    staff       : 200 event: message
data: {"result":{"messages":[{"role":"user","content":{"type":"text","text":"a"}}]},"jsonrpc":"2.0","id":7}
prompts/get bad args same bytes as never-existed: true
    not admitted: 200 event: message
data: {"jsonrpc":"2.0","id":8,"error":{"code":-32602,"message":"Prompt tips not found"}}
    staff       : 200 event: message
data: {"jsonrpc":"2.0","id":8,"error":{"code":-32602,"message":"Invalid arguments for prompt tips: topic: Invalid input: expected string, received undefined"}}
resources/read       same bytes as never-existed: true
    not admitted: 200 event: message
data: {"jsonrpc":"2.0","id":9,"error":{"code":-32602,"message":"Resource not found: ui://app/cards.html","data":{"uri":"ui://app/cards.html"}}}
    staff       : 200 event: message
data: {"result":{"contents":[{"uri":"ui://app/cards.html","text":"<p>"}]},"jsonrpc":"2.0","id":9}
completion/complete  same bytes as never-existed: true
    not admitted: 200 event: message
data: {"jsonrpc":"2.0","id":10,"error":{"code":-32601,"message":"Method not found"}}
    staff       : 200 event: message
data: {"result":{"completion":{"values":["SECRET-TOPIC"],"total":1,"hasMore":false}},"jsonrpc":"2.0","id":10}

##### http-modern
handshake, not admitted: 200 {"result":{"supportedVersions":["2026-07-28"],"capabilities":{"tools":{"listChanged":false},"prompts":{"listChanged":false},"resources":{"listChanged":false}},"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}}},"jsonrpc":"2.0","id":"server-discover-probe-1"}
handshake, staff       : 200 {"result":{"supportedVersions":["2026-07-28"],"capabilities":{"tools":{"listChanged":false},"prompts":{"listChanged":false},"resources":{"listChanged":false},"completions":{}},"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}}},"jsonrpc":"2.0","id":"server-discover-probe-1"}
handshake equal to never-existed: true
tools/list           same bytes as never-existed: true
    not admitted: 200 {"result":{"tools":[{"name":"open","inputSchema":{"type":"object","properties":{}}}],"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}}},"jsonrpc":"2.0","id":0}
    staff       : 200 {"result":{"tools":[{"name":"open","inputSchema":{"type":"object","properties":{}}},{"name":"whoami","title":"Who am I","description":"for ana@host","inputSchema":{"type":"object","$schema":"https
prompts/list         same bytes as never-existed: true
    not admitted: 200 {"result":{"prompts":[],"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}}},"jsonrpc":"2.0","id":1}
    staff       : 200 {"result":{"prompts":[{"name":"tips","arguments":[{"name":"topic","required":true}]}],"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":{"name"
resources/list       same bytes as never-existed: true
    not admitted: 200 {"result":{"resources":[],"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}}},"jsonrpc":"2.0","id":2}
    staff       : 200 {"result":{"resources":[{"uri":"ui://app/cards.html","name":"cards","mimeType":"text/html"}],"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":
templates/list       same bytes as never-existed: true
    not admitted: 200 {"result":{"resourceTemplates":[],"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}}},"jsonrpc":"2.0","id":3}
    staff       : 200 {"result":{"resourceTemplates":[],"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}}},"jsonrpc":"2.0","id":3}
tools/call           same bytes as never-existed: true
    not admitted: 200 {"jsonrpc":"2.0","id":4,"error":{"code":-32602,"message":"Tool whoami not found"}}
    staff       : 200 {"result":{"content":[{"type":"text","text":"{\"email\":\"ana@host\"}"}],"structuredContent":{"email":"ana@host"},"resultType":"complete","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x",
tools/call bad args  same bytes as never-existed: true
    not admitted: 200 {"jsonrpc":"2.0","id":5,"error":{"code":-32602,"message":"Tool whoami not found"}}
    staff       : 200 {"result":{"content":[{"type":"text","text":"Input validation error: Invalid arguments for tool whoami: verbose: Invalid input: expected boolean, received undefined"}],"isError":true,"resultType":
prompts/get          same bytes as never-existed: true
    not admitted: 200 {"jsonrpc":"2.0","id":6,"error":{"code":-32602,"message":"Prompt tips not found"}}
    staff       : 200 {"result":{"messages":[{"role":"user","content":{"type":"text","text":"a"}}],"resultType":"complete","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}}},"jsonrpc":"2.0","id"
prompts/get bad args same bytes as never-existed: true
    not admitted: 200 {"jsonrpc":"2.0","id":7,"error":{"code":-32602,"message":"Prompt tips not found"}}
    staff       : 200 {"jsonrpc":"2.0","id":7,"error":{"code":-32602,"message":"Invalid arguments for prompt tips: topic: Invalid input: expected string, received undefined"}}
resources/read       same bytes as never-existed: true
    not admitted: 200 {"jsonrpc":"2.0","id":8,"error":{"code":-32602,"message":"Resource not found: ui://app/cards.html","data":{"uri":"ui://app/cards.html"}}}
    staff       : 200 {"result":{"contents":[{"uri":"ui://app/cards.html","text":"<p>"}],"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}
completion/complete  same bytes as never-existed: true
    not admitted: 404 {"jsonrpc":"2.0","id":9,"error":{"code":-32601,"message":"Method not found"}}
    staff       : 200 {"result":{"completion":{"values":["SECRET-TOPIC"],"total":1,"hasMore":false},"resultType":"complete","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}}},"jsonrpc":"2.0","id

##### R2, completion handler installed by an admitted prompt
memory pub {"result":{"completion":{"values":["public"],"total":1,"hasMore":false}},"jsonrpc":"2.0","id":1}
memory tips {"jsonrpc":"2.0","id":2,"error":{"code":-32602,"message":"Prompt tips not found"}}
memory nope {"jsonrpc":"2.0","id":3,"error":{"code":-32602,"message":"Prompt nope not found"}}
http-legacy pub 200 event: message
data: {"result":{"completion":{"values":["public"],"total":1,"hasMore":false}},"jsonrpc":"2.0","id":1}
http-legacy tips 200 event: message
data: {"jsonrpc":"2.0","id":2,"error":{"code":-32602,"message":"Prompt tips not found"}}
http-legacy nope 200 event: message
data: {"jsonrpc":"2.0","id":3,"error":{"code":-32602,"message":"Prompt nope not found"}}
http-modern pub 200 {"result":{"completion":{"values":["public"],"total":1,"hasMore":false},"resultType":"complete","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}}},"jsonrpc":"2.0","id":0}
http-modern tips 200 {"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"Prompt tips not found"}}
http-modern nope 200 {"jsonrpc":"2.0","id":2,"error":{"code":-32602,"message":"Prompt nope not found"}}

##### R3 on the bare SDK
nothing registered                                   {} {"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"Method not found"}}
registerCapabilities only                            {"prompts":{"listChanged":false}} {"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"Method not found"}}
constructor capabilities {prompts:{listChanged:false}} {"prompts":{"listChanged":false}} {"result":{"prompts":[]},"jsonrpc":"2.0","id":1}
constructor capabilities {prompts:{}}                {"prompts":{"listChanged":true}} {"result":{"prompts":[]},"jsonrpc":"2.0","id":1}
register + remove, no capability first               {"prompts":{"listChanged":true}} {"result":{"prompts":[]},"jsonrpc":"2.0","id":1}
registerCapabilities, then register + remove         {"prompts":{"listChanged":false}} {"result":{"prompts":[]},"jsonrpc":"2.0","id":1}
registerAll after connect throws: SdkError Cannot register capabilities after connecting to transport
constructor: Duplicate tool name whoami
constructor: Duplicate resource key ui://app/cards.html
constructor: Duplicate prompt name tips
a tool and a prompt of one name: accepted
```

## Output: r4.out

```

##### memory
tool ok                  start end asyncStart asyncEnd {"kind":"tool","name":"ok","outcome":"ok","result":"(undefined)"}
    wire {"result":{"content":[{"type":"text","text":"LEAK-result"}]},"jsonrpc":"2.0","id":1}
tool returns isError     start end asyncStart asyncEnd {"kind":"tool","name":"returns-error","outcome":"tool-error","result":"(undefined)"}
    wire {"result":{"content":[{"type":"text","text":"LEAK-result"}],"isError":true},"jsonrpc":"2.0","id":2}
tool throws              start end asyncStart asyncEnd {"kind":"tool","name":"throws","outcome":"error","result":"(undefined)"}
    wire {"result":{"content":[{"type":"text","text":"LEAK-error"}],"isError":true},"jsonrpc":"2.0","id":3}
tool invalid input       start end asyncStart asyncEnd {"kind":"tool","name":"ok","outcome":"invalid-input","result":"(undefined)"}
    wire {"result":{"content":[{"type":"text","text":"Input validation error: Invalid arguments for tool ok: a: Invalid input: expected string, received number"}],"isError":true},"jsonrpc":"2.0","id":4}
tool invalid output      start end asyncStart asyncEnd {"kind":"tool","name":"badout","outcome":"invalid-output","result":"(undefined)"}
    wire {"result":{"content":[{"type":"text","text":"Output validation error: Invalid structured content for tool badout: n: Invalid input: expected number, received string"}],"isError":true},"jsonrpc":"2.0","id":5}
tool malformed content   start end asyncStart asyncEnd {"kind":"tool","name":"badcontent","outcome":"invalid-output","result":"(undefined)"}
    wire {"jsonrpc":"2.0","id":6,"error":{"code":-32602,"message":"Invalid tools/call result: [\n  {\n    \"code\": \"invalid_union\",\n    \"errors\": [\n      [\n        {\n          \"code\": \"invalid_value\",\n          \"values\": [\
tool unknown             start end asyncStart asyncEnd {"kind":"tool","outcome":"not-found","result":"(undefined)"}
    wire {"jsonrpc":"2.0","id":7,"error":{"code":-32602,"message":"Tool LEAK-name not found"}}
tool not admitted        start end asyncStart asyncEnd {"kind":"tool","outcome":"not-found","result":"(undefined)"}
    wire {"jsonrpc":"2.0","id":8,"error":{"code":-32602,"message":"Tool hidden not found"}}
tool input_required      start end asyncStart asyncEnd {"kind":"tool","name":"asks","outcome":"invalid-output","result":"(undefined)"}
    wire {"result":{"content":[{"type":"text","text":"Cannot request input 'who' (elicitation/create): the client on this 2025-era connection did not declare the required capability"}],"isError":true},"jsonrpc":"2.0","id":9}
prompt ok                start end asyncStart asyncEnd {"kind":"prompt","name":"p","outcome":"ok","result":"(undefined)"}
    wire {"result":{"messages":[]},"jsonrpc":"2.0","id":10}
prompt bad arguments     start end asyncStart asyncEnd {"kind":"prompt","name":"p","outcome":"invalid-input","result":"(undefined)"}
    wire {"jsonrpc":"2.0","id":11,"error":{"code":-32602,"message":"Invalid arguments for prompt p: a: Invalid input: expected string, received undefined"}}
prompt throws            start end asyncStart asyncEnd {"kind":"prompt","name":"p-throws","outcome":"error","result":"(undefined)"}
    wire {"jsonrpc":"2.0","id":12,"error":{"code":-32603,"message":"LEAK-error"}}
prompt malformed result  start end asyncStart asyncEnd {"kind":"prompt","name":"p-badout","outcome":"ok","result":"(undefined)"}
    wire {"result":{"messages":"LEAK-result"},"jsonrpc":"2.0","id":13}
prompt unknown           start end asyncStart asyncEnd {"kind":"prompt","outcome":"not-found","result":"(undefined)"}
    wire {"jsonrpc":"2.0","id":14,"error":{"code":-32602,"message":"Prompt LEAK-name not found"}}
resource ok              start end asyncStart asyncEnd {"kind":"resource","name":"r","outcome":"ok","result":"(undefined)"}
    wire {"result":{"contents":[{"uri":"test://r","text":"LEAK-result"}]},"jsonrpc":"2.0","id":15}
resource throws          start end asyncStart asyncEnd {"kind":"resource","name":"r-throws","outcome":"error","result":"(undefined)"}
    wire {"jsonrpc":"2.0","id":16,"error":{"code":-32603,"message":"LEAK-error"}}
resource unknown         start end asyncStart asyncEnd {"kind":"resource","outcome":"not-found","result":"(undefined)"}
    wire {"jsonrpc":"2.0","id":17,"error":{"code":-32602,"message":"Resource not found: test://LEAK-name","data":{"uri":"test://LEAK-name"}}}
resource invalid URI     start end asyncStart asyncEnd {"kind":"resource","outcome":"not-found","result":"(undefined)"}
    wire {"jsonrpc":"2.0","id":18,"error":{"code":-32602,"message":"Resource URI LEAK name is invalid","data":{"uri":"LEAK name","reason":"invalid_uri"}}}

##### http-legacy
tool ok                  start end asyncStart asyncEnd {"kind":"tool","name":"ok","outcome":"ok","result":"(undefined)"}
    wire 200 {"result":{"content":[{"type":"text","text":"LEAK-result"}]},"jsonrpc":"2.0","id":1}
tool returns isError     start end asyncStart asyncEnd {"kind":"tool","name":"returns-error","outcome":"tool-error","result":"(undefined)"}
    wire 200 {"result":{"content":[{"type":"text","text":"LEAK-result"}],"isError":true},"jsonrpc":"2.0","id":2}
tool throws              start end asyncStart asyncEnd {"kind":"tool","name":"throws","outcome":"error","result":"(undefined)"}
    wire 200 {"result":{"content":[{"type":"text","text":"LEAK-error"}],"isError":true},"jsonrpc":"2.0","id":3}
tool invalid input       start end asyncStart asyncEnd {"kind":"tool","name":"ok","outcome":"invalid-input","result":"(undefined)"}
    wire 200 {"result":{"content":[{"type":"text","text":"Input validation error: Invalid arguments for tool ok: a: Invalid input: expected string, received number"}],"isError":true},"jsonrpc":"2.0","id":4}
tool invalid output      start end asyncStart asyncEnd {"kind":"tool","name":"badout","outcome":"invalid-output","result":"(undefined)"}
    wire 200 {"result":{"content":[{"type":"text","text":"Output validation error: Invalid structured content for tool badout: n: Invalid input: expected number, received string"}],"isError":true},"jsonrpc":"2.0","id":5}
tool malformed content   start end asyncStart asyncEnd {"kind":"tool","name":"badcontent","outcome":"invalid-output","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":6,"error":{"code":-32602,"message":"Invalid tools/call result: [\n  {\n    \"code\": \"invalid_union\",\n    \"errors\": [\n      [\n        {\n          \"code\": \"invalid_value\",\n          \"values\"
tool unknown             start end asyncStart asyncEnd {"kind":"tool","outcome":"not-found","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":7,"error":{"code":-32602,"message":"Tool LEAK-name not found"}}
tool not admitted        start end asyncStart asyncEnd {"kind":"tool","outcome":"not-found","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":8,"error":{"code":-32602,"message":"Tool hidden not found"}}
tool input_required      start end asyncStart asyncEnd {"kind":"tool","name":"asks","outcome":"invalid-output","result":"(undefined)"}
    wire 200 {"result":{"content":[{"type":"text","text":"Cannot request input 'who' (elicitation/create): the client on this 2025-era connection did not declare the required capability (no client capabilities are available on this connect
prompt ok                start end asyncStart asyncEnd {"kind":"prompt","name":"p","outcome":"ok","result":"(undefined)"}
    wire 200 {"result":{"messages":[]},"jsonrpc":"2.0","id":10}
prompt bad arguments     start end asyncStart asyncEnd {"kind":"prompt","name":"p","outcome":"invalid-input","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":11,"error":{"code":-32602,"message":"Invalid arguments for prompt p: a: Invalid input: expected string, received undefined"}}
prompt throws            start end asyncStart asyncEnd {"kind":"prompt","name":"p-throws","outcome":"error","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":12,"error":{"code":-32603,"message":"LEAK-error"}}
prompt malformed result  start end asyncStart asyncEnd {"kind":"prompt","name":"p-badout","outcome":"ok","result":"(undefined)"}
    wire 200 {"result":{"messages":"LEAK-result"},"jsonrpc":"2.0","id":13}
prompt unknown           start end asyncStart asyncEnd {"kind":"prompt","outcome":"not-found","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":14,"error":{"code":-32602,"message":"Prompt LEAK-name not found"}}
resource ok              start end asyncStart asyncEnd {"kind":"resource","name":"r","outcome":"ok","result":"(undefined)"}
    wire 200 {"result":{"contents":[{"uri":"test://r","text":"LEAK-result"}]},"jsonrpc":"2.0","id":15}
resource throws          start end asyncStart asyncEnd {"kind":"resource","name":"r-throws","outcome":"error","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":16,"error":{"code":-32603,"message":"LEAK-error"}}
resource unknown         start end asyncStart asyncEnd {"kind":"resource","outcome":"not-found","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":17,"error":{"code":-32602,"message":"Resource not found: test://LEAK-name","data":{"uri":"test://LEAK-name"}}}
resource invalid URI     start end asyncStart asyncEnd {"kind":"resource","outcome":"not-found","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":18,"error":{"code":-32602,"message":"Resource URI LEAK name is invalid","data":{"uri":"LEAK name","reason":"invalid_uri"}}}

##### http-modern
tool ok                  start end asyncStart asyncEnd {"kind":"tool","name":"ok","outcome":"ok","result":"(undefined)"}
    wire 200 {"result":{"content":[{"type":"text","text":"LEAK-result"}],"resultType":"complete","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}}},"jsonrpc":"2.0","id":0}
tool returns isError     start end asyncStart asyncEnd {"kind":"tool","name":"returns-error","outcome":"tool-error","result":"(undefined)"}
    wire 200 {"result":{"content":[{"type":"text","text":"LEAK-result"}],"isError":true,"resultType":"complete","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}}},"jsonrpc":"2.0","id":1}
tool throws              start end asyncStart asyncEnd {"kind":"tool","name":"throws","outcome":"error","result":"(undefined)"}
    wire 200 {"result":{"content":[{"type":"text","text":"LEAK-error"}],"isError":true,"resultType":"complete","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}}},"jsonrpc":"2.0","id":2}
tool invalid input       start end asyncStart asyncEnd {"kind":"tool","name":"ok","outcome":"invalid-input","result":"(undefined)"}
    wire 200 {"result":{"content":[{"type":"text","text":"Input validation error: Invalid arguments for tool ok: a: Invalid input: expected string, received number"}],"isError":true,"resultType":"complete","_meta":{"io.modelcontextprotocol
tool invalid output      start end asyncStart asyncEnd {"kind":"tool","name":"badout","outcome":"invalid-output","result":"(undefined)"}
    wire 200 {"result":{"content":[{"type":"text","text":"Output validation error: Invalid structured content for tool badout: n: Invalid input: expected number, received string"}],"isError":true,"resultType":"complete","_meta":{"io.modelc
tool malformed content   start end asyncStart asyncEnd {"kind":"tool","name":"badcontent","outcome":"invalid-output","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":5,"error":{"code":-32602,"message":"Invalid tools/call result: [\n  {\n    \"code\": \"invalid_union\",\n    \"errors\": [\n      [\n        {\n          \"code\": \"invalid_value\",\n          \"values\"
tool unknown             start end asyncStart asyncEnd {"kind":"tool","outcome":"not-found","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":6,"error":{"code":-32602,"message":"Tool LEAK-name not found"}}
tool not admitted        start end asyncStart asyncEnd {"kind":"tool","outcome":"not-found","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":7,"error":{"code":-32602,"message":"Tool hidden not found"}}
tool input_required      start end asyncStart asyncEnd {"kind":"tool","name":"asks","outcome":"invalid-output","result":"(undefined)"}
    wire 400 {"jsonrpc":"2.0","id":8,"error":{"code":-32021,"message":"Cannot request input 'who' (elicitation/create): the request's client capabilities do not declare the required capability","data":{"requiredCapabilities":{"elicitation"
prompt ok                start end asyncStart asyncEnd {"kind":"prompt","name":"p","outcome":"ok","result":"(undefined)"}
    wire 200 {"result":{"messages":[],"resultType":"complete","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}}},"jsonrpc":"2.0","id":9}
prompt bad arguments     start end asyncStart asyncEnd {"kind":"prompt","name":"p","outcome":"invalid-input","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":10,"error":{"code":-32602,"message":"Invalid arguments for prompt p: a: Invalid input: expected string, received undefined"}}
prompt throws            start end asyncStart asyncEnd {"kind":"prompt","name":"p-throws","outcome":"error","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":11,"error":{"code":-32603,"message":"LEAK-error"}}
prompt malformed result  start end asyncStart asyncEnd {"kind":"prompt","name":"p-badout","outcome":"ok","result":"(undefined)"}
    wire 200 {"result":{"messages":"LEAK-result","resultType":"complete","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}}},"jsonrpc":"2.0","id":12}
prompt unknown           start end asyncStart asyncEnd {"kind":"prompt","outcome":"not-found","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":13,"error":{"code":-32602,"message":"Prompt LEAK-name not found"}}
resource ok              start end asyncStart asyncEnd {"kind":"resource","name":"r","outcome":"ok","result":"(undefined)"}
    wire 200 {"result":{"contents":[{"uri":"test://r","text":"LEAK-result"}],"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"x","version":"1"}}},"jsonrpc":"2.0","id":14}
resource throws          start end asyncStart asyncEnd {"kind":"resource","name":"r-throws","outcome":"error","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":15,"error":{"code":-32603,"message":"LEAK-error"}}
resource unknown         start end asyncStart asyncEnd {"kind":"resource","outcome":"not-found","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":16,"error":{"code":-32602,"message":"Resource not found: test://LEAK-name","data":{"uri":"test://LEAK-name"}}}
resource invalid URI     start end asyncStart asyncEnd {"kind":"resource","outcome":"not-found","result":"(undefined)"}
    wire 200 {"jsonrpc":"2.0","id":17,"error":{"code":-32602,"message":"Resource URI LEAK name is invalid","data":{"uri":"LEAK name","reason":"invalid_uri"}}}

events holding client or host text: 0

##### the literal design: calls.tracePromise(() => next(request, mcp), call)
tool ok
    start result=undefined error=undefined
    end result=undefined error=undefined
    asyncStart result={"content":[{"type":"text","text":"LEAK-result"}]} error=undefined
    asyncEnd result={"content":[{"type":"text","text":"LEAK-result"}]} error=undefined
tool throws
    start result=undefined error=undefined
    end result=undefined error=undefined
    asyncStart result={"content":[{"type":"text","text":"LEAK-error"}],"isError":true} error=undefined
    asyncEnd result={"content":[{"type":"text","text":"LEAK-error"}],"isError":true} error=undefined
prompt throws
    start result=undefined error=undefined
    end result=undefined error=undefined
    error result=undefined error=LEAK-error
    asyncStart result=undefined error=LEAK-error
    asyncEnd result=undefined error=LEAK-error
tool unknown
    start result=undefined error=undefined
    end result=undefined error=undefined
    error result=undefined error=Tool LEAK-name not found
    asyncStart result=undefined error=Tool LEAK-name not found
    asyncEnd result=undefined error=Tool LEAK-name not found
```

## Output: r5.out

```
##### R5a two sets, two channels, two servers
one: {"tool:a:ok":25}  two: {"tool:b:ok":25}
##### R5b one set, a server per caller, 50 interleaved calls
memory       own context: 50 / 50, events {"tool:who:ok":50}
http-legacy  own context: 50 / 50, events {"tool:who:ok":50}
http-modern  own context: 50 / 50, events {"tool:who:ok":50}
##### R6 bindStore
memory       asyncEnd q ok db=1 ms=measured | asyncEnd q ok db=2 ms=measured | asyncEnd q ok db=3 ms=measured | asyncEnd boom error db=7 ms=measured | asyncEnd - not-found db=0 ms=measured | outside: undefined
http-legacy  asyncEnd q ok db=1 ms=measured | asyncEnd q ok db=2 ms=measured | asyncEnd q ok db=3 ms=measured | asyncEnd boom error db=7 ms=measured | asyncEnd - not-found db=0 ms=measured | outside: undefined
http-modern  asyncEnd q ok db=1 ms=measured | asyncEnd q ok db=2 ms=measured | asyncEnd q ok db=3 ms=measured | asyncEnd boom error db=7 ms=measured | asyncEnd - not-found db=0 ms=measured | outside: undefined
##### R7 MCP Apps
ext-apps  : {"result":{"tools":[{"name":"w","title":"W","description":"d","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"a":{"type":"string"}},"required":["a"]},"_meta":{"ui":{"resourceUri":"ui://app/w.html"},"ui/resourceUri":"ui://app/w.html"}}]},"jsonrpc":"2.0","id":1}
layer     : {"result":{"tools":[{"name":"w","title":"W","description":"d","inputSchema":{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"a":{"type":"string"}},"required":["a"]},"_meta":{"ui":{"resourceUri":"ui://app/w.html"},"ui/resourceUri":"ui://app/w.html"}}]},"jsonrpc":"2.0","id":1}
tools/list, resources/list, resources/read same bytes, both keys: true true true ; ui key only: false true true
{"result":{"resources":[{"uri":"ui://app/w.html","name":"w","mimeType":"text/html;profile=mcp-app","_meta":{"ui":{"prefersBorder":true}}}]},"jsonrpc":"2.0","id":2}
##### R8 no channel
no calls  middleware 0 | AsyncLocalStorage.run 0 getStore 0
calls     middleware 3 | AsyncLocalStorage.run 1 getStore 2
##### R9 access throws
in-memory/stdio: registerAll throws to the host, same error object: true
legacy 500 {"jsonrpc":"2.0","error":{"code":-32603,"message":"Internal server error"},"id":1} | onerror same object: [ true ]
modern 500 {"jsonrpc":"2.0","error":{"code":-32603,"message":"Internal server error"},"id":1} | onerror same object: [ true ]
##### traps
two sets on ONE server, call a: set A tool:a:ok | set B tool:-:ok
two sets on ONE server, call b: set A tool:-:ok | set B tool:b:ok
two sets on ONE server, call foreign: set A tool:-:ok | set B tool:-:ok
input_required, capable client, memory: handler runs 2, events tool:asks:ok, answer []
input_required, capable client, http-modern: handler runs 2, events tool:asks:input-required tool:asks:ok, answer []
scopeChallenge refusal: events 0 | wire 403 {"error":"insufficient_scope","error_description":"Insufficient scope"}
constant-error variant: error(call failed) asyncEnd(error,call failed) | real error kept outside: LEAK
```

## Output: crash.out

```
answer {"content":[]}
file:///<probe folder>/crash.ts:7
const calls = tracingChannel     ('crash'); calls.asyncEnd.subscribe(() => { throw new Error('subscriber bug'); });
                                                                                   ^

Error: subscriber bug
    at file:///<probe folder>/crash.ts:7:84
    at Channel.publish (node:diagnostics_channel:219:9)
    at [Symbol.dispose] (node:diagnostics_channel:380:15)
    at onResolve (node:diagnostics_channel:615:27)
    at async file:///<probe folder>/layer.ts:140:7

Node.js v26.15.0
```

## Output: bench.out

```
{"r":{"bare":[18.14,34.08],"use":[18.87,35.63],"layer, no channel":[18.03,34.47],"layer, idle channel":[19.73,41.92],"layer+subscriber":[20.04,39.61]},"seen":{"use":13000,"layer+subscriber":13000}}
{"r":{"bare":[17.72,32.65],"use":[18.39,34],"layer, no channel":[17.57,32.49],"layer, idle channel":[19.27,40.04],"layer+subscriber":[19.56,39.39]},"seen":{"use":13000,"layer+subscriber":13000}}
{"r":{"bare":[17.19,27.52],"use":[17.87,28.87],"layer, no channel":[17.08,27.61],"layer, idle channel":[18.65,31.05],"layer+subscriber":[18.84,30.97]},"seen":{"use":13000,"layer+subscriber":13000}}
{"r":{"bare":[17.29,30.93],"use":[17.93,33.23],"layer, no channel":[17.1,30.95],"layer, idle channel":[18.77,35.22],"layer+subscriber":[19.05,36.61]},"seen":{"use":13000,"layer+subscriber":13000}}
{"r":{"bare":[17.78,30.15],"use":[18.39,31.38],"layer, no channel":[17.62,30.1],"layer, idle channel":[19.33,33.22],"layer+subscriber":[19.49,34.04]},"seen":{"use":13000,"layer+subscriber":13000}}
```

## Output: bench.sum

```
bare                 p50 17.72 p95 30.93 | over bare p50 0.00 [0.00..0.00] p95 0.00 | over use p50 -0.67 p95 -1.35
use                  p50 18.39 p95 33.23 | over bare p50 0.67 [0.61..0.73] p95 1.35 | over use p50 0.00 p95 0.00
layer, no channel    p50 17.57 p95 30.95 | over bare p50 -0.15 [-0.19..-0.11] p95 0.02 | over use p50 -0.82 p95 -1.28
layer, idle channel  p50 19.27 p95 35.22 | over bare p50 1.55 [1.46..1.59] p95 4.29 | over use p50 0.86 p95 2.18
layer+subscriber     p50 19.49 p95 36.61 | over bare p50 1.76 [1.65..1.90] p95 5.53 | over use p50 1.12 p95 3.38
```

## Output: short.out

```
{"r":{"bare":[16.26,26.76],"use":[16.86,27.67],"layer, no channel":[16.07,26.42],"layer, idle channel":[16.66,27.28],"layer+subscriber":[18.12,29.94]},"seen":{"use":13000,"layer+subscriber":13000}}
{"r":{"bare":[16.55,28.1],"use":[17.21,29.02],"layer, no channel":[16.39,27.35],"layer, idle channel":[17.02,28.51],"layer+subscriber":[18.5,32.78]},"seen":{"use":13000,"layer+subscriber":13000}}
{"r":{"bare":[17.17,33.67],"use":[17.84,36.69],"layer, no channel":[17.03,33.56],"layer, idle channel":[17.71,36.44],"layer+subscriber":[19.28,44.83]},"seen":{"use":13000,"layer+subscriber":13000}}
{"r":{"bare":[16.7,31.31],"use":[17.42,33.84],"layer, no channel":[16.54,31.45],"layer, idle channel":[17.24,31.13],"layer+subscriber":[18.69,40.59]},"seen":{"use":13000,"layer+subscriber":13000}}
{"r":{"bare":[16.67,32.43],"use":[17.38,33.55],"layer, no channel":[16.53,31.08],"layer, idle channel":[17.18,32.55],"layer+subscriber":[18.7,42.78]},"seen":{"use":13000,"layer+subscriber":13000}}
```

## Output: short.sum

```
bare                 over bare p50 0.00 p95 0.00
use                  over bare p50 0.67 p95 1.12
layer, no channel    over bare p50 -0.16 p95 -0.34
layer, idle channel  over bare p50 0.51 p95 0.41
layer+subscriber     over bare p50 1.99 p95 9.28
```
