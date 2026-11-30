# @deepagents/react-genai

React components that render AI SDK chat flows, trajectories, tools, citations and interactive responses. A host is the app that renders these components. The host gives the transport, the tools and the clock.

## Install

```sh
npm i @deepagents/react-genai @zukhruf/ui @zukhruf/shadcn
```

The peer dependencies are `@zukhruf/shadcn`, `@zukhruf/ui`, `react` 19 and `react-dom` 19. Install `@zukhruf/shadcn` and `@zukhruf/ui` yourself. npm does not install them for you when `legacy-peer-deps` is set.

## Stylesheets

Import the stylesheets in the Tailwind CSS v4 file of the host, after Tailwind. Use plain `@import` statements, without `layer()`:

```css
@import 'tailwindcss';
@import '@zukhruf/shadcn/styles.css';
@import '@zukhruf/ui/styles.css';
@import '@deepagents/react-genai/styles.css';
@source '../node_modules/streamdown/dist/*.js';
```

`@deepagents/react-genai/styles.css` imports the stylesheet of `@deepagents/react-input` and names the built components of both packages with `@source`, so Tailwind generates the classes they use. The host writes no `@source` for either package. Streamdown, which renders their Markdown, is named by the host, as the Installation section of [Streamdown's README](https://github.com/vercel/streamdown/tree/main/packages/streamdown#installation) asks: one `@source` line for its `dist`, with as many `../` as it takes from the host's CSS file to the `node_modules` that holds Streamdown. Without it, a list's bullets hang outside the text column (#6051).

Import `TheButton` directly from `@zukhruf/ui`. This package does not export it.

## The clock

A component of this package that waits on a timer gets its clock from `useClock` of `@zukhruf/ui`, which throws at its first render when no `ClockProvider` is above it. These components wait: `CodeBlockCopyButton`, `TipLine`, the copy buttons of a message, the spinner of a running tool, and `ChatComposer` (its `Composer` of `@deepagents/react-input` reads the clock for the time of a submission). They render inside the tree of the host, so this package gives no clock. The tree has one clock, and the host gives it.

The root of the host gives `globalThis`:

```tsx
import { ClockProvider } from '@zukhruf/ui';
import { createRoot } from 'react-dom/client';

createRoot(container).render(
  <ClockProvider clock={globalThis}>
    <App />
  </ClockProvider>,
);
```

A test gives `createClock()` of `@sinonjs/fake-timers`:

```tsx
import { createClock } from '@sinonjs/fake-timers';
import { ClockProvider } from '@zukhruf/ui';

const clock = createClock();

render(
  <ClockProvider clock={clock}>
    <CodeBlock code={code} language="ts">
      <CodeBlockCopyButton />
    </CodeBlock>
  </ClockProvider>,
);
```

## The transport

`ZukhrufChatTransport` is the client of the Zukhruf session protocol, `http()` of `@deepagents/experimental/zukhruf/http`. Build it once per page load from the server's `GET /info`, and give it to `AgentProvider`:

```ts
const transport = await ZukhrufChatTransport.discover('/api/zukhruf/info', {
  tools: serializeToolsRegistry(TOOL_REGISTRY),
  elements: INTERACTIVE_ELEMENTS,
});
```

`transport.capabilities` is what `/info` served: the `chat`, `history` and `events` hrefs; the session actions `archive`, `unarchive`, `delete` and `title`, each at the session collection's href (POST `{href}/:id/archive`, `{href}/:id/unarchive` or `{href}/:id/title`, DELETE `{href}/:id`); `uploads` with its `mediaTypes` and `maxBytes` when the server takes files; and each plugin's entry. A host that already holds the capabilities calls `new ZukhrufChatTransport({ capabilities })`. Pass `fetch` to add a header to every request.

`transport.history({ archived, signal })` lists the user's conversations in the server's order, or only the archived ones with `archived: true`. `transport.open(chatId, { signal })` reads one conversation: its validated `messages`, its `turns`, `archivedAt` when it is archived, and `resume`, which is true while a turn is queued, running or waits on the user. It resolves `undefined` when the server has no such session for this user, such as a new chat's id. Any other refused request of the transport throws the AI SDK's `APICallError` with the response's `statusCode`, `url` and `responseBody`.

```tsx
const session = await transport.open(chatId, { signal });

<AgentProvider
  chatId={chatId}
  transport={transport}
  initialMessages={session?.messages}
  resume={session?.resume ?? false}
  onResetChat={startChat}
/>;
```

`transport.events({ signal })` reads the user's live changes from `GET /events`, through the same `fetch`, as `ZukhrufEvent`s: `ready`, a conversation's `status` (with `child` when the change is a subagent's), its `title`, its `lifecycle` (`archived`, `unarchived` or `deleted`), and the schedules plugin's `schedule-task` and `schedule-run`. Narrow a conversation event with `'status' in event`, `'title' in event` or `'lifecycle' in event`. Every `ready` means "read `history()` again": the stream opened, reopened, or a server source reset, and the server keeps no log to replay. A stream that drops or ends, a network error, and a status the AI SDK's `APICallError` calls retryable (408, 409, 429 and every 5xx, such as a proxy's 502 while the server restarts) reopen after 1-5 s, 1.5 times longer for each failure in a row up to 60 s, or after the response's `Retry-After` when it is 0-60 s; an open that answers 200 starts the count again, and it never gives up while `signal` is live. Any other refused connect (401, 403, another 4xx, or a 200 without a body) throws the `APICallError` and ends the iteration. An event this client does not know is skipped. Aborting `signal` ends the iteration with no error.

```ts
useEffect(() => {
  const abort = new AbortController();
  void (async () => {
    for await (const event of transport.events({ signal: abort.signal })) {
      if (
        event.type === 'ready' ||
        (event.resource === 'conversation' && !('status' in event))
      ) {
        refreshHistory();
      }
    }
  })();
  return () => abort.abort();
}, [transport]);
```

## Words and languages

Every word the chat draws comes from one typed catalog, `GenaiMessages`. The package ships English (`en`). A host gives its own words on `GenaiMessagesProvider`, above the chat:

```tsx
import {
  type GenaiMessages,
  GenaiMessagesProvider,
} from '@deepagents/react-genai';

const ar: Partial<GenaiMessages> = {
  'message.copy': 'انسخ الرسالة',
  'clipboard.copyFailed': 'تعذّر النسخ إلى الحافظة',
  'composer.send': 'أرسل الطلب',
  'steps.tools': ({ count, status }, { plural }) =>
    status === 'complete'
      ? plural(count, {
          zero: 'لم تعمل أي أداة',
          one: 'عملت أداة واحدة',
          two: 'عملت أداتان',
          few: 'عملت # أدوات',
          many: 'عملت # أداة',
          other: 'عملت # أداة',
        })
      : plural(count, {
          one: 'عملت أداة واحدة وتوقفت',
          two: 'عملت أداتان وتوقفتا',
          few: 'عملت # أدوات وتوقفت',
          other: 'عملت # أداة وتوقفت',
        }),
  markdown: { copyTable: 'انسخ الجدول', downloadTable: 'نزّل الجدول' },
};

<GenaiMessagesProvider locale="ar" messages={ar}>
  <App />
</GenaiMessagesProvider>;
```

- A message is a string, or a function of its typed arguments and `{ plural, format, bytes }`. `plural(count, forms)` picks the form that `Intl.PluralRules` of the locale gives, needs `other`, and writes the count, formatted by `Intl.NumberFormat` of the locale, in place of `#`. `bytes(value)` writes a size in the largest decimal unit it fills (`5 MB`, `512 kB`), cut to one decimal so it never says more than the limit. A count sentence is one message, never pieces joined in code.
- A key the catalog leaves out keeps the English word.
- `markdown` holds streamdown's words (`StreamdownTranslations` of `streamdown`) for every `Response`. A `translations` prop on a `Response` wins over it, key by key.
- `dir` is the text direction of the locale (`Intl.Locale`) unless the host gives it. The provider hands it to Base UI's `DirectionProvider`, so popups and menus follow it. Text blocks keep `dir="auto"`, so an English answer in an Arabic chat still reads left to right.
- A message can call the host's own i18n library.

Providers nest. An inner provider changes only the keys it gives, the `markdown` keys too:

```tsx
<GenaiMessagesProvider locale="ar" messages={ar}>
  <GenaiMessagesProvider locale="ar" messages={{ 'chat.greeting': 'مرحبًا' }}>
    <Chat />
  </GenaiMessagesProvider>
</GenaiMessagesProvider>
```

The parts of `@deepagents/react-input` that `ChatComposer` renders, such as the editor and the attachment strip, ship no words of their own: `ChatComposer` fills them from the same catalog. An attachment is named by `composer.attachment({ media, number })` wherever the user sees it: its token in the editor, its preview, `composer.removeAttachment({ label })` and `composer.attachmentMissing({ label })`. The editor draws a pasted block as `composer.pastedText({ chars })`. Only the drawing changes: the prompt the model reads keeps the `[Image #N]` and `[Pasted Content N chars]` tokens, and a paste still expands to its text. When a submission fails, the alert shows `composer.uploadTooLarge` for an upload refused with 413, `composer.uploadUnsupported` for 415, `composer.uploadFailed` for any other refused upload, and `composer.sendFailed` for anything else; the server's own detail never reaches the page.

A step that reads a file the user attached is named by the file, never by its sandbox path. A static tool call reads an attachment when a top-level string value of its input equals the `path` of an upload receipt that any user message of the chat holds in `metadata.uploads`; the tool's name does not matter. With no host label, the step reads `steps.readUpload({ name, status })`: `Reading scan.jpg` while the call runs, `Read scan.jpg` once it answers, and `Could not read scan.jpg` when it fails or is denied. A host label wins, and gets the receipt as its second argument, `undefined` when the call reads no attachment. A label may return `undefined` to keep the package's line for that call: the upload sentence, else the call line:

```tsx
import type { ComponentRegistry } from '@deepagents/react-genai';

const registry: ComponentRegistry = {
  readFile: {
    static: true,
    component: () => null,
    label: (_part, upload) =>
      upload
        ? { kind: 'sentence', text: `قرأت ${upload.name}` }
        : { name: 'readFile' },
  },
};
```

`ChatComposer.Provider` refuses what the server would: `maxExpandedTextChars` refuses a send whose prompt, its pasted content expanded, is longer, with `composer.promptTooLong({ chars, maxChars })`, and `maxUploadBytes` refuses a picked, pasted or dropped file of more bytes, with `composer.fileTooLarge({ name, maxBytes })`, and uploads nothing. Pass `transport.capabilities.uploads.maxBytes` as `maxUploadBytes`, beside its `mediaTypes` as `acceptedMediaTypes`.

## Scrolling

`ChatBot` is built on the Message Scroller of `@zukhruf/shadcn`. When a user message arrives, the view moves it to the top and keeps 64px of the previous message in view, and the answer grows below it. The view does not follow the stream. Pass `autoScroll` to follow it while the reader is at the end. `scrollPreviousItemPeek` and `scrollMargin` (room under a sticky header) are the props of the Message Scroller, passed through. The scrolling region is named `chat.messagesRegion` of the catalog.

Under `ChatBot`, the `List` of `CompactMessages` is the content of the scroller, so put each `Item` directly in it. A user `Item` starts a turn.

`ChatBot.ScrollButton` scrolls to the end. It shows only when something is below the view, and floats 16px above the place where you render it. Put it first inside a sticky composer, or last in the chat. Its label is `chat.scrollToBottom` of the catalog.

```tsx
<ChatBot className="h-dvh">
  <Chat />
  <div className="bg-background sticky bottom-0 mt-auto">
    <ChatBot.ScrollButton />
    <Composer />
  </div>
</ChatBot>
```

## Running

`useAgentStatus()` gives `{ status, running }`: `status` is the AI SDK's `ChatStatus`, and `running` is true from a submit until the server ends the turn. That is while `status` is `submitted` or `streaming`, while a submit waits to be sent (its images still upload, or it waits behind a Stop), and while a Stop waits for the server's cancel. Stop closes the stream at once, so `status` reads `ready` seconds before the server answers the cancel; `running` stays true until it does. Gate input on `running`: a composer with no queue writes `<ChatComposer.Provider disabled={running}>`, and nothing typed while the cancel settles is sent later. `useMessagesStatus()` gives the agent's `{ status, running }`, or, for a `status` given to `CompactMessages.Root`, that status and `running` read from it alone.

Inside a `CompactMessages.Item`, `useMessageItem()` gives `{ message, index, running }`. There `running` is true only for the message the run is writing: the last message, an assistant message, while the chat runs. An earlier answer never runs, so its tool calls with no output read as cancelled while a newer answer streams.

Only a text or reasoning part the stream is still writing animates: its message runs, `status` is `streaming` and the AI SDK's `part.state` is `streaming`. A stopped answer stays still while the cancel settles. A finished part, and every earlier answer, stays as it is.

```tsx
function AnswerActions() {
  const { running } = useMessageItem();
  return running ? null : <CompactMessages.CopyAction />;
}
```

## Stop

`ChatComposer.Stop` is the composer's Stop button; render it while the answer runs. Stop freezes the answer at once and asks the server to cancel the turn with the transport's `cancel(sessionId)`. A question asked meanwhile is sent once the cancel answers. A question whose images are still uploading is not sent, nor is one asked after it that waits for it: Stop aborts them and the uploads with no error. The composer gets back only the latest one, text and images, when nothing was typed or attached since it was asked; the earlier ones are lost (#6527). When the server refuses the cancel, the turn is still running, so the chat keeps watching it: it reconnects to the turn's stream with the AI SDK's `resumeStream`, which the transport's `reconnectToStream` reads from `GET /session/:id/stream`, and the rest of the answer keeps arriving. A question asked meanwhile is sent once that turn ends. Stop pressed again while that answer arrives freezes it at once and sends a new cancel right away: when the server accepts it, the answer stays frozen; when it refuses again, the answer resumes. Stop shows `composer.stopFailed` as an error toast for the kit toast's lifetime, 5 seconds as in the Codex app, or less when the server accepts a cancel or the resumed stream ends first: then the server's turn has really ended. A cancel lost at the network shows nothing and does not reconnect: the server may have cancelled the turn, and the stream's request would most likely fail as the cancel did. `ChatComposer.Error` shows only the composer's own failures, such as a failed send.

The toast renders in the host's `<Toaster>` from `@zukhruf/shadcn`, the Base UI toast the host's own toasts use, so they share one stack. Stop and the copy buttons raise their toasts through the kit's `toast` manager, the one `<Toaster>` renders by default, so the chat mounts none: the host wraps its app in one `<Toaster>`, once, and gives it no `toastManager` of its own. Each chat shows at most one such toast. A copy the browser refuses, such as a write while the page is not focused, or a page with no Clipboard API, shows `clipboard.copyFailed` as one error toast, which a second failure replaces, and the button keeps its copy icon; `CodeBlockCopyButton` gives the error to `onError`. The host places the toasts: the DevTool composes the kit's exported toast parts top-center, so they never cover the composer.

```tsx
import { Toaster } from '@zukhruf/shadcn';

createRoot(container).render(
  <ClockProvider clock={globalThis}>
    <Toaster>
      <App />
    </Toaster>
  </ClockProvider>,
);
```

```tsx
<ChatComposer.Toolbar>
  {running ? (
    <ChatComposer.Stop className="ml-auto" />
  ) : (
    <Composer.Submit render={<SubmitButton type="button" variant="send" />} />
  )}
</ChatComposer.Toolbar>
```

`useAgent().stop()` does the same, resuming a turn whose cancel the server refused, and returns a promise: it resolves once the server has cancelled the turn and rejects when the cancel fails. A refused cancel rejects with the AI SDK's `APICallError`, and a network failure with its own error. A host with its own Stop button must catch that rejection, and shows its own words for it: `ChatComposer.Stop`'s toast comes only from `ChatComposer.Stop`.

Only Stop cancels the turn. Leaving or unmounting a chat whose answer is streaming stops the stream on the page, and the answer finishes on the server: the history shows it when the user comes back. A transport given to `AgentProvider` therefore has `cancel` beside `uploadFile`.

## Queue

A message sent while an answer runs waits in the queue and is sent once that answer ends. `useMessageQueue()` returns `{ messages, paused, resume, remove, clear }`: the queued messages in the order they will be sent, whether the queue is held, and its controls.

Stop holds the queue, and so does an answer that ends interrupted or aborted: its messages stay and nothing is sent. `MessageQueue.Paused` then shows 'Queue paused because you interrupted' with Resume, and nothing otherwise. Resume sends the first queued message, and the rest follow it. An answer that fails also holds the queue, as the AI SDK does, but shows no header: the next send releases it.

A send while the queue is held asks 'Send message?', whether or not an answer runs, in `ChatComposer.Provider`. Clear queue removes the queued messages and sends the new one. Send message sends the queued messages first, oldest first, then the new one. Closing the dialog sends nothing, and the composer gets the draft back. The words are the catalog's `queue.paused`, `queue.resume` and `queue.pausedSubmit.title`, `.body({ count })`, `.clear` and `.send`.

```tsx
function Queue() {
  const queue = useMessageQueue();
  if (queue.messages.length === 0) return null;
  return (
    <MessageQueue.Root>
      <MessageQueue.Paused />
      {queue.messages.map((message) => (
        <MessageQueue.Item key={message.id}>
          <MessageQueue.Icon />
          <MessageQueue.Text>{persistedPromptOf(message)}</MessageQueue.Text>
          <MessageQueue.Remove onClick={() => queue.remove(message.id)} />
        </MessageQueue.Item>
      ))}
    </MessageQueue.Root>
  );
}
```

## A turn the server refuses

`ZukhrufChatTransport` throws `TurnRefusedError` when the server answers the turn's POST with a 4xx: Zukhruf's `http()` refuses such a turn before it stores anything. Its `cause` is the AI SDK's `APICallError`, with `statusCode` and the server's `responseBody`. A 5xx, a POST lost at the network and any failure of the stream after the POST was accepted keep the AI SDK's own error: the server may hold the turn.

A refused turn's message leaves the chat, and the chat error shows the refusal until a composer takes it back.

- `useAgent().submit` settles once the server accepts the turn, once the message is queued, or when the outcome is unknown. It rejects with `TurnRefusedError` for a refused turn. `ChatComposer` takes its own send's refusal back: react-input's composer gives the draft back, only while the composer is untouched, and shows the error either way, and the chat error is cleared, so the refusal is reported once. `TurnRefusedError.uploaded` lists the files the refused submit uploaded, each `{ file, uploadedFile }`; `ChatComposer` hands each to the composer's `context.uploaded`, so they come back as uploaded files before the text and the resend uploads nothing again. A submit from outside a composer, such as a follow-up chip, leaves the chat error showing; catch only `TurnRefusedError` there.
- A turn refused when no submit waits on it, a prefill's or a queued follow-up's, also leaves the chat. `useAgent().refusedTurn` holds its words, its `uploadedFiles` and its error until a composer takes them with `takeRefusedTurn()`, which clears the chat error; `ChatComposer.Provider` does, with react-input's `actions.restoreSubmittedDraft`. After react-input's `clearStoredDrafts()`, as at sign-out, nothing the previous user typed is sent or given back, as the Codex desktop app drops queued follow-ups when the account changes. A pending prefill is removed, even with no `AgentProvider` mounted. Every queued follow-up leaves the queue. A submit still waiting or uploading its files is aborted, its upload included, and rejects with an `AbortError`, as on Stop. `refusedTurn` holds nothing of a turn submitted before the clear: one held is dropped, and a refusal that comes later clears the chat error and gives nothing back. A turn already streaming goes on. A turn submitted after the clear follows the usual rules.
- A refused turn's uploads come back as react-input uploaded files, drawn by `ChatComposer.Attachments`. Pass the submission's `uploadedFiles` to `submit` beside its `files`: the resend sends the same receipts in `metadata.uploads`, before the receipts of new files, and does not upload them again. A host that drops a submission with no text must also count `uploadedFiles`, or a draft of only a restored file is lost.
- A refused regenerate (Try again) keeps its message: nothing goes to a composer, and the chat error keeps Try again. `TurnRefusedError.withdrawn` tells the two apart.
- `MessagesError` (`CompactMessages.Error`) shows the error with or without `onRetry`, and shows no Try again for a refused turn whose message left the chat. Its `children` give the host's text; `undefined` keeps the catalog's sentence: `chat.errorRateLimited` for a 429, `chat.errorRefused` for another refusal, `chat.error` otherwise.
- `ChatComposer.Provider`'s `submitErrorMessage` gives the host's words for a failed send; `undefined` keeps `useSubmitErrorMessage()`'s.

```tsx
const refused = (error: Error) =>
  TurnRefusedError.isInstance(error) && error.cause.statusCode === 400;

<ChatComposer.Provider
  submitErrorMessage={(error) =>
    refused(error) ? t('questionRefused') : undefined
  }
  onSubmit={({ prompt, persistedPrompt, uploadedFiles, files }) =>
    submit({ prompt, persistedPrompt, uploadedFiles, files })
  }
>
  {/* ... */}
</ChatComposer.Provider>;
```

## Start a chat from another page

An entry page, such as a home ask box, can start a new chat with a question. It makes the chat id, writes a prefill with `writePrefill` and goes to the chat page. The `AgentProvider` of that chat id sends the prefill as its first message.

A prefill takes both texts of react-input's submission: `prompt` is what the model reads, with an `[Image #N]` marker for each attachment, and `persistedPrompt` is the user's words, which the user bubble draws.

A prefill's optional `metadata` reaches the first message's metadata, as a submit's `metadata` does; it must be JSON, and the package's `uploads` and `persistedPrompt` keys win over the same keys in it.

The prefill is in `sessionStorage`, so a reload keeps it. The provider sends it under one message id on every attempt, and clears it when the transport accepts the turn, when the user stops it, when a newer question in the chat is accepted, or when the host calls react-input's `clearStoredDrafts()` at sign-out, even with no chat mounted.

When the server refuses the prefill's turn (a `TurnRefusedError`, see below), the provider clears the prefill, so a reload does not send it again, and takes its message out of the chat. A `ChatComposer` gives its words and its uploads back into the composer with the error, while the composer is untouched; with no composer, the chat error shows it. A resend sends the same receipts and does not upload the files again.

A `File` cannot go into `sessionStorage`. To attach files, upload them first under the new chat id with the transport's `uploadFile`, and give the receipts as `uploads`. The first message then carries them in `metadata.uploads`, as a submit with files does. A retry sends the same receipts and does not upload the files again.

```tsx
const chatId = crypto.randomUUID();
const uploads = await Promise.all(
  files.map((file) => transport.uploadFile(chatId, file)),
);
writePrefill({
  prompt: submission.prompt,
  persistedPrompt: submission.persistedPrompt,
  targetChatId: chatId,
  metadata: { source: 'home' },
  uploads,
});
navigate(`/chats/${chatId}`);
```

If an upload fails, nothing is written. Show the error on the entry page and keep the user there. A refused upload rejects with the AI SDK's `APICallError`. A refused send rejects with `TurnRefusedError`, whose `cause` is that `APICallError`. In both, `statusCode` is the server's status and `responseBody` its text, so map the status to your words rather than showing `message`.

An entry page that sends from react-input's `Composer.Root` gets the words `ChatComposer` shows from `useSubmitErrorMessage()`, under a `GenaiMessagesProvider` and with no `AgentProvider`: `composer.sendRateLimited` for a turn refused with 429, `composer.sendRefused` for another refused turn, `composer.uploadTooLarge` for a 413, `composer.uploadUnsupported` for a 415, `composer.uploadFailed` for another refused upload and `composer.sendFailed` for any other error.

```tsx
<Composer.Root submitErrorMessage={useSubmitErrorMessage()} onSubmit={ask} {...words}>
```

## Citations

`CitationPill` draws a source's number and opens its card on hover, tap and keyboard. The host's `children` show in the card. `ref` is the pill's button. A host panel opened from the card gives it as the panel's `finalFocus`, so focus goes back to the pill when the panel closes, also when the card opened on hover and the pill never had focus. To close the card when its action opens the panel, render the action as Base UI's `Popover.Close`.

```tsx
import { Popover } from '@base-ui/react/popover';

const pill = useRef<HTMLButtonElement>(null);

<CitationPill source={source} index={index} ref={pill}>
  <Popover.Close render={<button onClick={() => setPanel(true)} />}>
    Show source
  </Popover.Close>
</CitationPill>
<Sheet open={panel} onOpenChange={setPanel}>
  <SheetContent finalFocus={pill}>…</SheetContent>
</Sheet>
```

An answer's citations come from one walk over its parts, the walk that draws them. `extractAnswer(message)` gives its texts, one per run of consecutive text parts as the screen draws them, each with its citations in reading order, and its sources, numbered from 1 per answer in the order the answer shows them. A source holds the AI SDK `citations` and `source-url` `parts` behind it. A preamble (see [Narration](#narration)) is in neither. `markCitations(text, mark)` puts what `mark` returns where each citation sits. The copy action writes each citation as `[n]` with the numbered sources after the text; a host builds its own copy, such as a note, the same way:

```tsx
const { texts, sources } = extractAnswer(message);
const body = texts
  .map((text) => markCitations(text, ({ source }) => `[${source.number}]`))
  .join('\n');
const references = sources.map(
  ({ number, title, url }) => `[${number}] ${title ?? url}`,
);
```

## Narration

A model often writes a line before a tool call, such as "I'll search the label for…". That text is a preamble, and the chat folds it into the step group instead of drawing it as answer text. A run of text parts is a preamble when a tool call follows it before its step ends, and no citation or `source-url` sits in it or between it and that call. So the answer, which no tool call follows in its step, never folds, and every provider gets the same rule. OpenAI's `phase: 'commentary'` text follows it too.

- While the steps run, the group's line is the latest preamble. Once they settle, the line is the steps' summary again.
- The opened group shows each preamble, muted, before its own steps.
- A streaming text reads as the answer until its tool call starts, then moves into the group's line. A trailing OpenAI commentary is the thinking line until its tool call starts.
- Copy and `extractAnswer` leave preambles out. `useTrajectoryItems()` gives them as `kind: 'preamble'` to a host that draws its own trajectory.

## Images in answers

An answer's Markdown image whose `src` starts with `http:`, `https:` or `//` loads nothing, as in the Codex desktop app: text the model was told to write could put a patient's data in the image URL, and the browser would send it on page view. The image shows its alt text, or `image.unavailable` when it has none. An inline `data:image/` src in png, jpeg, webp, gif or avif, base64-encoded, renders; any other `data:` src, svg included, shows the alt text. A same-origin path keeps streamdown's image. Links are unchanged.

A host with a URL safety service gives it as `imageUrlCheck`, on `CompactMessages.Root` for the chat or on a `Response`. It runs once the image's `src` is complete and gets an `AbortSignal` that aborts when the image leaves the page:

```tsx
import type { ImageUrlCheck } from '@deepagents/react-genai';

const imageUrlCheck: ImageUrlCheck = async (url, signal) => {
  const response = await fetch('/api/url-safety', {
    method: 'POST',
    body: JSON.stringify({ url }),
    signal,
  });
  const { verdict } = await response.json();
  return verdict;
};

<CompactMessages.Root messages={messages} imageUrlCheck={imageUrlCheck}>
```

- `'safe'` draws the image.
- `'unsafe'` on `https:` shows `image.unverified` and a `image.load` button. The button opens a confirm, `image.loadFrom({ host })` with the full URL and `image.loadPrivacy`; `image.load` there loads that one image, and `image.cancel` leaves it. The approval is not kept.
- `'blocked'`, a rejected check and every `http:` image show the alt text, with no way to load it.

A host's own `components.img` wins over all of this.

## Answer typography

An answer's paragraphs, lists, headings and blockquotes are capped at a reading measure of `70ch` of the answer's font size, as Tailwind Typography's `prose` caps its text at `65ch`. Tables, code blocks, the column, the composer and the steps keep their width, and the text keeps to the start edge. The CSS variable `--answer-measure` sets the cap from any ancestor: `none` turns it off, and a length such as `60ch` or `40rem` replaces it:

```tsx
<ChatBot className="[--answer-measure:none]">…</ChatBot>
```

A `Response` the host renders on its own is not capped.

Every `Response` sets `data-slot="response"` on its root, and the package's `styles.css` spaces the answer from there: `2.5rem` above a `##` heading (`1.5rem` right after a table panel, whose own margin makes up the rest, so every `##` sits the same distance down), an opening heading flush with the top, and tighter list items. A paragraph whose only content is bold text, such as `**Dose adjustments**`, carries `data-strong-only` and gets extra space above it as a lead line, but none right under a heading. Only the parsed Markdown counts: `**Apixaban** (plain text)` and `**Dose**:` are not marked. These rules are unlayered, to win over Streamdown's utilities, so a host's override must be unlayered and at least as specific.

## One copy of @zukhruf/ui

The host and this package must use the same copy of `@zukhruf/ui`. Each copy has its own React context. A `ClockProvider` of one copy does not reach a `TheButton` of the other copy, and the button throws `No clock set, use ClockProvider to set one`. For this reason `@zukhruf/ui` is a peer dependency. npm refuses an install when the version of the host is out of the range.

## Move from 7.87.1

- `useAgentStatus()` and `useMessagesStatus()` give `{ status, running }`. `useMessagesStatus()` gave a bare `ChatStatus`: read `.status`. Replace `status === 'submitted' || status === 'streaming'` with `running`, also where `useAgentMessages().status` was read: `running` stays true while a Stop waits for the server's cancel and while a submit waits to be sent.
- Inside a message, read `useMessageItem().running` in place of `index === messages.length - 1 && running`.
- `isToolAborted(part, running)` and `isToolStateAborted(state, running)` take the message's `running` from `useMessageItem()`, not a `ChatStatus`.
- `useIsToolAborted` is gone. Call `isToolAborted(part, useMessageItem().running)`.
- `TipProvider` takes `running` in place of `streaming`.

## Move from 7.5.2

Version 7.5.2 lists `@zukhruf/ui` as a dependency, with the range `^0.8.10`. An install with no lockfile gets a version of `@zukhruf/ui` that has the clock. Then a component that waits on a timer throws `No clock set, use ClockProvider to set one` at render.

Do these steps:

1. Add `@zukhruf/ui` to the dependencies of the host.
2. Put a `ClockProvider` above the components of this package, at the root of the host.
