# @deepagents/react-genai

This package provides reusable chat, composer, message, trajectory and
interactive-element primitives for React hosts.

## Module seam

- The package is application-agnostic and must not call a product API.
- Hosts inject the AI SDK `ChatTransport`, tool registry, interactive elements,
  and application behavior through the exported providers and contexts.
- The host gives the clock with `ClockProvider` of `@zukhruf/ui`. Components
  render inside the host's tree, so this package gives none. See
  [README.md](./README.md#the-clock).
- `ZukhrufChatTransport` is the package's one HTTP adapter: the client of the
  Zukhruf session protocol (`@deepagents/experimental/zukhruf/http`). The host
  builds it (`ZukhrufChatTransport.discover`) and injects it; it reads the
  protocol (`history()`, `open()`) and sends and streams turns. No component
  fetches on its own. Any other HTTP API, a product's included, belongs to the
  consuming host.
- Reusable presentation primitives live under `src/lib/ui`; product-specific
  renderers and vocabulary stay in their host application.

## Composition

Prefer compound primitives backed by context. Keep default assemblies
fetch-free so hosts can recompose them without replacing package internals.
