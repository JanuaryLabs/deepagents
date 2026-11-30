# @deepagents/react-input

A headless chat composer for React: `Composer` and its parts, from `@deepagents/react-input/browser`. A host is the app that renders the composer. The host gives the look and the clock. `@deepagents/react-genai` gives the composer the look of its chat kit as `ChatComposer`.

## Install

```sh
npm i @deepagents/react-input @zukhruf/ui
```

The peer dependencies are `@zukhruf/ui` and `react` 19. Install `@zukhruf/ui` yourself. npm does not install it for you when `legacy-peer-deps` is set.

## Stylesheet

Import the stylesheet in the Tailwind CSS v4 file of the host, after Tailwind. Use a plain `@import` statement, without `layer()`:

```css
@import 'tailwindcss';
@import '@deepagents/react-input/styles.css';
```

The stylesheet names the built components of this package with `@source`, so Tailwind generates the classes they use. The host writes no `@source` for this package.

A host of `@deepagents/react-genai` imports `@deepagents/react-genai/styles.css` instead, which imports this stylesheet.

## The clock

`Composer` reads the time of a submission from `useClock` of `@zukhruf/ui`, which throws at its first render when no `ClockProvider` is above it. The composer renders inside the tree of the host, so this package gives no clock. The tree has one clock, and the host gives it.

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
    <Composer.Root
      editorAriaLabel="Message"
      submitFailedMessage="Could not send the message"
      onSubmit={onSubmit}
    >
      <Composer.Content>
        <Composer.Editor placeholder="Ask anything" />
      </Composer.Content>
    </Composer.Root>
  </ClockProvider>,
);
```

The host and this package must use the same copy of `@zukhruf/ui`. Each copy has its own React context, and a `ClockProvider` of one copy does not reach a `Composer` of the other. For this reason `@zukhruf/ui` is a peer dependency.

## Words

The parts ship no words ([ADR 0007](./docs/dictation/adr/0007-react-input-ships-no-words-or-icons-and-react-genai-ships-chatcomposer-dictate.md)). Each part that shows or announces text takes it as a required prop: `Composer.Root`'s `editorAriaLabel`, `submitFailedMessage`, `submitErrorMessage`, `unsupportedFileMessage`, `unknownCommandMessage`, `attachmentLabel`, `pastedTextLabel` and `missingAttachmentMessage` (and `expandedTextLimit`'s `message`, beside its `maxChars`, and `fileSizeLimit`'s `message`, beside its `maxBytes`), `Composer.Editor`'s `placeholder`, `Composer.Attachments`' `aria-label`, `removeLabel` and `removeIcon`, `Composer.Popup`'s `listboxLabel`, `noMatchesLabel` and `argsLabel`, `Composer.AttachFiles`' `inputLabel`, `Composer.Shortcuts`' `heading`, `closeLabel`, `groupTitles` and `descriptions`, `Composer.Footer`'s `draftHints`, `popupHints` and `reverseSearchHints`, and `PersistedPromptText`'s `skillIcon` and `pastedTextLabel`. `submitErrorMessage(error)` gives the words for an `Error` that `onSubmit` rejects with, such as a failed upload, so its raw message stays off the page; `submitFailedMessage` is for any other rejection. `attachmentLabel({ media, number })` names an attachment wherever the user sees it: its token in the editor, its preview in `Composer.Attachments`, its remove button through `removeLabel(label)` and the alert of `missingAttachmentMessage({ label })`. `pastedTextLabel({ chars })` draws a pasted block in the editor and in `PersistedPromptText`. Only the drawing uses these words: the token text stays the identity, so the prompt the model reads, a copy, the stored draft and the history carry `[Image #N]` and `[Pasted Content N chars]`, and a send expands a paste to its text. `ChatComposer` of `@deepagents/react-genai` fills the ones it renders from its message catalog; it renders no `Composer.Shortcuts` or `Composer.Footer`, so a host that uses those passes their words itself.

## Accepted files

`Composer.Root`'s `acceptedMediaTypes` is the one list of the files the composer takes. `Composer.AttachFiles` offers it as its picker's `accept`, and a picked, pasted or dropped file must have one of its types. An entry is an exact type such as `image/png` or a whole family such as `image/*`, and only `image/`, `video/` and `audio/` types can be named. Any other file is refused with `unsupportedFileMessage`, and no attachment is added. A chat host passes the media types its server takes, such as the `mediaTypes` that the uploads capability of Zukhruf's discovery lists:

```tsx
<Composer.Root acceptedMediaTypes={discovery.capabilities.uploads.mediaTypes} {...words}>
```

Without the list, the composer takes any image, video or audio file, and a pasted or dropped file of another type becomes an `@name` mention, as a coding agent reads a file by its path. The picker still refuses such a file.

`fileSizeLimit` caps the bytes of one attachment. A picked, pasted or dropped file over `maxBytes` is refused with `message({ name, maxBytes })`, and nothing is attached, so nothing is uploaded; a file of exactly `maxBytes` is taken. A file of a type the composer does not take is refused as unsupported whatever its size, and a mention carries no bytes, so the limit leaves it alone. A chat host passes the limit its server enforces, such as the `maxBytes` that the uploads capability of Zukhruf's discovery advertises:

```tsx
<Composer.Root
  fileSizeLimit={{
    maxBytes: discovery.capabilities.uploads.maxBytes,
    message: ({ name, maxBytes }) => t('fileTooLarge', { name, maxBytes }),
  }}
  {...words}
>
```

A submission carries its attached files in `files`, in placeholder order (`[Image #1]` first), so a host uploads them without reading `items`:

```tsx
<Composer.Root onSubmit={(submission) => send(submission.prompt, submission.files)} {...words}>
```

When the promise `onSubmit` returns rejects, the composer shows the error. The draft comes back, its text, images and uploaded files, only when it was the latest send and the composer is untouched: nothing typed and nothing attached since the send. It then replaces the composer's content. Otherwise the typed draft stays and the failed one does not come back. A rejection named `AbortError`, as an aborted `fetch` gives, shows no error: the user stopped the send, nothing failed. With a `draftKey`, a settled send writes the stored draft only under the same rule: success clears it, a rejection stores the failed draft. After unmount the composer counts as untouched.

A host that stores a sent file before its send fails, such as an upload made before the server refused the turn, says so with `onSubmit`'s second argument: `context.uploaded(file, uploadedFile)`, with the `File` from the submission's `files`. The rejected send then gives that file back as the uploaded file, a tile before the text, and its token leaves the text; the stored draft keeps it, and a resend sends it by reference with no `File`. Every other part of the draft comes back as it was sent. It throws for a `File` the send did not attach.

A send that fails after its `onSubmit` settled, such as a turn the server refuses once its queued turn comes, is given back with `useComposer().actions.restoreSubmittedDraft(source, { error })`: `source` is a `ComposerDraftSource`, as `onSubmit`'s `editableSource` is. It replaces the content, and with a `draftKey` writes the stored draft, only while the composer is untouched, the same rule a rejected send follows, and shows `error` worded by `submitErrorMessage` either way.

A draft stored with a `draftKey` stays on the device until it is sent or emptied. Call `clearStoredDrafts()` from `@deepagents/react-input/browser` when the user signs out, as the Codex desktop app wipes its composer drafts at logout. It needs no composer in reach, so a sign-out route action can call it:

```ts
import { clearStoredDrafts } from '@deepagents/react-input/browser';

export async function signOutAction() {
  await authClient.signOut();
  clearStoredDrafts();
}
```

It removes every stored draft, of every `draftKey`, and no other `localStorage` key. Every composer mounted at that moment is emptied: its prompt history (Up-arrow and Ctrl+R recall), its kill buffer (Ctrl+Y) and its undo history (Ctrl+Z) are forgotten too, as the Codex desktop app's logout forgets its prompt history, and `Composer.Reset` then goes back to an empty draft. A send already in flight gives nothing back: when it settles, it neither stores its draft nor restores it into the composer, and a success does not remove a draft typed since. Sends made after the call follow the usual rules. When several accounts share a device, put the user id in `draftKey`. A host that holds the user's words outside the composer hears each clear with `onStoredDraftsCleared(listener)`, which returns the unsubscribe; react-genai uses it to drop a refused turn, a pending prefill and every queued or unsent follow-up.

A `ComposerUploadedFile` is a file the host already stores, such as an upload a refused send gives back. It comes in only through `source.uploadedFiles` and `context.uploaded`. `Composer.Attachments` draws it as the same tile as an attached file, with a remove button. It is numbered before the text's attachments. A submission lists it in `uploadedFiles` and as an `uploaded_file` item, and carries no `File` for it: the host sends it again by reference and does not upload it again. The stored draft keeps it. The prompt history does not: a recall can land in another chat, where the host's file is not the chat's.

## Features

[COMPOSER_FEATURE_MATRIX.md](./COMPOSER_FEATURE_MATRIX.md) lists what the composer does and the contract of each feature.
