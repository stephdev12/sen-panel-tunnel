// Data alerts for clients who turned them on from their status page (lib/push.js).
// Runs every 2 minutes with the enforcement job.
const db = require('../db/database');
const push = require('../lib/push');
const usage = require('../lib/usage');

function fmt(b) {
  if (b >= 1024 ** 3) return (b / 1024 ** 3).toFixed(1) + ' Go';
  return Math.round(b / 1024 ** 2) + ' Mo';
}

let running = false;
async function runPushAlerts() {
  if (running || !push.available()) return;
  running = true;
  try {
    const subs = db.prepare('SELECT * FROM push_subscriptions').all();
    const setFlags = db.prepare('UPDATE push_subscriptions SET notified_low = ?, notified_empty = ? WHERE id = ?');
    const drop = db.prepare('DELETE FROM push_subscriptions WHERE id = ?');
    for (const s of subs) {
      const row = s.owner_kind === 'app'
        ? db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(s.owner_id)
        : db.prepare('SELECT * FROM clients WHERE id = ? AND deleted = 0').get(s.owner_id);
      if (!row) { drop.run(s.id); continue; } // account deleted
      const quotaBytes = row.quota_gb > 0 ? row.quota_gb * 1024 ** 3 : 0;
      if (!quotaBytes) continue; // unlimited: nothing to announce
      const used = s.owner_kind === 'app' ? usage.appBytes(row) : usage.clientBytes(row);
      const pct = used / quotaBytes * 100;
      const left = Math.max(0, quotaBytes - used);
      const url = '/client/' + row.status_token;

      // Re-arm when usage went back down (reset, recharge, bigger quota)
      let low = s.notified_low; let empty = s.notified_empty;
      if (pct < push.LOW_PCT) { low = 0; empty = 0; }
      else if (pct < 100) empty = 0;

      let payload = null;
      if (pct >= 100 && !empty) {
        payload = { title: 'Données épuisées', body: `Vos ${fmt(quotaBytes)} sont consommés. Contactez votre revendeur pour recharger.`, url, tag: 'data' };
        empty = 1; low = 1;
      } else if (pct >= push.LOW_PCT && pct < 100 && !low) {
        payload = { title: 'Il vous reste peu de données', body: `Plus que ${fmt(left)} sur ${fmt(quotaBytes)}. Pensez à recharger.`, url, tag: 'data' };
        low = 1;
      }

      if (payload) {
        const r = await push.send(s, payload);
        if (r === 'gone') { drop.run(s.id); continue; }
        if (r !== 'ok') continue; // retried at the next run
      }
      if (low !== s.notified_low || empty !== s.notified_empty) setFlags.run(low, empty, s.id);
    }
  } catch (e) {
    console.error('Alertes push :', e.message);
  } finally {
    running = false;
  }
}

module.exports = { runPushAlerts };
