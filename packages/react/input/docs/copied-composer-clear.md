# Copied composer clear

`Composer.Root` empties its editor and its structured state in two places. Under the Rule of Three they stay copied until a third place needs the same clear. Until then, mirror every fix in both places and name both in the commit.

| Code                     | Source                                                              | Copy                                                      |
| ------------------------ | ------------------------------------------------------------------- | --------------------------------------------------------- |
| The composer clear block | submit's clear, after `onSubmit` (`src/lib/Composer.tsx`, `submit`) | `emptyAfterDraftsCleared` (`src/lib/Composer.tsx`, #6535) |

What the copy changes, and why:

- It releases every attached file and empties `attachedImagesRef`. Submit keeps them, because the send that is in flight owns them until it settles.
- It resets the reset baseline (`initialContentRef`, `initialUploadedFilesRef`) to an empty draft. Submit keeps the baseline. After `clearStoredDrafts()`, `Composer.Reset` must not bring back the previous user's text.
- It empties `state.history`, `state.killBuffer` and `richKillBufferRef`, and closes a reverse search (`state.reverseSearch`), as the Codex desktop app's logout forgets its prompt history (#6578). Submit pushes the sent prompt into the history and keeps the kill buffer, so the same user can recall and yank after a send.
- It empties the editor's undo history (#6623): after `replaceEditorContent(emptyDoc())` it swaps in a new `EditorState` with the same doc and plugins, because Tiptap's `setContent` leaves the swap undoable and neither Tiptap nor prosemirror-history can empty the undo stack (`addToHistory: false` keeps an earlier replace of the whole text undoable). Submit keeps its undo history, so the same user can still undo after a send.

Both set the same fields to empty: the editor content, `uploadedFilesRef`, `historyCursorRef`, the active popup, and the state's text, cursor, elements, mention bindings, image attachments, uploaded files, pending pastes, error and shortcuts panel.
