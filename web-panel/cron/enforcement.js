// Application des dates de fin et des quotas.
//  - runEnforcement() : passage complet toutes les 2 minutes
//  - afterReport()    : tout de suite après le rapport d'un serveur, pour les comptes concernés
const db = require('../db/database');
const clientsLib = require('../lib/clients');
const audit = require('../lib/audit');
const quota = require('../lib/quota');
const system = require('../lib/system');
const surfeo = require('../lib/surfeo');
const locks = require('../lib/locks');
const offers = require('../lib/offers');

// Watchdog: the limiter writes every <user>.usage file. If it is stopped, all usage and
// quota figures freeze, so bring it back (the panel runs as root).
function ensureLimiterRunning() {
  const { execFileSync } = require('child_process');
  try {
    execFileSync('systemctl', ['is-active', '--quiet', 'novaxtunnel-limiter'], { stdio: 'ignore' });
    // Active but no heartbeat for 5 minutes: the loop is stuck, restart it.
    const hb = require('../lib/systemInfo').getLimiterHeartbeat();
    if (hb && hb.ageSec > 300) {
      execFileSync('systemctl', ['restart', '--no-block', 'novaxtunnel-limiter'], { stdio: 'ignore' });
      audit.log('system', 'système (surveillance)', 'limiter_restart', `Compteur de consommation bloqué (aucun comptage depuis ${hb.ageSec} s) : relancé`, null);
    }
  } catch {
    try {
      execFileSync('systemctl', ['reset-failed', 'novaxtunnel-limiter'], { stdio: 'ignore' });
      execFileSync('systemctl', ['start', '--no-block', 'novaxtunnel-limiter'], { stdio: 'ignore' });
      audit.log('system', 'système (surveillance)', 'limiter_restart', 'Compteur de consommation arrêté : relancé automatiquement', null);
    } catch (e) { console.error('Limiter restart failed:', e.message); }
  }
}

/** Offre Surfeo d'un revendeur : épuisée ou terminée -> comptes Surfeo en pause ; rechargée -> remis en service. */
function enforceSurfeoEnvelope(reseller, stats) {
  const own = stats.surfeo.blocked; // 'quota' | 'expired' | null
  // Un revendeur suit aussi l'enveloppe Surfeo de son sous-admin
  const parent = reseller.parent_id ? db.prepare('SELECT surfeo_paused FROM resellers WHERE id = ?').get(reseller.parent_id) : null;
  const paused = !!own || !!(parent && parent.surfeo_paused);
  if (paused !== !!reseller.surfeo_paused) {
    db.prepare('UPDATE resellers SET surfeo_paused = ? WHERE id = ?').run(paused ? 1 : 0, reseller.id);
    audit.log('system', 'système (quota)', paused ? 'surfeo_pause' : 'surfeo_resume',
      paused ? `Offre Surfeo de « ${reseller.username} » ${own === 'expired' ? 'terminée' : 'épuisée'} : ses comptes Surfeo sont en pause`
        : `Offre Surfeo de « ${reseller.username} » rechargée : ses comptes Surfeo sont remis en service`, reseller.id);
  }
  if (paused) {
    for (const a of db.prepare("SELECT * FROM app_accounts WHERE reseller_id = ? AND state = 'active'").all(reseller.id)) {
      surfeo.local(a, () => system.lockSshUser(a.username));
      db.prepare("UPDATE app_accounts SET state = 'quota_exhausted' WHERE id = ?").run(a.id);
    }
  } else {
    for (const a of db.prepare("SELECT id FROM app_accounts WHERE reseller_id = ? AND state = 'quota_exhausted'").all(reseller.id)) surfeo.reactivate(a.id);
  }
}

/** Date de fin, quotas (commun ou par type) et offre Surfeo d'un revendeur. */
function enforceReseller(id) {
  const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(id);
  if (!reseller) return;
  locks.syncReseller(reseller);
  const fresh = db.prepare('SELECT * FROM resellers WHERE id = ?').get(id);
  offers.enforce(fresh);
  enforceSurfeoEnvelope(fresh, quota.getResellerStats(fresh, { withOffers: false }));
}

/** Les sous-admins d'abord : leurs revendeurs suivent leur état dans le même passage. */
function resellerIds(only) {
  const rows = db.prepare('SELECT id, parent_id, is_subadmin FROM resellers').all();
  const keep = only ? new Set(only) : null;
  if (keep) for (const r of rows) if (keep.has(r.id) && r.parent_id) keep.add(r.parent_id);
  return rows.filter((r) => !keep || keep.has(r.id)).sort((a, b) => b.is_subadmin - a.is_subadmin).map((r) => r.id);
}

const attempt = (what, fn) => { try { fn(); } catch (e) { console.error(`Enforcement (${what}):`, e.message); } };

/** Juste après un rapport : un quota dépassé coupe l'accès à la synchro suivante (≤ 30 s au lieu de 2 min). */
function afterReport({ clientIds = [], resellerIds: touched = [] }) {
  for (const id of clientIds) {
    attempt('client ' + id, () => {
      const c = db.prepare("SELECT * FROM clients WHERE id = ? AND deleted = 0 AND status = 'active'").get(id);
      if (c) clientsLib.enforceClient(c);
    });
  }
  for (const id of resellerIds(touched)) attempt('revendeur ' + id, () => enforceReseller(id));
}

function runEnforcement() {
  ensureLimiterRunning();

  // Demandes d'inscription jamais livrées depuis 30 jours : supprimées
  attempt('demandes', () => require('../lib/clientLink').purgeOld());
  attempt('trafic en attente', () => db.prepare("DELETE FROM usage_forward WHERE created_at < datetime('now', '-3 days')").run());

  // Repair any legacy users.db rows broken by ':' in datetime-local expiry strings
  attempt('users.db', () => system.healUsersDb());
  // System account expiry one day after the real expiry (see lib/expiry.js toChageDate)
  attempt('expiration système', () => {
    const fixed = system.healShadowExpiry();
    if (fixed > 0) console.log(`Expiration système corrigée pour ${fixed} compte(s)`);
  });

  for (const id of resellerIds()) attempt('revendeur ' + id, () => enforceReseller(id));
  for (const c of db.prepare("SELECT * FROM clients WHERE deleted = 0 AND status = 'active'").all()) {
    attempt('client ' + c.id, () => clientsLib.enforceClient(c));
  }
}

module.exports = { runEnforcement, afterReport };
