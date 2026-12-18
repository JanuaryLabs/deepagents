import { defineMcpClientConnection } from 'eve/connections';

/** The browser service `browser.ts` runs: Chrome DevTools MCP over Streamable HTTP. */
export default defineMcpClientConnection({
  url: process.env.BROWSER_MCP_URL ?? 'http://127.0.0.1:8931/browser/mcp',
  description:
    "Chrome DevTools with WebMCP: open and list pages, list and run a website's WebMCP tools, take screenshots and interact with pages.",
  listingTimeoutMs: 30_000,
});
