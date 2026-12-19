import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isJidGroup } from '@whiskeysockets/baileys';
import { z } from 'zod';
import type { WhatsApp } from './whatsapp.js';
import type { MessageRow } from './db.js';

/** Builds an MCP server exposing the WhatsApp tools on top of a running WhatsApp connection. */
export function createMcpServer(wa: WhatsApp): McpServer {
  const db = wa.store.db;

  // Accent/case-insensitive matching ("Mamá" == "mama")
  const fold = (s: unknown) =>
    typeof s === 'string' ? s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase() : null;
  try { db.function('fold', { deterministic: true }, (s: unknown) => fold(s)); } catch { /* already registered */ }

  const fmtDate = (ts: number) => {
    const d = new Date(ts * 1000);
    return new Intl.DateTimeFormat('sv-SE', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(d);
  };

  const parseDate = (s?: string): number | undefined => {
    if (!s) return undefined;
    const t = Date.parse(s);
    if (Number.isNaN(t)) throw new Error(`Fecha inválida: "${s}". Usa formato ISO, p. ej. 2026-12-19 o 2026-12-19T15:00`);
    return Math.floor(t / 1000);
  };

  const CHAT_NAME_SQL = `COALESCE(NULLIF(c.name, ''), ct.name, ct.notify, '+' || ct.phone, c.jid)`;

  type ChatRow = { jid: string; display: string; is_group: number; last_ts: number; unread: number; archived: number };

  function chatDisplay(jid: string): string {
    const r = db
      .prepare(`SELECT ${CHAT_NAME_SQL} AS display FROM (SELECT ? AS jid) x LEFT JOIN chats c ON c.jid = x.jid LEFT JOIN contacts ct ON ct.jid = x.jid`)
      .get(jid) as { display: string | null } | undefined;
    return r?.display || jid;
  }

  /** Resolve a user-supplied chat reference (name, phone number or JID) to a single JID. */
  async function resolveChat(ref: string, opts: { forSending?: boolean } = {}): Promise<string> {
    const q = ref.trim();
    if (q.includes('@')) return q;

    const digits = q.replace(/[\s()+\-.]/g, '');
    if (/^\d{7,15}$/.test(digits)) {
      const hit = db
        .prepare(`SELECT jid FROM contacts WHERE phone = ? OR phone LIKE ? ORDER BY length(phone) LIMIT 1`)
        .get(digits, `%${digits}`) as { jid: string } | undefined;
      if (hit) return hit.jid;
      if (opts.forSending) {
        const jid = await wa.checkNumber(digits);
        if (!jid) throw new Error(`El número ${digits} no tiene WhatsApp (incluye el código de país, p. ej. 52...).`);
        return jid;
      }
      return `${digits}@s.whatsapp.net`;
    }

    const f = fold(q)!;
    const rows = db
      .prepare(
        `SELECT DISTINCT x.jid, x.display, x.last_ts FROM (
           SELECT c.jid, ${CHAT_NAME_SQL} AS display, c.last_ts FROM chats c LEFT JOIN contacts ct ON ct.jid = c.jid
           UNION ALL
           SELECT ct.jid, COALESCE(ct.name, ct.notify, '+' || ct.phone) AS display, COALESCE(c.last_ts, 0)
             FROM contacts ct LEFT JOIN chats c ON c.jid = ct.jid
         ) x
         WHERE fold(x.display) LIKE ?
         ORDER BY x.last_ts DESC LIMIT 15`
      )
      .all(`%${f}%`) as Array<{ jid: string; display: string; last_ts: number }>;

    const unique = [...new Map(rows.map((r) => [r.jid, r])).values()];
    if (unique.length === 0) throw new Error(`No encontré ningún chat o contacto que coincida con "${ref}".`);
    const exact = unique.filter((r) => fold(r.display) === f);
    if (exact.length === 1) return exact[0].jid;
    if (unique.length === 1) return unique[0].jid;
    throw new Error(
      `"${ref}" es ambiguo. Coincidencias:\n` +
        unique.map((r) => `- ${r.display} (${r.jid})${r.last_ts ? ', último mensaje ' + fmtDate(r.last_ts) : ''}`).join('\n') +
        `\nVuelve a llamar usando el JID exacto.`
    );
  }

  function fmtMessages(rows: MessageRow[], withChat = false): string {
    return rows
      .map((m) => {
        const who = m.from_me ? 'Yo' : m.sender_name || (m.sender_jid ? '+' + m.sender_jid.split('@')[0] : '?');
        const chat = withChat ? `{${chatDisplay(m.chat_jid)}} ` : '';
        let quote = '';
        if (m.quoted_id) {
          const q = wa.store.getMessage(m.chat_jid, m.quoted_id);
          if (q) quote = ` (respondiendo a "${q.text.slice(0, 60)}${q.text.length > 60 ? '…' : ''}")`;
        }
        return `[${fmtDate(m.ts)}] ${chat}${who}: ${m.text}${quote}  ‹id:${m.id}›`;
      })
      .join('\n');
  }

  const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
  const fail = (e: unknown) => ({ content: [{ type: 'text' as const, text: `Error: ${(e as Error).message}` }], isError: true });

  function connectionNote(): string {
    switch (wa.state) {
      case 'needs_login':
        return '⚠️ WhatsApp no está vinculado. El usuario debe vincularlo: en modo nube, abrir https://<su-servidor>/login?key=<su-clave>; en modo local, ejecutar `npm run login`.\n';
      case 'logged_out':
        return '⚠️ La sesión de WhatsApp se cerró desde el teléfono. Hay que volver a vincular (página /login del servidor, o `npm run login` en modo local).\n';
      case 'open':
        return '';
      default:
        return '(WhatsApp está reconectando; los datos mostrados pueden no incluir los últimos minutos.)\n';
    }
  }

  const server = new McpServer({ name: 'whatsapp', version: '0.2.0' });

  server.registerTool(
    'whatsapp_status',
    {
      title: 'Estado de WhatsApp',
      description: 'Muestra si el conector está conectado a WhatsApp y cuántos chats y mensajes tiene guardados.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const counts = db
        .prepare(`SELECT (SELECT COUNT(*) FROM chats) chats, (SELECT COUNT(*) FROM messages) messages, (SELECT MIN(ts) FROM messages) oldest, (SELECT MAX(ts) FROM messages) newest`)
        .get() as { chats: number; messages: number; oldest: number | null; newest: number | null };
      return text(
        `${connectionNote()}Estado: ${wa.state}\nChats: ${counts.chats}\nMensajes guardados: ${counts.messages}\n` +
          (counts.oldest ? `Rango: ${fmtDate(counts.oldest)} → ${fmtDate(counts.newest!)}\n` : '') +
          (wa.historyProgress != null ? `Sincronización de historial: ${wa.historyProgress}%\n` : '') +
          `Hora local del equipo: ${fmtDate(Math.floor(Date.now() / 1000))}`
      );
    }
  );

  server.registerTool(
    'list_chats',
    {
      title: 'Listar chats',
      description: 'Lista los chats de WhatsApp (individuales y grupos), del más reciente al más antiguo. Útil para ver qué conversaciones están activas o cuáles tienen mensajes sin leer.',
      inputSchema: {
        query: z.string().optional().describe('Filtrar por nombre del chat o contacto (no distingue acentos)'),
        unread_only: z.boolean().optional().describe('Solo chats con mensajes sin leer'),
        groups_only: z.boolean().optional().describe('Solo grupos'),
        include_archived: z.boolean().optional().describe('Incluir chats archivados (por defecto no)'),
        limit: z.number().int().min(1).max(200).optional().describe('Máximo de chats (por defecto 30)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, unread_only, groups_only, include_archived, limit }) => {
      try {
        const where: string[] = ['c.last_ts > 0'];
        const params: unknown[] = [];
        if (query) { where.push(`fold(${CHAT_NAME_SQL}) LIKE ?`); params.push(`%${fold(query)}%`); }
        if (unread_only) where.push('c.unread > 0');
        if (groups_only) where.push('c.is_group = 1');
        if (!include_archived) where.push('c.archived = 0');
        params.push(limit ?? 30);
        const rows = db
          .prepare(
            `SELECT c.jid, ${CHAT_NAME_SQL} AS display, c.is_group, c.last_ts, c.unread, c.archived
             FROM chats c LEFT JOIN contacts ct ON ct.jid = c.jid
             WHERE ${where.join(' AND ')} ORDER BY c.last_ts DESC LIMIT ?`
          )
          .all(...params) as ChatRow[];
        if (!rows.length) return text(connectionNote() + 'No hay chats que coincidan.');
        const lastMsg = db.prepare('SELECT * FROM messages WHERE chat_jid = ? ORDER BY ts DESC LIMIT 1');
        const out = rows.map((r) => {
          const m = lastMsg.get(r.jid) as MessageRow | undefined;
          const preview = m ? ` — ${m.from_me ? 'Yo' : m.sender_name ?? ''}: ${m.text.slice(0, 80)}` : '';
          return `• ${r.display}${r.is_group ? ' [grupo]' : ''}${r.unread > 0 ? ` (${r.unread} sin leer)` : ''} | ${fmtDate(r.last_ts)}${preview}\n  jid: ${r.jid}`;
        });
        return text(connectionNote() + out.join('\n'));
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'read_chat',
    {
      title: 'Leer chat',
      description: 'Lee los mensajes de un chat (persona o grupo) en orden cronológico. Acepta nombre del contacto/grupo, número de teléfono o JID.',
      inputSchema: {
        chat: z.string().describe('Nombre del contacto o grupo, número de teléfono con código de país, o JID'),
        limit: z.number().int().min(1).max(500).optional().describe('Cuántos mensajes (por defecto 50, los más recientes)'),
        since: z.string().optional().describe('Solo mensajes desde esta fecha/hora (ISO, p. ej. 2026-12-01)'),
        until: z.string().optional().describe('Solo mensajes hasta esta fecha/hora (ISO)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ chat, limit, since, until }) => {
      try {
        const jid = await resolveChat(chat);
        const where = ['chat_jid = ?'];
        const params: unknown[] = [jid];
        const s = parseDate(since), u = parseDate(until);
        if (s) { where.push('ts >= ?'); params.push(s); }
        if (u) { where.push('ts <= ?'); params.push(u); }
        params.push(limit ?? 50);
        const rows = (db
          .prepare(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY ts DESC LIMIT ?`)
          .all(...params) as MessageRow[]).reverse();
        const header = `${connectionNote()}Chat: ${chatDisplay(jid)}${isJidGroup(jid) ? ' [grupo]' : ''} (${jid})\n`;
        if (!rows.length) return text(header + 'No hay mensajes guardados en ese rango. Puedes probar load_older_messages para pedir historial más antiguo al teléfono.');
        return text(header + fmtMessages(rows));
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'search_messages',
    {
      title: 'Buscar mensajes',
      description: 'Busca texto en todos los chats (o en uno). Todas las palabras deben aparecer; no distingue mayúsculas ni acentos. Ideal para encontrar direcciones, fechas acordadas, montos, nombres, etc.',
      inputSchema: {
        query: z.string().describe('Palabras a buscar'),
        chat: z.string().optional().describe('Limitar a un chat (nombre, número o JID)'),
        since: z.string().optional().describe('Desde fecha (ISO)'),
        until: z.string().optional().describe('Hasta fecha (ISO)'),
        limit: z.number().int().min(1).max(200).optional().describe('Máximo de resultados (por defecto 40)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, chat, since, until, limit }) => {
      try {
        const where: string[] = [];
        const params: unknown[] = [];
        for (const w of query.split(/\s+/).filter(Boolean)) { where.push('fold(text) LIKE ?'); params.push(`%${fold(w)}%`); }
        if (!where.length) throw new Error('La búsqueda está vacía.');
        if (chat) { where.push('chat_jid = ?'); params.push(await resolveChat(chat)); }
        const s = parseDate(since), u = parseDate(until);
        if (s) { where.push('ts >= ?'); params.push(s); }
        if (u) { where.push('ts <= ?'); params.push(u); }
        params.push(limit ?? 40);
        const rows = db.prepare(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY ts DESC LIMIT ?`).all(...params) as MessageRow[];
        if (!rows.length) return text(connectionNote() + `Sin resultados para "${query}".`);
        return text(connectionNote() + `${rows.length} resultado(s), del más reciente al más antiguo:\n` + fmtMessages(rows, true));
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'recent_activity',
    {
      title: 'Actividad reciente',
      description: 'Resume qué pasó en WhatsApp en las últimas N horas: todos los mensajes agrupados por chat. Úsalo para "¿qué me perdí?", "¿qué pendientes tengo hoy?", "ponme al día".',
      inputSchema: {
        hours: z.number().min(1).max(24 * 14).optional().describe('Ventana en horas (por defecto 24)'),
        max_per_chat: z.number().int().min(1).max(200).optional().describe('Máximo de mensajes por chat (por defecto 25, los más recientes)'),
        include_archived: z.boolean().optional(),
        groups: z.enum(['all', 'only', 'exclude']).optional().describe('Incluir grupos (por defecto all)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ hours, max_per_chat, include_archived, groups }) => {
      try {
        const since = Math.floor(Date.now() / 1000) - (hours ?? 24) * 3600;
        const where = ['m.ts >= ?'];
        if (!include_archived) where.push('COALESCE(c.archived, 0) = 0');
        if (groups === 'only') where.push('COALESCE(c.is_group, 0) = 1');
        if (groups === 'exclude') where.push('COALESCE(c.is_group, 0) = 0');
        const chats = db
          .prepare(
            `SELECT m.chat_jid, COUNT(*) n, MAX(m.ts) last FROM messages m LEFT JOIN chats c ON c.jid = m.chat_jid
             WHERE ${where.join(' AND ')} GROUP BY m.chat_jid ORDER BY last DESC`
          )
          .all(since) as Array<{ chat_jid: string; n: number; last: number }>;
        if (!chats.length) return text(connectionNote() + `No hubo mensajes en las últimas ${hours ?? 24} horas.`);
        const per = db.prepare('SELECT * FROM messages WHERE chat_jid = ? AND ts >= ? ORDER BY ts DESC LIMIT ?');
        const blocks = chats.map((c) => {
          const rows = (per.all(c.chat_jid, since, max_per_chat ?? 25) as MessageRow[]).reverse();
          const more = c.n > rows.length ? ` (mostrando ${rows.length} de ${c.n})` : '';
          return `=== ${chatDisplay(c.chat_jid)}${isJidGroup(c.chat_jid) ? ' [grupo]' : ''} — ${c.n} mensaje(s)${more} — jid: ${c.chat_jid}\n${fmtMessages(rows)}`;
        });
        return text(connectionNote() + blocks.join('\n\n'));
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'find_contact',
    {
      title: 'Buscar contacto',
      description: 'Busca contactos por nombre o número y devuelve su JID y teléfono.',
      inputSchema: { query: z.string().describe('Nombre o parte del número') },
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => {
      try {
        const digits = query.replace(/\D/g, '');
        const rows = db
          .prepare(
            `SELECT ct.jid, ct.name, ct.notify, ct.phone, COALESCE(c.last_ts, 0) last_ts FROM contacts ct LEFT JOIN chats c ON c.jid = ct.jid
             WHERE fold(ct.name) LIKE @q OR fold(ct.notify) LIKE @q OR (@d <> '' AND ct.phone LIKE @dq)
             ORDER BY last_ts DESC LIMIT 25`
          )
          .all({ q: `%${fold(query)}%`, d: digits, dq: `%${digits}%` }) as Array<{ jid: string; name: string | null; notify: string | null; phone: string | null; last_ts: number }>;
        if (!rows.length) return text(`No encontré contactos para "${query}".`);
        return text(
          rows
            .map((r) => `• ${r.name || r.notify || '(sin nombre)'}${r.name && r.notify && r.name !== r.notify ? ` (~${r.notify})` : ''}${r.phone ? ' +' + r.phone : ''} — jid: ${r.jid}${r.last_ts ? ' — último mensaje ' + fmtDate(r.last_ts) : ''}`)
            .join('\n')
        );
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'group_info',
    {
      title: 'Información de grupo',
      description: 'Muestra el nombre, descripción y participantes de un grupo de WhatsApp.',
      inputSchema: { chat: z.string().describe('Nombre del grupo o JID') },
      annotations: { readOnlyHint: true },
    },
    async ({ chat }) => {
      try {
        const jid = await resolveChat(chat);
        if (!isJidGroup(jid)) throw new Error(`${chatDisplay(jid)} no es un grupo.`);
        const g = await wa.groupInfo(jid);
        const parts = g.participants.map((p) => {
          const pp = p as { id: string; phoneNumber?: string; admin?: string | null };
          const id = wa.normJid(pp.id, pp.phoneNumber);
          const name = wa.store.contactName(id);
          return `• ${name ?? ''} ${id.endsWith('@s.whatsapp.net') ? '+' + id.split('@')[0] : id}${pp.admin ? ` (${pp.admin})` : ''}`;
        });
        return text(`Grupo: ${g.subject}\n${g.desc ? 'Descripción: ' + g.desc + '\n' : ''}Participantes (${parts.length}):\n${parts.join('\n')}`);
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'load_older_messages',
    {
      title: 'Cargar mensajes más antiguos',
      description: 'Pide al teléfono mensajes más antiguos de un chat que todavía no están guardados. El teléfono debe estar encendido y con internet. Tarda unos segundos.',
      inputSchema: {
        chat: z.string().describe('Nombre, número o JID del chat'),
        count: z.number().int().min(1).max(200).optional().describe('Cuántos mensajes pedir (por defecto 50)'),
      },
    },
    async ({ chat, count }) => {
      try {
        const jid = await resolveChat(chat);
        const before = (db.prepare('SELECT COUNT(*) n FROM messages WHERE chat_jid = ?').get(jid) as { n: number }).n;
        if (!(await wa.waitForOpen(10000))) throw new Error('WhatsApp no está conectado.');
        const ok = await wa.requestOlder(jid, count ?? 50);
        if (!ok) throw new Error('No hay ningún mensaje guardado de ese chat como punto de partida.');
        await new Promise((r) => setTimeout(r, 8000));
        const after = (db.prepare('SELECT COUNT(*) n FROM messages WHERE chat_jid = ?').get(jid) as { n: number }).n;
        return text(`Se recibieron ${after - before} mensaje(s) más antiguos de ${chatDisplay(jid)}.${after === before ? ' (El teléfono puede tardar más; vuelve a leer el chat en un momento.)' : ''}`);
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'send_message',
    {
      title: 'Enviar mensaje',
      description:
        'Envía un mensaje de texto de WhatsApp a una persona o grupo, desde la cuenta del usuario. IMPORTANTE: antes de llamar, muestra al usuario el destinatario y el texto exacto y obtén su confirmación explícita, salvo que el usuario ya haya dictado el mensaje y el destinatario.',
      inputSchema: {
        to: z.string().describe('Nombre del contacto o grupo, número con código de país (p. ej. 5215512345678), o JID'),
        message: z.string().min(1).describe('Texto del mensaje (admite *negritas*, _cursivas_)'),
        reply_to_message_id: z.string().optional().describe('ID de un mensaje del mismo chat para responderlo citándolo (el ‹id:...› que aparece al leer)'),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ to, message, reply_to_message_id }) => {
      try {
        const jid = await resolveChat(to, { forSending: true });
        let quoted: MessageRow | undefined;
        if (reply_to_message_id) {
          quoted = wa.store.getMessage(jid, reply_to_message_id);
          if (!quoted) throw new Error(`No encontré el mensaje ${reply_to_message_id} en ese chat.`);
        }
        const sent = await wa.sendText(jid, message, quoted);
        return text(`✅ Enviado a ${chatDisplay(jid)} (${jid}) a las ${fmtDate(Math.floor(Date.now() / 1000))}.${sent?.key?.id ? ` id: ${sent.key.id}` : ''}`);
      } catch (e) {
        return fail(e);
      }
    }
  );

  return server;
}
