// Sous-admin : un revendeur (is_subadmin = 1) qui peut aussi créer des revendeurs.
// Ses revendeurs ont parent_id = son id. Son enveloppe de données (data_quota_gb) est partagée :
// ses propres clients ET ceux de tous ses revendeurs comptent dedans. Avec une offre par type, c'est
// pareil type par type et connexion par connexion (voir lib/offers.js) ; il partage aussi ses places.
const bcrypt = require('bcryptjs');
const db = require('../db/database');
const quota = require('./quota');
const offers = require('./offers');
const audit = require('./audit');
const input = require('./input');
const ui = require('./ui');

const { hasQuota } = quota;
const NO_SURFEO = { surfeoQuotaGb: null, maxSurfeoUsers: 0, surfeoEnd: null };

function children(subId) {
  return db.prepare('SELECT * FROM resellers WHERE parent_id = ? ORDER BY username COLLATE NOCASE').all(subId);
}

/** Chiffres de l'enveloppe d'un sous-admin, et ses revendeurs avec leur consommation. */
function stats(sub) {
  const own = quota.getResellerStats(sub);
  const list = children(sub.id).map((r) => ({ ...r, stats: quota.getResellerStats(r) }));
  const maxSurfeo = sub.max_surfeo_users != null ? sub.max_surfeo_users : 0;
  // Comptes Surfeo déjà distribués à ses revendeurs + ceux qu'il utilise lui-même
  const surfeoAccountsUsed = list.reduce((a, r) => a + (r.max_surfeo_users || 0), 0) + own.surfeoAccountCount;
  return {
    own,
    children: list,
    childCount: list.length,
    activeChildren: list.filter((r) => r.status === 'active').length,
    consumedTotalGb: own.envelopeConsumedGb,
    remainingGb: own.remainingRealGb,
    onlineTotal: list.reduce((a, r) => a + r.stats.onlineClientCount, 0),
    clientTotal: list.reduce((a, r) => a + r.stats.activeClientCount, 0),
    surfeoConsumedTotalGb: own.surfeoEnvelopeConsumedGb,
    surfeoRemainingGb: own.surfeoRemainingGb,
    offers: own.offers, // null : quota commun
    surfeoOffers: own.surfeoOffers,
    surfeoAllowed: maxSurfeo > 0,
    surfeoMaxAccounts: maxSurfeo,
    surfeoAccountsUsed,
    surfeoAccountsRemaining: Math.max(0, maxSurfeo - surfeoAccountsUsed)
  };
}

/** Comptes et quota Surfeo donnés à un revendeur (quota commun), dans la limite de l'enveloppe du sous-admin. */
function readSurfeo(sub, body, st, child = null) {
  const maxSurfeo = sub.max_surfeo_users != null ? sub.max_surfeo_users : 0;
  // l'admin n'a pas ouvert Surfeo, ou le sous-admin ne le donne pas à ce revendeur
  if (maxSurfeo === 0 || (body.surfeo_on !== undefined && ![].concat(body.surfeo_on).includes('1'))) return NO_SURFEO;
  const surfeoEnd = body.surfeo_expiry_date === undefined ? (child && child.surfeo_expiry_date) || null : input.date(body.surfeo_expiry_date);
  const maxAcc = input.int(body.max_surfeo_users, { def: 0, min: 0, max: 100000, label: 'Nombre de comptes Surfeo' });
  const q = input.quotaGb(body.surfeo_quota_gb, 'Quota Surfeo');
  const left = Math.max(0, maxSurfeo - (st.surfeoAccountsUsed - (child ? child.max_surfeo_users || 0 : 0)));
  const before = child ? child.max_surfeo_users || 0 : 0;
  if (maxAcc > left && maxAcc > before) throw new Error(`Comptes Surfeo : il vous en reste ${left} à donner.`);
  if (hasQuota(sub.surfeo_quota_gb) && maxAcc > 0) {
    if (q == null) throw new Error('Fixez un quota Surfeo : votre propre enveloppe Surfeo est limitée.');
    const used = child ? quota.getResellerStats(child).surfeoConsumedTotalGb : 0;
    const raised = !child || !(child.surfeo_quota_gb > 0) || q > child.surfeo_quota_gb;
    if (raised && q - used > st.surfeoRemainingGb) {
      throw new Error(`Il vous reste ${ui.size(st.surfeoRemainingGb)} pour Surfeo : ce quota est trop grand.`);
    }
  }
  return { surfeoQuotaGb: q, maxSurfeoUsers: maxAcc, surfeoEnd };
}

/** Quota de données d'un revendeur, dans la limite de l'enveloppe du sous-admin. */
function readDataQuota(sub, body, st, child = null) {
  const q = input.quotaGb(body.data_quota_gb, 'Quota de données');
  if (!hasQuota(sub.data_quota_gb)) return q;
  // 0 ou vide = illimité : le revendeur viderait toute l'enveloppe du sous-admin
  if (q == null) throw new Error('Fixez un quota de données : votre propre enveloppe est limitée.');
  const used = child ? quota.getResellerStats(child).consumedTotalGb : 0;
  const raised = !child || !(child.data_quota_gb > 0) || q > child.data_quota_gb;
  if (raised && q - used > st.remainingGb) {
    throw new Error(`Il vous reste ${ui.size(st.remainingGb)} : ce quota est trop grand.`);
  }
  return q;
}

/**
 * Offre donnée à un revendeur, type par type ou connexion Surfeo par connexion (engine), ou null s'il a
 * un quota commun. common : ce qu'il reste au sous-admin si lui-même a encore un quota commun.
 */
function readOffers(engine, sub, body, nodeId, child, common) {
  const { flag } = engine;
  const change = child && sub[flag] && ([].concat(body[flag] || []).includes('1') || common.none);
  if (!(child ? child[flag] || change : sub[flag])) return null;
  const list = engine.read(body, { nodeId, current: child });
  if (common.none && !list.length) return null;
  // ZiVPN et les lignes « autres » se règlent chez l'admin
  const had = new Map(((child && engine.offersOf(child)) || []).map((o) => [o.key, o]));
  const kept = [...had.values()].filter((o) => o.key.startsWith('#') && !list.some((x) => x.key === o.key))
    .map((o) => ({ key: o.key, name: o.name, quotaGb: o.quotaGb, max: o.max, end: o.end }));
  for (const o of list) if (o.key.startsWith('#') && !had.has(o.key)) throw new Error('Offre indisponible. Rechargez la page.');
  if (sub[flag]) engine.assertGiven(sub, list, child);
  else if (common.leftGb != null) {
    // le sous-admin a encore un quota commun : la somme des lignes doit y tenir
    let ask = 0; let more = false;
    for (const o of list) {
      const was = had.get(o.key);
      if (!o.quotaGb) throw new Error(`Fixez les Go de « ${o.name} » : votre propre enveloppe est limitée.`);
      ask += Math.max(0, o.quotaGb - (was ? was.usedGb : 0));
      if (!was || !was.quotaGb || o.quotaGb > was.quotaGb) more = true;
    }
    if (more && ask > common.leftGb + 1e-6) throw new Error(`Il vous reste ${ui.size(common.leftGb)} en tout : c'est trop.`);
  }
  const all = [...list, ...kept];
  if (!sub[flag] && common.places != null) {
    const sum = all.reduce((a, o) => a + o.max, 0);
    if (sum > common.places && sum > common.before) throw new Error(`Comptes Surfeo : il vous en reste ${common.places} à donner.`);
  }
  return all;
}
const readTypes = (sub, body, nodeId, st, child = null) => readOffers(offers, sub, body, nodeId, child, { leftGb: st.remainingGb });
function readProfiles(sub, body, nodeId, st, child = null) {
  const before = child ? child.max_surfeo_users || 0 : 0;
  return readOffers(offers.surfeo, sub, body, nodeId, child, {
    leftGb: st.surfeoRemainingGb, places: Math.max(0, st.surfeoMaxAccounts - (st.surfeoAccountsUsed - before)), before,
    none: offers.surfeo.fresh(child) // pas encore de Surfeo : rien à convertir
  });
}

/** Serveur d'un revendeur : celui du sous-admin par défaut, sinon un serveur ouvert existant. */
function readNode(sub, body, current = null) {
  const id = input.int(body.node_id, { def: null, min: 1, label: 'Serveur' });
  if (!id) return current || sub.node_id || null;
  const node = db.prepare("SELECT id, status FROM nodes WHERE id = ?").get(id);
  if (!node || (node.status === 'disabled' && node.id !== current)) throw new Error('Serveur indisponible.');
  return node.id;
}

function assertNameFree(username) {
  if (db.prepare('SELECT 1 FROM resellers WHERE username = ? COLLATE NOCASE').get(username)
    || db.prepare('SELECT 1 FROM admins WHERE username = ? COLLATE NOCASE').get(username)) {
    throw new Error(`Le nom « ${username} » est déjà pris.`);
  }
}

function createChild(sub, body) {
  if (sub.status !== 'active') throw new Error('Votre compte est en pause.');
  const username = input.panelUsername(body.username);
  const password = input.panelPassword(body.password);
  assertNameFree(username);
  const st = stats(sub);
  if (sub.child_limit > 0 && st.childCount >= sub.child_limit) {
    throw new Error(`Limite atteinte : ${sub.child_limit} revendeur(s) au maximum.`);
  }
  if (hasQuota(sub.data_quota_gb) && st.remainingGb <= 0) throw new Error('Votre enveloppe de données est épuisée.');
  const nodeId = readNode(sub, body);
  const list = readTypes(sub, body, nodeId, st);
  const quotaGb = list ? null : readDataQuota(sub, body, st);
  const profiles = readProfiles(sub, body, nodeId, st);
  const sfo = profiles ? NO_SURFEO : readSurfeo(sub, body, st);
  if (list && !list.length && !sfo.maxSurfeoUsers && !(profiles || []).length) throw new Error('Activez au moins un type ou une connexion Surfeo.');
  const hash = bcrypt.hashSync(password, 10);
  const info = offers.keepUsed(() => {
    const row = db.prepare(`
      INSERT INTO resellers (username, password_hash, data_quota_gb, max_users, surfeo_quota_gb, max_surfeo_users, surfeo_expiry_date,
                             protocols, expiry_date, notes, node_id, parent_id, is_subadmin)
      VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, 0)
    `).run(
      username, hash, quotaGb,
      input.int(body.max_users, { def: 10, min: 1, max: 100000, label: 'Nombre de clients' }),
      sfo.surfeoQuotaGb, sfo.maxSurfeoUsers, sfo.surfeoEnd,
      input.date(body.expiry_date), `[créé par ${sub.username}]`, nodeId, sub.id
    );
    if (list) offers.save(row.lastInsertRowid, list);
    if (profiles) offers.surfeo.save(row.lastInsertRowid, profiles);
    return row;
  });
  audit.log('reseller', sub.username, 'subadmin_create_reseller', `Revendeur « ${username} » créé par le sous-admin « ${sub.username} »`, sub.id);
  return info.lastInsertRowid;
}

function editChild(sub, child, body) {
  const st = stats(sub);
  const nodeId = readNode(sub, body, child.node_id);
  const list = readTypes(sub, body, nodeId, st, child);
  const quotaGb = list ? null : readDataQuota(sub, body, st, child);
  const profiles = readProfiles(sub, body, nodeId, st, child);
  const sfo = profiles ? NO_SURFEO : readSurfeo(sub, body, st, child);
  const password = input.blank(body.new_password) ? null : input.panelPassword(body.new_password);
  const maxUsers = input.int(body.max_users, { def: child.max_users || 10, min: 1, max: 100000, label: 'Nombre de clients' });
  const end = input.date(body.expiry_date);
  offers.keepUsed(() => {
    db.prepare('UPDATE resellers SET data_quota_gb = ?, max_users = ?, expiry_date = ?, node_id = ?, surfeo_quota_gb = ?, max_surfeo_users = ?, surfeo_expiry_date = ? WHERE id = ?')
      .run(quotaGb, maxUsers, end, nodeId, sfo.surfeoQuotaGb, sfo.maxSurfeoUsers, sfo.surfeoEnd, child.id);
    if (list) offers.save(child.id, list);
    if (profiles) offers.surfeo.save(child.id, profiles);
  });
  if (password) setPassword(child.id, password);
  audit.log('reseller', sub.username, 'subadmin_edit_reseller', `Revendeur « ${child.username} » modifié` + (password ? ' (mot de passe changé)' : ''), sub.id);
  require('../cron/enforcement').afterReport({ resellerIds: [child.id] });
}

/** Nouveau mot de passe d'un revendeur : ses anciens mots de passe importés ne marchent plus. */
function setPassword(resellerId, password) {
  db.prepare('UPDATE resellers SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(password, 10), resellerId);
  db.prepare('DELETE FROM reseller_alt_passwords WHERE reseller_id = ?').run(resellerId);
}

function ownsChild(sub, childId) {
  const r = db.prepare('SELECT * FROM resellers WHERE id = ? AND parent_id = ?').get(childId, sub.id);
  if (!r) throw new Error('Revendeur introuvable.');
  return r;
}

module.exports = { children, stats, createChild, editChild, ownsChild, assertNameFree, setPassword };
