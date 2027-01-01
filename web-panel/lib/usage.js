// One place to read consumption, whichever server an account lives on.
//
// Every account attached to a server (clients.node_id / app_accounts.node_id set, the
// master's own "Serveur principal" included) has its usage in the database: usage_bytes
// and usage_daily, filled every 30 s by that server's sen-agent, which counts the bytes
// itself. Only accounts with no server (old local Surfeo accounts, ZiVPN) read the local
// /etc/novaxtunnel/bandwidth/*.usage files written by the limiter.
const fs = require('fs');
const path = require('path');
const config = require('../config');
const db = require('../db/database');

let _localId; let _localAt = 0;
/** id of this master's own node (is_local); its accounts read the live .usage files. */
function localNodeId() {
  if (_localId !== undefined && Date.now() - _localAt < 30000) return _localId;
  try { const r = db.prepare('SELECT id FROM nodes WHERE is_local = 1').get(); _localId = r ? r.id : null; }
  catch { _localId = null; }
  _localAt = Date.now();
  return _localId;
}

/** An account reads the local limiter files only when it is attached to no server. */
function isLocal(nodeId) { return !nodeId; }

function localTotal(username) {
  try {
    const n = parseInt(fs.readFileSync(path.join(config.BANDWIDTH_DIR, `${username}.usage`), 'utf8').trim(), 10);
    return Number.isFinite(n) ? n : 0;
  } catch { return 0; }
}

function localDay(username, dateStr) {
  try {
    const n = parseInt(fs.readFileSync(path.join(config.BANDWIDTH_DIR, `${username}-${dateStr}.usage`), 'utf8').trim(), 10);
    return Number.isFinite(n) ? n : 0;
  } catch { return 0; }
}

/** Cumulative bytes used by a `clients` row. */
function clientBytes(client) {
  return isLocal(client.node_id) ? localTotal(client.identifier) : (client.usage_bytes || 0);
}

/** Cumulative bytes used by an `app_accounts` row (Surfeo). */
function appBytes(acc) {
  return isLocal(acc.node_id) ? localTotal(acc.username) : (acc.usage_bytes || 0);
}

function dailyFromDb(ownerKind, ownerId, dateStr) {
  const row = db.prepare('SELECT bytes FROM usage_daily WHERE owner_kind = ? AND owner_id = ? AND day = ?')
    .get(ownerKind, ownerId, dateStr);
  return row ? row.bytes : 0;
}

/** "2026-05-01" (heure du serveur) */
function dayOf(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Last N days as [{ date, bytes }], most-recent last. */
function last14(ownerKind, row) {
  const days = [];
  const now = new Date();
  const onNode = !isLocal(row.node_id);
  const username = row.identifier || row.username;
  for (let i = 13; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    // date locale du serveur, comme usage_daily (en UTC, la consommation du soir tombait le mauvais jour)
    const dateStr = dayOf(d);
    days.push({ date: dateStr, bytes: onNode ? dailyFromDb(ownerKind, row.id, dateStr) : localDay(username, dateStr) });
  }
  return days;
}

module.exports = { dayOf, clientBytes, appBytes, last14, isLocal, localNodeId };
