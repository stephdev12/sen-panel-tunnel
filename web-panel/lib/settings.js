// Réglages globaux du panel (table clé-valeur) + liste de relais V2Ray partagée.
const db = require('../db/database');

function get(key, def = null) {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return r ? r.value : def;
}
function set(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value == null ? '' : String(value));
}

// "https://relais.run.app/x" -> "relais.run.app"
function cleanHost(h) {
  return String(h || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').replace(/\s+/g, '');
}

/** Hosts de relais partagés : ajoutés aux hosts de secours de TOUS les profils V2Ray. */
function v2rayRelays() {
  try {
    const a = JSON.parse(get('v2ray_relays', '[]'));
    return Array.isArray(a) ? a.map(cleanHost).filter(Boolean) : [];
  } catch { return []; }
}
/** Révision des relais : +1 à chaque changement (global ou revendeur), ajoutée à la version de
 *  config envoyée à l'appli pour qu'elle recharge sa config. */
function relaysRev() { return parseInt(get('relays_rev', '0'), 10) || 0; }
function bumpRelaysRev() { const n = relaysRev() + 1; set('relays_rev', String(n)); return n; }

function setV2rayRelays(text) {
  const list = [...new Set(String(text || '').split(/[\s,;]+/).map(cleanHost).filter(Boolean))];
  set('v2ray_relays', JSON.stringify(list));
  bumpRelaysRev();
  return list;
}

/** Appareils max par relais V2Ray (0 = pas de limite : rotation simple). */
function v2rayRelayCapacity() {
  const n = parseInt(get('v2ray_relay_capacity', '0'), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
function setV2rayRelayCapacity(n) {
  const v = Math.max(0, Math.min(1000, parseInt(n, 10) || 0));
  set('v2ray_relay_capacity', String(v));
  bumpRelaysRev();
  return v;
}

module.exports = { get, set, cleanHost, v2rayRelays, setV2rayRelays, v2rayRelayCapacity, setV2rayRelayCapacity, relaysRev, bumpRelaysRev };
