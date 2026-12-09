// Surfeo accounts in the multi-server model.
//
// An app account with node_id lives on that tunnel server: its SSH user is created,
// locked (state) and deleted by the server's sen-agent from /api/node/v1/state.
// Only legacy accounts without node_id are handled on this machine (lib/system).
const db = require('../db/database');
const system = require('./system');

function isLocal(acc) { return !acc || !acc.node_id; }

// SSH sessions the app opens in parallel per device (several TCP streams through the CDN
// instead of one: much higher throughput on mobile). The server's connection limit for a
// Surfeo account is max_devices x PARALLEL. Legacy accounts kept on this machine stay at 1.
const PARALLEL = 3;
function parallelFor(acc) { return acc && acc.node_id ? PARALLEL : 1; }
/** Devices actually online, from the number of SSH sessions. */
function devicesOnline(acc, sessions) { return Math.ceil((sessions || 0) / parallelFor(acc)); }

/** Same name already used on that server (client or Surfeo account)? */
function assertNameFree(username, nodeId) {
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{2,31}$/.test(username || '')) {
    throw new Error('Nom invalide : 3 à 32 caractères, lettres, chiffres, - ou _, commence par une lettre.');
  }
  if (!nodeId) {
    if (system.sshUserExistsOnSystem(username)) throw new Error(`L'utilisateur système "${username}" existe déjà.`);
    return;
  }
  const taken = db.prepare('SELECT 1 FROM clients WHERE node_id = ? AND identifier = ? AND deleted = 0').get(nodeId, username)
    || db.prepare('SELECT 1 FROM app_accounts WHERE node_id = ? AND username = ?').get(nodeId, username);
  if (taken) throw new Error(`Le nom "${username}" est déjà utilisé sur ce serveur.`);
  const node = db.prepare('SELECT is_local FROM nodes WHERE id = ?').get(nodeId);
  if (node && node.is_local && system.sshUserExistsOnSystem(username)) {
    throw new Error(`L'utilisateur système "${username}" existe déjà.`);
  }
}

/** Runs fn (a lib/system call) only for accounts handled on this machine. */
function local(acc, fn) {
  if (isLocal(acc)) { try { fn(); } catch (e) { console.error('Surfeo local', acc && acc.username, e.message); } }
}


/** Node whose host matches this profile's params (host/server); null = this master. */
function nodeForProfile(profile) {
  if (!profile) return null;
  let host = '';
  try { const o = JSON.parse(profile.params || '{}'); host = String(o.host || o.server || '').toLowerCase(); } catch {}
  if (!host) return null;
  const nodes = db.prepare('SELECT id, is_local, cdn_host, domain, ip FROM nodes').all();
  for (const n of nodes) {
    const hs = [n.cdn_host, n.domain, n.ip].filter(Boolean).map((h) => String(h).toLowerCase());
    if (hs.includes(host)) return n.is_local ? null : n.id;
  }
  return null;
}

module.exports = { isLocal, assertNameFree, local, nodeForProfile, PARALLEL, parallelFor, devicesOnline };
