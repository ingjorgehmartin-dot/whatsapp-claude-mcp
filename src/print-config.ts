#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const server = path.join(path.dirname(fileURLToPath(import.meta.url)), 'server.js');
const cfg = { mcpServers: { whatsapp: { command: process.execPath, args: [server] } } };
const file =
  process.platform === 'win32'
    ? path.join(process.env.APPDATA || '', 'Claude', 'claude_desktop_config.json')
    : process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
      : path.join(os.homedir(), '.config', 'Claude', 'claude_desktop_config.json');

console.log(`\nPega esto en ${file}\n(si ya tienes otros "mcpServers", agrega solo la entrada "whatsapp"):\n`);
console.log(JSON.stringify(cfg, null, 2));
console.log(`\nPara Claude Code, en cambio:\n  claude mcp add whatsapp -s user -- "${process.execPath}" "${server}"\n`);
