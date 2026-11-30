# Dictation.Root takes Esc in the capture phase, so a popup inside it closes only once the dictation is done

Status: ruled by Ezz on 2026-11-30 (deepagents #6630). Amends ADR 0011 for `Dictation.Root`.

## Context

ADR 0011 made Esc stop a dictation and keep its text, in the bubble phase on both roots. Meddit's note editor puts its `Dictation.Root` above a Base UI Popover (desktop) and a Base UI Drawer (phone), with the field inside the popup. There Esc while recording never reached the Root: Base UI's dismiss handles Escape in the popup's own React `onKeyDown` and calls `preventDefault` and `stopPropagation` (`@base-ui/react` 1.9.0, `floating-ui-react/hooks/useDismiss.js:97-119`, wired at :498). The popup closed and the microphone kept recording. ⌃⇧D was not affected: it already ran in the capture phase, and Base UI's dismiss ignores every key but Escape.

The leaders give Esc to the owner of the innermost layer. The Codex desktop app's feedback dialog holds a dictation; its `onEscapeKeyDown` stops the dictation with `insert` and keeps the dialog open while the dictation starts or records, uses the key up while the transcript is prepared, and lets the dialog close once the dictation is idle (`472476@9424`, `@6265`). Codex's composer keys also listen in the capture phase (`907538@4636634`).

## Decision

- `Dictation.Root` handles Esc in its `onKeyDownCapture`, after the host's own `onKeyDownCapture` and after ⌃⇧D. It has no bubble-phase handler.
- An Esc that is already `defaultPrevented` passes untouched, so a host that runs earlier in the capture phase can claim it.
- While the dictation starts or records, Esc stops it with `insert`; while it finishes, Esc is used up and nothing changes. In those three states the Root calls `preventDefault` and `stopPropagation`, so a popup under the Root never sees the key.
- While the dictation is idle, failed or unavailable, Esc passes through untouched, so a popup around the field closes on Esc.
- Inside a Base UI Popover or Drawer under the Root, the first Esc stops the dictation, keeps the text and leaves the popup open; the second Esc closes it. An idle Esc closes the popup at once.
- `Composer.Root` stays in the bubble phase, as ADR 0011 says: its own popup, reverse search and shortcuts panel close on Esc first.

## Consequences

- A host gets no `onOpenChange(false, { reason: 'escape-key' })` and no Root-level `onKeyDown` for an Esc the dictation used. It still sees that Esc in its own `onKeyDownCapture` on the Root. Meddit's workaround, which called `stop('insert')` on the popup's `escape-key` close, can go once the toggle keeps focus after a click on it (#6654, below).
- Known gap: Radix popups. Radix's `DismissableLayer` listens on the document in the capture phase, before any React handler, so no handler on the Root can win. A host on Radix claims Esc in its `onEscapeKeyDown`: `preventDefault` and `stop('insert')` while the dictation starts or records, as Codex does.
- Known gap: a popup the field opens inside the Root, such as a listbox. Codex lets an open listbox, menu or dialog win over the composer's keys. Under the Root, the dictation wins while it runs, and that popup gets Esc only once the dictation is idle. No call site has such a popup, so there is no skip rule.
- The Root sees only keys whose target is inside it, so the toggle must keep focus while a dictation runs. A natively `disabled` button loses focus in Chromium, and after a click on the toggle focus fell to `<body>`, where Esc reached the document and closed the popup while the microphone kept recording (#6654). So the toggle stays enabled while starting (`aria-busy`; a click cancels the start with `abort`, and the host's label says so, as Codex's "Starting dictation; click to cancel" does), and is `aria-disabled` while finishing (Base UI's `focusableWhenDisabled`: it keeps focus and ignores clicks). It is natively `disabled` only while it is unavailable or refused by `disabled`, when no dictation runs. Codex's own mic button does not need this, since its Esc runs from a window capture listener; a window listener would need a registry of the active field, which this Root-scoped design avoids. A one-off Chromium probe proved it on 2026-11-30.
- happy-dom has no `MediaRecorder`, so the repo's tests prove only the idle half: an Esc inside a real Base UI Popover under the Root closes the popover. A one-off Chromium fake-microphone probe proved the recording half on 2026-11-30; it proves that day, not the future.
