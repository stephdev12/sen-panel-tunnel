/**
 * Offre d'un revendeur, ligne par ligne. Le même moteur sert deux fois :
 *  - les types de compte de ses clients (table reseller_types) ;
 *  - les connexions de l'appli Surfeo (table reseller_profiles) : offers.surfeo.
 * Chaque ligne a ses Go, son nombre de clients et sa date de fin. Une ligne épuisée ou terminée met en
 * pause SES clients, les autres continuent.
 *
 * Types et connexions sont reconnus par leur nom : le même existe sur plusieurs serveurs, et l'offre
 * suit quand le revendeur change de serveur. Un revendeur créé avant garde son quota commun (colonne
 * per_type ou surfeo_per_profile à 0) jusqu'à ce que l'admin passe son offre « ligne par ligne ».
 *
 * Consommation d'une ligne = ses clients + ceux supprimés ou remis à zéro (consumed_gb), et pour un
 * sous-admin ceux de ses revendeurs. offset_gb est la valeur du compteur au dernier départ à zéro.
 */
const db = require('../db/database');
const expiry = require('./expiry');
const ui = require('./ui');

const GB = 1024 ** 3;
const ZIVPN = '#zivpn'; // comptes ZiVPN du serveur principal (données non mesurées)
const OTHER = '#autres'; // clients dont le type ou la connexion n'a pas sa propre ligne dans l'offre
const low = (s) => String(s || '').trim().toLowerCase();
const has = (gb) => gb != null && Number(gb) > 0;
const sizeOf = (gb) => ui.size(gb);
const getReseller = (id) => db.prepare('SELECT * FROM resellers WHERE id = ?').get(id);
const childrenOf = (r) => (r.is_subadmin ? db.prepare('SELECT * FROM resellers WHERE parent_id = ?').all(r.id) : []);
const findIn = (offers, key) => offers.find((o) => o.key === key) || offers.find((o) => o.key === OTHER) || null;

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

function assertPlaces(offer, need) {
  if (need <= offer.placesLeft) return;
  throw new Error(offer.placesLeft
    ? `Il vous reste ${offer.placesLeft} place(s) sur ${offer.max} pour « ${offer.name} ». Un client SSH en prend une par appareil.`
    : `Limite atteinte pour « ${offer.name} » : ${offer.max} ${offer.who}(s) au maximum.`);
}

/** alreadyUsedGb : ce que ce client a déjà consommé sur le quota demandé. */
function assertFits(offer, requestedGb, alreadyUsedGb = 0) {
  if (offer.leftGb == null || !has(requestedGb)) return;
  if (Math.max(0, requestedGb - alreadyUsedGb) > offer.leftGb + 1e-6) {
    throw new Error(`Il vous reste ${sizeOf(offer.leftGb)} pour « ${offer.name} » : ce quota est trop grand.`);
  }
}

/**
 * cfg :
 *  table, flag          table des lignes ; colonne de resellers : 0 = quota commun, 1 = ligne par ligne
 *  prefix, fixed        début des champs du formulaire ; noms des lignes réservées (#…)
 *  names, nameOf        noms utiles, lus une fois ; nom de la ligne d'un client (vide : « autres »)
 *  items, bytes, places clients d'un revendeur ; octets consommés (null : non mesuré) ; places prises
 *  known, onNode        noms existants { name, nodeId } ; ceux à vendre sur un serveur { name, detail }
 *  saved, apply         colonnes communes à l'enregistrement ; pause et reprise des clients
 *  words                mots des messages
 */
function engine(cfg) {
  const { table, flag, fixed, words } = cfg;
  const placesOf = cfg.places;
  const nameOf = (item, names = cfg.names()) => cfg.nameOf(item, names) || OTHER;
  const keyOf = (item, names) => low(nameOf(item, names));
  const rowsOf = (id) => db.prepare(`SELECT * FROM ${table} WHERE reseller_id = ? ORDER BY name COLLATE NOCASE`).all(id);

  /** Compteurs bruts par ligne (sans départ à zéro), revendeurs d'un sous-admin compris. */
  function rawUsage(reseller, names) {
    const out = new Map();
    const add = (k, gb) => out.set(k, (out.get(k) || 0) + gb);
    for (const row of rowsOf(reseller.id)) add(row.key, row.consumed_gb || 0);
    for (const c of cfg.items(reseller.id)) { const b = cfg.bytes(c); if (b != null) add(keyOf(c, names), b / GB); }
    for (const child of childrenOf(reseller)) for (const [k, gb] of rawUsage({ ...child, is_subadmin: 0 }, names)) add(k, gb);
    return out;
  }

  /** Places prises par ligne ; un sous-admin y compte celles qu'il a données à ses revendeurs. */
  function usedPlaces(reseller, names, exceptId = 0) {
    const out = new Map();
    const add = (k, n) => out.set(k, (out.get(k) || 0) + n);
    for (const c of cfg.items(reseller.id)) if (c.id !== exceptId) add(keyOf(c, names), placesOf(c));
    for (const child of childrenOf(reseller)) {
      if (child[flag]) for (const row of rowsOf(child.id)) { if (row.enabled) add(row.key, row.max_clients || 0); }
      else for (const [k, n] of usedPlaces({ ...child, is_subadmin: 0 }, names)) add(k, n);
    }
    return out;
  }

  /** L'offre d'un revendeur avec ses chiffres, ou null s'il a encore un quota commun. */
  function offersOf(reseller, { names = cfg.names(), exceptId = 0 } = {}) {
    if (!reseller[flag]) return null;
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
        key: r.key, name: fixed[r.key] || r.name, who: words.who, unit: words.unit, measured: r.key !== ZIVPN, rawGb, usedGb, quotaGb,
        leftGb: quotaGb ? Math.max(0, quotaGb - usedGb) : null,
        max: r.max_clients || 0, places, placesLeft: Math.max(0, (r.max_clients || 0) - places),
        end: r.expiry_date || null, expired, blocked, paused: r.paused || null
      };
    }).sort((a, b) => a.key.startsWith('#') - b.key.startsWith('#'));
  }

  function parentOffers(reseller, opts) {
    const parent = reseller.parent_id ? getReseller(reseller.parent_id) : null;
    return parent && parent[flag] ? offersOf(parent, opts) : null;
  }

  /** Ce nom entre-t-il dans ses quotas et dans ceux de son sous-admin ? (toujours oui avec un quota commun) */
  function covers(reseller, key) {
    return [offersOf(reseller), parentOffers(reseller)].every((list) => !list || !!findIn(list, key));
  }

  // ---- Limites
  /** Cette ligne est-elle ouverte pour ce revendeur ? La renvoie (null avec un quota commun). */
  function assertOpen(reseller, key, { creating = false, exceptId = 0 } = {}) {
    let mine = null;
    if (reseller[flag]) {
      const list = offersOf(reseller, { exceptId });
      // ce qui n'a pas sa ligne ne se vend pas ; ses anciens clients suivent la ligne « autres »
      mine = creating ? list.find((o) => o.key === key) : findIn(list, key);
      if (!mine) throw new Error(words.notMine);
      if (mine.blocked === 'expired') throw new Error(`« ${mine.name} » est arrivé à sa date de fin dans votre offre. Contactez votre administrateur.`);
      if (mine.blocked === 'quota') throw new Error(`Vos ${sizeOf(mine.quotaGb)} pour « ${mine.name} » sont consommés. Contactez votre administrateur.`);
    }
    const up = parentOffers(reseller);
    if (up) {
      const p = findIn(up, key);
      if (!p) throw new Error(words.notParent);
      if (p.blocked) throw new Error(`« ${p.name} » est épuisé ou terminé chez votre sous-admin.`);
    }
    return mine;
  }

  /** Pourquoi un client doit être en pause à cause de l'offre (fonction à appeler par client), ou null. */
  function blocker(reseller) {
    const names = cfg.names();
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

  /** La ligne de ce client est-elle en pause, chez lui ou chez son sous-admin ? Lit l'état déjà enregistré : rapide. */
  function isPaused(reseller, item) {
    for (const id of [reseller.id, reseller.parent_id]) {
      const rows = id ? db.prepare(`SELECT key, paused FROM ${table} WHERE reseller_id = ? AND enabled = 1`).all(id) : [];
      if (!rows.some((r) => r.paused)) continue;
      const r = findIn(rows, keyOf(item));
      if (r && r.paused) return true;
    }
    return false;
  }

  /** Met les clients d'une ligne épuisée ou terminée en pause, et remet les autres en service. */
  function enforce(reseller) {
    for (const o of offersOf(reseller) || []) {
      if (o.blocked === o.paused) continue;
      db.prepare(`UPDATE ${table} SET paused = ? WHERE reseller_id = ? AND key = ?`).run(o.blocked, reseller.id, o.key);
      require('./audit').log('system', 'système (quota)', words.log + (o.blocked ? '_pause' : '_resume'), o.blocked
        ? `« ${o.name} » ${o.blocked === 'expired' ? 'terminé' : 'épuisé'} chez « ${reseller.username} » : ${words.its} sont en pause`
        : `« ${o.name} » rechargé chez « ${reseller.username} » : ${words.its} sont remis en service`, reseller.id);
    }
    cfg.apply(reseller, blocker(reseller));
  }

  // ---- Changements
  /** Ce qu'un client a consommé reste compté dans sa ligne après sa suppression ou sa remise à zéro. */
  function bank(resellerId, name, gb) {
    if (!(gb > 0)) return;
    const n = name || OTHER;
    db.prepare(`INSERT INTO ${table} (reseller_id, key, name, consumed_gb) VALUES (?, ?, ?, ?)
      ON CONFLICT(reseller_id, key) DO UPDATE SET consumed_gb = consumed_gb + excluded.consumed_gb`).run(resellerId, low(n), n, gb);
  }

  const setOffset = (id, key, gb) => db.prepare(`UPDATE ${table} SET offset_gb = ? WHERE reseller_id = ? AND key = ?`).run(gb, id, key);

  /** Fait un changement d'organisation (sous-admin, noms, serveur…) sans toucher aux consommations affichées. */
  function keepUsed(fn) {
    return db.transaction(() => {
      const before = db.prepare(`SELECT * FROM resellers WHERE ${flag} = 1`).all().map((r) => [r.id, new Map(offersOf(r).map((o) => [o.key, o]))]);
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
   * Enregistre l'offre : [{ key, name, quotaGb, max, end }]. Une ligne retirée n'est plus vendue, son
   * compteur est gardé si elle revient. Une ligne ajoutée démarre à zéro.
   */
  function save(resellerId, list) {
    keepUsed(() => {
      db.prepare(`UPDATE resellers SET ${flag} = 1 WHERE id = ?`).run(resellerId);
      cfg.saved(resellerId, list.reduce((a, o) => a + o.max, 0));
      db.prepare(`UPDATE ${table} SET enabled = 0, paused = NULL WHERE reseller_id = ? AND key NOT IN (SELECT value FROM json_each(?))`)
        .run(resellerId, JSON.stringify(list.map((o) => o.key)));
      for (const o of list) {
        db.prepare(`INSERT INTO ${table} (reseller_id, key, name, enabled, quota_gb, max_clients, expiry_date) VALUES (?, ?, ?, 1, ?, ?, ?)
          ON CONFLICT(reseller_id, key) DO UPDATE SET name = excluded.name, enabled = 1, quota_gb = excluded.quota_gb,
            max_clients = excluded.max_clients, expiry_date = excluded.expiry_date`).run(resellerId, o.key, o.name, o.quotaGb, o.max, o.end);
      }
      const fresh = new Set(db.prepare(`SELECT key FROM ${table} WHERE reseller_id = ? AND enabled = 1 AND offset_gb IS NULL`).all(resellerId).map((r) => r.key));
      for (const o of offersOf(getReseller(resellerId))) if (fresh.has(o.key)) setOffset(resellerId, o.key, o.rawGb);
    });
  }

  /** Compteur(s) à zéro : une ligne, ou toutes si key est vide. Les revendeurs d'un sous-admin repartent aussi. */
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

  /** Un type ou une connexion change de nom : l'offre des revendeurs concernés suit. */
  function rename(resellerIds, from, to) {
    const a = low(from); const b = low(to);
    const line = (id, key) => db.prepare(`SELECT * FROM ${table} WHERE reseller_id = ? AND key = ?`).get(id, key);
    for (const id of resellerIds) {
      const row = line(id, a);
      if (!row) continue;
      const there = a !== b && line(id, b);
      if (there && there.enabled) continue; // les deux sont dans l'offre : chacun garde la sienne
      if (there) {
        db.prepare(`DELETE FROM ${table} WHERE reseller_id = ? AND key = ?`).run(id, b);
        db.prepare(`UPDATE ${table} SET consumed_gb = consumed_gb + ? WHERE reseller_id = ? AND key = ?`).run(there.consumed_gb, id, a);
        if (row.offset_gb != null) setOffset(id, a, row.offset_gb + there.consumed_gb);
      }
      db.prepare(`UPDATE ${table} SET key = ?, name = ? WHERE reseller_id = ? AND key = ?`).run(b, to, id, a);
    }
  }

  /** Nouveau nom sur un serveur (à appeler une fois le changement écrit, dans keepUsed). */
  function renamedOn(nodeId, from, to) {
    const left = cfg.known().filter((t) => low(t.name) === low(from));
    if (low(from) !== low(to) && left.some((t) => t.nodeId === nodeId)) return; // un autre porte encore ce nom ici
    // plus aucun serveur n'a l'ancien nom : tout le monde suit, sinon seulement les revendeurs de ce serveur
    const ids = db.prepare(`SELECT id FROM resellers ${left.length ? 'WHERE node_id = ?' : ''}`).all(...(left.length ? [nodeId] : []));
    rename(ids.map((r) => r.id), from, to);
  }

  // ---- Formulaire
  /** Ce qui se vend sur un serveur, sans doublon : [{ key, name, detail }]. */
  function onNode(nodeId) {
    const out = new Map();
    for (const t of nodeId ? cfg.onNode(nodeId) : []) if (!out.has(low(t.name))) out.set(low(t.name), { key: low(t.name), name: t.name, detail: t.detail });
    return [...out.values()];
  }

  /**
   * Lignes du formulaire d'un revendeur, serveur par serveur (le choix du serveur affiche les siennes).
   * sub : offre du sous-admin qui remplit le formulaire (il ne donne que ce qu'il a).
   */
  function formGroups(nodes, reseller, sub = null) {
    const mine = (reseller && offersOf(reseller)) || [];
    const byKey = new Map(mine.map((o) => [o.key, o]));
    const limit = (key) => (sub ? findIn(sub, key) : null);
    return [{ id: '' }, ...nodes].map((n) => {
      const here = onNode(n.id).filter((t) => !sub || limit(t.key) || byKey.has(t.key));
      const keys = new Set(here.map((t) => t.key));
      const extra = mine.filter((o) => !keys.has(o.key) && !o.key.startsWith('#')).map((o) => ({ key: o.key, name: o.name, detail: 'Pas sur ce serveur' }));
      return { id: n.id, types: [...here, ...extra].map((t, i) => ({ ...t, field: `${cfg.prefix}n${n.id || 0}_${i}`, offer: byKey.get(t.key) || null, limit: limit(t.key) })) };
    });
  }

  /** Nombre de clients d'un revendeur dont le type ou la connexion n'existe pas sur son serveur. */
  function strays(reseller) {
    const names = cfg.names();
    const known = new Set([...onNode(reseller.node_id).map((t) => t.key), ...(offersOf(reseller, { names }) || []).map((o) => o.key).filter((k) => k !== OTHER)]);
    return cfg.items(reseller.id).filter((c) => cfg.bytes(c) != null && !known.has(keyOf(c, names))).length;
  }

  /** Lit l'offre envoyée par le formulaire ; seul ce qui est proposé pour ce serveur est accepté. */
  function read(body, { nodeId, current = null }) {
    const input = require('./input');
    const names = new Map(onNode(nodeId).map((t) => [t.key, t.name]));
    for (const o of (current && offersOf(current)) || []) if (!names.has(o.key)) names.set(o.key, o.name);
    for (const [key, name] of Object.entries(fixed)) names.set(key, name);
    const line = new RegExp(`^(${cfg.prefix}(?:n\\d+_\\d+|g_[a-z]+))_key$`);
    const list = [];
    for (const f of Object.keys(body)) {
      const m = f.match(line);
      if (!m || ![].concat(body[m[1] + '_on'] || []).includes('1')) continue;
      const key = low(body[f]);
      const name = names.get(key);
      if (!name) throw new Error(words.stale);
      if (list.some((o) => o.key === key)) continue;
      const label = `« ${name} »`;
      list.push({
        key, name,
        quotaGb: key === ZIVPN ? null : input.quotaGb(body[m[1] + '_gb'], `Données de ${label}`),
        max: input.int(body[m[1] + '_max'], { def: 10, min: 1, max: 100000, label: `Nombre de ${words.who}s de ${label}` }),
        end: input.date(body[m[1] + '_end'])
      });
    }
    return list;
  }

  /** Un sous-admin ne donne que ce qu'il lui reste, ligne par ligne. */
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
      if (a.n > 0 && a.n > a.s.placesLeft) throw new Error(`Il vous reste ${a.s.placesLeft} ${words.unit}(s) à donner pour « ${a.s.name} ».`);
    }
  }

  /** Revendeurs de ces serveurs qui n'ont pas encore ce nom dans leur offre (pour le rappeler à l'admin). */
  function missing(nodeIds, name) {
    return db.prepare(`SELECT * FROM resellers WHERE ${flag} = 1`).all()
      .filter((r) => nodeIds.includes(r.node_id) && !rowsOf(r.id).some((o) => o.enabled && o.key === low(name))).length;
  }

  return {
    flag, nameOf, keyOf, placesOf, offersOf, parentOffers, covers, assertOpen, blocker, isPaused, enforce, bank, keepUsed, save, reset,
    rename, renamedOn, onNode, formGroups, strays, read, assertGiven, missing
  };
}

// ---- Les types de compte des clients (HTTP Custom, v2rayNG, NPV…)
const types = engine({
  table: 'reseller_types', flag: 'per_type', prefix: '', fixed: { [ZIVPN]: 'ZiVPN', [OTHER]: 'Autres types' },
  words: {
    who: 'client', unit: 'place', log: 'type', its: 'ses clients de ce type', stale: 'Type indisponible. Rechargez la page.',
    notMine: 'Ce type n\'est pas dans votre offre. Demandez-le à votre administrateur.', notParent: 'Ce type n\'est pas dans l\'offre de votre sous-admin.'
  },
  names: () => new Map(db.prepare('SELECT id, name FROM client_types').all().map((t) => [t.id, t.name])),
  nameOf: (c, names) => (c.type === 'zivpn' ? ZIVPN : c.type_id && names.get(c.type_id)),
  items: (id) => db.prepare('SELECT * FROM clients WHERE reseller_id = ? AND deleted = 0').all(id),
  bytes: (c) => (c.type === 'zivpn' ? null : require('./usage').clientBytes(c)),
  // un client SSH prend une place par appareil autorisé, un client V2Ray une seule
  places: (c) => (c.type === 'ssh' ? Math.max(1, c.max_connections || 1) : 1),
  known: () => db.prepare('SELECT name, node_id AS nodeId FROM client_types').all(),
  onNode: (id) => db.prepare('SELECT name, kind FROM client_types WHERE node_id = ? AND is_active = 1 ORDER BY name COLLATE NOCASE').all(id)
    .map((t) => ({ name: t.name, detail: (require('./types').KINDS[t.kind] || {}).label || '' })),
  saved: (id, max) => db.prepare('UPDATE resellers SET data_quota_gb = NULL, max_users = ? WHERE id = ?').run(max, id),
  apply(reseller, block) {
    if (reseller.status !== 'active') return;
    const clients = require('./clients');
    for (const c of db.prepare("SELECT * FROM clients WHERE reseller_id = ? AND deleted = 0 AND status IN ('active', 'locked_reseller')").all(reseller.id)) {
      try {
        const why = block(c);
        if (why && c.status === 'active') clients.setStatus(c, 'locked_reseller');
        else if (!why && c.status === 'locked_reseller') clients.setStatus(c, clients.ownStatus(c));
      } catch (e) { console.error('Offre, client', c.id, e.message); }
    }
  }
});

// ---- Les connexions de l'appli Surfeo
/** Connexions avec le nom vendu : sans le « (serveur) » ajouté quand la même existe sur plusieurs serveurs. */
function surfeoProfiles() {
  const nodes = db.prepare('SELECT id, name, is_local FROM nodes').all();
  const main = nodes.find((n) => n.is_local) || null;
  return db.prepare('SELECT id, name, type, is_active, node_id FROM connection_profiles ORDER BY name COLLATE NOCASE').all().map((p) => {
    const node = p.node_id ? nodes.find((n) => n.id === p.node_id) : main; // sans serveur : le principal
    return { ...p, name: soldName(p.name, node), nodeId: node ? node.id : null };
  });
}
function soldName(name, node) {
  let s = String(name || '').trim();
  if (node && low(s).endsWith(` (${low(node.name)})`)) s = s.slice(0, -(String(node.name).trim().length + 3)).trim();
  return s.replace(/^[#\s]+/, '') || 'Connexion'; // « # » : réservé aux lignes « autres »
}

const surfeo = engine({
  table: 'reseller_profiles', flag: 'surfeo_per_profile', prefix: 's', fixed: { [OTHER]: 'Autres connexions' },
  words: {
    who: 'compte', unit: 'compte', log: 'surfeo', its: 'ses comptes Surfeo sur cette connexion', stale: 'Connexion indisponible. Rechargez la page.',
    notMine: 'Cette connexion n\'est pas dans votre offre. Demandez-la à votre administrateur.', notParent: 'Cette connexion n\'est pas dans l\'offre de votre sous-admin.'
  },
  names: () => new Map(surfeoProfiles().map((p) => [p.id, p.name])),
  nameOf: (a, names) => names.get(a.profile_id),
  items: (id) => db.prepare('SELECT * FROM app_accounts WHERE reseller_id = ?').all(id),
  bytes: (a) => require('./usage').appBytes(a),
  places: () => 1,
  known: surfeoProfiles,
  onNode: (id) => surfeoProfiles().filter((p) => p.is_active && p.nodeId === id).map((p) => ({ name: p.name, detail: { ssh: 'SSH WebSocket', v2ray: 'V2Ray' }[p.type] || 'UDP' })),
  saved: (id, max) => db.prepare('UPDATE resellers SET surfeo_quota_gb = NULL, surfeo_expiry_date = NULL, max_surfeo_users = ? WHERE id = ?').run(max, id),
  // les comptes suivent aussi l'enveloppe commune (surfeo_paused) : la sienne, ou celle de son sous-admin
  apply(reseller, block) {
    const lib = require('./surfeo');
    const all = getReseller(reseller.id).surfeo_paused;
    for (const a of db.prepare("SELECT * FROM app_accounts WHERE reseller_id = ? AND state IN ('active', 'quota_exhausted')").all(reseller.id)) {
      if (a.state === 'quota_exhausted') { lib.reactivate(a.id); continue; }
      if (!all && !block(a)) continue;
      lib.local(a, () => require('./system').lockSshUser(a.username));
      db.prepare("UPDATE app_accounts SET state = 'quota_exhausted' WHERE id = ?").run(a.id);
    }
  }
});

/** Un changement d'organisation touche souvent les deux offres à la fois. */
const keepUsed = (fn) => types.keepUsed(() => surfeo.keepUsed(fn));
/** Revendeur sans Surfeo pour l'instant : s'il en reçoit, ce sera connexion par connexion. */
surfeo.fresh = (r) => !!r && !r.surfeo_per_profile && r.max_surfeo_users === 0;

module.exports = { ...types, keepUsed, ZIVPN, OTHER, low, totalOf, findIn, assertPlaces, assertFits, soldName, surfeo };
