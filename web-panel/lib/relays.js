// Assignation d'un relais V2Ray par appareil, avec plafond (8 appareils / relais par défaut).
// Tous comptes confondus : chaque relais du pool partagé (lib/settings.v2rayRelays) accepte au
// plus "capacité" appareils. Un appareil garde son relais ; un nouvel appareil prend le relais
// le moins chargé encore disponible, et est refusé quand tous les relais sont pleins.
const db = require('../db/database');
const settings = require('./settings');

/** Nombre d'appareils actuellement assignés à chaque relais. */
function countsByRelay() {
  const rows = db.prepare(
    "SELECT relay_host, COUNT(*) AS n FROM app_account_devices WHERE relay_host IS NOT NULL AND relay_host != '' GROUP BY relay_host"
  ).all();
  return new Map(rows.map((r) => [r.relay_host, r.n]));
}

/** Relais le moins chargé encore sous la capacité ; null si tous pleins. allowOverflow = prendre
 *  le moins chargé même au-dessus de la capacité (appareils déjà en place, jamais laissés sans relais). */
function pickRelay(pool, cap, counts, allowOverflow) {
  let best = null; let bestN = Infinity;
  for (const h of pool) {
    const n = counts.get(h) || 0;
    if ((allowOverflow || n < cap) && n < bestN) { best = h; bestN = n; }
  }
  return best;
}

/**
 * Relais à utiliser pour cet appareil (ligne app_account_devices). Retourne :
 *   { host, strict }        -> relais à envoyer (strict = répartition active)
 *   { host: null, strict:false } -> pas de limite (rotation classique : l'appel garde l'ancien comportement)
 *   { full: true }          -> tous les relais pleins (refuser, seulement pour un nouvel appareil)
 */
function relayForDevice(deviceRow, { isNew = false } = {}) {
  const pool = settings.v2rayRelays();
  const cap = settings.v2rayRelayCapacity();
  if (!pool.length || cap <= 0) return { host: null, strict: false };
  // Appareil hérité sans ligne app_account_devices : pas d'assignation persistée -> rotation
  if (!deviceRow) return { host: null, strict: false };

  // Déjà un relais valide : on le garde (slot déjà compté).
  if (deviceRow && deviceRow.relay_host && pool.includes(deviceRow.relay_host)) {
    return { host: deviceRow.relay_host, strict: true };
  }

  const counts = countsByRelay();
  // Nouvel appareil : refus strict si tout est plein. Appareil existant (relais retiré du pool) :
  // on ne le laisse jamais sans connexion, on déborde sur le moins chargé.
  const host = pickRelay(pool, cap, counts, !isNew);
  if (!host) return { full: true, strict: true };

  if (deviceRow && deviceRow.id) {
    db.prepare('UPDATE app_account_devices SET relay_host = ? WHERE id = ?').run(host, deviceRow.id);
  }
  return { host, strict: true };
}

/** Pour l'affichage panel : [{ host, used, capacity }], et s'il reste de la place. */
function occupancy() {
  const pool = settings.v2rayRelays();
  const cap = settings.v2rayRelayCapacity();
  const counts = countsByRelay();
  return {
    capacity: cap,
    totalDevices: db.prepare("SELECT COUNT(*) AS n FROM app_account_devices WHERE relay_host IS NOT NULL AND relay_host != ''").get().n,
    relays: pool.map((h) => ({ host: h, used: counts.get(h) || 0, capacity: cap })),
    full: cap > 0 && pool.length > 0 && pool.every((h) => (counts.get(h) || 0) >= cap)
  };
}

module.exports = { relayForDevice, occupancy, countsByRelay };
