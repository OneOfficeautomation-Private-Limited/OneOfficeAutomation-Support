// The core every module relies on: its tables, settings, editable lists, the audit log and the event bus.
// Some columns serve the support portal only (organisations.region_id, plan_id, plan_until, direct_tickets;
// mail_outbox.ticket_id); other portals leave them empty.
import { now, table } from './db.mjs';

export const coreModule = {
  id: 'core',
  name: 'Core',
  core: true,
  settings: [
    { key: 'files.clamd', value: '', label: 'Virus scanner (clamd host:port; empty = no scan)', group: 'Files' },
    { key: 'files.refuse_unscanned', value: false, label: 'Refuse files when the scanner does not answer', group: 'Files', type: 'bool' },
  ],
  migrations: [{
    id: '001',
    tables: [
      table('organisations', {
        id: 'id', name: 'str:200!', kind: "str:20!='customer'", parent_id: 'ref', country: 'str:2', region_id: 'ref', plan_id: 'ref',
        status: "str:20!='active'", domain: 'str:200', notes: 'text', created_at: 'time!', plan_until: 'date', direct_tickets: 'bool!',
      }, { indexes: [['parent_id'], ['region_id'], ['kind']] }),
      table('users', {
        id: 'id', email: 'str:254!', name: 'str:200!', password_hash: 'str:300', status: "str:20!='pending'", audience: "str:20!='partner'",
        email_verified: 'bool!', org_id: 'ref', requested_company: 'str:200', country: 'str:2', phone: 'str:50', time_zone: "str:60!='UTC'",
        locale: "str:10!='en'", created_at: 'time!', last_login_at: 'time', failed_logins: 'int!=0', locked_until: 'time', anonymised: 'bool!',
      }, { unique: [['email']], indexes: [['org_id'], ['status']] }),
      table('identities', { id: 'id', user_id: 'ref!', provider: 'str:20!', subject: 'str:200!', created_at: 'time!' }, { unique: [['provider', 'subject']] }),
      table('sessions', {
        id: 'id', token_hash: 'str:64!', user_id: 'ref', csrf: 'str:64!', flash: 'text', created_at: 'time!', last_seen_at: 'time!', expires_at: 'time!',
        ip: 'str:64', user_agent: 'str:300', oauth_state: 'str:64',
      }, { unique: [['token_hash']], indexes: [['user_id']] }),
      table('email_tokens', { id: 'id', token_hash: 'str:64!', user_id: 'ref!', purpose: 'str:20!', expires_at: 'time!', used_at: 'time' }, { unique: [['token_hash']] }),
      table('settings', { id: 'id', skey: 'str:100!', value: 'json' }, { unique: [['skey']] }),
      table('module_state', { id: 'id', module: 'str:60!', enabled: 'bool!' }, { unique: [['module']] }),
      table('roles', { id: 'id', code: 'str:60!', name: 'str:120!', description: 'text', audience: "str:20!='staff'", built_in: 'bool!' }, { unique: [['code']] }),
      table('role_permissions', { id: 'id', role_id: 'ref!', permission: 'str:80!', scope: 'str:20!' }, { unique: [['role_id', 'permission']] }),
      table('role_permission_seen', { id: 'id', role_id: 'ref!', permission: 'str:80!' }, { unique: [['role_id', 'permission']] }),
      table('user_roles', { id: 'id', user_id: 'ref!', role_id: 'ref!' }, { unique: [['user_id', 'role_id']] }),
      table('list_items', { id: 'id', list: 'str:60!', code: 'str:60!', label: 'str:200!', sort: 'int!=0', active: 'bool!=1', meta: 'json' }, { unique: [['list', 'code']] }),
      table('audit_log', {
        id: 'id', at: 'time!', user_id: 'ref', action: 'str:80!', object_type: 'str:40', object_id: 'str:60', detail: 'json', ip: 'str:64',
      }, { indexes: [['at'], ['object_type', 'object_id'], ['user_id']] }),
      table('files', {
        id: 'id', sha256: 'str:64!', name: 'str:255!', mime: 'str:120', size: 'bigint!', path: 'str:300!', created_by: 'ref', created_at: 'time!',
        scan: "str:20!='not_scanned'",
      }, { indexes: [['sha256']] }),
      table('mail_outbox', {
        id: 'id', to_addr: 'str:254!', subject: 'str:300!', body: 'text!', template: 'str:60', ticket_id: 'ref', status: "str:20!='queued'",
        attempts: 'int!=0', last_error: 'text', created_at: 'time!', sent_at: 'time', message_id: 'str:200', reply_to: 'str:254', headers: 'json',
        next_try_at: 'time',
      }, { indexes: [['status', 'next_try_at']] }),
      table('mail_templates', { id: 'id', tkey: 'str:60!', locale: "str:10!='en'", subject: 'str:300!', body: 'text!' }, { unique: [['tkey', 'locale']] }),
      table('counters', { id: 'id', name: 'str:60!', value: 'bigint!=0' }, { unique: [['name']] }),
      table('event_log', { id: 'id', at: 'time!', name: 'str:60!', payload: 'json' }, { indexes: [['at']] }),
    ],
  }],
};

// ---------- settings ----------
/** Defaults the modules declare: key -> { value, label, group, type, help, options? } */
export const SETTING_DEFS = new Map();
export function defineSettings(list) { for (const s of list) SETTING_DEFS.set(s.key, s); }

export function settingsService(db) {
  let cache = null;
  const load = async () => {
    cache = new Map((await db.all('SELECT skey, value FROM settings')).map((r) => [r.skey, JSON.parse(r.value)]));
  };
  return {
    async get(key) {
      if (!cache) await load();
      return cache.has(key) ? cache.get(key) : SETTING_DEFS.get(key)?.value;
    },
    async set(key, value) {
      await db.upsert('settings', { skey: key }, { value: JSON.stringify(value) });
      if (cache) cache.set(key, value);
    },
    reload: load,
  };
}

// ---------- editable lists (product areas, ticket types, impact, urgency, environments, ...) ----------
/** Lists the modules declare, with their starting items: name -> { name, label, items: [{code,label,meta?}], help } */
export const LIST_DEFS = new Map();
export function defineList(def) { LIST_DEFS.set(def.name, def); }

export function listsService(db) {
  return {
    async items(list, { all = false } = {}) {
      return (await db.all(`SELECT * FROM list_items WHERE list = ?${all ? '' : ' AND active = 1'} ORDER BY sort, label`, [list]))
        .map((r) => ({ ...r, meta: r.meta ? JSON.parse(r.meta) : {} }));
    },
    async label(list, code) {
      const r = await db.get('SELECT label FROM list_items WHERE list = ? AND code = ?', [list, code]);
      return r?.label ?? code;
    },
    async seed() {
      for (const def of LIST_DEFS.values()) {
        const have = await db.get('SELECT COUNT(*) AS n FROM list_items WHERE list = ?', [def.name]);
        if (Number(have.n) > 0) continue;
        let i = 0;
        for (const it of def.items) await db.insert('list_items', { list: def.name, code: it.code, label: it.label, sort: (i += 10), active: 1, meta: it.meta ?? null });
      }
    },
  };
}

// ---------- audit ----------
export function auditService(db) {
  return async (ctxOrUser, action, objectType, objectId, detail) => {
    const user = ctxOrUser?.user ?? ctxOrUser;
    await db.insert('audit_log', {
      at: now(), user_id: user?.id ?? null, action, object_type: objectType ?? null, object_id: objectId == null ? null : String(objectId),
      detail: detail ?? null, ip: ctxOrUser?.ip ?? null,
    });
  };
}

// ---------- events ----------
/** In-process event bus: modules listen (notifications, SLA, routing, webhooks). Listener errors are logged, never thrown back. */
export function eventBus(log = console) {
  const listeners = new Map();
  return {
    on(name, fn) { (listeners.get(name) ?? listeners.set(name, []).get(name)).push(fn); },
    async emit(name, payload) {
      for (const fn of [...(listeners.get(name) ?? []), ...(listeners.get('*') ?? [])]) {
        try { await fn(payload, name); } catch (e) { log.error?.(`event ${name}: ${e.stack ?? e.message}`); }
      }
    },
  };
}

// ---------- counters (ticket numbers) ----------
/** The next value of a named counter, safe with several processes (row lock inside a transaction). */
export async function nextCounter(db, name) {
  return db.tx(async (t) => {
    const r = await t.run('UPDATE counters SET value = value + 1 WHERE name = ?', [name]);
    if (!r.changes) {
      try { await t.insert('counters', { name, value: 1 }); return 1; } catch { await t.run('UPDATE counters SET value = value + 1 WHERE name = ?', [name]); }
    }
    return Number((await t.get('SELECT value FROM counters WHERE name = ?', [name])).value);
  });
}
