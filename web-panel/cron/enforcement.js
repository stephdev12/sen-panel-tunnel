const db = require('../db/database');
const clientsLib = require('../lib/clients');
const audit = require('../lib/audit');
const quota = require('../lib/quota');
const system = require('../lib/system');
const expiry = require('../lib/expiry');

const SYSTEM_ACTOR = { type: 'system', name: 'système (expiration)' };
const QUOTA_ACTOR = { type: 'system', name: 'système (quota)' };

// A data quota left empty or set to 0 means "unlimited" everywhere in the panel. Treating 0 as
// "0 GB allowed" locked such resellers (and all their clients) on every run.
const hasQuota = (gb) => gb != null && Number(gb) > 0;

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
      audit.log('system', 'système (surveillance)', 'limiter_restart', 'Compteur de consommation (limiter) arrêté : relancé automatiquement', null);
    } catch (e) { console.error('Limiter restart failed:', e.message); }
  }
}

function runEnforcement() {
  ensureLimiterRunning();

  // Demandes d'inscription jamais livrées depuis 30 jours : supprimées
  try { require('../lib/clientLink').purgeOld(); } catch (e) { console.error('purge demandes:', e.message); }

  // Repair any legacy users.db rows broken by ':' in datetime-local expiry strings
  system.healUsersDb();

  // System account expiry one day after the real expiry (see lib/expiry.js toChageDate)
  try {
    const fixed = system.healShadowExpiry();
    if (fixed > 0) console.log(`Expiration système corrigée pour ${fixed} compte(s)`);
  } catch (e) { console.error('healShadowExpiry:', e.message); }

  // --- 1. Reseller-level expiry and simple-client quota cascade (Surfeo excluded) ---
  const resellers = db.prepare('SELECT * FROM resellers').all();
  for (const reseller of resellers) {
    const isExpired = expiry.isExpired(reseller.expiry_date);
    let isQuotaExhausted = false;
    let stats = null;

    if (hasQuota(reseller.data_quota_gb) || hasQuota(reseller.surfeo_quota_gb)) {
      try {
        stats = quota.getResellerStats(reseller);
        if (hasQuota(reseller.data_quota_gb)) {
          isQuotaExhausted = stats.consumedTotalGb >= reseller.data_quota_gb;
        }
      } catch {}
    }

    const shouldLock = isExpired || isQuotaExhausted;

    if (shouldLock && reseller.status === 'active') {
      const reason = isExpired 
        ? `compte expiré le ${reseller.expiry_date}` 
        : `quota de données simple atteint (${stats.consumedTotalGb.toFixed(1)} / ${reseller.data_quota_gb} Go)`;

      db.prepare(`UPDATE resellers SET status = 'locked_expired' WHERE id = ?`).run(reseller.id);
      audit.log('system', 'système (enforcement)', 'reseller_lock_expired',
        `Reseller "${reseller.username}" verrouillé automatiquement (${reason})`, reseller.id);

      const active = db.prepare(`SELECT * FROM clients WHERE reseller_id = ? AND deleted = 0 AND status = 'active'`).all(reseller.id);
      for (const c of active) {
        try {
          clientsLib.lockClient(c.id, SYSTEM_ACTOR);
          db.prepare(`UPDATE clients SET status = 'locked_reseller' WHERE id = ?`).run(c.id);
        } catch (e) { console.error('Erreur verrouillage client', c.id, e.message); }
      }
    }

    if (!shouldLock && reseller.status === 'locked_expired') {
      db.prepare(`UPDATE resellers SET status = 'active' WHERE id = ?`).run(reseller.id);
      audit.log('system', 'système (renouvellement)', 'reseller_unlock',
        `Reseller "${reseller.username}" réactivé automatiquement (quota ou validité renouvelé)`, reseller.id);

      const locked = db.prepare(`SELECT * FROM clients WHERE reseller_id = ? AND deleted = 0 AND status = 'locked_reseller'`).all(reseller.id);
      for (const c of locked) {
        try {
          clientsLib.unlockClient(c.id, SYSTEM_ACTOR);
        } catch (e) { console.error('Erreur déverrouillage client', c.id, e.message); }
      }
    }

    // --- 1b. Reseller-level Surfeo quota enforcement (strictly isolated from simple clients) ---
    if (hasQuota(reseller.surfeo_quota_gb) && stats) {
      const surfeoExhausted = stats.surfeoConsumedTotalGb >= reseller.surfeo_quota_gb;
      if (surfeoExhausted) {
        const activeSurfeo = db.prepare(`SELECT * FROM app_accounts WHERE reseller_id = ? AND state = 'active'`).all(reseller.id);
        for (const a of activeSurfeo) {
          try {
            if (!a.node_id) system.lockSshUser(a.username);
            db.prepare(`UPDATE app_accounts SET state = 'quota_exhausted' WHERE id = ?`).run(a.id);
          } catch (e) { console.error('Erreur verrouillage Surfeo', a.id, e.message); }
        }
      } else {
        const pausedSurfeo = db.prepare(`SELECT * FROM app_accounts WHERE reseller_id = ? AND state = 'quota_exhausted'`).all(reseller.id);
        for (const a of pausedSurfeo) {
          const ownQuota = parseFloat(a.quota_gb) || 0;
          const ownUsedGb = system.appAccountUsageBytes(a) / Math.pow(1024, 3);
          const ownOver = ownQuota > 0 && ownUsedGb >= ownQuota;
          if (!ownOver && !expiry.isExpired(a.expiry_date)) {
            try {
              if (!a.node_id) system.unlockSshUser(a.username);
              db.prepare(`UPDATE app_accounts SET state = 'active' WHERE id = ?`).run(a.id);
            } catch (e) { console.error('Erreur déverrouillage Surfeo', a.id, e.message); }
          }
        }
      }
    }
  }

  // --- 1c. Sub-admin envelope: lock its resellers (and their clients) when its data
  // envelope is exhausted or it expired; unlock them again when it recovers. ---
  try {
    const subadmin = require('../lib/subadmin');
    const subs = db.prepare('SELECT * FROM resellers WHERE is_subadmin = 1').all();
    for (const sub of subs) {
      const st = subadmin.stats(sub);
      const exhausted = hasQuota(sub.data_quota_gb) && st.consumedTotalGb >= sub.data_quota_gb;
      const expired = expiry.isExpired(sub.expiry_date);
      const shouldLock = exhausted || expired || sub.status !== 'active';
      for (const child of subadmin.children(sub.id)) {
        // The child's own reasons (its expiry, its own quota) are checked by step 1: never
        // re-activate a child that step 1 locked for itself (it flipped every 2 minutes and
        // cut all its clients each time).
        const ownLock = expiry.isExpired(child.expiry_date) || (hasQuota(child.data_quota_gb)
          && (st.children.find((k) => k.id === child.id) || { stats: { consumedTotalGb: 0 } }).stats.consumedTotalGb >= child.data_quota_gb);
        if (shouldLock && child.status === 'active') {
          db.prepare("UPDATE resellers SET status = 'locked_expired' WHERE id = ?").run(child.id);
          for (const c of db.prepare("SELECT id FROM clients WHERE reseller_id = ? AND deleted = 0 AND status = 'active'").all(child.id)) {
            try { clientsLib.lockClient(c.id, SYSTEM_ACTOR); db.prepare("UPDATE clients SET status = 'locked_reseller' WHERE id = ?").run(c.id); } catch {}
          }
        } else if (!shouldLock && !ownLock && child.status === 'locked_expired') {
          db.prepare("UPDATE resellers SET status = 'active' WHERE id = ?").run(child.id);
          for (const c of db.prepare("SELECT id FROM clients WHERE reseller_id = ? AND deleted = 0 AND status = 'locked_reseller'").all(child.id)) {
            try { clientsLib.unlockClient(c.id, SYSTEM_ACTOR); } catch {}
          }
        }
      }
    }
  } catch (e) { console.error('Enforcement sous-admin:', e.message); }

  // --- 2. Client-level individual expiry (independent of reseller status) ---
  const activeClients = db.prepare(`SELECT * FROM clients WHERE deleted = 0 AND status = 'active'`).all();
  for (const c of activeClients) {
    if (expiry.isExpired(c.expiry_date)) {
      try {
        clientsLib.lockClient(c.id, SYSTEM_ACTOR);
        db.prepare(`UPDATE clients SET status = 'locked_expired' WHERE id = ?`).run(c.id);
        audit.log('system', 'système (expiration)', 'client_lock_expired',
          `Compte ${c.type.toUpperCase()} "${c.identifier}" verrouillé automatiquement (date d'expiration dépassée le ${c.expiry_date})`, c.reseller_id);
      } catch (e) { console.error('Erreur verrouillage (expiration) client', c.id, e.message); }
    }
  }

  // --- 3. Client-level quota expiry: same "locked_expired" status/counter as date expiry
  // (see quota.js's expiredCount and the "Expired" label in the UI) - a client that has
  // consumed its data quota is just as "expired" from the reseller/admin's point of view as
  // one whose date passed, and should show up the same way instead of silently staying
  // "active" with 100%+ usage and no explanation on the dashboard.
  const activeClientsForQuota = db.prepare(`SELECT * FROM clients WHERE deleted = 0 AND status = 'active' AND quota_gb > 0`).all();
  for (const c of activeClientsForQuota) {
    const usageGb = clientsLib.clientUsageGb(c);
    if (usageGb != null && usageGb >= c.quota_gb) {
      try {
        clientsLib.lockClient(c.id, QUOTA_ACTOR);
        db.prepare(`UPDATE clients SET status = 'locked_expired' WHERE id = ?`).run(c.id);
        audit.log('system', 'système (quota)', 'client_lock_quota',
          `Compte ${c.type.toUpperCase()} "${c.identifier}" verrouillé automatiquement (quota de données atteint : ${usageGb.toFixed(1)} / ${c.quota_gb} Go)`, c.reseller_id);
      } catch (e) { console.error('Erreur verrouillage (quota) client', c.id, e.message); }
    }
  }
}

module.exports = { runEnforcement };
