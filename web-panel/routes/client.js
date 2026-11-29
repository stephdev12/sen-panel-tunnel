/**
 * Public client status page — no authentication required.
 * Each app_account has a unique status_token; the URL /client/:token
 * renders a mobile-friendly page showing quota, expiry, connections and
 * the last 14 days of data consumption.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const db = require('../db/database');
const system = require('../lib/system');
const trafficMonitor = require('../lib/trafficMonitor');

const router = express.Router();

/** Read cumulative bytes from the main usage file */
function readUsedBytes(username) {
  const f = path.join(config.BANDWIDTH_DIR, `${username}.usage`);
  try {
    if (!fs.existsSync(f)) return 0;
    const n = parseInt(fs.readFileSync(f, 'utf8').trim(), 10);
    return Number.isFinite(n) ? n : 0;
  } catch { return 0; }
}

/** Read bytes for a specific calendar day (YYYY-MM-DD) from daily usage file */
function readDayBytes(username, dateStr) {
  const f = path.join(config.BANDWIDTH_DIR, `${username}-${dateStr}.usage`);
  try {
    if (!fs.existsSync(f)) return 0;
    const n = parseInt(fs.readFileSync(f, 'utf8').trim(), 10);
    return Number.isFinite(n) ? n : 0;
  } catch { return 0; }
}

/** Build an array of { date, bytes } for the last N days (most-recent last) */
function getLast14Days(username) {
  const days = [];
  const now = new Date();
  for (let i = 13; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    const dateStr = d.toISOString().slice(0, 10);
    days.push({ date: dateStr, bytes: readDayBytes(username, dateStr) });
  }
  return days;
}

/** Count currently-online sessions for a username */
function getOnlineCount(username) {
  try {
    const counts = system.getOnlineSshCounts();
    return counts.get(username) || 0;
  } catch { return 0; }
}

/** Format bytes into a human-readable string */
function fmtBytes(b) {
  if (b == null || b <= 0) return '0 Mo';
  if (b >= 1024 * 1024 * 1024) return (b / (1024 * 1024 * 1024)).toFixed(2) + ' Go';
  if (b >= 1024 * 1024)        return (b / (1024 * 1024)).toFixed(2) + ' Mo';
  if (b >= 1024)               return (b / 1024).toFixed(1) + ' Ko';
  return b + ' o';
}

/** Relative time remaining from now to an ISO date/datetime string */
function timeRemaining(expiryStr) {
  if (!expiryStr) return null;
  const exp = new Date(expiryStr);
  if (isNaN(exp.getTime())) return null;
  const diffMs = exp.getTime() - Date.now();
  if (diffMs <= 0) return 'Expiré';
  const diffSec = Math.floor(diffMs / 1000);
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `dans ${days}j ${hours}h`;
  if (hours > 0) return `dans ${hours}h ${mins} min`;
  return `dans ${mins} min`;
}

/** GET /client/speed/:token — returns live speed JSON for connected client */
router.get('/speed/:token', async (req, res) => {
  const token = req.params.token;
  if (!token || !/^[a-f0-9]{32}$/i.test(token)) {
    return res.json({ rxBps: 0, txBps: 0 });
  }

  let targetUser = null;
  const normalClient = db.prepare('SELECT id, identifier FROM clients WHERE status_token = ? AND deleted = 0').get(token);
  if (normalClient) {
    targetUser = normalClient.identifier;
  } else {
    const account = db.prepare('SELECT id, username FROM app_accounts WHERE status_token = ?').get(token);
    if (account) targetUser = account.username;
  }

  if (!targetUser) return res.json({ rxBps: 0, txBps: 0 });

  const online = getOnlineCount(targetUser);
  if (online === 0) {
    return res.json({ rxBps: 0, txBps: 0 });
  }

  try {
    const iface = trafficMonitor.getDefaultInterface() || 'eth0';
    const rate = await trafficMonitor.getLiveRate(iface);
    res.json({
      rxBps: rate ? rate.rxBps : 0,
      txBps: rate ? rate.txBps : 0
    });
  } catch {
    res.json({ rxBps: 0, txBps: 0 });
  }
});

/** GET /client/:token — public status page */
router.get('/:token', (req, res) => {
  const token = req.params.token;
  if (!token || !/^[a-f0-9]{32}$/i.test(token)) {
    return res.status(404).render('client_status', { error: 'Lien invalide.' });
  }

  // 1. Look up standard client first
  const normalClient = db.prepare('SELECT * FROM clients WHERE status_token = ? AND deleted = 0').get(token);
  if (normalClient) {
    const usedBytes   = readUsedBytes(normalClient.identifier);
    const quotaBytes  = (normalClient.quota_gb && normalClient.quota_gb > 0) ? Math.round(normalClient.quota_gb * 1024 * 1024 * 1024) : 0;
    const remainBytes = quotaBytes > 0 ? Math.max(0, quotaBytes - usedBytes) : null;
    const percentUsed = quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 100)) : 0;

    const onlineCount  = normalClient.type === 'ssh' ? getOnlineCount(normalClient.identifier) : 0;
    const maxDevices   = normalClient.max_connections || 1;
    const history14    = getLast14Days(normalClient.identifier);
    const maxDayBytes  = Math.max(...history14.map(d => d.bytes), 1);
    const timeLeft     = timeRemaining(normalClient.expiry_date);
    const isExpired    = normalClient.expiry_date && new Date(normalClient.expiry_date) < new Date();

    return res.render('client_status', {
      error: null,
      token:       normalClient.status_token,
      username:    normalClient.identifier,
      state:       normalClient.status,
      isExpired,
      quotaGb:     normalClient.quota_gb || 0,
      usedBytes,
      remainBytes,
      percentUsed,
      quotaBytes,
      expiryDate:  normalClient.expiry_date || null,
      timeLeft,
      onlineCount,
      maxDevices,
      history14,
      maxDayBytes,
      fmtBytes
    });
  }

  // 2. Fallback to app_accounts
  const account = db.prepare(`
    SELECT a.*, p.name AS profile_name
    FROM app_accounts a
    LEFT JOIN connection_profiles p ON a.profile_id = p.id
    WHERE a.status_token = ?
  `).get(token);

  if (!account) {
    return res.status(404).render('client_status', { error: 'Compte introuvable ou lien invalide.' });
  }

  const usedBytes   = readUsedBytes(account.username);
  const quotaBytes  = account.quota_gb > 0 ? Math.round(account.quota_gb * 1024 * 1024 * 1024) : 0;
  const remainBytes = quotaBytes > 0 ? Math.max(0, quotaBytes - usedBytes) : null;
  const percentUsed = quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 100)) : 0;

  const onlineCount  = getOnlineCount(account.username);
  const maxDevices   = account.max_devices || 2;
  const history14    = getLast14Days(account.username);
  const maxDayBytes  = Math.max(...history14.map(d => d.bytes), 1);
  const timeLeft     = timeRemaining(account.expiry_date);
  const isExpired    = account.expiry_date && new Date(account.expiry_date) < new Date();

  return res.render('client_status', {
    error: null,
    token:       account.status_token,
    username:    account.username,
    state:       account.state,
    isExpired,
    quotaGb:     account.quota_gb || 0,
    usedBytes,
    remainBytes,
    percentUsed,
    quotaBytes,
    expiryDate:  account.expiry_date || null,
    timeLeft,
    onlineCount,
    maxDevices,
    history14,
    maxDayBytes,
    fmtBytes
  });
});

module.exports = router;
