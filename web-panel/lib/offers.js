/**
 * Offre d'un revendeur, type par type : chaque type de compte a ses Go, son nombre de clients et sa
 * date de fin. Un type épuisé ou terminé met en pause SES clients, les autres types continuent.
 *
 * Les types sont reconnus par leur nom : le même type existe sur plusieurs serveurs, et l'offre suit
 * quand le revendeur change de serveur. Un revendeur créé avant garde son quota commun (per_type = 0)
 * jusqu'à ce que l'admin passe son offre « par type ».
 *
 * Consommation d'un type = ses clients + ceux supprimés ou remis à zéro (consumed_gb), et pour un
 * sous-admin ceux de ses revendeurs. offset_gb est la valeur du compteur au dernier départ à zéro.
 */
const db = require('../db/database');
const expiry = require('./expiry');
const ui = require('./ui');

const GB = 1024 ** 3;
const ZIVPN = '#zivpn'; // comptes ZiVPN du serveur principal (données non mesurées)
const OTHER = '#autres'; // clients dont le type n'a pas sa propre ligne dans l'offre
const low = (s) => String(s || '').trim().toLowerCase();
const has = (gb) => gb != null && Number(gb) > 0;
const sizeOf = (gb) => ui.size(gb);
const getReseller = (id) => db.prepare('SELECT * FROM resellers WHERE id = ?').get(id);
const labelOf = (key, name) => ({ [ZIVPN]: 'ZiVPN', [OTHER]: 'Autres types' }[key] || name || key);

// ---- Type d'un client
const typeNames = () => new Map(db.prepare('SELECT id, name FROM client_types').all().map((t) => [t.id, t.name]));
function nameOf(client, names = typeNames()) {
  if (client.type === 'zivpn') return ZIVPN;
  return (client.type_id && names.get(client.type_id)) || OTHER;
}
const keyOf = (client, names) => low(nameOf(client, names));

const liveClients = (id) => db.prepare('SELECT * FROM clients WHERE reseller_id = ? AND deleted = 0').all(id);
const childrenOf = (r) => (r.is_subadmin ? db.prepare('SELECT * FROM resellers WHERE parent_id = ?').all(r.id) : []);
const rowsOf = (id) => db.prepare('SELECT * FROM reseller_types WHERE reseller_id = ? ORDER BY name COLLATE NOCASE').all(id);
// un client SSH prend une place par appareil autorisé, un client V2Ray une seule
const placesOf = (c) => (c.type === 'ssh' ? Math.max(1, c.max_connections || 1) : 1);

/** Compteurs bruts par type (sans départ à zéro), revendeurs d'un sous-admin compris. */
function rawUsage(reseller, names) {
  const usage = require('./usage');
  const out = new Map();
  const add = (k, gb) => out.set(k, (out.get(k) || 0) + gb);
  for (const row of rowsOf(reseller.id)) add(row.key, row.consumed_gb || 0);
  for (const c of liveClients(reseller.id)) if (c.type !== 'zivpn') add(keyOf(c, names), usage.clientBytes(c) / GB);
  for (const child of childrenOf(reseller)) for (const [k, gb] of rawUsage({ ...child, is_subadmin: 0 }, names)) add(k, gb);
  return out;
}

/** Places prises par type ; un sous-admin y compte celles qu'il a données à ses revendeurs. */
function usedPlaces(reseller, names, exceptId = 0) {
  const out = new Map();
  const add = (k, n) => out.set(k, (out.get(k) || 0) + n);
  for (const c of liveClients(reseller.id)) if (c.id !== exceptId) add(keyOf(c, names), placesOf(c));
  for (const child of childrenOf(reseller)) {
    if (child.per_type) for (const row of rowsOf(child.id)) { if (row.enabled) add(row.key, row.max_clients || 0); }
    else for (const [k, n] of usedPlaces({ ...child, is_subadmin: 0 }, names)) add(k, n);
  }
  return out;
}

/** L'offre d'un revendeur avec ses chiffres, ou null s'il a encore un quota commun. */
function offersOf(reseller, { names = typeNames(), exceptId = 0 } = {}) {
  if (!reseller.per_type) return null;
  const rows = rowsOf(reseller.id).filter((r) => r.enabled);
  const own = new Set(rows.map((r) => r.key));
  const group = (map) => {
    const out = new Map();
    for (const [k, v] of map) { const g = own.has(k) ? k : OTHER; out.set(g, (out.get(g) || 0) + v); }
    return out;
  };
  const raw = group(rawUsage(reseller, names));
  const taken = group(usedPlaces(reseller, names, exceptId));
  return rows.map((r) => {
    const rawGb = raw.get(r.key) || 0;
    const usedGb = Math.max(0, rawGb - (r.offset_gb == null ? rawGb : r.offset_gb));
    const places = taken.get(r.key) || 0;
    const quotaGb = has(r.quota_gb) ? r.quota_gb : null;
    const expired = expiry.isExpired(r.expiry_date);
    const blocked = expired ? 'expired' : (quotaGb && usedGb >= quotaGb ? 'quota' : null);
    return {
      key: r.key, name: labelOf(r.key, r.name), measured: r.key !== ZIVPN, rawGb, usedGb, quotaGb,
      leftGb: quotaGb ? Math.max(0, quotaGb - usedGb) : null,
      max: r.max_clients || 0, places, placesLeft: Math.max(0, (r.max_clients || 0) - places),
      end: r.expiry_date || null, expired, blocked, paused: r.paused || null
    };
  }).sort((a, b) => a.key.startsWith('#') - b.key.startsWith('#'));
}

/** Les totaux affichés en haut des pages. */
function totalOf(offers) {
  const data = offers.filter((o) => o.measured);
  const open = data.filter((o) => !o.blocked);
  const ends = offers.map((o) => o.end).filter(Boolean).sort();
  const sum = (list, k) => list.reduce((a, o) => a + (o[k] || 0), 0);
  return {
    quotaGb: data.length && data.every((o) => o.quotaGb) ? sum(data, 'quotaGb') : null,
    usedGb: sum(data, 'usedGb'),
    leftGb: open.some((o) => !o.quotaGb) ? null : sum(open, 'leftGb'),
    none: !data.length,
    max: sum(offers, 'max'), places: sum(offers, 'places'),
    free: offers.filter((o) => !o.blocked).reduce((a, o) => a + o.placesLeft, 0),
    end: ends[0] || null, blocked: offers.filter((o) => o.blocked).length
  };
}

const findIn = (offers, key) => offers.find((o) => o.key === key) || offers.find((o) => o.key === OTHER) || null;
function parentOffers(reseller, opts) {
  const parent = reseller.parent_id ? getReseller(reseller.parent_id) : null;
  return parent && parent.per_type ? offersOf(parent, opts) : null;
}

// ---- Limites
/** Le type est-il ouvert pour ce revendeur ? Renvoie sa ligne d'offre (null avec un quota commun). */
function assertOpen(reseller, key, { creating = false, exceptId = 0 } = {}) {
  let mine = null;
  if (reseller.per_type) {
    const list = offersOf(reseller, { exceptId });
    // un type sans ligne à lui ne se vend pas ; ses anciens clients suivent la ligne « Autres types »
    mine = creating ? list.find((o) => o.key === key) : findIn(list, key);
    if (!mine) throw new Error('Ce type n\'est pas dans votre offre. Demandez-le à votre administrateur.');
    if (mine.blocked === 'expired') throw new Error(`« ${mine.name} » est arrivé à sa date de fin dans votre offre. Contactez votre administrateur.`);
    if (mine.blocked === 'quota') throw new Error(`Vos ${sizeOf(mine.quotaGb)} pour « ${mine.name} » sont consommés. Contactez votre administrateur.`);
  }
  const up = parentOffers(reseller);
  if (up) {
    const p = findIn(up, key);
    if (!p) throw new Error('Ce type n\'est pas dans l\'offre de votre sous-admin.');
    if (p.blocked) throw new Error(`« ${p.name} » est épuisé ou terminé chez votre sous-admin.`);
  }
  return mine;
}

function assertPlaces(offer, need) {
  if (need <= offer.placesLeft) return;
  throw new Error(offer.placesLeft
    ? `Il vous reste ${offer.placesLeft} place(s) sur ${offer.max} pour « ${offer.name} ». Un client SSH en prend une par appareil.`
    : `Limite atteinte pour « ${offer.name} » : ${offer.max} client(s) au maximum.`);
}

/** alreadyUsedGb : ce que ce client a déjà consommé sur le quota demandé. */
function assertFits(offer, requestedGb, alreadyUsedGb = 0) {
  if (offer.leftGb == null || !has(requestedGb)) return;
  if (Math.max(0, requestedGb - alreadyUsedGb) > offer.leftGb + 1e-6) {
    throw new Error(`Il vous reste ${sizeOf(offer.leftGb)} pour « ${offer.name} » : ce quota est trop grand.`);
  }
}

/** Pourquoi un client doit être en pause à cause de l'offre (fonction à appeler par client), ou null. */
function blocker(reseller) {
  const names = typeNames();
  const own = offersOf(reseller, { names });
  const up = parentOffers(reseller, { names });
  return (client) => {
    if (!own && !up) return null;
    const key = keyOf(client, names);
    for (const list of [own, up]) {
      const o = list && findIn(list, key);
      if (o && o.blocked) return { reason: o.blocked, name: o.name, parent: list === up };
    }
    return null;
  };
}

/** Met les clients d'un type épuisé ou terminé en pause, et remet les autres en service. */
function enforce(reseller) {
  const clients = require('./clients');
  const audit = require('./audit');
  for (const o of offersOf(reseller) || []) {
    if (o.blocked === o.paused) continue;
    db.prepare('UPDATE reseller_types SET paused = ? WHERE reseller_id = ? AND key = ?').run(o.blocked, reseller.id, o.key);
    audit.log('system', 'système (quota)', o.blocked ? 'type_pause' : 'type_resume', o.blocked
      ? `« ${o.name} » ${o.blocked === 'expired' ? 'terminé' : 'épuisé'} chez « ${reseller.username} » : ses clients de ce type sont en pause`
      : `« ${o.name} » rechargé chez « ${reseller.username} » : ses clients de ce type sont remis en service`, reseller.id);
  }
  if (reseller.status !== 'active') return;
  const block = blocker(reseller);
  for (const c of db.prepare("SELECT * FROM clients WHERE reseller_id = ? AND deleted = 0 AND status IN ('active', 'locked_reseller')").all(reseller.id)) {
    try {
      const why = block(c);
      if (why && c.status === 'active') clients.setStatus(c, 'locked_reseller');
      else if (!why && c.status === 'locked_reseller') clients.setStatus(c, clients.ownStatus(c));
    } catch (e) { console.error('Offre, client', c.id, e.message); }
  }
}

// ---- Changements
/** Ce qu'un client a consommé reste compté dans son type après sa suppression ou sa remise à zéro. */
function bank(resellerId, name, gb) {
  if (!(gb > 0)) return;
  const n = name || OTHER;
  db.prepare(`INSERT INTO reseller_types (reseller_id, key, name, consumed_gb) VALUES (?, ?, ?, ?)
    ON CONFLICT(reseller_id, key) DO UPDATE SET consumed_gb = consumed_gb + excluded.consumed_gb`).run(resellerId, low(n), n, gb);
}

const setOffset = (id, key, gb) => db.prepare('UPDATE reseller_types SET offset_gb = ? WHERE reseller_id = ? AND key = ?').run(gb, id, key);

/** Fait un changement d'organisation (sous-admin, types, serveur…) sans toucher aux consommations affichées. */
function keepUsed(fn) {
  return db.transaction(() => {
    const before = db.prepare('SELECT * FROM resellers WHERE per_type = 1').all().map((r) => [r.id, new Map(offersOf(r).map((o) => [o.key, o]))]);
    const out = fn();
    for (const [id, old] of before) {
      const r = getReseller(id);
      for (const o of (r && offersOf(r)) || []) {
        const was = old.get(o.key);
        if (was && Math.abs(o.rawGb - was.rawGb) > 1e-9) setOffset(id, o.key, o.rawGb - was.usedGb);
      }
    }
    return out;
  })();
}

/**
 * Enregistre l'offre : [{ key, name, quotaGb, max, end }]. Un type retiré n'est plus vendu, son
 * compteur est gardé s'il revient. Un type ajouté démarre à zéro.
 */
function save(resellerId, list) {
  keepUsed(() => {
    db.prepare('UPDATE resellers SET per_type = 1, data_quota_gb = NULL, max_users = ? WHERE id = ?').run(list.reduce((a, o) => a + o.max, 0), resellerId);
    db.prepare('UPDATE reseller_types SET enabled = 0, paused = NULL WHERE reseller_id = ? AND key NOT IN (SELECT value FROM json_each(?))')
      .run(resellerId, JSON.stringify(list.map((o) => o.key)));
    for (const o of list) {
      db.prepare(`INSERT INTO reseller_types (reseller_id, key, name, enabled, quota_gb, max_clients, expiry_date) VALUES (?, ?, ?, 1, ?, ?, ?)
        ON CONFLICT(reseller_id, key) DO UPDATE SET name = excluded.name, enabled = 1, quota_gb = excluded.quota_gb,
          max_clients = excluded.max_clients, expiry_date = excluded.expiry_date`).run(resellerId, o.key, o.name, o.quotaGb, o.max, o.end);
    }
    const fresh = new Set(db.prepare('SELECT key FROM reseller_types WHERE reseller_id = ? AND enabled = 1 AND offset_gb IS NULL').all(resellerId).map((r) => r.key));
    for (const o of offersOf(getReseller(resellerId))) if (fresh.has(o.key)) setOffset(resellerId, o.key, o.rawGb);
  });
}

/** Compteur(s) à zéro : un type, ou tous si key est vide. Les revendeurs d'un sous-admin repartent aussi. */
function reset(reseller, key = null) {
  let before = 0;
  db.transaction(() => {
    for (const r of [reseller, ...childrenOf(reseller)]) {
      for (const o of offersOf(r) || []) {
        if (key && o.key !== key) continue;
        if (r.id === reseller.id) before += o.usedGb;
        setOffset(r.id, o.key, o.rawGb);
      }
    }
  })();
  return before;
}

/** Un type change de nom : l'offre des revendeurs concernés suit. */
function rename(resellerIds, from, to) {
  const a = low(from); const b = low(to);
  for (const id of resellerIds) {
    const row = db.prepare('SELECT * FROM reseller_types WHERE reseller_id = ? AND key = ?').get(id, a);
    if (!row) continue;
    const there = a !== b && db.prepare('SELECT * FROM reseller_types WHERE reseller_id = ? AND key = ?').get(id, b);
    if (there && there.enabled) continue; // les deux sont dans l'offre : chacun garde la sienne
    if (there) {
      db.prepare('DELETE FROM reseller_types WHERE reseller_id = ? AND key = ?').run(id, b);
      db.prepare('UPDATE reseller_types SET consumed_gb = consumed_gb + ? WHERE reseller_id = ? AND key = ?').run(there.consumed_gb, id, a);
      if (row.offset_gb != null) setOffset(id, a, row.offset_gb + there.consumed_gb);
    }
    db.prepare('UPDATE reseller_types SET key = ?, name = ? WHERE reseller_id = ? AND key = ?').run(b, to, id, a);
  }
}

/** Nouveau nom d'un type d'un serveur (voir types.save). */
function typeRenamed(nodeId, from, to) {
  // plus aucun serveur n'a l'ancien nom : tout le monde suit
  const gone = !db.prepare('SELECT name FROM client_types').all().some((t) => low(t.name) === low(from));
  rename(db.prepare(`SELECT id FROM resellers ${gone ? '' : 'WHERE node_id = ?'}`).all(...(gone ? [] : [nodeId])).map((r) => r.id), from, to);
}

// ---- Formulaire
const nodeTypes = (nodeId) => (nodeId ? db.prepare('SELECT name, kind FROM client_types WHERE node_id = ? AND is_active = 1 ORDER BY name COLLATE NOCASE').all(nodeId) : []);

/**
 * Lignes du formulaire d'un revendeur, serveur par serveur (le choix du serveur affiche les siennes).
 * sub : offre du sous-admin qui remplit le formulaire (il ne donne que ce qu'il a).
 */
function formGroups(nodes, reseller, sub = null) {
  const kinds = require('./types').KINDS;
  const mine = (reseller && offersOf(reseller)) || [];
  const byKey = new Map(mine.map((o) => [o.key, o]));
  const limit = (key) => (sub ? findIn(sub, key) : null);
  return [{ id: '' }, ...nodes].map((n) => {
    const types = nodeTypes(n.id).map((t) => ({ key: low(t.name), name: t.name, detail: (kinds[t.kind] || {}).label || '' })).filter((t) => !sub || limit(t.key) || byKey.has(t.key));
    const keys = new Set(types.map((t) => t.key));
    const extra = mine.filter((o) => !keys.has(o.key) && !o.key.startsWith('#')).map((o) => ({ key: o.key, name: o.name, detail: 'Pas sur ce serveur' }));
    return { id: n.id, types: [...types, ...extra].map((t, i) => ({ ...t, field: `n${n.id || 0}_${i}`, offer: byKey.get(t.key) || null, limit: limit(t.key) })) };
  });
}

/** Nombre de clients d'un revendeur dont le type n'existe pas sur son serveur. */
function strays(reseller) {
  const names = typeNames();
  const known = new Set([...nodeTypes(reseller.node_id).map((t) => low(t.name)), ...(offersOf(reseller, { names }) || []).map((o) => o.key).filter((k) => k !== OTHER)]);
  return liveClients(reseller.id).filter((c) => c.type !== 'zivpn' && !known.has(keyOf(c, names))).length;
}

/** Lit l'offre envoyée par le formulaire ; seuls les types proposés pour ce serveur sont acceptés. */
function read(body, { nodeId, current = null }) {
  const input = require('./input');
  const names = new Map(nodeTypes(nodeId).map((t) => [low(t.name), t.name]));
  for (const o of (current && offersOf(current)) || []) if (!names.has(o.key)) names.set(o.key, o.name);
  names.set(ZIVPN, 'ZiVPN').set(OTHER, 'Autres types');
  const list = [];
  for (const f of Object.keys(body)) {
    const m = f.match(/^(n\d+_\d+|g_[a-z]+)_key$/);
    if (!m || ![].concat(body[m[1] + '_on'] || []).includes('1')) continue;
    const key = low(body[f]);
    const name = names.get(key);
    if (!name) throw new Error('Type indisponible. Rechargez la page.');
    if (list.some((o) => o.key === key)) continue;
    const label = `« ${name} »`;
    list.push({
      key, name,
      quotaGb: key === ZIVPN ? null : input.quotaGb(body[m[1] + '_gb'], `Données de ${label}`),
      max: input.int(body[m[1] + '_max'], { def: 10, min: 1, max: 100000, label: `Nombre de clients de ${label}` }),
      end: input.date(body[m[1] + '_end'])
    });
  }
  return list;
}

/** Un sous-admin ne donne que ce qu'il lui reste, type par type. */
function assertGiven(sub, list, child = null) {
  const old = new Map(((child && offersOf(child)) || []).map((o) => [o.key, o]));
  const mine = offersOf(sub);
  const asked = new Map(); // ligne du sous-admin -> ce qu'il en donne de plus
  for (const o of list) {
    const was = old.get(o.key);
    const s = findIn(mine, o.key);
    if (!s) { if (was) continue; throw new Error(`« ${o.name} » n'est pas dans votre offre.`); }
    const a = asked.get(s.key) || { s, gb: 0, n: 0, more: false, name: o.name };
    asked.set(s.key, a);
    a.n += o.max - (was ? was.max : 0);
    if (s.quotaGb) {
      if (!o.quotaGb) throw new Error(`Fixez les Go de « ${o.name} » : les vôtres sont limités.`);
      a.gb += Math.max(0, o.quotaGb - (was ? was.usedGb : 0));
      if (!was || !was.quotaGb || o.quotaGb > was.quotaGb) a.more = true;
    }
  }
  for (const a of asked.values()) {
    if (a.more && a.gb > a.s.leftGb + 1e-6) throw new Error(`Il vous reste ${sizeOf(a.s.leftGb)} pour « ${a.s.name} » : c'est trop.`);
    if (a.n > 0 && a.n > a.s.placesLeft) throw new Error(`Il vous reste ${a.s.placesLeft} place(s) à donner pour « ${a.s.name} ».`);
  }
}

module.exports = {
  ZIVPN, OTHER, low, nameOf, keyOf, placesOf, offersOf, totalOf, findIn, parentOffers, assertOpen, assertPlaces, assertFits,
  blocker, enforce, bank, keepUsed, save, reset, rename, typeRenamed, formGroups, strays, read, assertGiven
};
