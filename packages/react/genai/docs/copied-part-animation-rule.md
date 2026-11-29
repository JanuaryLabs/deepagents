# Copied part animation rule

A text or reasoning part animates only while the message that holds it is the one the run is writing and the stream is still writing it: `running && status === 'streaming' && state === 'streaming'`. The rule is written in two places. Under the Rule of Three it stays copied until a third place needs it. Until then, mirror every fix in both places and name both files in the commit.

| Code                    | Copies                                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The part animation rule | `src/lib/chat/message-parts.tsx` (`AssistantTextPart`, `isAnimating`), `src/lib/chat/trajectory/segments/index.tsx` (`SegmentReasoning`, `isAnimating`) |

Both read `running` from `useMessageItem()` (the message grain, #6451) and the part's own `state` from the AI SDK (`TextUIPart.state`, `ReasoningUIPart.state`). The message guard is needed because a stream cut before its end event leaves the part at `'streaming'` (#6451 probe). The `status` guard (`useMessagesStatus()`) is needed because the message stays `running` after Stop until the server answers the cancel, while no stream writes (#6587).
