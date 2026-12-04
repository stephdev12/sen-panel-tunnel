// API used by sen-agent on every tunnel server (Bearer token per server).
const express = require('express');
const db = require('../db/database');
const nodes = require('../lib/nodes');

const router = express.Router();
router.use(express.json({ limit: '2mb' }));

router.use((req, res, next) => {
  const auth = req.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const node = nodes.authenticate(token);
  if (!node) return res.status(401).json({ error: 'unauthorized' });
  req.node = node;
  next();
});

// Accounts that must exist on this server.
router.get('/state', (req, res) => {
  const rows = db.prepare(`
    SELECT identifier, type, secret, max_connections, status
    FROM clients
    WHERE node_id = ? AND deleted = 0 AND type IN ('ssh', 'xray') AND secret IS NOT NULL
  `).all(req.node.id);
  res.json({
    node: { id: req.node.id, name: req.node.name, wsPath: req.node.ws_path },
    accounts: rows.map((r) => ({
      user: r.identifier,
      kind: r.type,                 // ssh | xray
      secret: r.secret,             // SSH password or V2Ray UUID
      maxConn: r.max_connections || 1,
      active: r.status === 'active'
    }))
  });
});

// Traffic deltas (bytes since the previous report), online sessions and load.
router.post('/report', (req, res) => {
  const body = req.body || {};
  const usage = body.usage && typeof body.usage === 'object' ? body.usage : {};
  const online = body.online && typeof body.online === 'object' ? body.online : {};
  // Scoped to this server: two imported servers may have accounts with the same name.
  const addUsage = db.prepare('UPDATE clients SET usage_bytes = usage_bytes + ? WHERE node_id = ? AND identifier = ? AND deleted = 0');
  const resetOnline = db.prepare('UPDATE clients SET online = 0 WHERE node_id = ?');
  const setOnline = db.prepare('UPDATE clients SET online = ? WHERE node_id = ? AND identifier = ? AND deleted = 0');

  db.transaction(() => {
    for (const [user, bytes] of Object.entries(usage)) {
      const n = Math.floor(Number(bytes));
      if (Number.isFinite(n) && n > 0 && n < 1e13) addUsage.run(n, req.node.id, user);
    }
    resetOnline.run(req.node.id);
    for (const [user, count] of Object.entries(online)) {
      const n = Math.max(0, Math.floor(Number(count)) || 0);
      if (n > 0) setOnline.run(n, req.node.id, user);
    }
    const metrics = body.metrics && typeof body.metrics === 'object' ? body.metrics : {};
    db.prepare("UPDATE nodes SET last_seen = datetime('now'), metrics = ?, ip = COALESCE(ip, ?) WHERE id = ?")
      .run(JSON.stringify(metrics).slice(0, 4000), metrics.ip || null, req.node.id);
  })();
  res.json({ ok: true });
});

// One-time import of an old standalone panel (sen-node.sh --convert): its resellers keep
// their username and password, its clients are attached to this server. Re-running it
// skips what already exists, so it is safe to retry.
router.post('/import', (req, res) => {
  const body = req.body || {};
  const resellers = Array.isArray(body.resellers) ? body.resellers : [];
  const clients = Array.isArray(body.clients) ? body.clients : [];
  const crypto = require('crypto');
  const audit = require('../lib/audit');
  const result = { resellersCreated: 0, resellersMerged: 0, clientsImported: 0, clientsSkipped: 0, zivpnSkipped: 0 };
  const resellerMap = new Map(); // old id -> master id

  try {
    db.transaction(() => {
      for (const r of resellers) {
        if (!r || !r.username || !r.password_hash) continue;
        const existing = db.prepare('SELECT id FROM resellers WHERE username = ?').get(r.username);
        if (existing) {
          resellerMap.set(r.id, existing.id);
          if (r.consumed_quota_gb > 0) {
            db.prepare('UPDATE resellers SET consumed_quota_gb = consumed_quota_gb + ? WHERE id = ?').run(r.consumed_quota_gb, existing.id);
          }
          result.resellersMerged += 1;
          continue;
        }
        const info = db.prepare(`
          INSERT INTO resellers (username, password_hash, data_quota_gb, max_users, protocols, expiry_date, status,
                                 consumed_quota_gb, quota_reset_offset_gb, max_surfeo_users, surfeo_quota_gb, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(r.username, r.password_hash, r.data_quota_gb ?? null, r.max_users || 10, r.protocols || '[]',
          r.expiry_date || null, r.status || 'active', r.consumed_quota_gb || 0, r.quota_reset_offset_gb || 0,
          r.max_surfeo_users ?? 5, r.surfeo_quota_gb ?? null, (r.notes || '') + ` [importé de ${req.node.name}]`);
        resellerMap.set(r.id, info.lastInsertRowid);
        result.resellersCreated += 1;
      }

      for (const c of clients) {
        if (!c || !c.identifier) continue;
        if (c.type === 'zivpn') { result.zivpnSkipped += 1; continue; }
        if (!['ssh', 'xray'].includes(c.type) || !c.secret) { result.clientsSkipped += 1; continue; }
        const resellerId = resellerMap.get(c.reseller_id);
        if (!resellerId) { result.clientsSkipped += 1; continue; }
        const dup = db.prepare('SELECT 1 FROM clients WHERE node_id = ? AND identifier = ? AND deleted = 0').get(req.node.id, c.identifier);
        if (dup) { result.clientsSkipped += 1; continue; }
        let token = c.status_token;
        if (!token || db.prepare('SELECT 1 FROM clients WHERE status_token = ?').get(token)) token = crypto.randomBytes(16).toString('hex');
        db.prepare(`
          INSERT INTO clients (reseller_id, type, identifier, protocols, max_connections, quota_gb, expiry_date, status,
                               created_at, status_token, secret, node_id, usage_bytes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), ?, ?, ?, ?)
        `).run(resellerId, c.type, c.identifier, c.protocols || '[]', c.max_connections || 1, c.quota_gb ?? null,
          c.expiry_date || null, c.status || 'active', c.created_at || null, token, c.secret, req.node.id,
          Math.max(0, parseInt(c.usage_bytes, 10) || 0));
        result.clientsImported += 1;
      }
    })();
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  audit.log('system', `import (${req.node.name})`, 'node_import',
    `Import de « ${req.node.name} » : ${result.resellersCreated} revendeur(s) créé(s), ${result.resellersMerged} fusionné(s), ${result.clientsImported} client(s)`, null);
  res.json(result);
});

module.exports = router;
