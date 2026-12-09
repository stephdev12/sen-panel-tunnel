/**
 * Public client status page — no authentication required.
 * /client/:token shows quota, expiry, connections and 14 days of consumption.
 * Usage comes from lib/usage (database for accounts on a tunnel node, local files otherwise).
 */
const express = require('express');
const db = require('../db/database');
const usage = require('../lib/usage');
const system = require('../lib/system');
const expiry = require('../lib/expiry');

const router = express.Router();

function onlineOf(row, username) {
  if (!require('../lib/usage').isLocal(row.node_id)) return row.online || 0; // remote node: agent
  try { return system.getOnlineSshCounts().get(username) || 0; } catch { return 0; }
}

function fmtBytes(b) {
  if (b == null || b <= 0) return '0 Mo';
  if (b >= 1024 ** 3) return (b / 1024 ** 3).toFixed(1) + ' Go';
  if (b >= 1024 ** 2) return (b / 1024 ** 2).toFixed(1) + ' Mo';
  if (b >= 1024) return (b / 1024).toFixed(1) + ' Ko';
  return b + ' o';
}

function timeRemaining(expiryStr) {
  const exp = expiry.parseExpiryDate(expiryStr);
  if (!exp) return null;
  const diffMs = exp.getTime() - Date.now();
  if (diffMs <= 0) return 'Expiré';
  const s = Math.floor(diffMs / 1000);
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  if (days > 0) return `${days}j ${hours}h`;
  if (hours > 0) return `${hours}h ${mins} min`;
  return `${mins} min`;
}

function view(row, kind) {
  const isApp = kind === 'app';
  const username = isApp ? row.username : row.identifier;
  const usedBytes = isApp ? usage.appBytes(row) : usage.clientBytes(row);
  const quotaBytes = row.quota_gb > 0 ? Math.round(row.quota_gb * 1024 ** 3) : 0;
  const history14 = usage.last14(isApp ? 'app' : 'client', row);
  const protocols = isApp ? 'SSH · V2RAY' : (row.type === 'xray' ? 'V2RAY' : (row.type === 'zivpn' ? 'ZiVPN' : 'SSH'));
  return {
    protocols,
    brand: (require('../config').DOMAIN || 'SEN PANEL').replace(/^https?:\/\//, ''),
    error: null,
    token: row.status_token,
    username,
    state: isApp ? row.state : row.status,
    isExpired: expiry.isExpired(row.expiry_date),
    quotaGb: row.quota_gb || 0,
    usedBytes,
    remainBytes: quotaBytes > 0 ? Math.max(0, quotaBytes - usedBytes) : null,
    percentUsed: quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 100)) : 0,
    quotaBytes,
    expiryDate: row.expiry_date || null,
    timeLeft: timeRemaining(row.expiry_date),
    onlineCount: isApp ? require('../lib/surfeo').devicesOnline(row, onlineOf(row, username)) : onlineOf(row, username),
    maxDevices: isApp ? (row.max_devices || 2) : (row.max_connections || 1),
    history14,
    maxDayBytes: Math.max(...history14.map((d) => d.bytes), 1),
    fmtBytes
  };
}

// Live speed is only meaningful for accounts on this master; node accounts report every 30 s.
router.get('/speed/:token', async (req, res) => {
  const token = req.params.token;
  if (!/^[a-f0-9]{32}$/i.test(token || '')) return res.json({ rxBps: 0, txBps: 0 });
  const c = db.prepare('SELECT identifier AS u, node_id FROM clients WHERE status_token = ? AND deleted = 0').get(token)
    || db.prepare('SELECT username AS u, node_id FROM app_accounts WHERE status_token = ?').get(token);
  if (!c || c.node_id) return res.json({ rxBps: 0, txBps: 0 });
  try {
    if ((system.getOnlineSshCounts().get(c.u) || 0) === 0) return res.json({ rxBps: 0, txBps: 0 });
    const tm = require('../lib/trafficMonitor');
    const rate = await tm.getLiveRate(tm.getDefaultInterface() || 'eth0');
    res.json({ rxBps: rate ? rate.rxBps : 0, txBps: rate ? rate.txBps : 0 });
  } catch { res.json({ rxBps: 0, txBps: 0 }); }
});

router.get('/:token/live', (req, res) => {
  const token = req.params.token;
  if (!/^[a-f0-9]{32}$/i.test(token || '')) return res.status(404).json({});
  const c = db.prepare('SELECT * FROM clients WHERE status_token = ? AND deleted = 0').get(token);
  const a = c ? null : db.prepare('SELECT * FROM app_accounts WHERE status_token = ?').get(token);
  if (!c && !a) return res.status(404).json({});
  const v = view(c || a, c ? 'client' : 'app');
  res.json({ usedBytes: v.usedBytes, quotaBytes: v.quotaBytes, online: v.onlineCount, used: fmtBytes(v.usedBytes),
    left: v.quotaBytes ? fmtBytes(Math.max(0, v.quotaBytes - v.usedBytes)) : null, pct: v.percentUsed });
});

// ---- Data alerts (push notifications), turned on by the client from this page
function ownerOf(token) {
  if (!/^[a-f0-9]{32}$/i.test(token || '')) return null;
  const c = db.prepare('SELECT * FROM clients WHERE status_token = ? AND deleted = 0').get(token);
  if (c) return { kind: 'client', row: c };
  const a = db.prepare('SELECT * FROM app_accounts WHERE status_token = ?').get(token);
  return a ? { kind: 'app', row: a } : null;
}

router.get('/:token/push', (req, res) => {
  const o = ownerOf(req.params.token);
  if (!o) return res.status(404).json({});
  const push = require('../lib/push');
  res.json({ available: push.available(), publicKey: push.publicKey(), unlimited: !(o.row.quota_gb > 0), lowPct: push.LOW_PCT });
});

router.post('/:token/push/subscribe', (req, res) => {
  const o = ownerOf(req.params.token);
  if (!o) return res.status(404).json({ error: 'not_found' });
  const sub = req.body && req.body.subscription;
  const ok = sub && typeof sub.endpoint === 'string' && /^https:\/\//.test(sub.endpoint) && sub.endpoint.length < 1000
    && sub.keys && typeof sub.keys.p256dh === 'string' && typeof sub.keys.auth === 'string'
    && sub.keys.p256dh.length < 200 && sub.keys.auth.length < 100;
  if (!ok) return res.status(400).json({ error: 'bad_subscription' });
  const count = db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE owner_kind = ? AND owner_id = ?').get(o.kind, o.row.id).n;
  const exists = db.prepare('SELECT id FROM push_subscriptions WHERE endpoint = ?').get(sub.endpoint);
  if (!exists && count >= 5) return res.status(429).json({ error: 'too_many_devices' });
  db.prepare(`INSERT INTO push_subscriptions (owner_kind, owner_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET owner_kind = excluded.owner_kind, owner_id = excluded.owner_id,
      p256dh = excluded.p256dh, auth = excluded.auth, notified_low = 0, notified_empty = 0`)
    .run(o.kind, o.row.id, sub.endpoint, sub.keys.p256dh, sub.keys.auth);
  res.json({ ok: true });
});

router.post('/:token/push/unsubscribe', (req, res) => {
  const o = ownerOf(req.params.token);
  if (!o) return res.status(404).json({ error: 'not_found' });
  const endpoint = req.body && req.body.endpoint;
  if (typeof endpoint === 'string') {
    db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND owner_kind = ? AND owner_id = ?').run(endpoint, o.kind, o.row.id);
  }
  res.json({ ok: true });
});

// iPhone: notifications need the page added to the Home Screen; this makes it a web app.
router.get('/:token/manifest.json', (req, res) => {
  const o = ownerOf(req.params.token);
  if (!o) return res.status(404).json({});
  const url = '/client/' + req.params.token;
  res.type('application/manifest+json').json({
    name: 'Mon forfait', short_name: 'Mon forfait', start_url: url, scope: '/client/',
    display: 'standalone', background_color: '#0b0b12', theme_color: '#0b0b12',
    icons: [{ src: '/img/forfait-icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }]
  });
});

router.get('/:token', (req, res) => {
  const token = req.params.token;
  if (!/^[a-f0-9]{32}$/i.test(token || '')) {
    return res.status(404).render('client_status', { error: 'Lien invalide.' });
  }
  const client = db.prepare('SELECT * FROM clients WHERE status_token = ? AND deleted = 0').get(token);
  if (client) return res.render('client_status', view(client, 'client'));

  const account = db.prepare('SELECT * FROM app_accounts WHERE status_token = ?').get(token);
  if (account) return res.render('client_status', view(account, 'app'));

  return res.status(404).render('client_status', { error: 'Compte introuvable ou lien invalide.' });
});

module.exports = router;
