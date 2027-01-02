const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const config = require('../config');

const db = new Database(config.PANEL_DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

db.exec(`
CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS resellers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  data_quota_gb REAL,               -- NULL = unlimited
  max_users INTEGER NOT NULL DEFAULT 10,
  protocols TEXT NOT NULL DEFAULT '[]', -- JSON array of allowed protocol keys
  expiry_date TEXT,                 -- NULL = never expires
  status TEXT NOT NULL DEFAULT 'active', -- active | locked_manual | locked_expired
  consumed_quota_gb REAL NOT NULL DEFAULT 0, -- permanently-counted quota from deleted clients
  created_at TEXT DEFAULT (datetime('now')),
  notes TEXT
);

CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  type TEXT NOT NULL,               -- 'ssh' | 'zivpn'
  identifier TEXT NOT NULL,         -- username for ssh, password for zivpn
  protocols TEXT NOT NULL DEFAULT '[]', -- JSON array subset of reseller.protocols (which tunnel types this client may use)
  max_connections INTEGER DEFAULT 1,
  quota_gb REAL,                    -- NULL = unlimited
  expiry_date TEXT,                 -- NULL = never
  status TEXT NOT NULL DEFAULT 'active', -- active | locked_manual | locked_expired | locked_reseller
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_clients_reseller ON clients(reseller_id);
`);

// Migration: older databases were created before this column existed. SQLite has no
// "ADD COLUMN IF NOT EXISTS", so we just try and ignore the error when it's already there.
try {
  db.exec('ALTER TABLE clients ADD COLUMN usage_at_deletion_gb REAL');
} catch (e) {
  if (!/duplicate column/i.test(e.message)) throw e;
}

// quota_reset_offset_gb lets an admin "reset the reseller's displayed consumed total to 0"
// as a pure display action (like zeroing an odometer trip counter) WITHOUT touching any
// client's own live usage or the historical consumed_quota_gb banked from deleted/reset
// clients. See lib/quota.js getResellerStats() for how it's subtracted back out.
try {
  db.exec('ALTER TABLE resellers ADD COLUMN quota_reset_offset_gb REAL DEFAULT 0');
} catch (e) {
  if (!/duplicate column/i.test(e.message)) throw e;
}

db.exec(`

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_type TEXT NOT NULL,     -- 'admin' | 'reseller' | 'system'
  actor_name TEXT NOT NULL,
  action TEXT NOT NULL,         -- short machine-friendly code
  message TEXT NOT NULL,        -- human-readable description
  reseller_id INTEGER,          -- for scoping "my activity" views, NULL for admin-only actions
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_audit_reseller ON audit_log(reseller_id);

-- PRD Extension: Connection Profiles
CREATE TABLE IF NOT EXISTS connection_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,               -- 'ssh' | 'udp'
  is_active INTEGER NOT NULL DEFAULT 1,
  params TEXT NOT NULL DEFAULT '{}', -- JSON object with profile details
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- PRD Extension: App-linked Accounts
CREATE TABLE IF NOT EXISTS app_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  type TEXT NOT NULL,               -- 'ssh' | 'udp'
  profile_id INTEGER NOT NULL REFERENCES connection_profiles(id),
  device_id TEXT NOT NULL,          -- Crockford Base32 13-char ID (XXXX-XXXX-XXXX-X)
  public_key TEXT,                  -- Base64 device public key, stored upon activation
  state TEXT NOT NULL DEFAULT 'pending', -- pending | active | expired | quota_exhausted | locked_temporarily | revoked | deleted
  created_at TEXT DEFAULT (datetime('now')),
  activated_at TEXT,
  last_active_at TEXT,
  app_version TEXT,
  quota_gb REAL DEFAULT 0,
  expiry_date TEXT,
  password TEXT
);

CREATE INDEX IF NOT EXISTS idx_app_accounts_dev ON app_accounts(device_id);
CREATE INDEX IF NOT EXISTS idx_app_accounts_user ON app_accounts(username);

`);

// Seamless migrations for existing tables
try { db.exec('ALTER TABLE app_accounts ADD COLUMN quota_gb REAL DEFAULT 0'); } catch {}
try { db.exec('ALTER TABLE app_accounts ADD COLUMN expiry_date TEXT'); } catch {}
try { db.exec('ALTER TABLE app_accounts ADD COLUMN password TEXT'); } catch {}
try { db.exec('ALTER TABLE app_accounts ADD COLUMN max_devices INTEGER DEFAULT 2'); } catch {}
try { db.exec('ALTER TABLE resellers ADD COLUMN max_surfeo_users INTEGER DEFAULT 5'); } catch {}
try { db.exec('ALTER TABLE resellers ADD COLUMN surfeo_quota_gb REAL'); } catch {}
try { db.exec('ALTER TABLE resellers ADD COLUMN surfeo_consumed_quota_gb REAL NOT NULL DEFAULT 0'); } catch {}
try { db.exec('ALTER TABLE resellers ADD COLUMN surfeo_quota_reset_offset_gb REAL DEFAULT 0'); } catch {}
try { db.exec('ALTER TABLE app_accounts ADD COLUMN reseller_id INTEGER REFERENCES resellers(id) ON DELETE CASCADE'); } catch {}
// Migration: status_token for public client status page (unique shareable link per account)
try { db.exec('ALTER TABLE app_accounts ADD COLUMN status_token TEXT'); } catch {}
// Back-fill tokens for existing accounts that don't have one yet
try {
  const crypto = require('crypto');
  const noToken = db.prepare("SELECT id FROM app_accounts WHERE status_token IS NULL OR status_token = ''").all();
  const fill = db.prepare("UPDATE app_accounts SET status_token = ? WHERE id = ?");
  const fillAll = db.transaction(() => {
    for (const row of noToken) {
      fill.run(crypto.randomBytes(16).toString('hex'), row.id);
    }
  });
  fillAll();
} catch (e) { console.error('status_token backfill error:', e.message); }

// Migration: secret for V2Ray (Xray) clients = UUID used as VLESS id and Trojan password
try { db.exec('ALTER TABLE clients ADD COLUMN secret TEXT'); } catch {}

// Migration: status_token for clients table (unique shareable tracking link per client)
try { db.exec('ALTER TABLE clients ADD COLUMN status_token TEXT'); } catch {}
try {
  const crypto = require('crypto');
  const noClientToken = db.prepare("SELECT id FROM clients WHERE status_token IS NULL OR status_token = ''").all();
  const fillClient = db.prepare("UPDATE clients SET status_token = ? WHERE id = ?");
  const fillAllClients = db.transaction(() => {
    for (const row of noClientToken) {
      fillClient.run(crypto.randomBytes(16).toString('hex'), row.id);
    }
  });
  fillAllClients();
} catch (e) { console.error('clients status_token backfill error:', e.message); }

db.exec(`
CREATE TABLE IF NOT EXISTS app_account_devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_account_id INTEGER NOT NULL REFERENCES app_accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  device_platform TEXT DEFAULT 'unknown',
  app_version TEXT DEFAULT '1.0.0',
  activated_at TEXT DEFAULT (datetime('now')),
  last_active_at TEXT DEFAULT (datetime('now')),
  UNIQUE(app_account_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_acc_devices_dev ON app_account_devices(device_id);
CREATE INDEX IF NOT EXISTS idx_acc_devices_acc ON app_account_devices(app_account_id);
`);

// Backwards-compatible migration: seed existing active device_id values into app_account_devices
try {
  db.exec(`
    INSERT OR IGNORE INTO app_account_devices (app_account_id, device_id, device_platform, activated_at, last_active_at)
    SELECT id, device_id, 'legacy', activated_at, last_active_at
    FROM app_accounts
    WHERE device_id IS NOT NULL AND device_id != '';
  `);
} catch (e) {}

db.exec(`

-- PRD Extension: Activation Keys
CREATE TABLE IF NOT EXISTS activation_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_account_id INTEGER NOT NULL REFERENCES app_accounts(id) ON DELETE CASCADE,
  key_hash TEXT UNIQUE NOT NULL,    -- SHA-256 hash of activation key
  key_last4 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unused', -- unused | used | revoked
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_act_keys_hash ON activation_keys(key_hash);

-- PRD Extension: Servers Management (Master & Nodes)
CREATE TABLE IF NOT EXISTS servers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  api_url TEXT NOT NULL,
  is_master INTEGER DEFAULT 0,
  is_active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_servers_code ON servers(code);

`);

// Seed default master server if none exist
const serverCount = db.prepare('SELECT COUNT(*) AS c FROM servers').get().c;
if (serverCount === 0) {
  db.prepare(`
    INSERT INTO servers (code, name, api_url, is_master, is_active)
    VALUES ('SEN', 'Serveur Principal SEN', 'https://panel.senstudio.space:2045', 1, 1)
  `).run();
}

// Bootstrap a default admin account on first run only.
const adminCount = db.prepare('SELECT COUNT(*) AS c FROM admins').get().c;
if (adminCount === 0) {
  const defaultUser = process.env.DEFAULT_ADMIN_USER || 'admin';
  // Jamais de mot de passe connu d'avance : sans DEFAULT_ADMIN_PASS, il est tiré au sort et affiché ici
  const given = process.env.DEFAULT_ADMIN_PASS;
  const defaultPass = given && given !== 'ChangeMe123!' ? given : require('crypto').randomBytes(9).toString('base64url');
  const hash = bcrypt.hashSync(defaultPass, 10);
  db.prepare('INSERT INTO admins (username, password_hash) VALUES (?, ?)').run(defaultUser, hash);
  console.log('======================================================');
  console.log(' SURFEO - compte administrateur créé :');
  console.log('   identifiant  :', defaultUser);
  console.log('   mot de passe :', defaultPass);
  console.log(' Changez ce mot de passe dès la première connexion.');
  console.log('======================================================');
}

// Seed initial default connection profiles if none exist
const defaultWsPath = process.env.WS_PATH || '/sen';
const profileCount = db.prepare('SELECT COUNT(*) AS c FROM connection_profiles').get().c;
if (profileCount === 0) {
  const defaultSshParams = {
    host: 'd1url4lvz5mor6.cloudfront.net',
    port: 80,
    tls: false,
    sni: null,
    payload: `GET ${defaultWsPath} HTTP/1.1[crlf]Host: [host][crlf]Upgrade: websocket[crlf]Connection: Upgrade[crlf]User-Agent: [ua][crlf][crlf]`,
    proxy: { enabled: false, host: null, port: null },
    udpgwPort: 7300,
    dns: ['1.1.1.1', '8.8.8.8']
  };

  const defaultUdpParams = {
    server: '185.183.52.40',
    port: 7300,
    auth: '',
    window: 2,
    resolver: '127.0.0.1:7300',
    boostSlowdns: false,
    dnsForward: false,
    mode: 'SlowDNS'
  };

  db.prepare(`
    INSERT INTO connection_profiles (name, type, is_active, params, version)
    VALUES (?, ?, 1, ?, 1)
  `).run('CloudFront WebSocket Standard', 'ssh', JSON.stringify(defaultSshParams));

  db.prepare(`
    INSERT INTO connection_profiles (name, type, is_active, params, version)
    VALUES (?, ?, 1, ?, 1)
  `).run('UDP Custom Direct', 'udp', JSON.stringify(defaultUdpParams));
}

// ---------------------------------------------------------------------------
// Multi-server model: tunnel nodes (each runs sen-agent), admin-defined client types
// ---------------------------------------------------------------------------
db.exec(`
CREATE TABLE IF NOT EXISTS nodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  ip TEXT,
  domain TEXT,
  cdn_host TEXT,
  ws_path TEXT NOT NULL DEFAULT '/sen',
  max_accounts INTEGER NOT NULL DEFAULT 300,
  status TEXT NOT NULL DEFAULT 'active',        -- active | closed (no new accounts) | disabled
  token_hash TEXT,
  is_local INTEGER NOT NULL DEFAULT 0,
  last_seen TEXT,
  metrics TEXT NOT NULL DEFAULT '{}',
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS client_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,                            -- ssh | v2ray_vless | v2ray_trojan | udp_custom
  fields TEXT NOT NULL DEFAULT '{}',             -- admin presets (payload, host, port, sni...)
  note TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);
`);
try { db.exec('ALTER TABLE clients ADD COLUMN node_id INTEGER'); } catch {}
try { db.exec('ALTER TABLE client_types ADD COLUMN node_id INTEGER'); } catch {}
// Surfeo accounts imported from an old server live on that server (managed by its agent)
try { db.exec('ALTER TABLE app_accounts ADD COLUMN node_id INTEGER'); } catch {}
try { db.exec('ALTER TABLE app_accounts ADD COLUMN usage_bytes INTEGER NOT NULL DEFAULT 0'); } catch {}
// Activation-key secret and server code of an imported old panel (its unused keys keep working)
try { db.exec('ALTER TABLE nodes ADD COLUMN key_secret TEXT'); } catch {}
try { db.exec('ALTER TABLE nodes ADD COLUMN server_code TEXT'); } catch {}
try { db.exec('ALTER TABLE nodes ADD COLUMN import_done INTEGER NOT NULL DEFAULT 0'); } catch {}
try { db.exec('ALTER TABLE app_accounts ADD COLUMN online INTEGER NOT NULL DEFAULT 0'); } catch {}
// Surfeo account on a V2Ray profile: its Xray id (VLESS / VMess) and password (Trojan / Shadowsocks)
try { db.exec('ALTER TABLE app_accounts ADD COLUMN v2ray_uuid TEXT'); } catch {}
// Default server assigned to a reseller: all its clients are created there
try { db.exec('ALTER TABLE resellers ADD COLUMN node_id INTEGER'); } catch {}
// Sub-admin: a reseller that can itself create resellers, bounded by its own data quota
try { db.exec('ALTER TABLE resellers ADD COLUMN is_subadmin INTEGER NOT NULL DEFAULT 0'); } catch {}
try { db.exec('ALTER TABLE resellers ADD COLUMN parent_id INTEGER'); } catch {}
try { db.exec('ALTER TABLE resellers ADD COLUMN child_limit INTEGER NOT NULL DEFAULT 0'); } catch {}
// Per-day consumption, filled by the agents' reports (for the client status graph)
db.exec(`
CREATE TABLE IF NOT EXISTS usage_daily (
  owner_kind TEXT NOT NULL,          -- 'client' | 'app'
  owner_id INTEGER NOT NULL,
  day TEXT NOT NULL,                 -- YYYY-MM-DD (server local date)
  bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_kind, owner_id, day)
);
`);
// Passwords a merged reseller had on the other old panels (all accepted until it changes its password)
db.exec(`
CREATE TABLE IF NOT EXISTS reseller_alt_passwords (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  password_hash TEXT NOT NULL,
  source TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(reseller_id, password_hash)
);
`);
try { db.exec('ALTER TABLE clients ADD COLUMN type_id INTEGER'); } catch {}
try { db.exec('ALTER TABLE clients ADD COLUMN usage_bytes INTEGER NOT NULL DEFAULT 0'); } catch {}
try { db.exec('ALTER TABLE nodes ADD COLUMN usage_db INTEGER NOT NULL DEFAULT 0'); } catch {}
db.exec(`
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_kind TEXT NOT NULL,            -- 'client' | 'app' (status page of a client or a Surfeo account)
  owner_id INTEGER NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  notified_low INTEGER NOT NULL DEFAULT 0,    -- "little data left" already sent
  notified_empty INTEGER NOT NULL DEFAULT 0,  -- "data used up" already sent
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_push_owner ON push_subscriptions(owner_kind, owner_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
`);
try { db.exec('ALTER TABLE connection_profiles ADD COLUMN node_id INTEGER'); } catch {}
// Backfill: profiles imported from a node are named "<name> (<node.name>)"; link them to it.
try {
  const unset = db.prepare('SELECT id, name FROM connection_profiles WHERE node_id IS NULL').all();
  if (unset.length) {
    const nodes = db.prepare('SELECT id, name FROM nodes WHERE is_local = 0').all();
    const set = db.prepare('UPDATE connection_profiles SET node_id = ? WHERE id = ?');
    for (const p of unset) {
      const low = (p.name || '').toLowerCase();
      const n = nodes.find((x) => low.endsWith('(' + String(x.name).toLowerCase() + ')'));
      if (n) set.run(n.id, p.id);
    }
  }
} catch {}
try { db.exec('ALTER TABLE clients ADD COLUMN online INTEGER NOT NULL DEFAULT 0'); } catch {}
try { db.exec("ALTER TABLE resellers ADD COLUMN allowed_types TEXT NOT NULL DEFAULT '[]'"); } catch {}
try { db.exec('CREATE INDEX IF NOT EXISTS idx_clients_node ON clients(node_id)'); } catch {}

try { db.exec('ALTER TABLE app_account_devices ADD COLUMN relay_host TEXT'); } catch {}
// Hosts V2Ray d'un revendeur : ses propres relais, chacun limité à "capacity" appareils (max 8)
db.exec(`CREATE TABLE IF NOT EXISTS reseller_relays (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  host TEXT NOT NULL,
  capacity INTEGER NOT NULL DEFAULT 8,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE (reseller_id, host)
)`);

// ---- Inscription sans clé : le client s'inscrit chez son revendeur (numéro WhatsApp), le
// revendeur lui livre un forfait sur son ID d'appareil. Code personnel pour changer de téléphone.
try { db.exec('ALTER TABLE resellers ADD COLUMN whatsapp TEXT'); } catch {}
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_resellers_whatsapp ON resellers(whatsapp) WHERE whatsapp IS NOT NULL'); } catch {}
try { db.exec('ALTER TABLE app_accounts ADD COLUMN client_name TEXT'); } catch {}
try { db.exec('ALTER TABLE app_accounts ADD COLUMN client_whatsapp TEXT'); } catch {}
try { db.exec('ALTER TABLE app_accounts ADD COLUMN recovery_hash TEXT'); } catch {}
try { db.exec('CREATE INDEX IF NOT EXISTS idx_app_accounts_recovery ON app_accounts(recovery_hash)'); } catch {}
// +1 quand la config d'un compte change (profil, appareil...) : l'appli recharge sa config
try { db.exec('ALTER TABLE app_accounts ADD COLUMN config_rev INTEGER NOT NULL DEFAULT 0'); } catch {}
// Clé publique par appareil (avant : une seule par compte, écrasée par le dernier appareil)
try { db.exec('ALTER TABLE app_account_devices ADD COLUMN public_key TEXT'); } catch {}
db.exec(`CREATE TABLE IF NOT EXISTS app_registrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL UNIQUE,
  public_key TEXT,
  client_name TEXT NOT NULL,
  client_whatsapp TEXT,
  recovery_hash TEXT,
  platform TEXT,
  app_version TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  last_seen_at TEXT DEFAULT (datetime('now'))
)`);
try { db.exec('CREATE INDEX IF NOT EXISTS idx_app_registrations_reseller ON app_registrations(reseller_id)'); } catch {}
try { db.exec('ALTER TABLE app_registrations ADD COLUMN notified_at TEXT'); } catch {}
// Notifications des revendeurs (nouvelle demande Surfeo), séparées des alertes data des clients
db.exec(`CREATE TABLE IF NOT EXISTS reseller_push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
)`);


// ---- Comptage fiable, verrouillages et sécurité -------------------------------------------
// Dernier rapport reçu de chaque serveur : un rapport renvoyé (réseau coupé) n'est pas compté deux fois
try { db.exec('ALTER TABLE nodes ADD COLUMN last_report_id TEXT'); } catch {}
// Raison de la pause d'un revendeur : manual | expired | quota | parent
try { db.exec('ALTER TABLE resellers ADD COLUMN lock_reason TEXT'); } catch {}
// Enveloppe Surfeo épuisée : tous les comptes Surfeo du revendeur sont en pause
try { db.exec('ALTER TABLE resellers ADD COLUMN surfeo_paused INTEGER NOT NULL DEFAULT 0'); } catch {}
// Consommation des revendeurs d'un sous-admin qui ont été supprimés ou remis à zéro
try { db.exec('ALTER TABLE resellers ADD COLUMN children_consumed_gb REAL NOT NULL DEFAULT 0'); } catch {}
try { db.exec('ALTER TABLE resellers ADD COLUMN children_surfeo_consumed_gb REAL NOT NULL DEFAULT 0'); } catch {}
// Comptes supprimés ou déplacés : le trafic de leurs dernières secondes reste attribué
db.exec(`
CREATE TABLE IF NOT EXISTS usage_forward (
  node_id INTEGER NOT NULL,
  username TEXT NOT NULL,
  kind TEXT NOT NULL,              -- 'client' | 'app'
  target_id INTEGER,               -- compte déplacé sur un autre serveur (NULL = supprimé)
  reseller_id INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (node_id, username)
);
`);
// Serveurs supprimés : s'ils tournent encore, ils reçoivent une liste vide et se vident. Les clés
// d'activation non utilisées et le code de serveur d'un ancien panel importé restent valables ici.
db.exec(`
CREATE TABLE IF NOT EXISTS retired_nodes (
  id INTEGER PRIMARY KEY,          -- même numéro que dans nodes (jamais réutilisé)
  name TEXT NOT NULL,
  token_hash TEXT,
  ws_path TEXT,
  last_report_id TEXT,
  key_secret TEXT,
  server_code TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
`);
try { db.exec('CREATE INDEX IF NOT EXISTS idx_app_accounts_reseller ON app_accounts(reseller_id)'); } catch {}
try { db.exec('CREATE INDEX IF NOT EXISTS idx_clients_status_token ON clients(status_token)'); } catch {}
try { db.exec('CREATE INDEX IF NOT EXISTS idx_app_accounts_status_token ON app_accounts(status_token)'); } catch {}

// ---- NPV Tunnel ---------------------------------------------------------------------------
// Host et chemin WebSocket propres à un client (rempli par le revendeur, sinon ceux du type),
// et adresse secrète de son abonnement (différente de sa page de suivi : elle contient ses accès)
for (const col of ['ws_host TEXT', 'sub_token TEXT']) { try { db.exec(`ALTER TABLE clients ADD COLUMN ${col}`); } catch {} }
for (const col of ['npv_brand TEXT', 'npv_message TEXT']) { try { db.exec(`ALTER TABLE resellers ADD COLUMN ${col}`); } catch {} }
db.exec(`
CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_sub_token ON clients(sub_token);
CREATE TABLE IF NOT EXISTS npv_files (
  client_id INTEGER PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,      -- page de téléchargement /npv/<token>
  kind TEXT NOT NULL,              -- 'subscription' (forfait affiché) | 'configs' (connexion seule)
  recipients TEXT NOT NULL DEFAULT '', -- clés publiques NPV ; vide = ancien fichier sans clé, plus servi
  mobile_only INTEGER NOT NULL DEFAULT 0,
  base_url TEXT NOT NULL,
  fingerprint TEXT NOT NULL,       -- contenu scellé : un fichier n'est refait que s'il a changé
  file BLOB NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);
`);

// ---- Offre par type -----------------------------------------------------------------------
// Chaque type a son quota, son nombre de clients et sa date de fin (voir lib/offers.js), et chaque
// connexion Surfeo aussi. Les revendeurs créés avant gardent leur quota commun (per_type et
// surfeo_per_profile = 0) tant que l'admin ne change rien.
for (const col of ['per_type INTEGER NOT NULL DEFAULT 0', 'surfeo_expiry_date TEXT', 'surfeo_per_profile INTEGER NOT NULL DEFAULT 0']) { try { db.exec(`ALTER TABLE resellers ADD COLUMN ${col}`); } catch {} }
try { db.exec('ALTER TABLE usage_forward ADD COLUMN type_name TEXT'); } catch {}
for (const table of ['reseller_types', 'reseller_profiles']) db.exec(`
CREATE TABLE IF NOT EXISTS ${table} (
  reseller_id INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  key TEXT NOT NULL,               -- nom en minuscules, '#zivpn' ou '#autres'
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0, -- 0 = hors de l'offre : la ligne ne sert que de compteur
  quota_gb REAL,                   -- NULL = illimité
  max_clients INTEGER NOT NULL DEFAULT 0,
  expiry_date TEXT,                -- NULL = sans fin
  consumed_gb REAL NOT NULL DEFAULT 0, -- clients supprimés ou remis à zéro
  offset_gb REAL,                  -- compteur au dernier départ à zéro ; NULL = jamais vendu
  paused TEXT,                     -- NULL | 'quota' | 'expired'
  PRIMARY KEY (reseller_id, key)
);`);
db.exec(`
CREATE TABLE IF NOT EXISTS npv_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  api_key TEXT NOT NULL UNIQUE,
  max_files INTEGER NOT NULL DEFAULT 50, -- choisi par l'admin
  api_limit INTEGER,               -- limite annoncée par NPV Tunnel
  used INTEGER NOT NULL DEFAULT 0,
  day TEXT,                        -- jour UTC du compteur : NPV repart à minuit
  full_at TEXT,                    -- pleine depuis : repart 24 h après
  refused INTEGER NOT NULL DEFAULT 0, -- NPV ne reconnaît plus cette clé
  created_at TEXT DEFAULT (datetime('now'))
);
`);
// L'ancienne clé unique devient la première de la liste
{
  const old = db.prepare("SELECT value FROM settings WHERE key = 'npv_api_key'").get();
  if (old && old.value) {
    let u = {};
    try { u = JSON.parse((db.prepare("SELECT value FROM settings WHERE key = 'npv_usage'").get() || {}).value) || {}; } catch { /* illisible */ }
    db.transaction(() => {
      db.prepare('INSERT OR IGNORE INTO npv_keys (api_key, max_files, api_limit, used, day) VALUES (?, ?, ?, ?, ?)').run(old.value, u.limit || 50, u.limit || null, u.used || 0, u.day || null);
      db.prepare("DELETE FROM settings WHERE key IN ('npv_api_key', 'npv_usage')").run();
    })();
  }
}

// Une seule fois : quand l'admin verrouillait un revendeur, TOUS ses clients passaient en
// « verrouillé à la main » et ne revenaient jamais. On les remet sous le verrou du revendeur.
{
  const done = db.prepare("SELECT 1 FROM settings WHERE key = 'locks_v2'").get();
  if (!done) {
    db.transaction(() => {
      for (const r of db.prepare("SELECT id FROM resellers WHERE status = 'locked_manual'").all()) {
        const others = db.prepare("SELECT COUNT(*) AS n FROM clients WHERE reseller_id = ? AND deleted = 0 AND status NOT IN ('locked_manual', 'locked_reseller')").get(r.id).n;
        if (!others) db.prepare("UPDATE clients SET status = 'locked_reseller' WHERE reseller_id = ? AND deleted = 0 AND status = 'locked_manual'").run(r.id);
        db.prepare("UPDATE resellers SET lock_reason = 'manual' WHERE id = ?").run(r.id);
      }
      db.prepare("UPDATE app_accounts SET state = 'quota_exhausted' WHERE state = 'quota_exceeded'").run();
      db.prepare("INSERT INTO settings (key, value) VALUES ('locks_v2', '1')").run();
    })();
  }
}

module.exports = db;
