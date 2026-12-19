import Database from 'better-sqlite3';
import path from 'node:path';

export type MessageRow = {
  chat_jid: string;
  id: string;
  sender_jid: string | null;
  sender_name: string | null;
  from_me: number;
  ts: number;
  type: string;
  text: string;
  quoted_id: string | null;
};

export class Store {
  db: Database.Database;

  constructor(dataDir: string) {
    this.db = new Database(path.join(dataDir, 'whatsapp.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chats (
        jid TEXT PRIMARY KEY,
        name TEXT,
        is_group INTEGER NOT NULL DEFAULT 0,
        last_ts INTEGER NOT NULL DEFAULT 0,
        unread INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS contacts (
        jid TEXT PRIMARY KEY,
        name TEXT,
        notify TEXT,
        phone TEXT
      );
      CREATE TABLE IF NOT EXISTS lid_map (
        lid TEXT PRIMARY KEY,
        pn TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        chat_jid TEXT NOT NULL,
        id TEXT NOT NULL,
        sender_jid TEXT,
        sender_name TEXT,
        from_me INTEGER NOT NULL DEFAULT 0,
        ts INTEGER NOT NULL,
        type TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        quoted_id TEXT,
        PRIMARY KEY (chat_jid, id)
      );
      CREATE INDEX IF NOT EXISTS idx_messages_chat_ts ON messages(chat_jid, ts);
      CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
    `);
  }

  // ---------- LID <-> phone number mapping ----------
  setLid(lid: string, pn: string) {
    if (!lid || !pn) return;
    this.db.prepare('INSERT OR REPLACE INTO lid_map(lid, pn) VALUES (?, ?)').run(lid, pn);
  }

  pnForLid(lid: string): string | undefined {
    const r = this.db.prepare('SELECT pn FROM lid_map WHERE lid = ?').get(lid) as { pn: string } | undefined;
    return r?.pn;
  }

  // ---------- chats ----------
  upsertChat(c: { jid: string; name?: string | null; isGroup: boolean; lastTs?: number; unread?: number | null; archived?: boolean | null }) {
    this.db
      .prepare(
        `INSERT INTO chats(jid, name, is_group, last_ts, unread, archived)
         VALUES (@jid, @name, @isGroup, @lastTs, @unread, @archived)
         ON CONFLICT(jid) DO UPDATE SET
           name = COALESCE(excluded.name, chats.name),
           last_ts = MAX(chats.last_ts, excluded.last_ts),
           unread = CASE WHEN @unreadSet THEN excluded.unread ELSE chats.unread END,
           archived = CASE WHEN @archivedSet THEN excluded.archived ELSE chats.archived END`
      )
      .run({
        jid: c.jid,
        name: c.name ?? null,
        isGroup: c.isGroup ? 1 : 0,
        lastTs: c.lastTs ?? 0,
        unread: c.unread ?? 0,
        unreadSet: c.unread == null ? 0 : 1,
        archived: c.archived ? 1 : 0,
        archivedSet: c.archived == null ? 0 : 1,
      });
  }

  // ---------- contacts ----------
  upsertContact(c: { jid: string; name?: string | null; notify?: string | null; phone?: string | null }) {
    this.db
      .prepare(
        `INSERT INTO contacts(jid, name, notify, phone) VALUES (@jid, @name, @notify, @phone)
         ON CONFLICT(jid) DO UPDATE SET
           name = COALESCE(excluded.name, contacts.name),
           notify = COALESCE(excluded.notify, contacts.notify),
           phone = COALESCE(excluded.phone, contacts.phone)`
      )
      .run({ jid: c.jid, name: c.name ?? null, notify: c.notify ?? null, phone: c.phone ?? null });
  }

  contactName(jid: string): string | undefined {
    const r = this.db.prepare('SELECT name, notify FROM contacts WHERE jid = ?').get(jid) as
      | { name: string | null; notify: string | null }
      | undefined;
    return r?.name || r?.notify || undefined;
  }

  // ---------- messages ----------
  insertMessage(m: MessageRow) {
    this.db
      .prepare(
        `INSERT INTO messages(chat_jid, id, sender_jid, sender_name, from_me, ts, type, text, quoted_id)
         VALUES (@chat_jid, @id, @sender_jid, @sender_name, @from_me, @ts, @type, @text, @quoted_id)
         ON CONFLICT(chat_jid, id) DO UPDATE SET
           text = CASE WHEN excluded.text <> '' THEN excluded.text ELSE messages.text END,
           sender_name = COALESCE(excluded.sender_name, messages.sender_name)`
      )
      .run(m);
    this.db.prepare('UPDATE chats SET last_ts = MAX(last_ts, ?) WHERE jid = ?').run(m.ts, m.chat_jid);
  }

  editMessage(chatJid: string, id: string, newText: string) {
    this.db.prepare(`UPDATE messages SET text = ? || ' (editado)' WHERE chat_jid = ? AND id = ?`).run(newText, chatJid, id);
  }

  markDeleted(chatJid: string, id: string) {
    this.db.prepare(`UPDATE messages SET text = '[mensaje eliminado]', type = 'deleted' WHERE chat_jid = ? AND id = ?`).run(chatJid, id);
  }

  getMessage(chatJid: string, id: string): MessageRow | undefined {
    return this.db.prepare('SELECT * FROM messages WHERE chat_jid = ? AND id = ?').get(chatJid, id) as MessageRow | undefined;
  }

  oldestMessage(chatJid: string): MessageRow | undefined {
    return this.db.prepare('SELECT * FROM messages WHERE chat_jid = ? ORDER BY ts ASC LIMIT 1').get(chatJid) as MessageRow | undefined;
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  setKv(k: string, v: string) {
    this.db.prepare('INSERT OR REPLACE INTO kv(k, v) VALUES (?, ?)').run(k, v);
  }

  getKv(k: string): string | undefined {
    return (this.db.prepare('SELECT v FROM kv WHERE k = ?').get(k) as { v: string } | undefined)?.v;
  }
}
