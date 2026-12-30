// Inscription sans clé d'activation (comme les applis « ID client » du marché) :
//
//   1. Le client tape le numéro WhatsApp de son revendeur, puis son nom et son numéro :
//      une DEMANDE est créée (table app_registrations). Rien n'est créé sur les serveurs.
//   2. Le revendeur voit la demande dans son espace et LIVRE un forfait sur l'ID d'appareil du
//      client : le compte Surfeo est créé, déjà lié à ce téléphone (pas de clé).
//   3. Le client appuie sur « Actualiser » : son forfait et sa config arrivent.
//
// Changement de téléphone : le client tape son CODE PERSONNEL (donné à l'inscription) et
// retrouve son forfait seul ; ou le revendeur TRANSFÈRE le forfait vers la nouvelle demande.
const crypto = require('crypto');
const db = require('../db/database');
const settings = require('./settings');
const { formatDeviceId, validateDeviceId, generateDeviceIdFromPublicKey } = require('./crockford');

const PENDING_DAYS = 30;
const MAX_PENDING_PER_RESELLER = 300;
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // sans I, L, O, U (pas de confusion)

function fail(code, message, status = 400) {
  const e = new Error(message); e.code = code; e.status = status; return e;
}

// ---------------------------------------------------------------- numéros
/** "+237 6 99 12 34 56", "00237…", "699123456" -> "237699123456" (chiffres, indicatif inclus). */
function normalizePhone(v) {
  let s = String(v || '').trim();
  if (s.startsWith('+')) s = s.slice(1);
  let d = s.replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 9 && /^[62]/.test(d)) d = '237' + d; // numéro camerounais sans indicatif
  return d;
}
function validPhone(d) { return /^\d{8,15}$/.test(d || ''); }

/** Revendeur actif, autorisé à Surfeo, dont le numéro WhatsApp correspond. */
function findResellerByPhone(input) {
  const d = normalizePhone(input);
  if (!validPhone(d)) return null;
  let r = db.prepare('SELECT * FROM resellers WHERE whatsapp = ?').get(d);
  if (!r && d.length >= 9) {
    // tolère un indicatif différent : mêmes 9 derniers chiffres, si un seul revendeur correspond
    const rows = db.prepare("SELECT * FROM resellers WHERE whatsapp LIKE ?").all('%' + d.slice(-9));
    if (rows.length === 1) r = rows[0];
  }
  if (!r || r.status !== 'active') return null;
  if (r.max_surfeo_users != null && r.max_surfeo_users <= 0) return null;
  return r;
}

/** Enregistre le numéro WhatsApp d'un revendeur (unique). '' = retirer. */
function setResellerWhatsapp(resellerId, input) {
  if (!String(input || '').trim()) {
    db.prepare('UPDATE resellers SET whatsapp = NULL WHERE id = ?').run(resellerId);
    return null;
  }
  const d = normalizePhone(input);
  if (!validPhone(d)) throw fail('bad_phone', 'Numéro invalide : indiquez le numéro WhatsApp avec l\'indicatif (ex. +237 6 99 12 34 56).');
  const other = db.prepare('SELECT id FROM resellers WHERE whatsapp = ? AND id != ?').get(d, resellerId);
  if (other) throw fail('phone_taken', 'Ce numéro est déjà utilisé par un autre revendeur.');
  db.prepare('UPDATE resellers SET whatsapp = ? WHERE id = ?').run(d, resellerId);
  return d;
}

// ---------------------------------------------------------------- code personnel
function codeSecret() {
  let s = settings.get('recovery_secret', '');
  if (!s) { s = crypto.randomBytes(32).toString('hex'); settings.set('recovery_secret', s); }
  return s;
}
function newRecoveryCode() {
  const bytes = crypto.randomBytes(8);
  let c = '';
  for (const b of bytes) c += CODE_ALPHABET[b % 32];
  return c.slice(0, 4) + '-' + c.slice(4, 8);
}
function normalizeCode(v) {
  return String(v || '').toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1').replace(/[^0-9A-Z]/g, '');
}
function hashCode(v) {
  return crypto.createHmac('sha256', codeSecret()).update(normalizeCode(v)).digest('hex');
}

// ---------------------------------------------------------------- appareil
/** Vérifie l'ID d'appareil, et qu'il dérive bien de la clé publique envoyée (pas d'usurpation). */
function checkDevice(deviceId, publicKey) {
  const id = formatDeviceId(deviceId);
  if (!validateDeviceId(id)) throw fail('invalid_device_id', 'ID d\'appareil invalide.');
  if (!publicKey) throw fail('missing_public_key', 'Clé de l\'appareil manquante : mettez Surfeo à jour.');
  let der;
  try { der = Buffer.from(String(publicKey), 'base64'); } catch { der = null; }
  if (!der || der.length < 40 || generateDeviceIdFromPublicKey(der) !== id) {
    throw fail('device_mismatch', 'Cet ID ne correspond pas à ce téléphone.', 403);
  }
  return id;
}

/**
 * Forfait utilisable maintenant : actif ou en attente d'activation (créé avec l'ID du téléphone,
 * clé pas encore activée), pas expiré, quota pas épuisé. MÊME règle que les serveurs
 * (/api/node/v1/state) : un compte que le serveur laisse passer n'est jamais « en attente ».
 */
function usable(acc) {
  if (!acc || !(acc.state === 'active' || acc.state === 'pending')) return false;
  if (require('./expiry').isExpired(acc.expiry_date || null, new Date())) return false;
  const q = parseFloat(acc.quota_gb) || 0;
  if (q > 0) {
    let used = 0;
    try { used = require('./system').appAccountUsageBytes(acc); } catch {}
    if (used >= q * 1024 * 1024 * 1024) return false;
  }
  return true;
}

/**
 * Le compte d'un téléphone. Un même ID peut être lié à plusieurs comptes (ID saisi à la création,
 * plusieurs clés activées) : on prend TOUJOURS le même, jamais « au hasard » :
 * un forfait utilisable d'abord, puis le plus récemment lié.
 * -> { account, deviceRecord } ou null
 */
function deviceBinding(deviceId) {
  const rows = db.prepare(`SELECT d.id AS binding_id, d.activated_at AS bound_at, a.*
                           FROM app_account_devices d JOIN app_accounts a ON a.id = d.app_account_id
                           WHERE d.device_id = ? AND a.state != 'deleted'`).all(deviceId);
  if (!rows.length) return null;
  rows.forEach(r => { r._usable = usable(r) ? 1 : 0; });
  rows.sort((x, y) => (y._usable - x._usable)
    || String(y.bound_at || '').localeCompare(String(x.bound_at || ''))
    || (y.binding_id - x.binding_id));
  const best = rows[0];
  return {
    account: db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(best.id),
    deviceRecord: db.prepare('SELECT * FROM app_account_devices WHERE id = ?').get(best.binding_id)
  };
}

function accountOfDevice(deviceId) {
  const b = deviceBinding(deviceId);
  return b ? b.account : null;
}

/** Un téléphone = un forfait : retire ce téléphone de ses AUTRES comptes (leur place se libère). */
function unbindOthers(deviceId, keepAccountId) {
  return db.prepare('DELETE FROM app_account_devices WHERE device_id = ? AND app_account_id != ?')
    .run(deviceId, keepAccountId || 0).changes;
}

function cleanName(v) {
  const n = String(v || '').replace(/\s+/g, ' ').trim();
  if (n.length < 2 || n.length > 40) throw fail('bad_name', 'Indiquez votre nom (2 à 40 caractères).');
  return n;
}

// ---------------------------------------------------------------- inscription (appli)
/**
 * Demande d'un client chez un revendeur. Retourne { linked } si ce téléphone a déjà un compte,
 * sinon { registration, reseller, recoveryCode } (code seulement à la première inscription).
 */
function register({ deviceId, publicKey, resellerPhone, name, whatsapp, platform, appVersion }) {
  const id = checkDevice(deviceId, publicKey);
  const reseller = findResellerByPhone(resellerPhone);
  if (!reseller) throw fail('reseller_not_found', 'Aucun revendeur actif avec ce numéro. Vérifiez-le auprès de votre revendeur.', 404);
  const clientName = cleanName(name);
  const wa = normalizePhone(whatsapp);
  if (!validPhone(wa)) throw fail('bad_phone', 'Votre numéro WhatsApp est invalide.');

  // La demande est TOUJOURS enregistrée chez le revendeur choisi, même si le client a déjà un forfait
  // chez lui (renouvellement) : il la voit et la traite. En attendant, le client garde son forfait.
  const acc = accountOfDevice(id);
  const linked = !!(acc && usable(acc) && acc.reseller_id === reseller.id);

  const existing = db.prepare('SELECT * FROM app_registrations WHERE device_id = ?').get(id);
  let regId, code = null;
  const moved = !!(existing && existing.reseller_id !== reseller.id);
  if (existing) {
    db.prepare(`UPDATE app_registrations SET reseller_id = ?, client_name = ?, client_whatsapp = ?, public_key = ?,
                platform = ?, app_version = ?, last_seen_at = datetime('now') WHERE id = ?`)
      .run(reseller.id, clientName, wa, publicKey, platform || null, appVersion || null, existing.id);
    regId = existing.id;
  } else {
    const pending = db.prepare('SELECT COUNT(*) AS n FROM app_registrations WHERE reseller_id = ?').get(reseller.id).n;
    if (pending >= MAX_PENDING_PER_RESELLER) {
      throw fail('too_many_requests', 'Ce revendeur a trop de demandes en attente. Contactez-le directement.', 429);
    }
    // Renouvellement d'un forfait qui a déjà un code personnel : on garde le même code
    const keepHash = linked && acc.recovery_hash ? acc.recovery_hash : null;
    if (!keepHash) code = newRecoveryCode();
    const info = db.prepare(`INSERT INTO app_registrations (reseller_id, device_id, public_key, client_name, client_whatsapp,
                             recovery_hash, platform, app_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(reseller.id, id, publicKey, clientName, wa, keepHash || hashCode(code), platform || null, appVersion || null);
    regId = info.lastInsertRowid;
  }
  const registration = db.prepare('SELECT * FROM app_registrations WHERE id = ?').get(regId);
  notifyReseller(reseller, registration, { force: !existing || moved, renewal: linked });
  if (linked) return { linked: true, account: acc, reseller, registration, recoveryCode: code };
  return { registration, reseller, recoveryCode: code };
}

// ---------------------------------------------------------------- notifications revendeur
const NOTIFY_EVERY_MIN = 15; // un client qui relance : au plus une notification par quart d'heure

/** Notification sur le téléphone du revendeur (Web Push) : nouvelle demande, ou relance. */
function notifyReseller(reseller, reg, { force = false, renewal = false } = {}) {
  try {
    const last = reg.notified_at ? Date.parse(reg.notified_at.replace(' ', 'T') + 'Z') : 0;
    if (!force && last && Date.now() - last < NOTIFY_EVERY_MIN * 60000) return;
    db.prepare("UPDATE app_registrations SET notified_at = datetime('now') WHERE id = ?").run(reg.id);
    const subs = db.prepare('SELECT * FROM reseller_push_subscriptions WHERE reseller_id = ?').all(reseller.id);
    if (!subs.length) return;
    const push = require('./push');
    const payload = {
      title: renewal ? 'Renouvellement Surfeo' : 'Nouvelle demande Surfeo',
      body: `${reg.client_name} ${renewal ? 'veut renouveler son forfait' : 'attend son forfait'}. ID ${reg.device_id}`,
      url: '/reseller', tag: 'surfeo-req-' + reg.id
    };
    for (const s of subs) {
      Promise.resolve(push.send(s, payload)).then((r) => {
        if (r === 'gone') db.prepare('DELETE FROM reseller_push_subscriptions WHERE id = ?').run(s.id);
      }).catch(() => {});
    }
  } catch (e) { console.warn('[clientLink] notification revendeur :', e.message); }
}

/**
 * Le revendeur a renouvelé (modifié) le forfait d'un client qui avait fait une demande :
 * la demande est traitée (supprimée) ; nom, WhatsApp et code personnel passent sur le compte.
 */
function settleRequestsFor(accountId, resellerId) {
  const acc = db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(accountId);
  if (!acc) return 0;
  const regs = db.prepare(`SELECT r.* FROM app_registrations r JOIN app_account_devices d ON d.device_id = r.device_id
                           WHERE d.app_account_id = ? AND r.reseller_id = ?`).all(accountId, resellerId);
  for (const r of regs) {
    db.prepare(`UPDATE app_accounts SET client_name = COALESCE(client_name, ?), client_whatsapp = COALESCE(client_whatsapp, ?),
                recovery_hash = COALESCE(recovery_hash, ?) WHERE id = ?`).run(r.client_name, r.client_whatsapp, r.recovery_hash, accountId);
    db.prepare('DELETE FROM app_registrations WHERE id = ?').run(r.id);
  }
  return regs.length;
}

/** Demande en attente d'un appareil (avec son revendeur), ou null. */
function registrationOfDevice(deviceId) {
  return db.prepare(`SELECT r.*, s.username AS reseller_name, s.whatsapp AS reseller_whatsapp
                     FROM app_registrations r JOIN resellers s ON s.id = r.reseller_id
                     WHERE r.device_id = ?`).get(deviceId) || null;
}

function touchRegistration(id) {
  db.prepare("UPDATE app_registrations SET last_seen_at = datetime('now') WHERE id = ?").run(id);
}

// ---------------------------------------------------------------- récupération (appli)
/** Code personnel tapé sur un nouveau téléphone : le compte (ou la demande) passe sur cet appareil. */
function recover({ code, deviceId, publicKey, platform, appVersion }) {
  const id = checkDevice(deviceId, publicKey);
  if (normalizeCode(code).length !== 8) throw fail('invalid_code', 'Code personnel invalide (8 caractères, ex. K7Q2-M9XD).');
  const h = hashCode(code);

  const acc = db.prepare('SELECT * FROM app_accounts WHERE recovery_hash = ?').get(h);
  if (acc) {
    const mine = db.prepare('SELECT 1 FROM app_account_devices WHERE app_account_id = ? AND device_id = ?').get(acc.id, id);
    db.transaction(() => {
      // Changement de téléphone : l'ancien appareil est retiré (sa place se libère)
      db.prepare('DELETE FROM app_account_devices WHERE app_account_id = ? AND device_id != ?').run(acc.id, id);
      unbindOthers(id, acc.id);
      if (!mine) {
        db.prepare(`INSERT INTO app_account_devices (app_account_id, device_id, device_platform, app_version, public_key, activated_at, last_active_at)
                    VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))`)
          .run(acc.id, id, platform || 'unknown', appVersion || '1.0.0', publicKey);
      } else {
        db.prepare('UPDATE app_account_devices SET public_key = ? WHERE device_id = ? AND app_account_id = ?').run(publicKey, id, acc.id);
      }
      db.prepare("UPDATE app_accounts SET public_key = ?, device_id = ?, config_rev = config_rev + 1, last_active_at = datetime('now') WHERE id = ?")
        .run(publicKey, id, acc.id);
      db.prepare('DELETE FROM app_registrations WHERE device_id = ?').run(id);
    })();
    return { account: db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(acc.id) };
  }

  const reg = db.prepare('SELECT * FROM app_registrations WHERE recovery_hash = ?').get(h);
  if (reg) {
    db.transaction(() => {
      db.prepare('DELETE FROM app_registrations WHERE device_id = ? AND id != ?').run(id, reg.id);
      db.prepare(`UPDATE app_registrations SET device_id = ?, public_key = ?, platform = ?, app_version = ?,
                  last_seen_at = datetime('now') WHERE id = ?`).run(id, publicKey, platform || null, appVersion || null, reg.id);
    })();
    return { registration: registrationOfDevice(id) };
  }
  throw fail('invalid_code', 'Code personnel inconnu.', 404);
}

// ---------------------------------------------------------------- côté revendeur
function pendingFor(resellerId) {
  return db.prepare('SELECT * FROM app_registrations WHERE reseller_id = ? ORDER BY created_at DESC').all(resellerId);
}

function ownRegistration(reseller, regId) {
  const reg = db.prepare('SELECT * FROM app_registrations WHERE id = ? AND reseller_id = ?').get(regId, reseller.id);
  if (!reg) throw fail('not_found', 'Demande introuvable (déjà livrée ou supprimée ?).', 404);
  return reg;
}

function deleteRegistration(reseller, regId) {
  const reg = ownRegistration(reseller, regId);
  db.prepare('DELETE FROM app_registrations WHERE id = ?').run(reg.id);
  return reg;
}

function expiryInDays(days) {
  const d = new Date(Date.now() + days * 86400000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Nom d'utilisateur libre sur le serveur, tiré du nom du client (ex. "Aminata K." -> "AminataK417"). */
function makeUsername(clientName, nodeId) {
  const surfeo = require('./surfeo');
  const base = String(clientName || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
  let stem = /^[a-zA-Z]/.test(base) ? base : 'c' + base;
  if (stem.length < 3) stem = (stem + 'client').slice(0, 6);
  for (let i = 0; i < 25; i++) {
    const u = (stem + String(100 + crypto.randomInt(900))).slice(0, 32);
    try { surfeo.assertNameFree(u, nodeId); return u; } catch { /* essai suivant */ }
  }
  throw fail('no_username', 'Impossible de trouver un nom libre pour ce client.');
}

/**
 * Livre un forfait sur la demande : crée le compte Surfeo déjà lié au téléphone du client.
 * opts = { profile, quotaGb, days, maxDevices }  (profile : ligne connection_profiles vérifiée)
 */
function deliver(reseller, regId, { profile, quotaGb, days, maxDevices }) {
  const quota = require('./quota');
  const surfeo = require('./surfeo');
  const system = require('./system');
  const relays = require('./relays');
  const reg = ownRegistration(reseller, regId);
  if (reseller.status !== 'active') throw fail('locked', 'Votre compte est verrouillé : livraison impossible.');
  if (!profile) throw fail('bad_profile', 'Choisissez un profil de connexion.');
  const nDays = parseInt(days, 10);
  if (!(nDays >= 1 && nDays <= 3650)) throw fail('bad_days', 'Durée invalide (1 à 3650 jours).');
  const q = quotaGb === '' || quotaGb == null ? 0 : (parseFloat(quotaGb) || 0);
  if (q < 0) throw fail('bad_quota', 'Quota invalide.');
  const maxDev = Math.max(1, Math.min(10, parseInt(maxDevices, 10) || 1));
  quota.assertCanCreateSurfeoAccount(reseller, q);

  const nodeId = reseller.node_id || null;
  surfeo.assertProfileFits(profile, nodeId);
  const username = makeUsername(reg.client_name, nodeId);
  const password = system.randomPassword(16);
  const expiryDate = expiryInDays(nDays);

  // V2Ray : place sur un host (hosts du revendeur ou relais partagés) ; refus si tout est plein
  let relayHost = null;
  if (profile.type === 'v2ray') {
    const pick = relays.relayForDevice({ relay_host: null }, { isNew: true, resellerId: reseller.id });
    if (pick.full) throw fail('relays_full', 'Tous vos hosts sont pleins : ajoutez un host avant de livrer.');
    relayHost = pick.host || null;
  }
  if (!nodeId) {
    system.createSshUser({ username, password, expiryDate, maxConnections: maxDev, quotaGb: q > 0 ? q : null });
  }

  const statusToken = crypto.randomBytes(16).toString('hex');
  const accountId = db.transaction(() => {
    const info = db.prepare(`
      INSERT INTO app_accounts (username, type, profile_id, device_id, public_key, state, quota_gb, expiry_date, password,
                                reseller_id, max_devices, status_token, node_id, activated_at, client_name, client_whatsapp, recovery_hash)
      VALUES (?, 'ssh', ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?)
    `).run(username, profile.id, reg.device_id, reg.public_key, q, expiryDate, password, reseller.id, maxDev, statusToken,
      nodeId, reg.client_name, reg.client_whatsapp, reg.recovery_hash);
    unbindOthers(reg.device_id, info.lastInsertRowid); // ce téléphone n'utilise plus que ce forfait
    db.prepare(`INSERT INTO app_account_devices (app_account_id, device_id, device_platform, app_version, public_key, relay_host, activated_at, last_active_at)
                VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`)
      .run(info.lastInsertRowid, reg.device_id, reg.platform || 'unknown', reg.app_version || '1.0.0', reg.public_key, relayHost);
    db.prepare('DELETE FROM app_registrations WHERE id = ?').run(reg.id);
    return info.lastInsertRowid;
  })();
  return db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(accountId);
}

/** Transfère un forfait existant du revendeur vers le téléphone de cette demande (nouveau téléphone). */
function transfer(reseller, regId, accountId) {
  const reg = ownRegistration(reseller, regId);
  const acc = db.prepare('SELECT * FROM app_accounts WHERE id = ? AND reseller_id = ?').get(accountId, reseller.id);
  if (!acc) throw fail('not_found', 'Forfait introuvable.', 404);
  db.transaction(() => {
    db.prepare('DELETE FROM app_account_devices WHERE app_account_id = ?').run(acc.id);
    unbindOthers(reg.device_id, acc.id);
    db.prepare(`INSERT INTO app_account_devices (app_account_id, device_id, device_platform, app_version, public_key, activated_at, last_active_at)
                VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))`)
      .run(acc.id, reg.device_id, reg.platform || 'unknown', reg.app_version || '1.0.0', reg.public_key);
    db.prepare(`UPDATE app_accounts SET device_id = ?, public_key = ?, client_name = ?, client_whatsapp = ?, recovery_hash = ?,
                state = CASE WHEN state = 'pending' THEN 'active' ELSE state END,
                activated_at = COALESCE(activated_at, datetime('now')), config_rev = config_rev + 1 WHERE id = ?`)
      .run(reg.device_id, reg.public_key, reg.client_name, reg.client_whatsapp, reg.recovery_hash, acc.id);
    db.prepare('DELETE FROM app_registrations WHERE id = ?').run(reg.id);
  })();
  return db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(acc.id);
}

/** Demandes jamais livrées depuis 30 jours (et sans visite) : supprimées. */
function purgeOld() {
  return db.prepare(`DELETE FROM app_registrations WHERE created_at < datetime('now', ?) AND last_seen_at < datetime('now', '-7 days')`)
    .run(`-${PENDING_DAYS} days`).changes;
}

module.exports = {
  normalizePhone, validPhone, findResellerByPhone, setResellerWhatsapp,
  normalizeCode, hashCode, register, registrationOfDevice, touchRegistration, recover,
  usable, deviceBinding, accountOfDevice, unbindOthers, notifyReseller, settleRequestsFor,
  pendingFor, deleteRegistration, deliver, transfer, purgeOld, PENDING_DAYS
};
