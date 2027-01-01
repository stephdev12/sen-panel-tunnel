// Assignation d'un relais (host) V2Ray par appareil, avec plafond d'appareils par host.
//
// 1. Hosts du revendeur (table reseller_relays) : si le revendeur du compte en a enregistré,
//    ses appareils sont répartis UNIQUEMENT sur ses hosts, chacun limité à sa capacité (max 8).
//    Le comptage est propre au revendeur (ses appareils sur ce host).
// 2. Sinon, relais partagés de l'admin (lib/settings.v2rayRelays) avec la capacité globale
//    (0 = pas de limite : rotation classique entre tous les hosts).
// Un appareil garde son host ; un nouvel appareil prend le host le moins rempli encore libre,
// et est refusé quand tous sont pleins. Un appareil déjà en place n'est jamais laissé sans host.
const db = require('../db/database');
const settings = require('./settings');

const MAX_PER_HOST = 8;

function clampCapacity(n) {
  return Math.max(1, Math.min(MAX_PER_HOST, parseInt(n, 10) || MAX_PER_HOST));
}

/** Hosts d'un revendeur : [{ id, host, capacity }] (vide si aucun). */
function resellerPool(resellerId) {
  if (!resellerId) return [];
  return db.prepare('SELECT id, host, capacity FROM reseller_relays WHERE reseller_id = ? ORDER BY id').all(resellerId)
    .map((r) => ({ ...r, capacity: clampCapacity(r.capacity) }));
}

/** Appareils assignés à chaque host : de tous les comptes (global) ou d'un seul revendeur. */
function countsByRelay(resellerId) {
  const rows = resellerId
    ? db.prepare(`SELECT d.relay_host, COUNT(*) AS n FROM app_account_devices d
                  JOIN app_accounts a ON a.id = d.app_account_id
                  WHERE a.reseller_id = ? AND d.relay_host IS NOT NULL AND d.relay_host != ''
                  GROUP BY d.relay_host`).all(resellerId)
    : db.prepare(`SELECT relay_host, COUNT(*) AS n FROM app_account_devices
                  WHERE relay_host IS NOT NULL AND relay_host != '' GROUP BY relay_host`).all();
  return new Map(rows.map((r) => [r.relay_host, r.n]));
}

/** Host le moins rempli (en proportion de sa capacité). allowOverflow = ignorer la capacité. */
function pick(pool, counts, allowOverflow) {
  let best = null; let bestRatio = Infinity;
  for (const r of pool) {
    const n = counts.get(r.host) || 0;
    if (!allowOverflow && n >= r.capacity) continue;
    const ratio = n / r.capacity;
    if (ratio < bestRatio) { best = r.host; bestRatio = ratio; }
  }
  return best;
}

/**
 * Host à utiliser pour cet appareil (ligne app_account_devices, ou { relay_host: null } pour
 * un appareil en cours d'activation). Retourne :
 *   { host, strict, own }   host à envoyer (own = host du revendeur)
 *   { host: null }          pas de limite : rotation classique
 *   { full: true, own }     tout est plein (refuser, seulement pour un nouvel appareil)
 */
function relayForDevice(deviceRow, { isNew = false, resellerId = null } = {}) {
  const own = resellerPool(resellerId);
  let pool; let counts;
  if (own.length) {
    pool = own;
  } else {
    const hosts = settings.v2rayRelays();
    const cap = settings.v2rayRelayCapacity();
    if (!hosts.length || cap <= 0) return { host: null, strict: false };
    pool = hosts.map((h) => ({ host: h, capacity: cap }));
  }
  // Appareil hérité sans ligne app_account_devices : rien à persister -> rotation
  if (!deviceRow) return { host: null, strict: false };

  if (deviceRow.relay_host && pool.some((r) => r.host === deviceRow.relay_host)) {
    return { host: deviceRow.relay_host, strict: true, own: !!own.length };
  }
  counts = countsByRelay(own.length ? resellerId : null);
  const host = pick(pool, counts, !isNew);
  if (!host) return { full: true, strict: true, own: !!own.length };
  if (deviceRow.id) db.prepare('UPDATE app_account_devices SET relay_host = ? WHERE id = ?').run(host, deviceRow.id);
  return { host, strict: true, own: !!own.length };
}

/** Occupation des relais partagés (page Profils de l'admin). */
function occupancy() {
  const pool = settings.v2rayRelays();
  const cap = settings.v2rayRelayCapacity();
  const counts = countsByRelay(null);
  return {
    capacity: cap,
    totalDevices: pool.reduce((s, h) => s + (counts.get(h) || 0), 0),
    relays: pool.map((h) => ({ host: h, used: counts.get(h) || 0, capacity: cap })),
    full: cap > 0 && pool.length > 0 && pool.every((h) => (counts.get(h) || 0) >= cap)
  };
}

/** Hosts d'un revendeur avec leur occupation (espace revendeur / admin). */
function resellerOccupancy(resellerId) {
  const pool = resellerPool(resellerId);
  const counts = countsByRelay(resellerId);
  const rows = pool.map((r) => ({ id: r.id, host: r.host, capacity: r.capacity, used: counts.get(r.host) || 0 }));
  return {
    relays: rows,
    used: rows.reduce((s, r) => s + r.used, 0),
    capacity: rows.reduce((s, r) => s + r.capacity, 0)
  };
}

/** Nom de domaine propre, ou une erreur claire. */
function cleanRelayHost(v) {
  const host = settings.cleanHost(v).toLowerCase();
  if (!/^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/.test(host)) {
    throw new Error('Host invalide : un nom de domaine attendu (ex. d1234abcd.cloudfront.net), sans https:// ni chemin.');
  }
  return host;
}

/** Derniers hosts utilisés par ce revendeur, puis ses hosts enregistrés : proposés à la création. */
function recentHosts(resellerId) {
  const used = db.prepare("SELECT ws_host AS h FROM clients WHERE reseller_id = ? AND ws_host IS NOT NULL AND ws_host != '' GROUP BY ws_host ORDER BY MAX(id) DESC LIMIT 4").all(resellerId);
  return [...new Set([...used.map((r) => r.h), ...resellerPool(resellerId).map((r) => r.host)])].slice(0, 4);
}

/** Ajoute ou modifie un host d'un revendeur. Retourne le host nettoyé. */
function saveResellerRelay(resellerId, hostInput, capacityInput) {
  const host = cleanRelayHost(hostInput);
  const capacity = clampCapacity(capacityInput);
  const count = db.prepare('SELECT COUNT(*) AS n FROM reseller_relays WHERE reseller_id = ?').get(resellerId).n;
  const exists = db.prepare('SELECT id FROM reseller_relays WHERE reseller_id = ? AND host = ?').get(resellerId, host);
  if (!exists && count >= 50) throw new Error('Limite de 50 hosts atteinte.');
  db.prepare(`INSERT INTO reseller_relays (reseller_id, host, capacity) VALUES (?, ?, ?)
              ON CONFLICT(reseller_id, host) DO UPDATE SET capacity = excluded.capacity`).run(resellerId, host, capacity);
  settings.bumpRelaysRev();
  return { host, capacity, updated: !!exists };
}

function updateResellerRelayCapacity(resellerId, id, capacityInput) {
  const capacity = clampCapacity(capacityInput);
  const r = db.prepare('UPDATE reseller_relays SET capacity = ? WHERE id = ? AND reseller_id = ?').run(capacity, id, resellerId);
  if (!r.changes) throw new Error('Host introuvable.');
  settings.bumpRelaysRev();
  return capacity;
}

/** Supprime un host ; ses appareils reçoivent un autre host à leur prochaine synchro. */
function deleteResellerRelay(resellerId, id) {
  const row = db.prepare('SELECT host FROM reseller_relays WHERE id = ? AND reseller_id = ?').get(id, resellerId);
  if (!row) throw new Error('Host introuvable.');
  db.prepare('DELETE FROM reseller_relays WHERE id = ?').run(id);
  db.prepare(`UPDATE app_account_devices SET relay_host = NULL WHERE relay_host = ?
              AND app_account_id IN (SELECT id FROM app_accounts WHERE reseller_id = ?)`).run(row.host, resellerId);
  settings.bumpRelaysRev();
  return row.host;
}

module.exports = {
  MAX_PER_HOST, cleanRelayHost, recentHosts, relayForDevice, occupancy, countsByRelay,
  resellerOccupancy, saveResellerRelay, updateResellerRelayCapacity, deleteResellerRelay
};
