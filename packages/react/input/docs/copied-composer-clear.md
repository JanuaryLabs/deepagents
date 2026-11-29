# Copied composer clear

`Composer.Root` empties its editor and its structured state in two places. Under the Rule of Three they stay copied until a third place needs the same clear. Until then, mirror every fix in both places and name both in the commit.

| Code                     | Source                                                              | Copy                                                      |
| ------------------------ | ------------------------------------------------------------------- | --------------------------------------------------------- |
| The composer clear block | submit's clear, after `onSubmit` (`src/lib/Composer.tsx`, `submit`) | `emptyAfterDraftsCleared` (`src/lib/Composer.tsx`, #6535) |

What the copy changes, and why:

- It releases every attached file and empties `attachedImagesRef`. Submit keeps them, because the send that is in flight owns them until it settles.
- It resets the reset baseline (`initialContentRef`, `initialRemoteImagesRef`, `initialUploadedFilesRef`) to an empty draft. Submit keeps the baseline. After `clearStoredDrafts()`, `Composer.Reset` must not bring back the previous user's text.
- It keeps `state.history` as it is. Submit pushes the sent prompt into the history first.

Both set the same fields to empty: the editor content, `remoteImagesRef`, `uploadedFilesRef`, `historyCursorRef`, the remote images, the active popup, and the state's text, cursor, elements, mention bindings, image attachments, remote images, uploaded files, pending pastes, selected remote image, error and shortcuts panel.
