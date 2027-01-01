// Tunnel servers ("nodes") managed from this master panel.
//
// Every node (the master itself included) runs sen-agent, which every 30 s:
//   1. GET  /api/node/v1/state  -> the accounts that must exist on it (create/lock/delete)
//   2. POST /api/node/v1/report -> traffic deltas, online sessions, load metrics
// The master never connects to the nodes: adding a server = running sen-node.sh on it.
const fs = require('fs');
const crypto = require('crypto');
const config = require('../config');
const db = require('../db/database');
const audit = require('./audit');

const AGENT_CONF = '/etc/novaxtunnel/agent.conf';
const ONLINE_WINDOW_SEC = 120;

const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const newToken = () => crypto.randomBytes(24).toString('hex');

function createNode({ name, ip, domain, cdnHost, wsPath, maxAccounts, isLocal }) {
  const token = newToken();
  const path = (wsPath || '/sen').trim();
  const info = db.prepare(`
    INSERT INTO nodes (name, ip, domain, cdn_host, ws_path, max_accounts, token_hash, is_local)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    String(name || 'Serveur').trim(),
    (ip || '').trim() || null,
    (domain || '').trim() || null,
    (cdnHost || '').trim() || null,
    path.startsWith('/') ? path : '/' + path,
    Math.max(1, parseInt(maxAccounts, 10) || 300),
    hashToken(token),
    isLocal ? 1 : 0
  );
  return { id: info.lastInsertRowid, token };
}

function regenerateToken(id) {
  const token = newToken();
  db.prepare('UPDATE nodes SET token_hash = ? WHERE id = ?').run(hashToken(token), id);
  return token;
}

function authenticate(token) {
  if (!token) return null;
  return db.prepare("SELECT * FROM nodes WHERE token_hash = ? AND status != 'disabled'").get(hashToken(token)) || null;
}

function accountCount(nodeId) {
  return db.prepare("SELECT COUNT(*) AS n FROM clients WHERE node_id = ? AND deleted = 0 AND type IN ('ssh','xray')").get(nodeId).n;
}

function isOnline(node) {
  if (!node.last_seen) return false;
  const seen = Date.parse(node.last_seen.replace(' ', 'T') + 'Z');
  return Number.isFinite(seen) && (Date.now() - seen) / 1000 < ONLINE_WINDOW_SEC;
}

let _live = { at: 0, ids: null };
/** Serveurs qui ont donné signe de vie depuis moins de 2 minutes (leurs compteurs sont à jour). */
function liveNodeIds() {
  if (!_live.ids || Date.now() - _live.at > 3000) {
    _live = { at: Date.now(), ids: new Set(db.prepare('SELECT id, last_seen FROM nodes').all().filter(isOnline).map((n) => n.id)) };
  }
  return _live.ids;
}

/** Le trafic déjà mesuré d'un compte supprimé ou déplacé arrive au prochain rapport : à qui le compter. */
function forwardUsage(nodeId, username, kind, targetId, resellerId) {
  if (!nodeId) return;
  db.prepare(`INSERT INTO usage_forward (node_id, username, kind, target_id, reseller_id, created_at) VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(node_id, username) DO UPDATE SET kind = excluded.kind, target_id = excluded.target_id,
      reseller_id = excluded.reseller_id, created_at = excluded.created_at`).run(nodeId, username, kind, targetId || null, resellerId || null);
}

/** Every node with its live figures, for the admin screens. */
function listWithStats() {
  return db.prepare('SELECT * FROM nodes ORDER BY is_local DESC, id ASC').all().map((n) => {
    let metrics = {};
    try { metrics = JSON.parse(n.metrics || '{}'); } catch { /* ignore */ }
    // The master runs the panel: read its own CPU/RAM live instead of trusting its agent's
    // report, which may be an old version (frozen 100 %, no per-core figure).
    if (n.is_local) {
      try {
        const h = require('./systemInfo').getHealth();
        metrics = { ...metrics, cpus: h.cpus, cpuPct: h.cpuPct, cpuMaxCore: h.cpuMaxCore, memPct: h.memUsedPct, agent: metrics.agent || 'local' };
      } catch { /* systemInfo unavailable */ }
    }
    const accounts = accountCount(n.id);
    const up = isOnline(n);
    const online = up ? db.prepare('SELECT COALESCE(SUM(online), 0) AS n FROM clients WHERE node_id = ? AND deleted = 0').get(n.id).n : 0;
    let surfeoOnline = 0;
    if (up) {
      const surfeo = require('./surfeo');
      for (const a of db.prepare('SELECT * FROM app_accounts WHERE node_id = ? AND online > 0').all(n.id)) surfeoOnline += surfeo.devicesOnline(a, a.online);
    }
    const surfeoAccounts = db.prepare('SELECT COUNT(*) AS n FROM app_accounts WHERE node_id = ?').get(n.id).n;
    return {
      ...n,
      metrics,
      accounts,
      onlineSessions: online,
      surfeoAccounts,
      surfeoOnline,
      fillPct: Math.min(100, Math.round((accounts / Math.max(1, n.max_accounts)) * 100)),
      isOnline: up
    };
  });
}

/**
 * Server for a new account: the least filled active server that still has room,
 * preferring servers whose agent reported recently.
 */
function pickNodeForNewAccount() {
  const candidates = listWithStats()
    .filter((n) => n.status === 'active' && n.accounts < n.max_accounts)
    .sort((a, b) => (Number(b.isOnline) - Number(a.isOnline)) || (a.fillPct - b.fillPct));
  if (!candidates.length) {
    throw new Error('Tous les serveurs sont pleins ou fermés : ajoutez un serveur ou augmentez sa capacité.');
  }
  return candidates[0];
}

/** Moves every account of one server to another (the agents create/remove them). */
function migrateAccounts(fromId, toId, actor) {
  const from = db.prepare('SELECT * FROM nodes WHERE id = ?').get(fromId);
  const to = db.prepare('SELECT * FROM nodes WHERE id = ?').get(toId);
  if (!from || !to) throw new Error('Serveur introuvable.');
  if (from.id === to.id) throw new Error('Choisissez un serveur de destination différent.');
  if (to.status === 'disabled') throw new Error('Le serveur de destination est désactivé.');
  // Accounts whose name already exists on the destination stay where they are.
  const moving = db.prepare(`
    SELECT id, identifier, reseller_id FROM clients
    WHERE node_id = ? AND deleted = 0 AND type IN ('ssh','xray')
      AND identifier COLLATE NOCASE NOT IN (SELECT identifier FROM clients WHERE node_id = ? AND deleted = 0)
      AND identifier COLLATE NOCASE NOT IN (SELECT username FROM app_accounts WHERE node_id = ?)
  `).all(from.id, to.id, to.id);
  const move = db.prepare('UPDATE clients SET node_id = ?, online = 0 WHERE id = ?');
  db.transaction(() => {
    for (const c of moving) { move.run(to.id, c.id); forwardUsage(from.id, c.identifier, 'client', c.id, c.reseller_id); }
  })();
  const moved = moving.length;
  const left = accountCount(from.id);
  audit.log(actor.type, actor.name, 'node_migrate',
    `Migration de ${moved} compte(s) de "${from.name}" vers "${to.name}"` + (left ? ` (${left} non déplacé(s) : nom déjà pris sur la destination)` : ''), null);
  return moved;
}

/** Values usable in client-type presets: {ip} {domain} {cdn} {path}. */
function templateVars(node) {
  if (!node) return {};
  const host = node.domain || node.ip || '';
  return {
    ip: node.ip || host,
    domain: host,
    cdn: node.cdn_host || host,
    path: node.ws_path || '/sen',
    server: node.name
  };
}

function readUsageFile(username) {
  try {
    const n = parseInt(fs.readFileSync(`${config.BANDWIDTH_DIR}/${username}.usage`, 'utf8').trim(), 10);
    return Number.isFinite(n) ? n : 0;
  } catch { return 0; }
}

/**
 * One-time move to the multi-server model: this machine becomes the "Serveur principal"
 * node, its local agent gets a token, and existing SSH/V2Ray clients are attached to it
 * with their password and current usage, so nothing changes for them.
 */
function ensureLocalNode() {
  let local = db.prepare('SELECT * FROM nodes WHERE is_local = 1').get();
  if (!local) {
    let wsPath = '/sen';
    try { wsPath = fs.readFileSync('/etc/novaxtunnel/wspath', 'utf8').trim() || '/sen'; } catch { /* default */ }
    let ip = null;
    try { ip = require('./systemInfo').getServerIp(); } catch { /* offline */ }
    const { id, token } = createNode({
      name: 'Serveur principal', ip: ip && ip !== 'unavailable' ? ip : null, domain: config.DOMAIN || null,
      wsPath, maxAccounts: 1000, isLocal: true
    });
    writeLocalAgentConf(token);
    local = db.prepare('SELECT * FROM nodes WHERE id = ?').get(id);
    console.log('Serveur principal enregistré comme nœud #' + id);
  } else if (!fs.existsSync(AGENT_CONF)) {
    writeLocalAgentConf(regenerateToken(local.id));
  }

  // One-time switch of this server's accounts to database usage (fed by the local agent):
  // keep whichever counter is higher, and copy the last 14 days of history.
  if (!local.usage_db) {
    const usage = require('./usage');
    const up = db.prepare('UPDATE clients SET usage_bytes = MAX(usage_bytes, ?) WHERE id = ?');
    const upApp = db.prepare('UPDATE app_accounts SET usage_bytes = MAX(usage_bytes, ?) WHERE id = ?');
    const day = db.prepare(`INSERT INTO usage_daily (owner_kind, owner_id, day, bytes) VALUES (?, ?, ?, ?)
      ON CONFLICT(owner_kind, owner_id, day) DO UPDATE SET bytes = MAX(bytes, excluded.bytes)`);
    db.transaction(() => {
      const copy = (kind, row, name) => {
        for (const d of usage.last14(kind, { ...row, node_id: null, identifier: name, username: name })) {
          if (d.bytes > 0) day.run(kind, row.id, d.date, d.bytes);
        }
      };
      for (const c of db.prepare('SELECT id, identifier FROM clients WHERE node_id = ? AND deleted = 0').all(local.id)) {
        up.run(readUsageFile(c.identifier), c.id); copy('client', c, c.identifier);
      }
      for (const a of db.prepare('SELECT id, username FROM app_accounts WHERE node_id = ?').all(local.id)) {
        upApp.run(readUsageFile(a.username), a.id); copy('app', a, a.username);
      }
      db.prepare('UPDATE nodes SET usage_db = 1 WHERE id = ?').run(local.id);
    })();
  }

  // Attach legacy clients (created before the multi-server model) to this server.
  const legacy = db.prepare("SELECT * FROM clients WHERE node_id IS NULL AND deleted = 0 AND type IN ('ssh','xray')").all();
  if (legacy.length) {
    const system = require('./system');
    const upd = db.prepare('UPDATE clients SET node_id = ?, secret = COALESCE(secret, ?), usage_bytes = ? WHERE id = ?');
    db.transaction(() => {
      for (const c of legacy) {
        const secret = c.type === 'ssh' ? system.getSshPassword(c.identifier) : c.secret;
        upd.run(local.id, secret, readUsageFile(c.identifier), c.id);
      }
    })();
    console.log(`${legacy.length} compte(s) existant(s) rattaché(s) au serveur principal`);
  }
  return local;
}

function writeLocalAgentConf(token) {
  const scheme = config.TLS_MODE === 'node' ? 'https' : 'http';
  try {
    fs.mkdirSync('/etc/novaxtunnel', { recursive: true });
    fs.writeFileSync(AGENT_CONF, [
      `MASTER_URL="${scheme}://127.0.0.1:${config.PORT}"`,
      `NODE_TOKEN="${token}"`,
      'INSECURE="1"',
      ''
    ].join('\n'), { mode: 0o600 });
  } catch (e) {
    console.error('agent.conf:', e.message);
  }
}

module.exports = {
  createNode,
  regenerateToken,
  authenticate,
  accountCount,
  listWithStats,
  pickNodeForNewAccount,
  migrateAccounts,
  templateVars,
  ensureLocalNode,
  liveNodeIds,
  forwardUsage,
  isOnline
};
