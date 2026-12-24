import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startSupergateway } from 'supergateway';

/*
 * The browser service: Chrome DevTools MCP, which serves only stdio, on a
 * Streamable HTTP URL that eve's browser connection reaches. Every client
 * shares one server process, so every chat drives the same Chrome window.
 */
const { values } = parseArgs({
  options: {
    headless: { type: 'boolean', default: false },
    executablePath: { type: 'string' },
  },
});

const gateway = await startSupergateway({
  port: Number(process.env.BROWSER_PORT ?? 8931),
  host: '127.0.0.1',
  config: {
    mcpServers: {
      browser: {
        command: process.execPath,
        args: [
          fileURLToPath(
            import.meta
              .resolve('chrome-devtools-mcp/out/Default/gen/src/bin/chrome-devtools-mcp.js'),
          ),
          '--categoryExperimentalWebmcp=true',
          '--chrome-arg=--enable-features=WebMCP',
          '--isolated',
          '--no-usage-statistics',
          '--no-performance-crux',
          ...(values.headless ? ['--headless'] : []),
          ...(values.executablePath === undefined
            ? []
            : [`--executablePath=${values.executablePath}`]),
        ],
        outputTransport: 'streamableHttp',
        stateful: true,
        processSharing: 'all',
        minProcesses: 1,
      },
    },
  },
});
for (const { url } of gateway.servers) {
  if (url !== undefined) console.log(`Browser MCP: ${url}`);
}

const stopped: PromiseWithResolvers<void> = Promise.withResolvers();
process.once('SIGINT', () => stopped.resolve());
process.once('SIGTERM', () => stopped.resolve());
await stopped.promise;
await gateway.close();
