// Déplacement complet d'un serveur vers un autre : revendeurs, sous-admins, clients SSH et V2Ray,
// comptes Surfeo, avec les types et les connexions dont ils ont besoin. Puis, si demandé,
// suppression du serveur avec ses types et ses connexions.
//
// Rien n'est perdu pour les comptes : mot de passe, UUID, quota, date et consommation suivent.
// Les agents font le reste à leur prochaine synchro (≤ 30 s) : création sur le nouveau serveur,
// retrait de l'ancien.
const db = require('../db/database');
const nodes = require('./nodes');
const surfeo = require('./surfeo');
const system = require('./system');
const audit = require('./audit');
const ui = require('./ui');
const offers = require('./offers');

const low = (s) => String(s || '').toLowerCase();
const count = (sql, ...a) => db.prepare(sql).get(...a).n;
const node = (id) => { const n = db.prepare('SELECT * FROM nodes WHERE id = ?').get(id); if (!n) throw new Error('Serveur introuvable.'); return n; };

/** Comptes Surfeo d'un serveur ; le serveur principal porte aussi les anciens comptes sans numéro. */
const appWhere = (n) => (n.is_local ? '(node_id = ? OR node_id IS NULL)' : 'node_id = ?');

/** Ce qu'il y a sur un serveur, pour l'écran de déplacement. */
function inventory(n) {
  const c = {
    ssh: count("SELECT COUNT(*) AS n FROM clients WHERE node_id = ? AND deleted = 0 AND type = 'ssh'", n.id),
    v2ray: count("SELECT COUNT(*) AS n FROM clients WHERE node_id = ? AND deleted = 0 AND type = 'xray'", n.id),
    surfeo: count(`SELECT COUNT(*) AS n FROM app_accounts WHERE ${appWhere(n)}`, n.id),
    resellers: count('SELECT COUNT(*) AS n FROM resellers WHERE node_id = ? AND is_subadmin = 0', n.id),
    subadmins: count('SELECT COUNT(*) AS n FROM resellers WHERE node_id = ? AND is_subadmin = 1', n.id),
    types: count('SELECT COUNT(*) AS n FROM client_types WHERE node_id = ?', n.id),
    profiles: count('SELECT COUNT(*) AS n FROM connection_profiles WHERE node_id = ?', n.id)
  };
  return { ...c, clients: c.ssh + c.v2ray, empty: !(c.ssh + c.v2ray + c.surfeo + c.resellers + c.subadmins) };
}

// ---- Adresses de l'ancien serveur écrites à la main dans un type ou une connexion

const rx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Remplace les adresses de `from` dans un texte. `put(genre)` donne la nouvelle valeur pour
 * 'cdn' | 'domain' | 'ip' | 'path' (vide = on ne touche pas).
 */
function swapper(from, put) {
  const seen = new Set();
  const hosts = [['cdn', from.cdn_host], ['domain', from.domain], ['ip', from.ip]]
    .filter(([, h]) => h && !seen.has(low(h)) && seen.add(low(h)))
    .sort((a, b) => b[1].length - a[1].length)
    // l'adresse entière seulement : « x.paris.net » n'est pas « paris.net »
    .map(([k, h]) => [k, new RegExp(`(^|[^a-z0-9.-])${rx(h)}(?![a-z0-9-]|\\.[a-z0-9])`, 'gi')]);
  const path = from.ws_path && from.ws_path !== '/' ? new RegExp(`(\\s)${rx(from.ws_path)}(?=\\s+HTTP/)`, 'g') : null;
  const one = (s) => {
    let out = s;
    for (const [k, re] of hosts) { const v = put(k); if (v) out = out.replace(re, (all, before) => before + v); }
    if (path && put('path')) out = out.replace(path, (all, before) => before + put('path'));
    return out;
  };
  const walk = (v) => {
    if (typeof v === 'string') return one(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk;
}

const parse = (s) => { try { return JSON.parse(s || '{}') || {}; } catch { return {}; } };
const isV2 = (t) => t.kind.startsWith('v2ray');

/** Le type suit-il le serveur ({cdn}, {ip}…) ou son adresse est-elle écrite en dur ? */
function typeFollowsServer(t, f) {
  const text = isV2(t) ? `${(f.v2 || {}).address || '{cdn}'} ${(f.v2 || {}).host || ''}` : (f.lines || '{cdn}');
  return /\{(ip|domain|cdn)\}/.test(text);
}

/** La connexion Surfeo passe-t-elle par une adresse connue de ce serveur ? */
function profileFollowsServer(p, n) {
  const mine = [n.cdn_host, n.domain, n.ip].filter(Boolean).map(low);
  return [p.host, p.address, p.server, p.proxy && p.proxy.host].some((h) => h && mine.includes(low(h)));
}

/** Une connexion chiffrée demande un vrai certificat, donc un domaine ou un CDN. */
const noDomain = (n) => !n.cdn_host && !n.domain;

/** Nom libre sur la destination : « moussa », sinon « moussa-2 », « moussa-3 »… */
function namer(to) {
  const taken = new Set([
    ...db.prepare('SELECT identifier AS u FROM clients WHERE node_id = ? AND deleted = 0').all(to.id),
    ...db.prepare(`SELECT username AS u FROM app_accounts WHERE ${appWhere(to)}`).all(to.id)
  ].map((r) => low(r.u)));
  // compte parti de ce serveur il y a un instant : son nom système n'est pas encore effacé, il lui revient
  const ours = db.prepare('SELECT 1 FROM usage_forward WHERE node_id = ? AND username = ?');
  const free = (name) => {
    if (taken.has(low(name))) return false;
    try { system.assertNotReserved(name); } catch { return false; }
    return !(to.is_local && !ours.get(to.id, name) && system.sshUserExistsOnSystem(name));
  };
  return (name) => {
    let out = name;
    for (let i = 2; !free(out); i++) out = `${name.slice(0, 27)}-${i}`;
    taken.add(low(out));
    return out;
  };
}

/** Types et connexions équivalents sur un autre serveur : celui du même nom, sinon une copie adaptée. */
function equivalents(from, report) {
  const typeCache = new Map();
  const profileCache = new Map();
  const plain = (name, n) => [from.name, n.name].reduce((s, x) => (low(s).endsWith(` (${low(x)})`) ? s.slice(0, -(x.length + 3)) : s), String(name || '').trim()).trim();

  function typeFor(t, n) {
    if (t.node_id === n.id) return t.id;
    const key = `${t.id}:${n.id}`;
    if (typeCache.has(key)) return typeCache.get(key);
    const there = db.prepare('SELECT * FROM client_types WHERE node_id = ?').all(n.id);
    const same = there.find((x) => low(x.name) === low(t.name) && x.kind === t.kind);
    let id = same && same.id;
    if (!id) {
      const fields = swapper(from, (k) => `{${k}}`)(parse(t.fields));
      // même nom mais autre genre de connexion là-bas : on garde les deux
      let name = t.name;
      for (let i = 1; there.some((x) => low(x.name) === low(name)); i++) name = `${t.name.slice(0, 40)} (${from.name.slice(0, 14)}${i > 1 ? ' ' + i : ''})`;
      id = db.prepare('INSERT INTO client_types (node_id, name, kind, fields, note, is_active) VALUES (?, ?, ?, ?, ?, ?)')
        .run(n.id, name, t.kind, JSON.stringify(fields), t.note || '', t.is_active).lastInsertRowid;
      report.typesCopied.push(name);
      if (!typeFollowsServer(t, fields)) report.check.push(name);
      else if (isV2(t) && (fields.v2 || {}).tls !== '0' && noDomain(n)) report.noDomain.push(name);
    }
    typeCache.set(key, id);
    return id;
  }

  function profileFor(p, n) {
    const mine = (x) => (n.is_local ? !x.node_id || x.node_id === n.id : x.node_id === n.id);
    if (mine(p)) return p.id;
    const key = `${p.id}:${n.id}`;
    if (profileCache.has(key)) return profileCache.get(key);
    const name = plain(p.name, n);
    const same = db.prepare('SELECT * FROM connection_profiles WHERE is_active = 1 AND type = ?').all(p.type)
      .find((x) => mine(x) && low(plain(x.name, n)) === low(name));
    let id = same && same.id;
    if (!id) {
      const vars = { ...nodes.templateVars(n), path: n.ws_path };
      const params = swapper(from, (k) => vars[k])(parse(p.params));
      if (params.insecure) params.pin = null; // empreinte du certificat de l'ancien serveur
      const clash = db.prepare('SELECT 1 FROM connection_profiles WHERE name = ? COLLATE NOCASE AND id != ?').get(name, p.id);
      const final = clash ? `${name} (${n.name})` : name;
      id = db.prepare('INSERT INTO connection_profiles (name, type, is_active, params, version, node_id) VALUES (?, ?, ?, ?, ?, ?)')
        .run(final, p.type, p.is_active, JSON.stringify(params), (p.version || 1) + 1, n.is_local ? null : n.id).lastInsertRowid;
      report.profilesCopied.push(final);
      if (!profileFollowsServer(params, n)) report.check.push(final);
      else if (params.tls && !params.insecure && noDomain(n)) report.noDomain.push(final);
    }
    profileCache.set(key, id);
    return id;
  }
  return { typeFor, profileFor };
}

/** Le serveur sort du panel ; son agent, s'il tourne encore, reçoit une liste vide et fait le ménage. */
function retire(n) {
  db.prepare('DELETE FROM client_types WHERE node_id = ?').run(n.id);
  db.prepare('DELETE FROM connection_profiles WHERE node_id = ?').run(n.id);
  db.prepare(`INSERT INTO retired_nodes (id, name, token_hash, ws_path, last_report_id, key_secret, server_code)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(n.id, n.name, n.token_hash, n.ws_path, n.last_report_id || null, n.key_secret || null, n.import_done ? n.server_code || null : null);
  db.prepare('DELETE FROM nodes WHERE id = ?').run(n.id);
}

function assertRemovable(n) { if (n.is_local) throw new Error('Le serveur principal porte le panel : il ne peut pas être supprimé.'); }

/** Ce qui restait ailleurs attaché aux types et connexions du serveur qu'on supprime. */
function detachOthers(from, eq) {
  const typesOf = new Map(db.prepare('SELECT * FROM client_types WHERE node_id = ?').all(from.id).map((t) => [t.id, t]));
  const setType = db.prepare('UPDATE clients SET type_id = ? WHERE id = ?');
  for (const c of db.prepare('SELECT id, type_id, node_id FROM clients WHERE deleted = 0 AND node_id IS NOT NULL AND node_id != ? AND type_id IN (SELECT id FROM client_types WHERE node_id = ?)').all(from.id, from.id)) {
    const home = db.prepare('SELECT * FROM nodes WHERE id = ?').get(c.node_id);
    if (home) setType.run(eq.typeFor(typesOf.get(c.type_id), home), c.id);
  }
  const main = db.prepare('SELECT * FROM nodes WHERE is_local = 1').get();
  const setProfile = db.prepare('UPDATE app_accounts SET profile_id = ?, config_rev = config_rev + 1 WHERE id = ?');
  for (const a of db.prepare('SELECT a.id, a.node_id, a.profile_id FROM app_accounts a JOIN connection_profiles p ON p.id = a.profile_id WHERE p.node_id = ?').all(from.id)) {
    const home = (a.node_id && db.prepare('SELECT * FROM nodes WHERE id = ?').get(a.node_id)) || main;
    if (!home || home.id === from.id) throw new Error('Un compte Surfeo est encore sur ce serveur.');
    setProfile.run(eq.profileFor(db.prepare('SELECT * FROM connection_profiles WHERE id = ?').get(a.profile_id), home), a.id);
  }
}

/** Déplace tout ce qui est sur `fromId` vers `toId` ; `remove` supprime ensuite le serveur. */
function move(fromId, toId, { remove = false, actor }) {
  const from = node(fromId);
  const to = node(toId);
  if (from.id === to.id) throw new Error('Choisissez un autre serveur.');
  if (to.status === 'disabled') throw new Error(`« ${to.name} » est arrêté : choisissez un autre serveur.`);
  if (remove) assertRemovable(from);
  const what = inventory(from);
  const report = { from: from.name, to: to.name, toId: to.id, removed: remove, ...what, renamed: [], typesCopied: [], profilesCopied: [], check: [], noDomain: [], ownHosts: 0, over: 0, oldHost: null };
  const eq = equivalents(from, report);
  const legacy = []; // comptes Surfeo créés directement sur cette machine, à retirer du système ensuite

  // Hosts propres aux revendeurs : ils pointent vers l'ancien serveur, à eux de les rediriger
  report.ownHosts = count(`SELECT COUNT(*) AS n FROM (
    SELECT r.id FROM resellers r JOIN reseller_relays h ON h.reseller_id = r.id WHERE r.node_id = ?
    UNION SELECT reseller_id FROM clients WHERE node_id = ? AND deleted = 0 AND ws_host IS NOT NULL)`, from.id, from.id);

  offers.keepUsed(() => {
    const nameFor = namer(to);
    const owners = new Map(db.prepare('SELECT id, username FROM resellers').all().map((r) => [r.id, r.username]));
    const rename = (before, resellerId) => {
      const name = nameFor(before);
      if (name !== before) report.renamed.push({ before, after: name, owner: owners.get(resellerId) || null });
      return name;
    };

    const typeOf = new Map(db.prepare('SELECT * FROM client_types').all().map((t) => [t.id, t]));
    const putClient = db.prepare('UPDATE clients SET node_id = ?, identifier = ?, type_id = ?, online = 0 WHERE id = ?');
    for (const c of db.prepare("SELECT id, identifier, reseller_id, type_id FROM clients WHERE node_id = ? AND deleted = 0 AND type IN ('ssh','xray') ORDER BY id").all(from.id)) {
      const t = typeOf.get(c.type_id);
      putClient.run(to.id, rename(c.identifier, c.reseller_id), t ? eq.typeFor(t, to) : c.type_id, c.id);
      nodes.forwardUsage(from.id, c.identifier, 'client', c.id, c.reseller_id, t ? t.name : null);
    }

    const profileOf = new Map(db.prepare('SELECT * FROM connection_profiles').all().map((p) => [p.id, p]));
    const ofFrom = (p) => (from.is_local ? !p.node_id || p.node_id === from.id : p.node_id === from.id || surfeo.nodeForProfile(p) === from.id);
    // config_rev + 1 : l'appli recharge son adresse, son nom et son mot de passe toute seule
    const putApp = db.prepare('UPDATE app_accounts SET node_id = ?, username = ?, profile_id = ?, usage_bytes = ?, online = 0, config_rev = config_rev + 1 WHERE id = ?');
    for (const a of db.prepare(`SELECT * FROM app_accounts WHERE ${appWhere(from)} ORDER BY id`).all(from.id)) {
      const p = profileOf.get(a.profile_id);
      const used = a.node_id ? a.usage_bytes : system.appAccountUsageBytes(a);
      putApp.run(to.id, rename(a.username, a.reseller_id), p && ofFrom(p) ? eq.profileFor(p, to) : a.profile_id, used || 0, a.id);
      if (a.node_id) nodes.forwardUsage(from.id, a.username, 'app', a.id, a.reseller_id, offers.surfeo.nameOf(a)); else legacy.push(a);
    }

    // Revendeurs et sous-admins : ils créent désormais là-bas, avec les mêmes types et connexions
    const moved = db.prepare('SELECT id FROM resellers WHERE node_id = ?').all(from.id).map((r) => r.id);
    if (moved.length) {
      db.prepare('UPDATE resellers SET node_id = ? WHERE node_id = ?').run(to.id, from.id);
      const nameOf = db.prepare('SELECT name FROM client_types WHERE id = ?');
      for (const t of typeOf.values()) {
        if (t.node_id !== from.id || !t.is_active) continue;
        const now = nameOf.get(eq.typeFor(t, to)).name; // différent seulement si ce nom était pris là-bas
        if (low(now) !== low(t.name)) offers.rename(moved, t.name, now);
      }
      for (const p of profileOf.values()) if (p.node_id === from.id && p.is_active) eq.profileFor(p, to);
    }
    if (remove) { detachOthers(from, eq); retire(from); }
  });

  for (const a of legacy) surfeo.local(a, () => system.deleteSshUser(a.username));
  report.over = Math.max(0, nodes.accountCount(to.id) - to.max_accounts);
  // même adresse pointée vers le nouveau serveur = les fiches déjà envoyées restent bonnes
  if (from.ws_path === to.ws_path && !from.is_local) report.oldHost = from.cdn_host || from.domain || null;
  for (const k of ['check', 'noDomain']) report[k] = [...new Set(report[k])];
  audit.log(actor.type, actor.name, remove ? 'node_delete' : 'node_migrate',
    `${remove ? 'Serveur supprimé' : 'Serveur vidé'} : « ${from.name} » → « ${to.name} » (${ui.plural(what.clients, 'client')}, ${ui.plural(what.surfeo, 'compte')} Surfeo, ${ui.plural(what.resellers + what.subadmins, 'revendeur')})`, null);
  return report;
}

/** Supprime un serveur où il n'y a plus personne, avec ses types et ses connexions Surfeo. */
function removeEmpty(id, actor) {
  const n = node(id);
  assertRemovable(n);
  if (!inventory(n).empty) throw new Error('Choisissez le serveur qui reprend ses comptes.');
  const report = { typesCopied: [], profilesCopied: [], check: [], noDomain: [] };
  offers.keepUsed(() => { detachOthers(n, equivalents(n, report)); retire(n); });
  audit.log(actor.type, actor.name, 'node_delete', `Serveur « ${n.name} » supprimé`, null);
  return n.name;
}

module.exports = { inventory, move, removeEmpty };
