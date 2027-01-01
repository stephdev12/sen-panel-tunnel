// Sous-admin : un revendeur (is_subadmin = 1) qui peut aussi créer des revendeurs.
// Ses revendeurs ont parent_id = son id. Son enveloppe de données (data_quota_gb) est partagée :
// ses propres clients ET ceux de tous ses revendeurs comptent dedans.
const bcrypt = require('bcryptjs');
const db = require('../db/database');
const quota = require('./quota');
const audit = require('./audit');
const input = require('./input');
const format = require('./format');

const { hasQuota } = quota;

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
    surfeoAllowed: maxSurfeo > 0,
    surfeoMaxAccounts: maxSurfeo,
    surfeoAccountsUsed,
    surfeoAccountsRemaining: Math.max(0, maxSurfeo - surfeoAccountsUsed)
  };
}

/** Comptes et quota Surfeo donnés à un revendeur, dans la limite de l'enveloppe du sous-admin. */
function readSurfeo(sub, body, st, child = null) {
  const maxSurfeo = sub.max_surfeo_users != null ? sub.max_surfeo_users : 0;
  if (maxSurfeo === 0) return { surfeoQuotaGb: null, maxSurfeoUsers: 0 }; // l'admin n'a pas ouvert Surfeo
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
      throw new Error(`Il vous reste ${format.formatDataSize(st.surfeoRemainingGb, 'fr')} pour Surfeo : ce quota est trop grand.`);
    }
  }
  return { surfeoQuotaGb: q, maxSurfeoUsers: maxAcc };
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
    throw new Error(`Il vous reste ${format.formatDataSize(st.remainingGb, 'fr')} : ce quota est trop grand.`);
  }
  return q;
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
  const quotaGb = readDataQuota(sub, body, st);
  const sfo = readSurfeo(sub, body, st);
  const info = db.prepare(`
    INSERT INTO resellers (username, password_hash, data_quota_gb, max_users, surfeo_quota_gb, max_surfeo_users,
                           protocols, expiry_date, notes, node_id, parent_id, is_subadmin)
    VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, 0)
  `).run(
    username, bcrypt.hashSync(password, 10), quotaGb,
    input.int(body.max_users, { def: 10, min: 1, max: 100000, label: 'Nombre de clients' }),
    sfo.surfeoQuotaGb, sfo.maxSurfeoUsers,
    input.date(body.expiry_date), `[créé par ${sub.username}]`, readNode(sub, body), sub.id
  );
  audit.log('reseller', sub.username, 'subadmin_create_reseller', `Revendeur « ${username} » créé par le sous-admin « ${sub.username} »`, sub.id);
  return info.lastInsertRowid;
}

function editChild(sub, child, body) {
  const st = stats(sub);
  const quotaGb = readDataQuota(sub, body, st, child);
  const sfo = readSurfeo(sub, body, st, child);
  const password = input.blank(body.new_password) ? null : input.panelPassword(body.new_password);
  db.prepare('UPDATE resellers SET data_quota_gb = ?, max_users = ?, expiry_date = ?, node_id = ?, surfeo_quota_gb = ?, max_surfeo_users = ? WHERE id = ?')
    .run(quotaGb, input.int(body.max_users, { def: child.max_users, min: 1, max: 100000, label: 'Nombre de clients' }),
      input.date(body.expiry_date), readNode(sub, body, child.node_id), sfo.surfeoQuotaGb, sfo.maxSurfeoUsers, child.id);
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
