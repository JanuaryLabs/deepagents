# We keep our backends and adopt none of the community AI SDK adapters

Status: ruled by Ezz on 2026-12-10 in the paper review (#7361): keep ours, adopt none.

## Context

The AI SDK ships two sandbox adapters, `@ai-sdk/sandbox-vercel` and `@ai-sdk/sandbox-just-bash`. We already use the second (docs/aisdk-parity.md, rows C32 to C46). Since then, community adapters for our other backends have appeared on npm. Before moving our code, we checked whether one of them can replace it (survey of 2026-12-10, 11 packages, 11 findings probed live on Docker and microsandbox, 12 read in source).

The requirements, from our contract and its callers:

|     | Requirement                                                                            | Why                                                  |
| --- | -------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| R1  | the current `Experimental_SandboxSession` (with `stat`, `listDirectory`, `deleteFile`) | the AI SDK's session type, which `agent()` passes on |
| R2  | `run` honors `maxOutputLength` and reports the full length                             | the bash tool cuts output by it (row C33)            |
| R3  | abort stops the process inside the sandbox                                             | a stopped turn must not leave commands running       |
| R4  | open by key attaches, starts or creates; two processes get the same sandbox            | several processes on several hosts share chats       |
| R5  | stop keeps files; a handle after delete rejects with a typed not-found error           | Zukhruf's idle stop and handle eviction (#5145)      |
| R6  | close without stopping                                                                 | a process lets go of a chat it does not own          |
| R7  | an install step at creation                                                            | installers                                           |
| R8  | bind mounts and external named volumes                                                 | durable chat files                                   |
| R9  | a remote engine (Docker over SSH)                                                      | production runs Docker over SSH                      |

## Decision

Keep every backend of ours. Adopt none of the candidates.

| Backend               | Best candidate                            | Fails                                                                                                                                                     |
| --------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Docker                | `ai-sdk-sandbox-docker` 0.1.2             | R1 (no stat, list or delete, probed), R2, R3 (`run` abort leaves the command alive, probed), R4 (a second create replaces the live container, probed), R5 |
| Docker                | `@tanstack/ai-sandbox-docker` 1.1.1       | R1 (TanStack's own handle type), R2, R4 (no names), R8                                                                                                    |
| microsandbox          | `ai-sdk-sandbox-microsandbox` 0.1.4       | R2 (probed), R4 (the second opener gets `SandboxAlreadyExistsError`, probed), R8 (host binds only). Passed R1, R3 and R5 in a live probe                  |
| Apple `container`     | `@lgrammel/apple-container-sandbox` 1.1.0 | R1, R2, R4 (create only), R5 (read in source; this host is Linux)                                                                                         |
| Host (SRT)            | `ai-sdk-sandbox-runtime` 0.1.4            | R2, R4 (create conflicts, resume never creates)                                                                                                           |
| Host (no confinement) | `ai-sdk-sandbox-local` 0.1.2              | R1, R2, R4                                                                                                                                                |

No candidate reads `maxOutputLength` anywhere in its code (checked in all 11 packed packages). Six of them are typed against `HarnessV1SandboxProvider`, which `@ai-sdk/harness` removed in 1.0.200 (2026-12-02).

## Consequences

- Our backends move as they are (ADR 0006).
- R4 is our own requirement. The AI SDK's harness contract splits create (never resumes) from resume (never creates), so no upstream adapter will offer get-or-create.
- When `ai-sdk-sandbox-microsandbox` gains R2, R4 and R8, check it again. It is the closest one.
