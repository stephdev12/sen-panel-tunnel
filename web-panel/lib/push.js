// Web Push for the public client status page (/client/:token).
//
// A client opts in on the page; the browser gives a push subscription that is stored in
// push_subscriptions. cron/pushAlerts.js then sends two alerts per subscription:
// "little data left" (LOW_PCT used) and "data used up" (100 %). Both re-arm when the
// usage drops again (reset, recharge, bigger quota).
//
// VAPID keys are generated once and kept in db/vapid.json (like db/server_key.pem).
const fs = require('fs');
const path = require('path');
const config = require('../config');

let webpush = null;
try { webpush = require('web-push'); } catch { /* dependency not installed yet: feature off */ }

const KEY_FILE = path.join(__dirname, '../db/vapid.json');
const LOW_PCT = 80; // "il reste 20 %"

let keys = null;
function init() {
  if (!webpush) return null;
  if (keys) return keys;
  try {
    keys = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
  } catch {
    keys = webpush.generateVAPIDKeys();
    try { fs.writeFileSync(KEY_FILE, JSON.stringify(keys), { mode: 0o600 }); } catch (e) { console.error('VAPID :', e.message); }
  }
  // VAPID "subject": the panel's address (no personal e-mail needed)
  const host = String(config.DOMAIN || 'localhost').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  webpush.setVapidDetails(`https://${host}`, keys.publicKey, keys.privateKey);
  return keys;
}

function available() { return !!init(); }
function publicKey() { const k = init(); return k ? k.publicKey : null; }

/** Sends one notification. Returns 'ok', 'gone' (subscription expired: delete it) or 'error'. */
async function send(sub, payload) {
  if (!init()) return 'error';
  try {
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      JSON.stringify(payload),
      { TTL: 24 * 3600, urgency: 'high' }
    );
    return 'ok';
  } catch (e) {
    if (e && (e.statusCode === 404 || e.statusCode === 410)) return 'gone';
    console.error('Push :', e && (e.statusCode || e.message));
    return 'error';
  }
}

// Le panel envoie une requête à l'adresse donnée par le navigateur : on n'accepte que les vrais
// services de notification, sinon n'importe qui pourrait faire appeler une adresse de son choix.
const PUSH_HOSTS = /(^|\.)(googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/i;

/** Abonnement envoyé par la page -> { endpoint, p256dh, auth }, ou null s'il est invalide. */
function cleanSubscription(sub) {
  if (!sub || typeof sub.endpoint !== 'string' || sub.endpoint.length > 1000 || !sub.keys) return null;
  const { p256dh, auth } = sub.keys;
  const key = /^[A-Za-z0-9_=-]+$/;
  if (typeof p256dh !== 'string' || typeof auth !== 'string' || p256dh.length > 200 || auth.length > 100 || !key.test(p256dh) || !key.test(auth)) return null;
  try { const u = new URL(sub.endpoint); if (u.protocol !== 'https:' || u.port || !PUSH_HOSTS.test(u.hostname)) return null; } catch { return null; }
  return { endpoint: sub.endpoint, p256dh, auth };
}

module.exports = { available, publicKey, send, cleanSubscription, LOW_PCT };
