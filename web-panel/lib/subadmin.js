// Sub-admin: a reseller (is_subadmin = 1) whose only extra power is creating resellers.
// Its resellers have parent_id = the sub-admin's id. The sub-admin has a data envelope
// (data_quota_gb); the consumption of all its resellers' clients counts against it.
const bcrypt = require('bcryptjs');
const db = require('../db/database');
const quota = require('./quota');
const audit = require('./audit');

function children(subId) {
  return db.prepare('SELECT * FROM resellers WHERE parent_id = ? ORDER BY username COLLATE NOCASE').all(subId);
}

/** Envelope figures for a sub-admin: consumed = sum of its resellers' consumed totals. */
function stats(sub) {
  const kids = children(sub.id);
  let consumed = 0;
  let surfeoConsumed = 0;
  let surfeoAccountsUsed = 0;
  const list = kids.map((r) => {
    const st = quota.getResellerStats(r);
    consumed += st.consumedTotalGb;
    surfeoConsumed += st.surfeoConsumedTotalGb || 0;
    surfeoAccountsUsed += r.max_surfeo_users || 0;  // accounts handed to children (allocation)
    return { ...r, stats: st };
  });
  const consumedTotalGb = Math.max(0, consumed + (sub.consumed_quota_gb || 0));
  const remainingGb = sub.data_quota_gb != null ? Math.max(0, sub.data_quota_gb - consumedTotalGb) : null;
  const surfeoConsumedTotalGb = Math.max(0, surfeoConsumed + (sub.surfeo_consumed_quota_gb || 0));
  const surfeoRemainingGb = sub.surfeo_quota_gb != null ? Math.max(0, sub.surfeo_quota_gb - surfeoConsumedTotalGb) : null;
  const maxSurfeo = sub.max_surfeo_users != null ? sub.max_surfeo_users : 0;
  const surfeoAccountsRemaining = maxSurfeo > 0 ? Math.max(0, maxSurfeo - surfeoAccountsUsed) : (maxSurfeo === 0 ? 0 : null);
  return {
    children: list,
    childCount: kids.length,
    activeChildren: kids.filter((r) => r.status === 'active').length,
    consumedTotalGb,
    remainingGb,
    onlineTotal: list.reduce((a, r) => a + r.stats.onlineClientCount, 0),
    clientTotal: list.reduce((a, r) => a + r.stats.activeClientCount, 0),
    surfeoConsumedTotalGb,
    surfeoRemainingGb,
    surfeoAllowed: maxSurfeo !== 0,            // the admin let this sub-admin resell Surfeo
    surfeoMaxAccounts: maxSurfeo,              // 0 = none, null = unlimited
    surfeoAccountsUsed,
    surfeoAccountsRemaining
  };
}

/** Validates the Surfeo allowance the sub-admin gives a child (0/null when not reselling Surfeo). */
function readSurfeo(sub, body, st, excludeAccounts = 0) {
  const maxSurfeo = sub.max_surfeo_users != null ? sub.max_surfeo_users : 0;
  if (maxSurfeo === 0) return { surfeoQuotaGb: 0, maxSurfeoUsers: 0 }; // admin did not allow Surfeo
  const maxAcc = body.max_surfeo_users === '' || body.max_surfeo_users == null ? 0 : (parseInt(body.max_surfeo_users, 10) || 0);
  const quota = body.surfeo_quota_gb === '' || body.surfeo_quota_gb == null ? null : parseFloat(body.surfeo_quota_gb);
  if (maxAcc < 0) throw new Error('Nombre de comptes Surfeo invalide.');
  if (maxSurfeo > 0) {
    const used = (st.surfeoAccountsUsed || 0) - excludeAccounts;
    if (used + maxAcc > maxSurfeo) {
      throw new Error(`Comptes Surfeo : il vous reste ${Math.max(0, maxSurfeo - used)} compte(s) à répartir.`);
    }
  }
  if (sub.surfeo_quota_gb != null) {
    if (maxAcc > 0 && quota == null) throw new Error('Fixez un quota Surfeo (pas d\'illimité).');
    if (quota != null && quota > 0) {
      const rem = st.surfeoRemainingGb != null ? st.surfeoRemainingGb : sub.surfeo_quota_gb;
      if (quota > rem) throw new Error(`Quota Surfeo demandé (${quota} Go) supérieur à votre enveloppe restante (${rem.toFixed(1)} Go).`);
    }
  }
  return { surfeoQuotaGb: quota, maxSurfeoUsers: maxAcc };
}

function assertCanCreate(sub, { quotaGb }) {
  if (sub.status !== 'active') throw new Error('Votre compte est verrouillé.');
  const st = stats(sub);
  if (sub.child_limit > 0 && st.childCount >= sub.child_limit) {
    throw new Error(`Limite atteinte : vous pouvez créer au maximum ${sub.child_limit} revendeur(s).`);
  }
  if (sub.data_quota_gb != null) {
    if (st.remainingGb <= 0) throw new Error('Votre enveloppe de données est épuisée.');
    if (quotaGb != null && quotaGb > 0 && quotaGb > st.remainingGb) {
      throw new Error(`Quota demandé (${quotaGb} Go) supérieur à votre enveloppe restante (${st.remainingGb.toFixed(1)} Go).`);
    }
    // A reseller with an unlimited quota would uncap the sub-admin's envelope.
    if (quotaGb == null) throw new Error('Vous devez fixer un quota de données (pas d\'illimité).');
  }
}

function createChild(sub, body) {
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!username || !password) throw new Error('Nom d\'utilisateur et mot de passe requis.');
  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) throw new Error('Nom d\'utilisateur invalide (3-32 caractères).');
  if (db.prepare('SELECT 1 FROM resellers WHERE username = ?').get(username)) {
    throw new Error(`Le revendeur « ${username} » existe déjà.`);
  }
  if (db.prepare('SELECT 1 FROM admins WHERE username = ?').get(username)) {
    throw new Error('Ce nom est réservé.');
  }
  const quotaGb = body.data_quota_gb === '' || body.data_quota_gb == null ? null : parseFloat(body.data_quota_gb);
  assertCanCreate(sub, { quotaGb });
  const sfo = readSurfeo(sub, body, stats(sub));

  const nodeId = body.node_id ? (parseInt(body.node_id, 10) || null) : (sub.node_id || null);
  const info = db.prepare(`
    INSERT INTO resellers (username, password_hash, data_quota_gb, max_users, surfeo_quota_gb, max_surfeo_users,
                           protocols, expiry_date, notes, node_id, parent_id, is_subadmin)
    VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, 0)
  `).run(
    username, bcrypt.hashSync(password, 10),
    quotaGb,
    parseInt(body.max_users, 10) || 10,
    sfo.surfeoQuotaGb,
    sfo.maxSurfeoUsers,
    body.expiry_date || null,
    `[créé par ${sub.username}]`,
    nodeId,
    sub.id
  );
  audit.log('reseller', sub.username, 'subadmin_create_reseller', `Sous-admin « ${sub.username} » a créé le revendeur « ${username} »`, info.lastInsertRowid);
  return info.lastInsertRowid;
}

function ownsChild(sub, childId) {
  const r = db.prepare('SELECT * FROM resellers WHERE id = ? AND parent_id = ?').get(childId, sub.id);
  if (!r) throw new Error('Revendeur introuvable ou non autorisé.');
  return r;
}

module.exports = { children, stats, assertCanCreate, createChild, ownsChild, readSurfeo };
