#!/usr/bin/env node
// Local mode: Claude Desktop / Claude Code launch this over stdio.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WhatsApp } from './whatsapp.js';
import { dataDir } from './paths.js';
import { createMcpServer } from './tools.js';

const wa = new WhatsApp({ dataDir: dataDir() });
const server = createMcpServer(wa);

async function main() {
  await server.connect(new StdioServerTransport());
  wa.start().catch((e) => process.stderr.write(`[whatsapp] ${String(e)}\n`));
  const shutdown = async () => {
    await wa.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('close', shutdown);
}

main().catch((e) => {
  process.stderr.write(`Fatal: ${String(e)}\n`);
  process.exit(1);
});
