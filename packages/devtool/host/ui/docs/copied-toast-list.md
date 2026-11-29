# The kit's toast list: the places that hold it

`@zukhruf/shadcn`'s `Toaster` renders its toasts at the bottom, stacking upward, with Base UI's default swipe (down or right). Its `ToastList` and `ToastIcon` are not exported (`node_modules/@zukhruf/shadcn/dist/components/toast.js:36-61`, 0.8.179), and `Toaster` passes its props to `ToastProvider` only, so a host that places toasts elsewhere composes the exported parts and copies the list. `@zukhruf/shadcn` is never changed for this (Ezz, 2026-11-29). This is strike 2 (#6373), counting the kit's own list.

| #   | Place                                                                                            | What differs                                                                                                                                                                                                                                                                                        |
| --- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `@zukhruf/shadcn` `dist/components/toast.js` `ToastList`, `ToastIcon` (source)                   | bottom: viewport `bottom-4`, end-anchored from `sm`; toast `bottom-0 origin-bottom`, stacks upward, enters and leaves downward; swipe down or right                                                                                                                                                 |
| 2   | deepagents `packages/devtool/host/ui/src/app/toaster.tsx` `TopToaster`, `ToastList`, `ToastIcon` | top-center: viewport `top-4 bottom-auto sm:start-4 sm:mx-auto`; toast `top-0 bottom-auto origin-top`, the kit's `--offset-y` and collapsed transform mirrored to stack downward, the hover bridge `after:` above it, enters and leaves upward (`-150%`); `swipeDirection={['up', 'left', 'right']}` |

What is the same: the list maps `useToastManager().toasts` to `Toast > ToastContent > ToastIcon, a title and description column, ToastAction, ToastClose`; `ToastIcon` is the kit's markup as written (one icon per type, the `toast-icon` span).

Why: the toasts sit top-center, as in the Codex desktop app, so they never cover the composer's Send and Stop; only a composition sets `swipeDirection`, a `Toast.Root` prop no stylesheet can change (Base UI `toast/root/ToastRoot.mjs:47`). The probe that chose this route: `~/.agent-backlog/handoff/deepagents-6373-6473/placement.md`.

Interim rule: mirror every fix to the list, the icon or the top classes in each copy, and name each file in the commit. When the kit changes its `ToastList` or `ToastIcon`, update this copy.

A third consumer (Meddit's mount, `apps/web/src/main.tsx`, is the next) extracts it from the three copies, into a home that is not `@zukhruf/shadcn`.
