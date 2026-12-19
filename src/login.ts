#!/usr/bin/env node
import qrcode from 'qrcode-terminal';
import { WhatsApp } from './whatsapp.js';
import { dataDir } from './paths.js';

const args = process.argv.slice(2);
const phoneIdx = args.indexOf('--phone');
const pairingPhone = phoneIdx >= 0 ? args[phoneIdx + 1] : undefined;

const wa = new WhatsApp({
  dataDir: dataDir(),
  pairingPhone,
  onQR: (qr) => {
    console.log('\nEn tu teléfono: WhatsApp Business → Configuración → Dispositivos vinculados → Vincular un dispositivo, y escanea este código:\n');
    qrcode.generate(qr, { small: true });
  },
  onPairingCode: (code) => {
    console.log(`\nEn tu teléfono: Dispositivos vinculados → Vincular un dispositivo → "Vincular con el número de teléfono" y escribe este código:\n\n    ${code}\n`);
  },
  log: (m) => console.log(`[whatsapp] ${m}`),
});

if (wa.isLoggedIn()) console.log('Ya había una sesión guardada; reconectando para sincronizar historial...');

await wa.start();
const ok = await wa.waitForOpen(5 * 60 * 1000);
if (!ok) {
  console.log('No se completó la vinculación en 5 minutos. Vuelve a intentarlo.');
  process.exit(1);
}

console.log('\n✅ Vinculado. Descargando tu historial de chats (puede tardar unos minutos; deja el teléfono con internet)...');
const started = Date.now();
const MAX = 15 * 60 * 1000;
const IDLE = 90 * 1000;
await new Promise<void>((resolve) => {
  const t = setInterval(() => {
    const idleFor = Date.now() - (wa.lastHistoryAt || started);
    process.stdout.write(`\r  mensajes recibidos: ${wa.historyMessages}${wa.historyProgress != null ? ` (${wa.historyProgress}%)` : ''}    `);
    if ((wa.historyProgress === 100 && idleFor > 10000) || idleFor > IDLE || Date.now() - started > MAX) {
      clearInterval(t);
      resolve();
    }
  }, 2000);
});

const n = (wa.store.db.prepare('SELECT COUNT(*) n FROM messages').get() as { n: number }).n;
const c = (wa.store.db.prepare('SELECT COUNT(*) n FROM chats').get() as { n: number }).n;
console.log(`\n\nListo: ${c} chats y ${n} mensajes guardados en ${dataDir()}.`);
console.log('Ya puedes cerrar esta ventana y abrir (o reiniciar) Claude Desktop.');
await wa.stop();
setTimeout(() => process.exit(0), 1000);
