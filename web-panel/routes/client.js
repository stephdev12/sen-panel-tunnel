/**
 * Page publique du client : /client/:token, sans connexion.
 * Ce qu'il lui reste, jusqu'à quand, sur combien d'appareils, et ses 14 derniers jours.
 */
const express = require('express');
const db = require('../db/database');
const usage = require('../lib/usage');
const quota = require('../lib/quota');
const surfeo = require('../lib/surfeo');
const ui = require('../lib/ui');
const { clientUsageGb } = require('../lib/clients');

const router = express.Router();
const TOKEN = /^[a-f0-9]{32}$/i;

function view(o) {
  const { row, kind } = o;
  const app = kind === 'app';
  const used = app ? usage.appBytes(row) : usage.clientBytes(row);
  const total = row.quota_gb > 0 ? Math.round(row.quota_gb * 1024 ** 3) : 0;
  let state = app ? ui.surfeoState({ ...row, usageGb: used / 1024 ** 3 }) : ui.clientState({ ...row, usageGb: clientUsageGb(row) });
  // même règle que les serveurs : si l'accès est coupé, la page ne dit pas « actif »
  if (app && state === 'active' && !surfeo.isUsable(row)) state = 'locked';
  if (state === 'active' && total && used >= total) state = 'quota';
  const d = app ? { online: surfeo.onlineDevices(row), over: false } : quota.devicesOf(row);
  const reseller = row.reseller_id ? db.prepare('SELECT whatsapp FROM resellers WHERE id = ?').get(row.reseller_id) : null;
  return {
    error: null, token: row.status_token, name: (app && row.client_name) || (app ? row.username : row.identifier),
    state, used, total, leftBytes: total ? Math.max(0, total - used) : null, pct: total ? ui.pct(used, total) : 0,
    end: row.expiry_date || null, online: d.online, over: d.over,
    maxDevices: app ? (row.max_devices || 2) : row.max_connections,
    history: usage.last14(app ? 'app' : 'client', row),
    contact: reseller && reseller.whatsapp ? reseller.whatsapp : null
  };
}

router.get('/:token/live', (req, res) => {
  const o = ownerOf(req.params.token);
  if (!o) return res.status(404).json({});
  const v = view(o);
  const big = ui.bytesParts(v.total ? v.leftBytes : v.used);
  return res.json({
    text: { big: big.n, unit: big.u, used: ui.bytes(v.used), online: String(v.online), ends: ui.left(v.end) },
    pct: v.total ? { data: v.pct } : {}, on: { online: v.online > 0 }, state: v.state
  });
});

// ---- Data alerts (push notifications), turned on by the client from this page
function ownerOf(token) {
  if (!TOKEN.test(token || '')) return null;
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
  const sub = require('../lib/push').cleanSubscription(req.body && req.body.subscription);
  if (!sub) return res.status(400).json({ error: 'bad_subscription' });
  const count = db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE owner_kind = ? AND owner_id = ?').get(o.kind, o.row.id).n;
  const exists = db.prepare('SELECT id FROM push_subscriptions WHERE endpoint = ?').get(sub.endpoint);
  if (!exists && count >= 5) return res.status(429).json({ error: 'too_many_devices' });
  db.prepare(`INSERT INTO push_subscriptions (owner_kind, owner_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET owner_kind = excluded.owner_kind, owner_id = excluded.owner_id,
      p256dh = excluded.p256dh, auth = excluded.auth, notified_low = 0, notified_empty = 0`)
    .run(o.kind, o.row.id, sub.endpoint, sub.p256dh, sub.auth);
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

// Ajoutée à l'écran d'accueil, la page s'ouvre comme une appli (nécessaire pour les alertes sur iPhone)
router.get('/:token/manifest.json', (req, res) => {
  if (!ownerOf(req.params.token)) return res.status(404).json({});
  const icon = (src, sizes, purpose) => ({ src: `/img/${src}?v=${ui.assetVersion}`, sizes, type: 'image/png', purpose });
  return res.type('application/manifest+json').json({
    name: 'Mon forfait', short_name: 'Mon forfait', lang: 'fr', start_url: '/client/' + req.params.token, scope: '/client/',
    display: 'standalone', background_color: '#f1f0ec', theme_color: '#f1f0ec',
    icons: [icon('icon-192.png', '192x192', 'any'), icon('icon-512.png', '512x512', 'any'), icon('icon-maskable.png', '512x512', 'maskable')]
  });
});

router.get('/:token', (req, res) => {
  const o = ownerOf(req.params.token);
  if (!o) return res.status(404).render('client_status', { error: 'Ce lien ne correspond à aucun forfait. Demandez-en un nouveau à votre revendeur.' });
  return res.render('client_status', view(o));
});

module.exports = router;
