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
  const addUsage = db.prepare('UPDATE clients SET usage_bytes = usage_bytes + ? WHERE identifier = ? AND deleted = 0');
  const resetOnline = db.prepare('UPDATE clients SET online = 0 WHERE node_id = ?');
  const setOnline = db.prepare('UPDATE clients SET online = ? WHERE node_id = ? AND identifier = ? AND deleted = 0');

  db.transaction(() => {
    for (const [user, bytes] of Object.entries(usage)) {
      const n = Math.floor(Number(bytes));
      if (Number.isFinite(n) && n > 0 && n < 1e13) addUsage.run(n, user);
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

module.exports = router;
