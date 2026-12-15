#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BrowserManager } from './browser-manager.js';
import { createChromePilotServer } from './server.js';

async function runDoctor(): Promise<void> {
  const manager = new BrowserManager();
  const entryPath = fileURLToPath(import.meta.url).replace(/\\/g, '/');

  console.log('chrome-pilot-mcp doctor\n');
  console.log(`- Node.js: ${process.version}`);

  const cdpUrl = await manager.discoverCdpUrl(process.env.CDP_URL);
  if (cdpUrl) {
    console.log(`- Chrome CDP: REACHABLE at ${cdpUrl}`);
  } else {
    console.log(
      '- Chrome CDP: not detected on 9222/9223/9229 or DevToolsActivePort (start Chrome with --remote-debugging-port=9222 or use mode="launch"/"auto")',
    );
  }

  let launchStatus = 'unavailable';
  try {
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    await browser.close();
    launchStatus = 'system Chrome ready (channel: "chrome")';
  } catch {
    try {
      const browser = await chromium.launch({ headless: true });
      await browser.close();
      launchStatus = 'Playwright Chromium ready';
    } catch {
      launchStatus = 'no launchable browser found (run `npx playwright-core install chromium`)';
    }
  }
  console.log(`- Managed launch: ${launchStatus}`);

  console.log('\nReady-to-paste MCP client config:\n');
  console.log(
    JSON.stringify(
      {
        mcpServers: {
          'chrome-pilot': {
            command: 'node',
            args: [entryPath],
            env: {
              CDP_URL: cdpUrl || 'http://127.0.0.1:9222',
            },
          },
        },
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  if (process.argv.includes('--doctor')) {
    await runDoctor();
    return;
  }

  const { server, manager } = createChromePilotServer();
  const transport = new StdioServerTransport();

  const cleanup = async () => {
    await manager.disconnect().catch(() => {});
    process.exit(0);
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  await server.connect(transport);
}

main().catch((err) => {
  console.error('[chrome-pilot-mcp] Fatal startup error:', err);
  process.exit(1);
});
