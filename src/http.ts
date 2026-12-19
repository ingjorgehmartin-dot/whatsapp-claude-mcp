#!/usr/bin/env node
// Remote mode: an always-on HTTPS server you add to claude.ai as a custom connector,
// so it works in Claude Duet, the Claude mobile apps and claude.ai on the web.
import http from 'node:http';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { WhatsApp } from './whatsapp.js';
import { dataDir } from './paths.js';
import { createMcpServer } from './tools.js';

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.MCP_API_KEY || '';
if (API_KEY.length < 24) {
  console.error('Falta MCP_API_KEY (mínimo 24 caracteres). Genera una con: node -e "console.log(require(\'crypto\').randomBytes(24).toString(\'hex\'))"');
  process.exit(1);
}

const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);
const wa = new WhatsApp({ dataDir: dataDir(), log: (m) => log(`whatsapp: ${m}`) });

// ---------- login state (for the web page) ----------
let latestQR: string | null = null;
let pairingCode: string | null = null;
let loginTimer: NodeJS.Timeout | undefined;

async function beginLogin(phone?: string) {
  latestQR = null;
  pairingCode = null;
  if (loginTimer) clearTimeout(loginTimer);
  await wa.beginLogin({
    onQR: (qr) => (latestQR = qr),
    pairingPhone: phone,
    onPairingCode: (code) => (pairingCode = code),
  });
  // Don't keep generating QR codes forever if nobody scans.
  loginTimer = setTimeout(() => {
    if (wa.state !== 'open') {
      log('Vinculación no completada en 5 min; deteniendo.');
      wa.stop();
      latestQR = pairingCode = null;
    }
  }, 5 * 60 * 1000);
}

// ---------- helpers ----------
const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function authorized(req: http.IncomingMessage, url: URL): boolean {
  const h = req.headers;
  const bearer = typeof h.authorization === 'string' && h.authorization.startsWith('Bearer ') ? h.authorization.slice(7).trim() : '';
  const candidates = [bearer, String(h['x-api-key'] ?? ''), url.searchParams.get('key') ?? ''];
  return candidates.some((c) => c && safeEq(c, API_KEY));
}

const readBody = (req: http.IncomingMessage): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 4 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve(undefined);
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

async function loginPage(url: URL): Promise<string> {
  const key = url.searchParams.get('key') ?? '';
  const k = encodeURIComponent(key);
  const stats = wa.store.db.prepare('SELECT (SELECT COUNT(*) FROM chats) c, (SELECT COUNT(*) FROM messages) m').get() as { c: number; m: number };
  let body: string;
  let refresh = true;

  if (wa.state === 'open') {
    body = `<h2>✅ WhatsApp conectado</h2>
      <p>${stats.c} chats y ${stats.m} mensajes guardados${wa.historyProgress != null && wa.historyProgress < 100 ? ` (sincronizando historial: ${wa.historyProgress}%)` : ''}.</p>
      <p>Ya puedes usarlo desde Claude. Esta página se puede cerrar.</p>`;
    refresh = wa.historyProgress != null && wa.historyProgress < 100;
  } else if (pairingCode) {
    body = `<h2>Escribe este código en tu teléfono</h2>
      <p class="code">${esc(pairingCode)}</p>
      <p>WhatsApp Business → Configuración → Dispositivos vinculados → Vincular un dispositivo → <b>Vincular con el número de teléfono</b>.</p>`;
  } else if (latestQR) {
    const svg = await QRCode.toString(latestQR, { type: 'svg', margin: 2, width: 300 });
    body = `<h2>Escanea con tu teléfono</h2>
      <div class="qr">${svg}</div>
      <p>WhatsApp Business → Configuración → <b>Dispositivos vinculados</b> → Vincular un dispositivo.</p>
      <p class="muted">El código se renueva solo. ¿Estás viendo esta página en el mismo celular? Usa mejor el código por número:</p>
      <form method="post" action="/login/start?key=${k}"><input name="phone" placeholder="Tu número con código de país, p. ej. 5215512345678" inputmode="numeric" required><button>Obtener código</button></form>`;
  } else if (wa.state === 'connecting') {
    body = `<h2>Conectando…</h2>`;
  } else {
    refresh = false;
    body = `<h2>Vincular WhatsApp</h2>
      <p>Estado: <b>${esc(wa.state)}</b>. ${stats.m ? `Hay ${stats.m} mensajes guardados de antes.` : ''}</p>
      <form method="post" action="/login/start?key=${k}"><button>Mostrar código QR</button></form>
      <p class="muted">o, si abres esta página en el mismo celular donde tienes WhatsApp:</p>
      <form method="post" action="/login/start?key=${k}"><input name="phone" placeholder="Tu número con código de país, p. ej. 5215512345678" inputmode="numeric" required><button>Obtener código</button></form>`;
  }

  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  ${refresh ? '<meta http-equiv="refresh" content="4">' : ''}<title>WhatsApp para Claude</title>
  <style>body{font-family:system-ui,sans-serif;max-width:440px;margin:40px auto;padding:0 16px;color:#111}
  .qr svg{width:100%;max-width:300px;height:auto}.code{font-size:2.2em;letter-spacing:.15em;font-weight:700}
  .muted{color:#666;font-size:.9em}input{width:100%;padding:10px;margin:6px 0;box-sizing:border-box;font-size:1em}
  button{padding:10px 16px;font-size:1em;border-radius:8px;border:0;background:#1a7f5a;color:#fff}</style></head>
  <body>${body}</body></html>`;
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, whatsapp: wa.state }));
      return;
    }

    if (!authorized(req, url)) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'www-authenticate': 'Bearer' }).end('No autorizado');
      return;
    }

    if (url.pathname === '/login' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(await loginPage(url));
      return;
    }

    if (url.pathname === '/login/start' && req.method === 'POST') {
      const raw = await new Promise<string>((r) => { let d = ''; req.on('data', (c) => (d += c)); req.on('end', () => r(d)); });
      const phone = new URLSearchParams(raw).get('phone')?.replace(/\D/g, '') || undefined;
      await beginLogin(phone);
      await new Promise((r) => setTimeout(r, phone ? 4500 : 2500));
      res.writeHead(303, { location: `/login?key=${encodeURIComponent(url.searchParams.get('key') ?? '')}` }).end();
      return;
    }

    if (url.pathname === '/mcp' || url.pathname === '/') {
      if (req.method !== 'POST') {
        // Stateless server: no standalone SSE stream / sessions to delete.
        res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }));
        return;
      }
      const body = await readBody(req);
      const mcp = createMcpServer(wa);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { transport.close(); mcp.close(); });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }

    res.writeHead(404).end('Not found');
  } catch (e) {
    log(`error: ${(e as Error).message}`);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' }).end('Error interno');
  }
});

server.listen(PORT, () => {
  log(`Servidor MCP escuchando en :${PORT} (endpoint /mcp, vinculación en /login?key=...)`);
  wa.start().catch((e) => log(String(e)));
});

const shutdown = async () => {
  await wa.stop();
  server.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
