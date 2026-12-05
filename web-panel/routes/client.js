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
  if (b >= 1024 ** 3) return (b / 1024 ** 3).toFixed(3) + ' Go';
  if (b >= 1024 ** 2) return (b / 1024 ** 2).toFixed(2) + ' Mo';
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
    onlineCount: onlineOf(row, username),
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
