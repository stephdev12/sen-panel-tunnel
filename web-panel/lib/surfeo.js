// Surfeo accounts in the multi-server model.
//
// An app account with node_id lives on that tunnel server: its SSH user is created,
// locked (state) and deleted by the server's sen-agent from /api/node/v1/state.
// Only legacy accounts without node_id are handled on this machine (lib/system).
const db = require('../db/database');
const system = require('./system');
const offers = require('./offers');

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

/** Appareils en ligne d'un compte ; 0 si son serveur ne répond plus depuis 2 minutes. */
function onlineDevices(acc, liveNodes) {
  if (!acc.node_id) {
    try { return system.getOnlineSshCounts().get(acc.username) || 0; } catch { return 0; }
  }
  const live = liveNodes || require('./nodes').liveNodeIds();
  return live.has(acc.node_id) ? devicesOnline(acc, acc.online) : 0;
}

/**
 * Le compte a-t-il droit au réseau maintenant ? Une seule règle pour tout : la liste envoyée aux
 * serveurs (/api/node/v1/state), l'appli Surfeo et le panel.
 */
function isUsable(acc) {
  if (!acc || !(acc.state === 'active' || acc.state === 'pending')) return false;
  if (require('./expiry').isExpired(acc.expiry_date || null)) return false;
  const q = parseFloat(acc.quota_gb) || 0;
  if (q > 0 && system.appAccountUsageBytes(acc) >= q * 1024 ** 3) return false;
  if (acc.reseller_id) {
    // enveloppe Surfeo du revendeur épuisée, ou cette connexion : même un compte pas encore activé est en pause
    const r = revendeur(acc);
    if (r && (r.surfeo_paused || offers.surfeo.isPaused(r, acc))) return false;
  }
  return true;
}

/** Same name already used on that server (client or Surfeo account)? */
function assertNameFree(username, nodeId) {
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{2,31}$/.test(username || '')) {
    throw new Error('Nom invalide : 3 à 32 caractères, lettres, chiffres, - ou _, commence par une lettre.');
  }
  system.assertNotReserved(username);
  if (!nodeId) {
    if (system.sshUserExistsOnSystem(username)) throw new Error(`Le nom « ${username} » est déjà pris sur ce serveur.`);
    return;
  }
  // casse ignorée : pour Xray « Aicha » et « aicha » sont le même utilisateur (il refuserait de démarrer)
  const taken = db.prepare('SELECT 1 FROM clients WHERE node_id = ? AND identifier = ? COLLATE NOCASE AND deleted = 0').get(nodeId, username)
    || db.prepare('SELECT 1 FROM app_accounts WHERE node_id = ? AND username = ? COLLATE NOCASE').get(nodeId, username);
  if (taken) throw new Error(`Le nom « ${username} » est déjà utilisé sur ce serveur.`);
  const node = db.prepare('SELECT is_local FROM nodes WHERE id = ?').get(nodeId);
  if (node && node.is_local && system.sshUserExistsOnSystem(username)) {
    throw new Error(`Le nom « ${username} » est déjà pris sur ce serveur.`);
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
 * Certificate pin for a V2Ray profile that accepts any certificate ("accepter tous les certificats"): the manual fingerprint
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

/** Ce que le compte a consommé reste compté chez son revendeur : en tout, et pour sa connexion. */
function bankUsage(acc) {
  if (!acc.reseller_id) return 0;
  const usedGb = system.appAccountUsageBytes(acc) / Math.pow(1024, 3);
  if (usedGb > 0) {
    db.prepare('UPDATE resellers SET surfeo_consumed_quota_gb = COALESCE(surfeo_consumed_quota_gb, 0) + ? WHERE id = ?').run(usedGb, acc.reseller_id);
    offers.surfeo.bank(acc.reseller_id, offers.surfeo.nameOf(acc), usedGb);
  }
  return usedGb;
}

/**
 * Deletes a Surfeo account completely. On a tunnel server its SSH / Xray user is removed by the
 * server's agent at its next sync (no longer in /api/node/v1/state); legacy local accounts are
 * removed here. The GB already used is banked on its reseller so the reseller quota stays right.
 */
function deleteAccount(acc) {
  if (!acc) return;
  db.transaction(() => {
    const fresh = db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(acc.id);
    if (!fresh) return;
    bankUsage(fresh);
    require('./nodes').forwardUsage(fresh.node_id, fresh.username, 'app', null, fresh.reseller_id, offers.surfeo.nameOf(fresh));
    db.prepare('DELETE FROM activation_keys WHERE app_account_id = ?').run(acc.id);
    db.prepare('DELETE FROM app_account_devices WHERE app_account_id = ?').run(acc.id);
    db.prepare("DELETE FROM push_subscriptions WHERE owner_kind = 'app' AND owner_id = ?").run(acc.id);
    db.prepare("DELETE FROM usage_daily WHERE owner_kind = 'app' AND owner_id = ?").run(acc.id);
    db.prepare('DELETE FROM app_accounts WHERE id = ?').run(acc.id);
  })();
  local(acc, () => system.deleteSshUser(acc.username));
}

/** Compte mis en pause pour fin de validité ou quota : remis en service s'il est de nouveau valable. */
function reactivate(accId) {
  const acc = db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(accId);
  if (!acc || !['expired', 'quota_exhausted', 'quota_exceeded'].includes(acc.state)) return false;
  if (!isUsable({ ...acc, state: 'active' })) return false;
  db.prepare("UPDATE app_accounts SET state = 'active' WHERE id = ?").run(acc.id);
  local(acc, () => system.unlockSshUser(acc.username));
  return true;
}

function resetTraffic(acc) {
  db.transaction(() => {
    bankUsage(db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(acc.id) || acc);
    if (acc.node_id) db.prepare('UPDATE app_accounts SET usage_bytes = 0 WHERE id = ?').run(acc.id);
    db.prepare("UPDATE push_subscriptions SET notified_low = 0, notified_empty = 0 WHERE owner_kind = 'app' AND owner_id = ?").run(acc.id);
  })();
  if (!acc.node_id) system.resetSshUsage(acc.username);
  reactivate(acc.id);
}

function revendeur(acc) {
  return acc.reseller_id ? db.prepare('SELECT * FROM resellers WHERE id = ?').get(acc.reseller_id) : null;
}

/** Pourquoi ce compte est en pause avec son revendeur (et pas à cause de son propre forfait), ou null. */
function pauseReason(acc) {
  const r = revendeur(acc);
  if (!r || acc.state === 'revoked' || require('./expiry').isExpired(acc.expiry_date || null)) return null;
  const why = offers.surfeo.blocker(r)(acc);
  if (why) return `En pause : « ${why.name} » est ${why.reason === 'expired' ? 'arrivé à sa date de fin' : 'épuisé'} ${why.parent ? 'chez le sous-admin' : 'dans l\'offre du revendeur'}. Il reviendra tout seul après la recharge.`;
  return r.surfeo_paused ? 'En pause : l\'offre Surfeo du revendeur est épuisée ou terminée. Il reviendra tout seul après la recharge.' : null;
}

/** Modifie date, quota et nombre d'appareils. `byAdmin` : l'admin n'est pas limité par l'enveloppe du revendeur. */
function editAccount(acc, body, { byAdmin = false } = {}) {
  const input = require('./input');
  const quotaGb = input.quotaGb(body.quota_gb) || 0;
  const expiryDate = input.date(body.expiry_date) || '';
  const maxDev = input.int(body.max_devices, { def: acc.max_devices || 2, min: 1, max: 100, label: 'Nombre d\'appareils' });
  const usedGb = system.appAccountUsageBytes(acc) / Math.pow(1024, 3);
  const r = revendeur(acc);
  if (!byAdmin && r && acc.quota_gb > 0 && quotaGb > acc.quota_gb) {
    require('./quota').assertSurfeoAccountFits(r, acc, quotaGb, { alreadyUsedGb: usedGb });
  }
  local(acc, () => system.renewSshUser(acc.username, expiryDate, maxDev, quotaGb));
  db.prepare('UPDATE app_accounts SET quota_gb = ?, expiry_date = ?, max_devices = ? WHERE id = ?').run(quotaGb, expiryDate, maxDev, acc.id);
  reactivate(acc.id);
  return { quotaGb, expiryDate, maxDev };
}

/** +N jours (ajoutés à ce qu'il reste) et, au choix, compteur à zéro. */
function renewAccount(acc, { days, resetUsage }, { byAdmin = false } = {}) {
  const input = require('./input');
  const n = input.int(days, { def: 30, min: 1, max: 3650, label: 'Durée' });
  const r = revendeur(acc);
  if (!byAdmin && r) {
    require('./quota').assertSurfeoAccountFits(r, acc, acc.quota_gb, { alreadyUsedGb: resetUsage ? 0 : system.appAccountUsageBytes(acc) / Math.pow(1024, 3) });
  }
  const end = input.extend(acc.expiry_date, n);
  if (resetUsage) resetTraffic(acc);
  db.prepare('UPDATE app_accounts SET expiry_date = ? WHERE id = ?').run(end, acc.id);
  local(acc, () => system.renewSshUser(acc.username, end, acc.max_devices || 2, acc.quota_gb || 0));
  reactivate(acc.id);
  return { days: n, end };
}

/** Dissocie tous les téléphones : le client pourra réactiver sur un autre. */
function resetDevices(acc) {
  db.prepare('DELETE FROM app_account_devices WHERE app_account_id = ?').run(acc.id);
  db.prepare("UPDATE app_accounts SET device_id = '' WHERE id = ?").run(acc.id);
}

/** Révoque l'ancienne clé d'activation et en crée une nouvelle (affichée une seule fois). */
function newKey(acc) {
  const { createActivationKey } = require('./activationKey');
  const k = createActivationKey();
  db.transaction(() => {
    db.prepare("UPDATE activation_keys SET status = 'revoked' WHERE app_account_id = ?").run(acc.id);
    db.prepare("INSERT INTO activation_keys (app_account_id, key_hash, key_last4, status) VALUES (?, ?, ?, 'unused')").run(acc.id, k.keyHash, k.keyLast4);
  })();
  return k;
}

/**
 * Crée un compte Surfeo avec sa clé. reseller = null pour un compte de l'admin.
 * Retourne ce qu'il faut montrer une seule fois : { id, username, key, deviceId, maxDevices }.
 */
function createAccount({ reseller, profile, nodeId, body }) {
  const crypto = require('crypto');
  const input = require('./input');
  const { formatDeviceId, validateDeviceId } = require('./crockford');
  const username = String(body.username || '').trim();
  const quotaGb = input.quotaGb(body.quota_gb) || 0;
  const days = input.int(body.duration_days, { def: 0, min: 0, max: 3650, label: 'Durée' });
  const expiryDate = (days > 0 ? input.extend(null, days) : input.date(body.expiry_date)) || '';
  const maxDev = input.int(body.max_devices, { def: 2, min: 1, max: 100, label: 'Nombre d\'appareils' });
  if (reseller) require('./quota').assertCanCreateSurfeoAccount(reseller, quotaGb, profile);
  assertNameFree(username, nodeId);
  assertProfileFits(profile, nodeId);

  let deviceId = '';
  if (body.device_id && String(body.device_id).trim()) {
    deviceId = formatDeviceId(String(body.device_id).trim());
    if (!validateDeviceId(deviceId)) throw new Error('ID d\'appareil invalide : recopiez-le tel qu\'affiché dans l\'appli Surfeo.');
  }
  const typed = String(body.password || '').trim();
  const password = typed ? system.checkTunnelPassword(typed) : system.randomPassword(16);
  if (!nodeId) {
    system.createSshUser({ username, password, expiryDate, maxConnections: maxDev, quotaGb: quotaGb || null });
  }
  const id = db.transaction(() => {
    const info = db.prepare(`
      INSERT INTO app_accounts (username, type, profile_id, device_id, state, quota_gb, expiry_date, password, reseller_id, max_devices, status_token, node_id)
      VALUES (?, 'ssh', ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)
    `).run(username, profile.id, deviceId, quotaGb, expiryDate, password, reseller ? reseller.id : null, maxDev,
      crypto.randomBytes(16).toString('hex'), nodeId || null);
    if (deviceId) {
      db.prepare(`INSERT OR IGNORE INTO app_account_devices (app_account_id, device_id, device_platform, activated_at, last_active_at)
                  VALUES (?, ?, 'manual', datetime('now'), datetime('now'))`).run(info.lastInsertRowid, deviceId);
    }
    return info.lastInsertRowid;
  })();
  const k = newKey({ id });
  return { id, username, key: k.key, serverCode: k.serverCode, deviceId, maxDevices: maxDev };
}

/** Hosts of a V2Ray profile: the main one first, then the spare ones (rotation when one is full). */
function v2rayHosts(params) {
  const main = String((params && (params.host || params.address)) || '').trim();
  const extra = Array.isArray(params && params.hosts) ? params.hosts : [];
  return [...new Set([main, ...extra].map((h) => String(h || '').trim()).filter(Boolean))];
}

module.exports = {
  onlineDevices, isUsable, pauseReason, reactivate, resetTraffic, editAccount, renewAccount, resetDevices, newKey, createAccount,
  deleteAccount, v2rayHosts,
  isLocal, assertNameFree, local, nodeForProfile, PARALLEL, parallelFor, devicesOnline,
  V2RAY_PROTOCOLS, V2RAY_PATHS, SS_METHOD, isV2ray, v2rayUuid, v2rayNodeFor, assertProfileFits, normPin, v2rayPin
};
