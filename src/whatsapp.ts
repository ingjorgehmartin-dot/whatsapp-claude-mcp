import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  getContentType,
  isJidGroup,
  isLidUser,
  isPnUser,
  jidNormalizedUser,
  normalizeMessageContent,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import path from 'node:path';
import fs from 'node:fs';
import pino from 'pino';
import { Store, type MessageRow } from './db.js';

export type ConnState = 'disconnected' | 'connecting' | 'open' | 'logged_out' | 'needs_login';

export type WhatsAppOptions = {
  dataDir: string;
  /** Called with the QR string when a new login is needed. Omit in server mode. */
  onQR?: (qr: string) => void;
  /** Phone number (digits, with country code) to log in with a pairing code instead of a QR. */
  pairingPhone?: string;
  onPairingCode?: (code: string) => void;
  log?: (msg: string) => void;
};

const toNum = (v: unknown): number => {
  if (v == null) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'object' && v && 'toNumber' in v) return (v as { toNumber(): number }).toNumber();
  return Number(v) || 0;
};

export class WhatsApp {
  sock?: WASocket;
  state: ConnState = 'disconnected';
  store: Store;
  historyProgress: number | null = null;
  lastHistoryAt = 0;
  historyMessages = 0;
  private opts: WhatsAppOptions;
  private log: (m: string) => void;
  private stopped = false;
  private openWaiters: Array<() => void> = [];

  constructor(opts: WhatsAppOptions) {
    this.opts = opts;
    fs.mkdirSync(opts.dataDir, { recursive: true });
    this.store = new Store(opts.dataDir);
    this.log = opts.log ?? ((m) => process.stderr.write(`[whatsapp] ${m}\n`));
  }

  get authDir() {
    return path.join(this.opts.dataDir, 'auth');
  }

  isLoggedIn(): boolean {
    const f = path.join(this.authDir, 'creds.json');
    if (!fs.existsSync(f)) return false;
    try {
      const creds = JSON.parse(fs.readFileSync(f, 'utf8'));
      return Boolean(creds.me?.id) && creds.registered !== false;
    } catch {
      return false;
    }
  }

  waitForOpen(timeoutMs = 20000): Promise<boolean> {
    if (this.state === 'open') return Promise.resolve(true);
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), timeoutMs);
      this.openWaiters.push(() => {
        clearTimeout(t);
        resolve(true);
      });
    });
  }

  async start(): Promise<void> {
    const interactive = Boolean(this.opts.onQR || this.opts.pairingPhone);
    if (!interactive && !this.isLoggedIn()) {
      this.state = 'needs_login';
      this.log('No hay sesión de WhatsApp todavía: vincúlala con `npm run login` (modo local) o en la página /login (modo nube).');
      return;
    }
    this.stopped = false;
    await this.connect();
  }

  /** Start an interactive login (QR or pairing code) from a running process, e.g. the web login page. */
  async beginLogin(cb: { onQR?: (qr: string) => void; pairingPhone?: string; onPairingCode?: (code: string) => void }) {
    if (this.state === 'open' || this.state === 'connecting') return;
    this.opts.onQR = cb.onQR;
    this.opts.pairingPhone = cb.pairingPhone;
    this.opts.onPairingCode = cb.onPairingCode;
    this.stopped = false;
    await this.connect();
  }

  async stop() {
    this.stopped = true;
    this.sock?.end(undefined);
  }

  private async connect() {
    this.state = 'connecting';
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    let version: [number, number, number] | undefined;
    try {
      version = (await fetchLatestBaileysVersion({ signal: AbortSignal.timeout(5000) })).version as [number, number, number];
    } catch {
      /* use library default */
    }

    const logger = pino({ level: process.env.WA_LOG_LEVEL || 'silent' }, pino.destination(2));
    const sock = makeWASocket({
      auth: state,
      version,
      logger,
      browser: Browsers.macOS('Desktop'), // desktop identity => WhatsApp sends more history
      syncFullHistory: true,
      markOnlineOnConnect: false, // don't mark you "online" / steal notifications from your phone
      getMessage: async (key) => {
        const m = key.remoteJid && key.id ? this.store.getMessage(this.normJid(key.remoteJid), key.id) : undefined;
        return m ? { conversation: m.text } : undefined;
      },
    });
    this.sock = sock;

    if (this.opts.pairingPhone && !state.creds.registered) {
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(this.opts.pairingPhone!.replace(/\D/g, ''));
          this.opts.onPairingCode?.(code);
        } catch (e) {
          this.log(`No se pudo pedir el código de vinculación: ${(e as Error).message}`);
        }
      }, 3000);
    }

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (u) => {
      if (u.qr && this.opts.onQR && !this.opts.pairingPhone) this.opts.onQR(u.qr);
      if (u.connection === 'open') {
        this.state = 'open';
        this.log('Conectado a WhatsApp.');
        this.openWaiters.splice(0).forEach((f) => f());
        this.syncGroups().catch(() => {});
      }
      if (u.connection === 'close') {
        const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          this.state = 'logged_out';
          this.log('La sesión se cerró desde el teléfono. Hay que volver a vincular.');
          fs.rmSync(this.authDir, { recursive: true, force: true }); // allow a fresh login
          return;
        }
        this.state = 'disconnected';
        if (this.stopped) return;
        if (code === DisconnectReason.connectionReplaced) {
          this.log('Otra copia del conector abrió esta misma sesión (¿Claude Desktop y Claude Code a la vez?). Esta copia se queda en pausa.');
          return;
        }
        const delay = code === DisconnectReason.restartRequired ? 0 : 3000;
        this.log(`Conexión cerrada (código ${code ?? '?'}); reconectando...`);
        setTimeout(() => this.connect().catch((e) => this.log(String(e))), delay);
      }
    });

    sock.ev.on('lid-mapping.update', (m) => this.store.setLid(jidNormalizedUser(m.lid), jidNormalizedUser(m.pn)));

    sock.ev.on('messaging-history.set', ({ chats, contacts, messages, lidPnMappings, progress }) => {
      if (progress != null) this.historyProgress = progress;
      this.lastHistoryAt = Date.now();
      this.historyMessages += messages.length;
      this.store.transaction(() => {
        for (const m of lidPnMappings ?? []) this.store.setLid(jidNormalizedUser(m.lid), jidNormalizedUser(m.pn));
        for (const c of contacts) this.saveContact(c);
        for (const c of chats) {
          if (c.pnJid && c.lidJid) this.store.setLid(jidNormalizedUser(c.lidJid), jidNormalizedUser(c.pnJid));
        }
        for (const c of chats) {
          if (!c.id || c.id === 'status@broadcast') continue;
          this.store.upsertChat({
            jid: this.normJid(c.id, c.pnJid ?? undefined),
            name: c.name || c.displayName || null,
            isGroup: Boolean(isJidGroup(c.id)),
            lastTs: toNum(c.conversationTimestamp),
            unread: c.unreadCount ?? null,
            archived: c.archived ?? null,
          });
        }
        for (const m of messages) this.saveMessage(m);
      });
    });

    sock.ev.on('contacts.upsert', (cs) => this.store.transaction(() => cs.forEach((c) => this.saveContact(c))));
    sock.ev.on('contacts.update', (cs) =>
      this.store.transaction(() => cs.forEach((c) => c.id && this.saveContact(c as { id: string })))
    );

    sock.ev.on('chats.upsert', (chats) =>
      this.store.transaction(() => {
        for (const c of chats) {
          if (!c.id || c.id === 'status@broadcast') continue;
          this.store.upsertChat({
            jid: this.normJid(c.id, c.pnJid ?? undefined),
            name: c.name || null,
            isGroup: Boolean(isJidGroup(c.id)),
            lastTs: toNum(c.conversationTimestamp),
            unread: c.unreadCount ?? null,
            archived: c.archived ?? null,
          });
        }
      })
    );

    sock.ev.on('chats.update', (updates) =>
      this.store.transaction(() => {
        for (const c of updates) {
          if (!c.id || c.id === 'status@broadcast') continue;
          this.store.upsertChat({
            jid: this.normJid(c.id),
            name: c.name || null,
            isGroup: Boolean(isJidGroup(c.id)),
            lastTs: toNum(c.conversationTimestamp),
            unread: c.unreadCount ?? null,
            archived: c.archived ?? null,
          });
        }
      })
    );

    sock.ev.on('groups.upsert', (gs) =>
      gs.forEach((g) => this.store.upsertChat({ jid: g.id, name: g.subject, isGroup: true }))
    );
    sock.ev.on('groups.update', (gs) =>
      gs.forEach((g) => g.id && g.subject && this.store.upsertChat({ jid: g.id, name: g.subject, isGroup: true }))
    );

    sock.ev.on('messages.upsert', ({ messages }) => {
      this.store.transaction(() => messages.forEach((m) => this.saveMessage(m)));
    });
  }

  private async syncGroups() {
    if (!this.sock) return;
    const groups = await this.sock.groupFetchAllParticipating();
    this.store.transaction(() => {
      for (const g of Object.values(groups)) {
        this.store.upsertChat({ jid: g.id, name: g.subject, isGroup: true });
        for (const p of g.participants ?? []) {
          const pp = p as { id: string; lid?: string; phoneNumber?: string };
          if (pp.lid && pp.phoneNumber) this.store.setLid(jidNormalizedUser(pp.lid), jidNormalizedUser(pp.phoneNumber));
          if (isLidUser(pp.id) && pp.phoneNumber) this.store.setLid(jidNormalizedUser(pp.id), jidNormalizedUser(pp.phoneNumber));
        }
      }
    });
  }

  /** Turn any JID (device-specific, @lid, ...) into the canonical id we store: phone JID when known. */
  normJid(jid: string, alt?: string | null): string {
    const j = jidNormalizedUser(jid);
    if (isLidUser(j)) {
      if (alt && isPnUser(alt)) {
        const pn = jidNormalizedUser(alt);
        this.store.setLid(j, pn);
        return pn;
      }
      return this.store.pnForLid(j) ?? j;
    }
    return j;
  }

  private saveContact(c: { id: string; lid?: string; phoneNumber?: string; name?: string; notify?: string; verifiedName?: string }) {
    if (c.lid && c.phoneNumber) this.store.setLid(jidNormalizedUser(c.lid), jidNormalizedUser(c.phoneNumber));
    const jid = this.normJid(c.id, c.phoneNumber);
    if (isJidGroup(jid)) return;
    const phone = isPnUser(jid) ? jid.split('@')[0] : c.phoneNumber?.split('@')[0];
    this.store.upsertContact({ jid, name: c.name || null, notify: c.notify || c.verifiedName || null, phone: phone ?? null });
  }

  private saveMessage(m: WAMessage) {
    const key = m.key;
    if (!key?.remoteJid || !key.id || key.remoteJid === 'status@broadcast') return;
    const k = key as typeof key & { remoteJidAlt?: string; participantAlt?: string };
    const chatJid = this.normJid(key.remoteJid, k.remoteJidAlt);
    const isGroup = Boolean(isJidGroup(chatJid));
    const content = normalizeMessageContent(m.message);
    if (!content) return;
    const type = getContentType(content);
    if (!type) return;

    // Edits and deletions
    if (type === 'protocolMessage') {
      const pm = content.protocolMessage!;
      const target = pm.key?.id;
      if (!target) return;
      if (pm.type === 0 /* REVOKE */) this.store.markDeleted(chatJid, target);
      else if (pm.editedMessage) {
        const t = this.extractText(normalizeMessageContent(pm.editedMessage));
        if (t.text) this.store.editMessage(chatJid, target, t.text);
      }
      return;
    }
    if (type === 'senderKeyDistributionMessage' || type === 'messageContextInfo') return;

    const { text, kind, quotedId } = this.extractText(content);
    if (!text) return;

    const fromMe = Boolean(key.fromMe);
    let senderJid: string | null;
    if (fromMe) senderJid = 'me';
    else if (isGroup) senderJid = key.participant ? this.normJid(key.participant, k.participantAlt) : null;
    else senderJid = chatJid;

    let senderName: string | null = null;
    if (fromMe) senderName = 'Yo';
    else {
      if (m.pushName && senderJid) this.store.upsertContact({ jid: senderJid, notify: m.pushName, phone: isPnUser(senderJid) ? senderJid.split('@')[0] : null });
      senderName = (senderJid && this.store.contactName(senderJid)) || m.pushName || null;
    }

    const ts = toNum(m.messageTimestamp);
    this.store.upsertChat({ jid: chatJid, isGroup, lastTs: ts });
    const row: MessageRow = {
      chat_jid: chatJid,
      id: key.id,
      sender_jid: senderJid,
      sender_name: senderName,
      from_me: fromMe ? 1 : 0,
      ts,
      type: kind,
      text,
      quoted_id: quotedId ?? null,
    };
    this.store.insertMessage(row);
  }

  private extractText(content: ReturnType<typeof normalizeMessageContent>): { text: string; kind: string; quotedId?: string } {
    if (!content) return { text: '', kind: 'unknown' };
    const type = getContentType(content);
    const c = content as Record<string, any>;
    const body = type ? c[type] : undefined;
    const quotedId: string | undefined = body?.contextInfo?.stanzaId || undefined;
    switch (type) {
      case 'conversation':
        return { text: content.conversation || '', kind: 'text' };
      case 'extendedTextMessage':
        return { text: body.text || '', kind: 'text', quotedId };
      case 'imageMessage':
        return { text: `[foto]${body.caption ? ' ' + body.caption : ''}`, kind: 'image', quotedId };
      case 'videoMessage':
        return { text: `[${body.gifPlayback ? 'gif' : 'video'}]${body.caption ? ' ' + body.caption : ''}`, kind: 'video', quotedId };
      case 'audioMessage':
        return { text: `[${body.ptt ? 'nota de voz' : 'audio'} ${toNum(body.seconds)}s]`, kind: 'audio', quotedId };
      case 'documentMessage':
      case 'documentWithCaptionMessage': {
        const d = type === 'documentWithCaptionMessage' ? body.message?.documentMessage : body;
        return { text: `[documento: ${d?.fileName || d?.title || 'archivo'}]${d?.caption ? ' ' + d.caption : ''}`, kind: 'document', quotedId };
      }
      case 'stickerMessage':
        return { text: '[sticker]', kind: 'sticker' };
      case 'locationMessage':
      case 'liveLocationMessage':
        return {
          text: `[ubicación${body.name ? ': ' + body.name : ''}${body.address ? ', ' + body.address : ''}] https://maps.google.com/?q=${body.degreesLatitude},${body.degreesLongitude}`,
          kind: 'location',
          quotedId,
        };
      case 'contactMessage':
        return { text: `[contacto: ${body.displayName || ''}]`, kind: 'contact' };
      case 'contactsArrayMessage':
        return { text: `[contactos: ${(body.contacts || []).map((x: any) => x.displayName).join(', ')}]`, kind: 'contact' };
      case 'pollCreationMessage':
      case 'pollCreationMessageV2':
      case 'pollCreationMessageV3':
        return { text: `[encuesta] ${body.name}: ${(body.options || []).map((o: any) => o.optionName).join(' / ')}`, kind: 'poll' };
      case 'reactionMessage':
        return body.text ? { text: `[reaccionó ${body.text}]`, kind: 'reaction', quotedId: body.key?.id || undefined } : { text: '', kind: 'reaction' };
      case 'eventMessage':
        return {
          text: `[evento] ${body.name || ''}${body.startTime ? ' — ' + new Date(toNum(body.startTime) * 1000).toISOString() : ''}${body.description ? ' — ' + body.description : ''}`,
          kind: 'event',
        };
      case 'buttonsResponseMessage':
        return { text: body.selectedDisplayText || '', kind: 'text' };
      case 'listResponseMessage':
        return { text: body.title || '', kind: 'text' };
      case 'templateButtonReplyMessage':
        return { text: body.selectedDisplayText || '', kind: 'text' };
      default:
        return { text: '', kind: type || 'unknown' };
    }
  }

  // ---------- actions ----------
  async sendText(jid: string, text: string, quoted?: MessageRow) {
    if (!this.sock || this.state !== 'open') {
      const ok = await this.waitForOpen(15000);
      if (!ok || !this.sock) throw new Error('WhatsApp no está conectado ahora mismo.');
    }
    const opts = quoted
      ? {
          quoted: {
            key: { remoteJid: quoted.chat_jid, id: quoted.id, fromMe: Boolean(quoted.from_me), participant: quoted.from_me ? undefined : quoted.sender_jid ?? undefined },
            message: { conversation: quoted.text },
          } as WAMessage,
        }
      : undefined;
    const sent = await this.sock!.sendMessage(jid, { text }, opts);
    if (sent) this.saveMessage(sent);
    return sent;
  }

  async checkNumber(digits: string): Promise<string | undefined> {
    if (!this.sock || this.state !== 'open') await this.waitForOpen(15000);
    const res = await this.sock?.onWhatsApp(digits);
    const r = res?.[0];
    return r?.exists ? jidNormalizedUser(r.jid) : undefined;
  }

  async groupInfo(jid: string) {
    if (!this.sock || this.state !== 'open') await this.waitForOpen(15000);
    return this.sock!.groupMetadata(jid);
  }

  async requestOlder(chatJid: string, count = 50): Promise<boolean> {
    const oldest = this.store.oldestMessage(chatJid);
    if (!oldest || !this.sock) return false;
    await this.sock.fetchMessageHistory(
      count,
      { remoteJid: chatJid, id: oldest.id, fromMe: Boolean(oldest.from_me) },
      oldest.ts
    );
    return true;
  }
}
