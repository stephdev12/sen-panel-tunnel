// Verrouillage d'un revendeur et de ses clients, au même endroit pour tout le panel.
//
// Règle : quand un revendeur est mis en pause, seuls ses clients ACTIFS passent en
// « locked_reseller ». Quand il est réactivé, seuls ceux-là reviennent. Un client verrouillé
// individuellement ou expiré n'est donc jamais réactivé par erreur.
const db = require('../db/database');
const audit = require('./audit');

const REASONS = {
  expired: 'validité terminée',
  quota: 'enveloppe de données épuisée',
  parent: 'compte du sous-admin en pause',
  manual: 'verrouillé à la main'
};

const hasQuota = (gb) => gb != null && Number(gb) > 0;

function pauseClients(resellerId) {
  const clients = require('./clients');
  let n = 0;
  for (const c of db.prepare("SELECT * FROM clients WHERE reseller_id = ? AND deleted = 0 AND status = 'active'").all(resellerId)) {
    try { clients.setStatus(c, 'locked_reseller'); n += 1; } catch (e) { console.error('Pause client', c.id, e.message); }
  }
  return n;
}

function resumeClients(resellerId) {
  const clients = require('./clients');
  const blocked = require('./offers').blocker(db.prepare('SELECT * FROM resellers WHERE id = ?').get(resellerId));
  let n = 0;
  for (const c of db.prepare("SELECT * FROM clients WHERE reseller_id = ? AND deleted = 0 AND status = 'locked_reseller'").all(resellerId)) {
    if (blocked(c)) continue; // son type est épuisé ou terminé : il attend la recharge
    // expiré ou quota épuisé pendant la pause : reste bloqué, mais avec la bonne raison
    try { const s = clients.ownStatus(c); clients.setStatus(c, s); if (s === 'active') n += 1; } catch (e) { console.error('Reprise client', c.id, e.message); }
  }
  return n;
}

/** status : 'locked_manual' (par une personne) ou 'locked_expired' (automatique). */
function lockReseller(reseller, status, reason, actor) {
  db.prepare('UPDATE resellers SET status = ?, lock_reason = ? WHERE id = ?').run(status, reason, reseller.id);
  const n = pauseClients(reseller.id);
  const a = actor || { type: 'system', name: 'système' };
  audit.log(a.type, a.name, 'reseller_lock', `Revendeur « ${reseller.username} » en pause (${REASONS[reason] || reason}), ${n} client(s) coupé(s)`, reseller.id);
  if (reseller.is_subadmin) {
    for (const child of db.prepare("SELECT * FROM resellers WHERE parent_id = ? AND status = 'active'").all(reseller.id)) {
      lockReseller(child, 'locked_expired', 'parent', a);
    }
  }
}

function unlockReseller(reseller, actor) {
  db.prepare("UPDATE resellers SET status = 'active', lock_reason = NULL WHERE id = ?").run(reseller.id);
  const n = resumeClients(reseller.id);
  const a = actor || { type: 'system', name: 'système' };
  audit.log(a.type, a.name, 'reseller_unlock', `Revendeur « ${reseller.username} » réactivé, ${n} client(s) remis en service`, reseller.id);
  if (reseller.is_subadmin) {
    for (const child of db.prepare("SELECT * FROM resellers WHERE parent_id = ? AND status = 'locked_expired'").all(reseller.id)) {
      if (!reasonToLock(child, { ignoreParent: true })) unlockReseller(child, a);
    }
  }
}

/** Raison automatique de mettre ce revendeur en pause, ou null. */
function reasonToLock(reseller, { ignoreParent = false } = {}) {
  if (require('./expiry').isExpired(reseller.expiry_date)) return 'expired';
  if (hasQuota(reseller.data_quota_gb) && require('./quota').envelope(reseller).consumedGb >= reseller.data_quota_gb) return 'quota';
  if (!ignoreParent && reseller.parent_id) {
    const parent = db.prepare('SELECT status FROM resellers WHERE id = ?').get(reseller.parent_id);
    if (parent && parent.status !== 'active') return 'parent';
  }
  return null;
}

/** Met l'état d'un revendeur en accord avec sa date, son quota et son sous-admin. */
function syncReseller(reseller) {
  const reason = reasonToLock(reseller);
  if (reason && reseller.status === 'active') lockReseller(reseller, 'locked_expired', reason);
  else if (!reason && reseller.status === 'locked_expired') unlockReseller(reseller);
  else if (reason && reseller.status === 'locked_expired' && reseller.lock_reason !== reason) {
    db.prepare('UPDATE resellers SET lock_reason = ? WHERE id = ?').run(reason, reseller.id);
  }
}

/** Bouton « Mettre en pause / Réactiver » (admin ou sous-admin). */
function toggleReseller(reseller, actor) {
  if (reseller.status === 'active') { lockReseller(reseller, 'locked_manual', 'manual', actor); return 'locked'; }
  const reason = reasonToLock(reseller);
  if (reason === 'expired') throw new Error('Ce compte est arrivé à sa date de fin : changez d\'abord la date.');
  if (reason === 'quota') throw new Error('Son enveloppe de données est épuisée : augmentez-la ou remettez la consommation à zéro.');
  if (reason === 'parent') throw new Error('Son sous-admin est en pause : réactivez d\'abord le sous-admin.');
  unlockReseller(reseller, actor);
  return 'active';
}

/** Supprime un revendeur, ses clients et ses comptes Surfeo, sans perdre la consommation. */
function deleteReseller(reseller, actor) {
  if (reseller.is_subadmin) {
    const n = db.prepare('SELECT COUNT(*) AS n FROM resellers WHERE parent_id = ?').get(reseller.id).n;
    if (n > 0) throw new Error(`Ce sous-admin gère encore ${n} revendeur(s) : supprimez-les ou rattachez-les d'abord.`);
  }
  const clients = require('./clients');
  const surfeo = require('./surfeo');
  for (const c of db.prepare('SELECT id FROM clients WHERE reseller_id = ? AND deleted = 0').all(reseller.id)) {
    try { clients.deleteClient(c.id, actor); } catch (e) { console.error('Suppression client', c.id, e.message); }
  }
  for (const a of db.prepare('SELECT * FROM app_accounts WHERE reseller_id = ?').all(reseller.id)) {
    try { surfeo.deleteAccount(a); } catch (e) { console.error('Suppression compte Surfeo', a.id, e.message); }
  }
  // Ce qu'il a consommé reste compté dans l'enveloppe de son sous-admin
  const fresh = db.prepare('SELECT * FROM resellers WHERE id = ?').get(reseller.id);
  if (fresh && fresh.parent_id) bankToParent(fresh);
  require('./offers').keepUsed(() => db.prepare('DELETE FROM resellers WHERE id = ?').run(reseller.id));
}

/** Ajoute la consommation affichée d'un revendeur à celle de son sous-admin (avant remise à zéro ou suppression). */
function bankToParent(child, { data = true, app = true } = {}) {
  if (!child.parent_id) return;
  const st = require('./quota').getResellerStats(child);
  if (data && st.consumedTotalGb > 0) {
    db.prepare('UPDATE resellers SET children_consumed_gb = children_consumed_gb + ? WHERE id = ?').run(st.consumedTotalGb, child.parent_id);
  }
  if (app && st.surfeoConsumedTotalGb > 0) {
    db.prepare('UPDATE resellers SET children_surfeo_consumed_gb = children_surfeo_consumed_gb + ? WHERE id = ?').run(st.surfeoConsumedTotalGb, child.parent_id);
  }
}

module.exports = { REASONS, hasQuota, lockReseller, unlockReseller, reasonToLock, syncReseller, toggleReseller, deleteReseller, bankToParent };
