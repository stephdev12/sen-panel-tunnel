// Exports this (old, standalone) panel's resellers and clients for the master panel.
// Run by sen-node.sh --convert:  node deploy/export-for-master.js > export.json
// Read-only: nothing is changed here.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DB_FILE = path.join(__dirname, '..', 'db', 'panel.sqlite3');
const USERS_DB = '/etc/novaxtunnel/users.db';
const BW_DIR = '/etc/novaxtunnel/bandwidth';

const db = new Database(DB_FILE, { readonly: true, fileMustExist: true });
const has = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);

const passwords = new Map();
try {
  fs.readFileSync(USERS_DB, 'utf8').split('\n').forEach((line) => {
    const p = line.split(':');
    if (p[0]) passwords.set(p[0], p[1] || '');
  });
} catch { /* no users.db */ }

const usage = (u) => {
  try { return parseInt(fs.readFileSync(`${BW_DIR}/${u}.usage`, 'utf8').trim(), 10) || 0; } catch { return 0; }
};

// Offre par type ou par connexion Surfeo : le détail ne suit pas (le nouveau serveur a les siens), on envoie le total
function offer(r, table) {
  const rows = db.prepare(`SELECT * FROM ${table} WHERE reseller_id = ? AND enabled = 1 AND key != '#zivpn'`).all(r.id);
  const sum = (k) => rows.reduce((a, x) => a + (x[k] || 0), 0);
  return {
    quota: rows.length && rows.every((x) => x.quota_gb > 0) ? sum('quota_gb') : null, banked: sum('consumed_gb'), offset: sum('offset_gb'),
    end: rows.length && rows.every((x) => x.expiry_date) ? rows.map((x) => x.expiry_date).sort().pop() : null
  };
}
function common(r) {
  return r.per_type ? offer(r, 'reseller_types') : { quota: r.data_quota_gb, banked: r.consumed_quota_gb || 0, offset: r.quota_reset_offset_gb || 0 };
}
function surfeoCommon(r) {
  return r.surfeo_per_profile ? offer(r, 'reseller_profiles') : { quota: r.surfeo_quota_gb, end: r.surfeo_expiry_date || null };
}
const resellers = db.prepare('SELECT * FROM resellers').all().map((r) => ({
  id: r.id,
  username: r.username,
  password_hash: r.password_hash,
  data_quota_gb: common(r).quota,
  max_users: r.max_users,
  protocols: r.protocols,
  expiry_date: r.expiry_date,
  status: r.status,
  consumed_quota_gb: common(r).banked,
  quota_reset_offset_gb: common(r).offset,
  max_surfeo_users: r.max_surfeo_users,
  surfeo_quota_gb: surfeoCommon(r).quota,
  surfeo_expiry_date: surfeoCommon(r).end,
  notes: r.notes || '',
  created_at: r.created_at
}));

const secretCol = has('clients', 'secret');
const clients = db.prepare("SELECT * FROM clients WHERE deleted = 0").all().map((c) => ({
  reseller_id: c.reseller_id,
  type: c.type,
  identifier: c.identifier,
  protocols: c.protocols,
  max_connections: c.max_connections,
  quota_gb: c.quota_gb,
  expiry_date: c.expiry_date,
  status: c.status,
  created_at: c.created_at,
  status_token: c.status_token,
  secret: c.type === 'ssh' ? (passwords.get(c.identifier) || (secretCol ? c.secret : null)) : (secretCol ? c.secret : c.identifier),
  usage_bytes: c.type === 'zivpn' ? 0 : usage(c.identifier)
}));

// ---- Surfeo (mobile app) accounts, their devices, keys and connection profiles ----
const tableExists = (t) => !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
const all = (sql) => { try { return db.prepare(sql).all(); } catch { return []; } };

const env = {};
try {
  fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split('\n').forEach((l) => {
    const m = l.match(/^([A-Z_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].trim().replace(/^"|"$/g, '');
  });
} catch { /* no .env */ }

const appAccounts = tableExists('app_accounts') ? all('SELECT * FROM app_accounts').map((a) => ({
  ...a,
  password: a.password || passwords.get(a.username) || null,
  usage_bytes: usage(a.username)
})) : [];

process.stdout.write(JSON.stringify({
  version: 2,
  exportedAt: new Date().toISOString(),
  resellers,
  clients,
  surfeo: {
    // keys are HMAC-hashed with this panel's secret: needed for unused keys to keep working
    // (mémorisé dans la base depuis la v4 ; la dernière valeur est l'ancien défaut, à ne pas changer)
    keySecret: env.ACTIVATION_KEY_SECRET
      || (tableExists('settings') ? (all("SELECT value FROM settings WHERE key = 'activation_key_secret'")[0] || {}).value : '')
      || env.SESSION_SECRET || 'change-this-secret-in-.env',
    serverCode: (env.SERVER_CODE || 'SEN').toUpperCase(),
    profiles: tableExists('connection_profiles') ? all('SELECT * FROM connection_profiles') : [],
    accounts: appAccounts,
    devices: tableExists('app_account_devices') ? all('SELECT * FROM app_account_devices') : [],
    keys: tableExists('activation_keys') ? all('SELECT * FROM activation_keys') : []
  }
}));
