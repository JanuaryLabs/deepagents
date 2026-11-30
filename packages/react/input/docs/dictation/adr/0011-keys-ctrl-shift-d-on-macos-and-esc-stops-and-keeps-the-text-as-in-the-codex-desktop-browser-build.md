# Keys: ⌃⇧D on macOS, and Esc stops and keeps the text, as in the Codex desktop app's browser build

Status: ruled by Ezz on 2026-11-29 (deepagents #6520, with #6519).

Amended by Ezz on 2026-11-30 (deepagents #6630): `Dictation.Root` takes Esc in the capture phase, so a popup inside it closes only once the dictation is done ([ADR 0012](./0012-dictation-root-takes-esc-in-the-capture-phase-so-a-popup-inside-it-closes-only-once-the-dictation-is-done.md)). The text below is kept as it was ruled.

## Context

Dictation had no keyboard control. The composer and `Dictation.Root` started and stopped only from their buttons, and Esc during a recording did nothing. Meddit's note editor bound Esc to cancel, which drops the recording.

The Codex desktop app names the command `composer.toggleDictation`. Its desktop build binds Cmd/Ctrl+Shift+D. Its browser build binds Ctrl+Shift+D on macOS and nothing on other platforms (`early-bootstrap-631@37754`, `907538@1587162`), because Ctrl+Shift+D is a browser shortcut there (Chrome's "Bookmark all tabs" on Windows). The shortcut works only while focus is in the field or its dictation buttons. Esc in the composer, its recording bar and a plain textarea stops the dictation and keeps the text; while the transcript is still being prepared, Esc does nothing (`747462@264251`, `411894@67270`, `472476@9424`). The only Esc that discards belongs to press-and-hold dictation, which react-input does not have (ADR 0008, "Later").

## Decision

- ⌃⇧D toggles dictation on macOS only, matched on `event.code` (`KeyD`), so a non-Latin layout such as Arabic works. It acts while focus is inside `Composer.Root` or `Dictation.Root`. While starting or recording it stops with `insert`; otherwise it starts. It runs in the capture phase, because Tiptap's macOS keymap binds Ctrl-D.
- Esc while starting or recording stops with `insert` and keeps the text. While finishing it is used up and changes nothing. While idle it passes through. In the composer it runs after the popups, the reverse search and the shortcuts panel have had Esc.
- The toggle names its shortcut in `aria-keyshortcuts`, and react-genai's Dictate tooltip shows it, as Codex does. The shortcuts panel has no row for it, and a host cannot rebind it.
- `DictationApi.shortcut` is the bound shortcut, or `null` on a platform with no binding.
- `Dictation.Root` renders a `div` (`data-slot="dictation"`) to own the key scope.

## Consequences

- Meddit's note editor changes from Esc = discard to Esc = keep, and its own Esc cancel branch goes.
- Every host's layout gains `Dictation.Root`'s block `div` around its children.
- happy-dom has no `MediaRecorder`, so the repo's tests prove the types, the `div`, the order of Esc handling and the shortcut's absence off macOS. A one-off Chromium fake-microphone probe proved the recording behavior on 2026-11-29; it proves that day, not the future.
