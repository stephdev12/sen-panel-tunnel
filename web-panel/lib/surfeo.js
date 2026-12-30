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
/** Devices actually online. SSH: from the number of sessions (PARALLEL per device).
 *  V2Ray: the agent already reports devices (distinct client IPs), nothing to divide. */
function devicesOnline(acc, sessions) {
  if (acc && acc.profile_id) {
    const p = db.prepare('SELECT type FROM connection_profiles WHERE id = ?').get(acc.profile_id);
    if (p && p.type === 'v2ray') return sessions || 0;
  }
  return Math.ceil((sessions || 0) / parallelFor(acc));
}

/** Same name already used on that server (client or Surfeo account)? */
function assertNameFree(username, nodeId) {
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{2,31}$/.test(username || '')) {
    throw new Error('Nom invalide : 3 à 32 caractères, lettres, chiffres, - ou _, commence par une lettre.');
  }
  if (!nodeId) {
    if (system.sshUserExistsOnSystem(username)) throw new Error(`L'utilisateur système "${username}" existe déjà.`);
    return;
  }
  // casse ignorée : pour Xray « Aicha » et « aicha » sont le même utilisateur (il refuserait de démarrer)
  const taken = db.prepare('SELECT 1 FROM clients WHERE node_id = ? AND identifier = ? COLLATE NOCASE AND deleted = 0').get(nodeId, username)
    || db.prepare('SELECT 1 FROM app_accounts WHERE node_id = ? AND username = ? COLLATE NOCASE').get(nodeId, username);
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

// ---- V2Ray profiles (VLESS / VMess / Trojan / Shadowsocks over WebSocket)
// An account on a V2Ray profile is an Xray user on its server (agent kind "xray") instead of
// an SSH user. Its id is a UUID: VLESS / VMess id, Trojan / Shadowsocks password.
const V2RAY_PROTOCOLS = ['vless', 'vmess', 'trojan', 'shadowsocks'];
const V2RAY_PATHS = { vless: '/vless', vmess: '/vmess', trojan: '/trojan', shadowsocks: '/ss' };
const SS_METHOD = 'chacha20-ietf-poly1305';

function isV2ray(profile) { return !!profile && profile.type === 'v2ray'; }

/** The account's Xray UUID, created and saved the first time it is needed. */
function v2rayUuid(acc) {
  if (acc.v2ray_uuid) return acc.v2ray_uuid;
  const uuid = require('crypto').randomUUID();
  db.prepare('UPDATE app_accounts SET v2ray_uuid = ? WHERE id = ? AND v2ray_uuid IS NULL').run(uuid, acc.id);
  const row = db.prepare('SELECT v2ray_uuid FROM app_accounts WHERE id = ?').get(acc.id);
  acc.v2ray_uuid = (row && row.v2ray_uuid) || uuid;
  return acc.v2ray_uuid;
}

/** Server of an account on a V2Ray profile: the profile's server, or the master's own node. */
function v2rayNodeFor(profile) {
  if (profile.node_id) return profile.node_id;
  const local = db.prepare('SELECT id FROM nodes WHERE is_local = 1 ORDER BY id LIMIT 1').get();
  return local ? local.id : null;
}

/** "73:D9:48:..." or "73d948..." -> 64 hex chars lowercase, or '' if not a SHA-256. */
function normPin(v) {
  const h = String(v || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
  return h.length === 64 ? h : '';
}

/**
 * Certificate pin for a V2Ray profile marked "certificat auto-signé": the manual fingerprint
 * of the profile, else the one reported by the agent of the account's server (port 443).
 * Xray 26 removed allowInsecure: a self-signed certificate is accepted only when pinned.
 */
function v2rayPin(params, nodeId) {
  if (!params || !params.insecure) return '';
  const manual = normPin(params.pin);
  if (manual) return manual;
  if (!nodeId) return '';
  const row = db.prepare('SELECT metrics FROM nodes WHERE id = ?').get(nodeId);
  try { return normPin(JSON.parse((row && row.metrics) || '{}').certSha256); } catch { return ''; }
}

/** V2Ray profiles need a tunnel server with an agent (Xray users are created there). */
function assertProfileFits(profile, nodeId) {
  if (isV2ray(profile) && !nodeId) {
    throw new Error('Un profil V2Ray demande un compte rattaché à un serveur (agent). Choisissez un profil SSH ou attribuez un serveur.');
  }
}

/**
 * Deletes a Surfeo account completely. On a tunnel server its SSH / Xray user is removed by the
 * server's agent at its next sync (no longer in /api/node/v1/state); legacy local accounts are
 * removed here. The GB already used is banked on its reseller so the reseller quota stays right.
 */
function deleteAccount(acc) {
  if (!acc) return;
  if (acc.reseller_id) {
    try {
      const usedGb = system.appAccountUsageBytes(acc) / Math.pow(1024, 3);
      if (usedGb > 0) {
        db.prepare('UPDATE resellers SET surfeo_consumed_quota_gb = COALESCE(surfeo_consumed_quota_gb, 0) + ? WHERE id = ?')
          .run(usedGb, acc.reseller_id);
      }
    } catch (e) { console.error('Surfeo quota', acc.username, e.message); }
  }
  local(acc, () => system.deleteSshUser(acc.username));
  db.prepare('DELETE FROM activation_keys WHERE app_account_id = ?').run(acc.id);
  db.prepare('DELETE FROM app_account_devices WHERE app_account_id = ?').run(acc.id);
  db.prepare('DELETE FROM app_accounts WHERE id = ?').run(acc.id);
}

/** Hosts of a V2Ray profile: the main one first, then the spare ones (rotation when one is full). */
function v2rayHosts(params) {
  const main = String((params && (params.host || params.address)) || '').trim();
  const extra = Array.isArray(params && params.hosts) ? params.hosts : [];
  return [...new Set([main, ...extra].map((h) => String(h || '').trim()).filter(Boolean))];
}

module.exports = {
  deleteAccount, v2rayHosts,
  isLocal, assertNameFree, local, nodeForProfile, PARALLEL, parallelFor, devicesOnline,
  V2RAY_PROTOCOLS, V2RAY_PATHS, SS_METHOD, isV2ray, v2rayUuid, v2rayNodeFor, assertProfileFits, normPin, v2rayPin
};
