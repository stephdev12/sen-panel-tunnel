const express = require('express');
const db = require('../db/database');
const system = require('../lib/system');
const expiry = require('../lib/expiry');
const { validateDeviceId, formatDeviceId } = require('../lib/crockford');
const { hashActivationKey, normalizeKey } = require('../lib/activationKey');
const { signResponse, verifyDeviceRequest } = require('../lib/appSecurity');

const router = express.Router();

// Version of the config sent to the app = profile version + CONFIG_SCHEMA. Raising
// CONFIG_SCHEMA makes every installed app download its config again (e.g. when a new
// field such as ssh.parallel is added), without touching the profiles.
const CONFIG_SCHEMA = 100;
// + révision des relais : ajouter/retirer un host (admin ou revendeur) fait recharger la config.
function cfgVersion(profile, appAccount) {
  return (parseInt(profile && profile.version, 10) || 1) + CONFIG_SCHEMA + require('../lib/settings').relaysRev()
    + ((appAccount && parseInt(appAccount.config_rev, 10)) || 0);
}

// Rate limiting state for activation attempts (IP and DeviceId -> { count, resetAt })
const rateLimitMap = new Map();
// Nettoyage régulier : sans lui la liste grossit sans fin (une entrée par IP et par appareil)
setInterval(() => {
  const now = Date.now();
  for (const [k, e] of rateLimitMap) if (e.resetAt < now) rateLimitMap.delete(k);
}, 5 * 60 * 1000).unref();

function checkRateLimit(key, maxAttempts = 10, windowMs = 10 * 60 * 1000) {
  const now = Date.now();
  let entry = rateLimitMap.get(key);
  if (!entry || entry.resetAt < now) {
    entry = { count: 1, resetAt: now + windowMs };
    rateLimitMap.set(key, entry);
    return { limited: false };
  }
  entry.count++;
  if (entry.count > maxAttempts) {
    const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
    return { limited: true, retryAfter };
  }
  return { limited: false };
}

/**
 * Helper to get subscription status and details safely.
 */
function buildSubscriptionInfo(appAccount) {
  try {
    let userEntry = {};
    if (!appAccount.node_id) try {
      const usersDb = system.readUsersDb();
      userEntry = usersDb.find((u) => u.username && u.username.toLowerCase() === (appAccount.username || '').toLowerCase()) || {};
    } catch (dbErr) {
      console.warn('[AppApi] Could not read users.db:', dbErr.message);
    }

    const usedBytes = require('../lib/system').appAccountUsageBytes(appAccount);
    const quotaGb = parseFloat(userEntry.bandwidthGb) || parseFloat(appAccount.quota_gb) || 0;
    const quotaBytes = quotaGb > 0 ? Math.round(quotaGb * 1024 * 1024 * 1024) : 0; // 0 = unlimited

    const expireDate = userEntry.expireDate || appAccount.expiry_date || null;
    const now = new Date();
    const isExpired = expiry.isExpired(expireDate, now);

    let isQuotaExhausted = false;
    if (quotaBytes > 0 && usedBytes >= quotaBytes) {
      isQuotaExhausted = true;
    }

    // État annoncé à l'appli : le vrai, calculé maintenant. « pending » (lié au téléphone, clé jamais
    // tapée) passe sur les serveurs : pour le client, son forfait est actif.
    let state = appAccount.state || 'active';
    if (['active', 'pending', 'quota_exhausted', 'expired'].includes(state)) {
      if (isExpired || state === 'expired') state = 'expired';
      else if (isQuotaExhausted) state = 'quota_exhausted';
      // Il lui reste du quota : c'est l'enveloppe de son revendeur qui est vide, pas son forfait
      else if (!require('../lib/surfeo').isUsable(appAccount)) state = 'locked_temporarily';
      else state = 'active';
    }

    // Count active sessions safely
    let activeSessions = 0;
    try {
      activeSessions = appAccount.node_id
        ? require('../lib/surfeo').onlineDevices(appAccount) // reported by its server's agent
        : (system.getOnlineSshCounts().get(appAccount.username) || 0);
    } catch {
      activeSessions = 0;
    }

    return {
      state,
      quotaBytes,
      usedBytes,
      expiresAt: expiry.toApiIso(expireDate),
      activeSessions,
      serverTime: now.toISOString()
    };
  } catch (err) {
    console.error('[AppApi] buildSubscriptionInfo error:', err);
    // Jamais un forfait vide : l'appli le garderait à la place du vrai
    const q = parseFloat(appAccount.quota_gb) || 0;
    return {
      state: appAccount.state === 'pending' ? 'active' : (appAccount.state || 'active'),
      quotaBytes: q > 0 ? Math.round(q * 1024 ** 3) : 0,
      usedBytes: parseInt(appAccount.usage_bytes, 10) || 0,
      expiresAt: expiry.toApiIso(appAccount.expiry_date || null),
      activeSessions: 0,
      serverTime: new Date().toISOString()
    };
  }
}

/**
 * Helper to build config payload for the app safely.
 */
function buildConfigPayload(profile, appAccount, assignedRelay) {
  let userEntry = {};
  if (!appAccount.node_id) try {
    const usersDb = system.readUsersDb();
    userEntry = usersDb.find((u) => u.username && u.username.toLowerCase() === (appAccount.username || '').toLowerCase()) || {};
  } catch (dbErr) {
    console.warn('[AppApi] Could not read users.db for config:', dbErr.message);
  }

  let parsedParams = {};
  try {
    parsedParams = JSON.parse(profile.params || '{}');
  } catch {
    parsedParams = {};
  }

  if (profile.type === 'v2ray') {
    // Xray user created on the account's server by its agent (/api/node/v1/state, kind "xray")
    const surfeo = require('../lib/surfeo');
    const protocol = surfeo.V2RAY_PROTOCOLS.includes(parsedParams.protocol) ? parsedParams.protocol : 'vless';
    const address = parsedParams.address || '127.0.0.1';
    return {
      type: 'v2ray',
      configVersion: cfgVersion(profile, appAccount),
      v2ray: {
        protocol,
        address,
        port: parseInt(parsedParams.port, 10) || 443,
        tls: Boolean(parsedParams.tls),
        sni: parsedParams.sni || null,
        // Répartition stricte (panel) : si l'appareil est assigné à un relais précis, on n'envoie
        // QUE celui-là (pas de rotation) pour tenir la limite d'appareils par relais. Sinon :
        // host principal du profil + hosts de secours + relais PARTAGÉS (rotation classique).
        host: assignedRelay || parsedParams.host || address,
        hosts: assignedRelay
          ? [assignedRelay]
          : [...new Set([...surfeo.v2rayHosts(parsedParams), ...require('../lib/settings').v2rayRelays()])],
        // mux (Surfeo 2.2+) : flux par connexion WebSocket (moins de connexions vers le relais).
        // Réglable depuis le panel (0 = désactivé) ; coupe-circuit sans nouvelle version de l'appli.
        mux: Number.isFinite(parsedParams.mux) ? parsedParams.mux : 8,
        path: parsedParams.path || surfeo.V2RAY_PATHS[protocol],
        id: surfeo.v2rayUuid(appAccount),
        method: surfeo.SS_METHOD,
        // self-signed server certificate: Xray 26 accepts it only when pinned (allowInsecure removed)
        pinnedPeerCertSha256: surfeo.v2rayPin(parsedParams, appAccount.node_id || surfeo.v2rayNodeFor(profile)) || null,
        // Surfeo 2.1+: accept any certificate (TLS done by the app itself), e.g. a decoy SNI in
        // front of a Google Cloud Run relay. Older apps ignore it and use the pin above.
        allowInsecure: Boolean(parsedParams.insecure),
        // VLESS + proxy + payload (Surfeo 2.1+): proxy to connect to, payload sent first
        proxy: parsedParams.proxy && parsedParams.proxy.host ? parsedParams.proxy : null,
        payload: parsedParams.payload || null,
        dns: Array.isArray(parsedParams.dns) ? parsedParams.dns : ['1.1.1.1', '8.8.8.8']
      }
    };
  }

  if (profile.type === 'ssh') {
    return {
      type: 'ssh',
      configVersion: cfgVersion(profile, appAccount),
      ssh: {
        host: parsedParams.host || '127.0.0.1',
        port: parseInt(parsedParams.port, 10) || 80,
        tls: Boolean(parsedParams.tls),
        sni: parsedParams.sni || null,
        username: appAccount.username,
        password: userEntry.password || appAccount.password || '',
        payload: parsedParams.payload || `GET ${process.env.WS_PATH || '/sen'} HTTP/1.1[crlf]Host: [host][crlf]Upgrade: websocket[crlf]Connection: Upgrade[crlf]User-Agent: [ua][crlf][crlf]`,
        proxy: parsedParams.proxy || { enabled: false, host: null, port: null },
        udpgwPort: parseInt(parsedParams.udpgwPort, 10) || 7300,
        dns: Array.isArray(parsedParams.dns) ? parsedParams.dns : ['1.1.1.1', '8.8.8.8'],
        // parallel SSH sessions the app may open (server limit raised to match)
        parallel: require('../lib/surfeo').parallelFor(appAccount)
      }
    };
  } else {
    return {
      type: 'udp',
      configVersion: cfgVersion(profile, appAccount),
      udp: {
        server: parsedParams.server || '127.0.0.1',
        port: parseInt(parsedParams.port, 10) || 7300,
        auth: userEntry.password || parsedParams.auth || '',
        window: parseInt(parsedParams.window, 10) || 2,
        resolver: parsedParams.resolver || '127.0.0.1:7300',
        boostSlowdns: Boolean(parsedParams.boostSlowdns),
        dnsForward: Boolean(parsedParams.dnsForward)
      }
    };
  }
}

// -------------------------------------------------------------
// GET /api/app/v1/meta
// Public: returns server metadata and min app version
// -------------------------------------------------------------
router.get('/meta', (req, res) => {
  try {
    const meta = {
      minAppVersion: '1.0.0',
      latestAppVersion: '1.0.0',
      maintenance: false,
      message: '',
      serverTime: new Date().toISOString()
    };
    const jsonStr = JSON.stringify(meta);
    try {
      res.setHeader('X-Server-Signature', signResponse(jsonStr));
    } catch {}
    return res.json(meta);
  } catch (err) {
    return res.status(500).json({ error: 'server_error', message: err.message });
  }
});

// -------------------------------------------------------------
// GET /api/app/v1/servers
// Public: returns active servers directory for app client sync
// -------------------------------------------------------------
router.get('/servers', (req, res) => {
  try {
    let rows = [];
    try {
      rows = db.prepare('SELECT * FROM servers WHERE is_active = 1 ORDER BY is_master DESC, id ASC').all();
    } catch {}

    const serverMap = {};
    for (const s of rows) {
      serverMap[s.code.toUpperCase()] = {
        name: s.name,
        api: [s.api_url],
        isMaster: Boolean(s.is_master)
      };
    }

    // Servers converted into this master: their old panel is stopped, every request for
    // their codes (keys NVX1-<CODE>-…, devices pinned to them) is answered here.
    try {
      const master = rows.find((r) => r.is_master) || rows[0];
      const masterUrl = master ? master.api_url : 'https://panel.senstudio.space:2045';
      for (const n of db.prepare("SELECT name, server_code FROM nodes WHERE import_done = 1 AND server_code IS NOT NULL AND server_code != '' UNION ALL SELECT name, server_code FROM retired_nodes WHERE server_code IS NOT NULL AND server_code != ''").all()) {
        const code = String(n.server_code).toUpperCase();
        if (master && code === String(master.code).toUpperCase()) continue;
        serverMap[code] = { name: (serverMap[code] && serverMap[code].name) || n.name, api: [masterUrl], isMaster: false };
      }
    } catch {}

    // Default master server if empty
    if (Object.keys(serverMap).length === 0) {
      serverMap['SEN'] = {
        name: 'Serveur Principal SEN',
        api: ['https://panel.senstudio.space:2045'],
        isMaster: true
      };
    }

    const payload = {
      version: 1,
      servers: serverMap,
      serverTime: new Date().toISOString()
    };
    const jsonStr = JSON.stringify(payload);
    try {
      res.setHeader('X-Server-Signature', signResponse(jsonStr));
    } catch {}
    return res.json(payload);
  } catch (err) {
    return res.status(500).json({ error: 'server_error', message: err.message });
  }
});

// -------------------------------------------------------------
// POST /api/app/v1/activate
// Activates key and binds device public key (Multi-device support with max_devices quota)
// -------------------------------------------------------------
// -------------------------------------------------------------
// Inscription sans clé : le client se lie à son revendeur (numéro WhatsApp), le revendeur
// livre un forfait sur l'ID du téléphone. Voir lib/clientLink.js.
// -------------------------------------------------------------
function resellerInfo(appAccount) {
  if (!appAccount || !appAccount.reseller_id) return { clientName: appAccount && appAccount.client_name || null };
  const r = db.prepare('SELECT username, whatsapp FROM resellers WHERE id = ?').get(appAccount.reseller_id);
  return { clientName: appAccount.client_name || null, reseller: r ? { name: r.username, whatsapp: r.whatsapp || null } : null };
}

function sendSigned(res, payload, status = 200) {
  const jsonStr = JSON.stringify(payload);
  try { res.setHeader('X-Server-Signature', signResponse(jsonStr)); } catch {}
  return res.status(status).json(payload);
}

/** Forfait + config d'un compte, comme la réponse de /activate (appareil déjà lié). */
function accountPayload(appAccount, deviceId) {
  let profile = appAccount.profile_id ? db.prepare('SELECT * FROM connection_profiles WHERE id = ?').get(appAccount.profile_id) : null;
  if (!profile) profile = db.prepare('SELECT * FROM connection_profiles WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
  if (!profile) throw Object.assign(new Error('Aucun profil de connexion actif configuré sur le serveur.'), { code: 'profile_missing', status: 500 });
  const device = db.prepare('SELECT * FROM app_account_devices WHERE device_id = ? AND app_account_id = ?').get(deviceId, appAccount.id);
  const relay = profile.type === 'v2ray'
    ? require('../lib/relays').relayForDevice(device || null, { resellerId: appAccount.reseller_id })
    : { host: null };
  return {
    subscription: buildSubscriptionInfo(appAccount),
    config: buildConfigPayload(profile, appAccount, relay.host || null),
    configVersion: cfgVersion(profile, appAccount),
    ...resellerInfo(appAccount)
  };
}

function awaitingPayload(reg, extra = {}) {
  return {
    subscription: { state: 'awaiting', quotaBytes: 0, usedBytes: 0, expiresAt: null, activeSessions: 0, serverTime: new Date().toISOString() },
    config: null,
    configVersion: 0,
    clientName: reg.client_name,
    reseller: { name: reg.reseller_name, whatsapp: reg.reseller_whatsapp || null },
    ...extra
  };
}

function linkError(res, e) {
  if (e && e.code && e.status !== 500) return res.status(e.status || 400).json({ error: e.code, message: e.message });
  console.error('[AppApi] inscription :', e);
  return res.status(500).json({ error: 'server_error', message: e.message });
}

/**
 * /status d'un téléphone inscrit chez un revendeur. « En attente » seulement s'il n'a AUCUN forfait :
 * l'appli enregistre la réponse, donc annoncer « en attente » à un client qui a déjà un forfait
 * (renouvellement demandé, quota fini, revendeur en pause) effaçait ce forfait de son téléphone.
 */
function awaitingStatus(req, res, next) {
  try {
    const link = require('../lib/clientLink');
    const id = String(req.headers['x-device-id'] || '').trim();
    if (!id) return next();
    const reg = link.registrationOfDevice(id);
    if (!reg) return next();
    const cur = link.accountOfDevice(id);
    if (cur && cur.state !== 'revoked') { req.registration = reg; return next(); }
    if (reg.public_key) {
      const auth = verifyDeviceRequest(req, reg.public_key);
      if (!auth.valid) return res.status(401).json({ error: 'bad_signature', message: auth.error || 'Signature invalide.' });
    }
    link.touchRegistration(reg.id);
    const p = awaitingPayload(reg);
    // noAccount (Surfeo 2.3.1+) : réponse sûre, ce téléphone n'a aucun forfait sur ce panel
    const ancien = db.prepare("SELECT 1 FROM app_accounts WHERE device_id = ? AND state NOT IN ('revoked', 'deleted')").get(formatDeviceId(id));
    return sendSigned(res, { ...p.subscription, noAccount: !ancien, configVersion: 0, minAppVersion: '1.0.0', clientName: p.clientName, reseller: p.reseller });
  } catch (e) { return next(); }
}

// GET /api/app/v1/reseller-lookup?phone=...  -> nom du revendeur (confirmation avant inscription)
router.get('/reseller-lookup', (req, res) => {
  const ip = req.ip || 'unknown';
  const lim = checkRateLimit(`lookup:${ip}`, 30);
  if (lim.limited) { res.setHeader('Retry-After', lim.retryAfter); return res.status(429).json({ error: 'rate_limited', message: `Trop d'essais. Réessayez dans ${lim.retryAfter}s.` }); }
  const r = require('../lib/clientLink').findResellerByPhone(req.query.phone);
  if (!r) return res.status(404).json({ error: 'reseller_not_found', message: 'Aucun revendeur actif avec ce numéro.' });
  return sendSigned(res, { reseller: { name: r.username, whatsapp: r.whatsapp } });
});

// POST /api/app/v1/register { deviceId, publicKey, resellerPhone, name, whatsapp, platform, appVersion }
router.post('/register', express.json(), (req, res) => {
  try {
    const ip = req.ip || 'unknown';
    const b = req.body || {};
    const lim = checkRateLimit(`register:${ip}`, 10);
    const limDev = checkRateLimit(`register-dev:${b.deviceId || ''}`, 10);
    if (lim.limited || limDev.limited) return res.status(429).json({ error: 'rate_limited', message: 'Trop d\'essais. Réessayez dans quelques minutes.' });
    const link = require('../lib/clientLink');
    const r = link.register({ deviceId: b.deviceId, publicKey: b.publicKey, resellerPhone: b.resellerPhone, name: b.name,
      whatsapp: b.whatsapp, platform: b.platform, appVersion: b.appVersion });
    if (r.linked) {
      const payload = accountPayload(r.account, String(b.deviceId).trim());
      if (r.recoveryCode) payload.recoveryCode = r.recoveryCode;
      return sendSigned(res, payload);
    }
    const reg = link.registrationOfDevice(r.registration.device_id);
    return sendSigned(res, awaitingPayload(reg, { recoveryCode: r.recoveryCode }));
  } catch (e) { return linkError(res, e); }
});

// POST /api/app/v1/recover { code, deviceId, publicKey, platform, appVersion }  (nouveau téléphone)
router.post('/recover', express.json(), (req, res) => {
  try {
    const ip = req.ip || 'unknown';
    const b = req.body || {};
    const lim = checkRateLimit(`recover:${ip}`, 8);
    const limDev = checkRateLimit(`recover-dev:${b.deviceId || ''}`, 8);
    if (lim.limited || limDev.limited) return res.status(429).json({ error: 'rate_limited', message: 'Trop d\'essais. Réessayez dans quelques minutes.' });
    const link = require('../lib/clientLink');
    const r = link.recover({ code: b.code, deviceId: b.deviceId, publicKey: b.publicKey, platform: b.platform, appVersion: b.appVersion });
    if (r.account) return sendSigned(res, accountPayload(r.account, String(b.deviceId).trim()));
    return sendSigned(res, awaitingPayload(r.registration));
  } catch (e) { return linkError(res, e); }
});

router.post('/activate', express.json(), (req, res) => {
  try {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    const rawKey = req.body.key || req.body.activation_key || req.body.activationKey;
    const rawDeviceId = req.body.deviceId || req.body.device_id || req.headers['x-device-id'];
    const { publicKey, appVersion, lang, platform } = req.body;

    if (!rawKey || !rawDeviceId) {
      return res.status(400).json({ error: 'invalid_key', message: 'Clé ou ID appareil manquant.' });
    }

    const key = String(rawKey).trim();
    const cleanDeviceId = String(rawDeviceId).trim();
    if (cleanDeviceId.length < 3) {
      return res.status(400).json({ error: 'invalid_device_id', message: 'Format d\'ID appareil invalide.' });
    }

    // Rate limit check
    const ipLimit = checkRateLimit(`ip:${ip}`);
    const devLimit = checkRateLimit(`dev:${cleanDeviceId}`);
    if (ipLimit.limited || devLimit.limited) {
      const retryAfter = Math.max(ipLimit.retryAfter || 0, devLimit.retryAfter || 0);
      res.setHeader('Retry-After', retryAfter);
      return res.status(429).json({ error: 'rate_limited', message: `Trop d'essais. Réessayez dans ${retryAfter}s.` });
    }

    // Find key by hash
    const keyHash = hashActivationKey(key);
    let keyRecord = db.prepare('SELECT * FROM activation_keys WHERE key_hash = ?').get(keyHash);
    if (!keyRecord) {
      // Keys created by an old panel imported into this one were hashed with its own secret
      const norm = String(key).trim().toUpperCase();
      for (const n of db.prepare('SELECT key_secret FROM nodes WHERE key_secret IS NOT NULL UNION SELECT key_secret FROM retired_nodes WHERE key_secret IS NOT NULL').all()) {
        const h = require('crypto').createHmac('sha256', n.key_secret).update(norm).digest('hex');
        keyRecord = db.prepare('SELECT * FROM activation_keys WHERE key_hash = ?').get(h);
        if (keyRecord) break;
      }
    }
    if (!keyRecord) {
      return res.status(400).json({ error: 'invalid_key', message: 'Clé d\'activation inconnue ou incorrecte.' });
    }

    if (keyRecord.status === 'revoked') {
      return res.status(410).json({ error: 'expired_or_revoked', message: 'Cette clé a été révoquée.' });
    }

    // Fetch target app_account
    const appAccount = db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(keyRecord.app_account_id);
    if (!appAccount) {
      return res.status(404).json({ error: 'account_not_found', message: 'Compte associé introuvable.' });
    }

    if (appAccount.state === 'revoked' || appAccount.state === 'deleted') {
      return res.status(410).json({ error: 'expired_or_revoked', message: 'Compte révoqué ou supprimé.' });
    }

    const maxDevices = parseInt(appAccount.max_devices, 10) || 2;
    const devPlatform = String(platform || req.headers['x-device-platform'] || 'unknown').toLowerCase();

    // Check if this device is already registered for this account
    const existingDevice = db.prepare(
      'SELECT * FROM app_account_devices WHERE app_account_id = ? AND device_id = ?'
    ).get(appAccount.id, cleanDeviceId);

    const relaysLib = require('../lib/relays');
    let assignedRelay = null;
    // Les hosts ne concernent que les profils V2Ray (un appareil SSH n'occupe aucune place)
    const relayOn = (() => {
      const p = appAccount.profile_id ? db.prepare('SELECT type FROM connection_profiles WHERE id = ?').get(appAccount.profile_id)
        : db.prepare('SELECT type FROM connection_profiles WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
      return !!(p && p.type === 'v2ray');
    })();

    if (!existingDevice) {
      // Check current device count
      const deviceCount = db.prepare(
        'SELECT COUNT(*) AS count FROM app_account_devices WHERE app_account_id = ?'
      ).get(appAccount.id).count;

      if (deviceCount >= maxDevices) {
        return res.status(403).json({
          error: 'max_devices_reached',
          message: `Limite maximale d'appareils atteinte (${deviceCount}/${maxDevices} autorisés). Dissociez un appareil depuis le panneau ou contactez le support.`
        });
      }

      // Répartition par host (V2Ray seulement) : hosts du revendeur s'il en a, sinon relais
      // partagés. Refuser un NOUVEL appareil si tous les hosts sont pleins.
      if (relayOn) {
        const pick = relaysLib.relayForDevice({ relay_host: null }, { isNew: true, resellerId: appAccount.reseller_id });
        if (pick.full) {
          return res.status(503).json({
            error: 'relays_full',
            message: pick.own
              ? 'Tous les hosts de votre revendeur sont pleins. Contactez-le pour qu\'il ajoute un host.'
              : 'Réseau saturé : tous les relais sont pleins. Réessayez plus tard ou contactez votre revendeur.'
          });
        }
        assignedRelay = pick.host || null;
      }

      // Register new device (avec son relais assigné)
      db.prepare(`
        INSERT INTO app_account_devices (app_account_id, device_id, device_platform, app_version, relay_host, public_key, activated_at, last_active_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      `).run(appAccount.id, cleanDeviceId, devPlatform, appVersion || '1.0.0', assignedRelay, publicKey || null);
    } else {
      // Existing device: update timestamps and platform
      db.prepare(`
        UPDATE app_account_devices
        SET last_active_at = datetime('now'), app_version = ?, device_platform = ?, public_key = COALESCE(NULLIF(?, ''), public_key)
        WHERE id = ?
      `).run(appVersion || '1.0.0', devPlatform, publicKey || '', existingDevice.id);
      // Garde son host, ou en réattribue un si le sien a été retiré (jamais sans host)
      if (relayOn) {
        assignedRelay = relaysLib.relayForDevice(
          db.prepare('SELECT * FROM app_account_devices WHERE id = ?').get(existingDevice.id),
          { resellerId: appAccount.reseller_id }
        ).host || null;
      }
    }

    // Update account state and keys
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE app_accounts
      SET public_key = COALESCE(NULLIF(?, ''), public_key), state = 'active', activated_at = COALESCE(activated_at, ?), last_active_at = ?, app_version = ?
      WHERE id = ?
    `).run(publicKey || '', now, now, appVersion || '1.0.0', appAccount.id);
    appAccount.state = 'active';

    // Un téléphone = un forfait : la clé activée remplace les autres forfaits liés à ce téléphone,
    // et sa demande éventuelle chez un revendeur n'a plus lieu d'être.
    try {
      require('../lib/clientLink').unbindOthers(cleanDeviceId, appAccount.id);
      db.prepare('DELETE FROM app_registrations WHERE device_id = ?').run(cleanDeviceId);
    } catch (e) { console.warn('[AppApi] activate: nettoyage liaisons :', e.message); }

    db.prepare(`
      UPDATE activation_keys
      SET status = 'used'
      WHERE id = ?
    `).run(keyRecord.id);

    // Fetch connection profile
    let profile = null;
    if (appAccount.profile_id) {
      profile = db.prepare('SELECT * FROM connection_profiles WHERE id = ?').get(appAccount.profile_id);
    }
    if (!profile) {
      profile = db.prepare('SELECT * FROM connection_profiles WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
    }
    if (!profile) {
      return res.status(500).json({ error: 'profile_missing', message: 'Aucun profil de connexion actif configuré sur le serveur.' });
    }

    const subscription = buildSubscriptionInfo(appAccount);
    const configObj = buildConfigPayload(profile, appAccount, assignedRelay);

    const responsePayload = {
      subscription,
      config: configObj,
      configVersion: cfgVersion(profile, appAccount)
    };

    const jsonStr = JSON.stringify(responsePayload);
    try {
      res.setHeader('X-Server-Signature', signResponse(jsonStr));
    } catch {}
    return res.json(responsePayload);
  } catch (err) {
    console.error('[AppApi] /activate unexpected error:', err);
    return res.status(500).json({
      error: 'server_error',
      message: `Erreur interne serveur: ${err.message}`
    });
  }
});

// -------------------------------------------------------------
// Middleware: Authenticate active device request
// -------------------------------------------------------------
function requireDeviceAuth(req, res, next) {
  try {
    const deviceIdHeader = req.headers['x-device-id'];
    if (!deviceIdHeader) {
      return res.status(401).json({ error: 'missing_device_id', message: 'En-tête X-Device-Id manquant.' });
    }

    const cleanDeviceId = String(deviceIdHeader).trim();

    // 1. Look up in app_account_devices table
    // (un ID lié à plusieurs comptes -> toujours le même : forfait utilisable, sinon le plus récent)
    let appAccount = null;
    const binding = require('../lib/clientLink').deviceBinding(cleanDeviceId);
    const deviceRecord = binding ? binding.deviceRecord : null;
    if (deviceRecord) {
      appAccount = binding.account;
      db.prepare("UPDATE app_account_devices SET last_active_at = datetime('now') WHERE id = ?").run(deviceRecord.id);
    } else {
      // Fallback for legacy Crockford device_id in app_accounts
      const formattedId = formatDeviceId(cleanDeviceId);
      appAccount = db.prepare('SELECT * FROM app_accounts WHERE device_id = ? ORDER BY id DESC').get(formattedId);
    }

    if (!appAccount) {
      return res.status(404).json({ error: 'account_not_found', message: 'Appareil non enregistré ou dissocié.' });
    }

    if (appAccount.state === 'revoked' || appAccount.state === 'deleted') {
      return res.status(410).json({ error: 'expired_or_revoked', message: 'Ce forfait a été révoqué ou supprimé.' });
    }

    // Signature : clé de CET appareil (plusieurs appareils par compte), sinon celle du compte
    const devicePk = (deviceRecord && deviceRecord.public_key) || appAccount.public_key;
    if (devicePk) {
      const auth = verifyDeviceRequest(req, devicePk);
      if (!auth.valid) {
        return res.status(401).json({ error: 'bad_signature', message: auth.error || 'Signature invalide.' });
      }
    }

    req.appAccount = appAccount;
    req.deviceRecord = deviceRecord || null;
    next();
  } catch (err) {
    console.error('[AppApi] requireDeviceAuth error:', err);
    return res.status(500).json({ error: 'server_error', message: err.message });
  }
}

// -------------------------------------------------------------
// GET /api/app/v1/status
// Polled every 15 seconds during active VPN session
// -------------------------------------------------------------
router.get('/status', awaitingStatus, requireDeviceAuth, (req, res) => {
  try {
    const appAccount = req.appAccount;
    const now = new Date().toISOString();

    // Update last active timestamp
    db.prepare('UPDATE app_accounts SET last_active_at = ? WHERE id = ?').run(now, appAccount.id);

    let profile = null;
    if (appAccount.profile_id) {
      profile = db.prepare('SELECT * FROM connection_profiles WHERE id = ?').get(appAccount.profile_id);
    }
    // même choix que /config, sinon la version annoncée ne correspond jamais et l'appli recharge sans fin
    if (!profile) profile = db.prepare('SELECT * FROM connection_profiles WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
    const subscription = buildSubscriptionInfo(appAccount);
    if (req.registration) require('../lib/clientLink').touchRegistration(req.registration.id);

    const responsePayload = {
      ...subscription,
      renewalRequested: !!req.registration, // demande en cours chez un revendeur : le forfait reste affiché
      configVersion: profile ? cfgVersion(profile, appAccount) : CONFIG_SCHEMA + 1,
      minAppVersion: '1.0.0',
      ...resellerInfo(appAccount)
    };

    const jsonStr = JSON.stringify(responsePayload);
    try {
      res.setHeader('X-Server-Signature', signResponse(jsonStr));
    } catch {}
    return res.json(responsePayload);
  } catch (err) {
    console.error('[AppApi] /status error:', err);
    return res.status(500).json({ error: 'server_error', message: err.message });
  }
});

// -------------------------------------------------------------
// GET /api/app/v1/config?since=<version>
// Returns 304 if unchanged, otherwise full new config
// -------------------------------------------------------------
router.get('/config', requireDeviceAuth, (req, res) => {
  try {
    const appAccount = req.appAccount;
    let profile = null;
    if (appAccount.profile_id) {
      profile = db.prepare('SELECT * FROM connection_profiles WHERE id = ?').get(appAccount.profile_id);
    }
    if (!profile) {
      profile = db.prepare('SELECT * FROM connection_profiles WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
    }
    if (!profile) {
      return res.status(404).json({ error: 'profile_not_found', message: 'Profil introuvable.' });
    }

    const since = parseInt(req.query.since, 10);
    if (!isNaN(since) && since >= cfgVersion(profile, appAccount)) {
      return res.status(304).end();
    }

    const relay = profile.type === 'v2ray'
      ? require('../lib/relays').relayForDevice(req.deviceRecord || null, { resellerId: appAccount.reseller_id })
      : { host: null };
    const configObj = buildConfigPayload(profile, appAccount, relay.host || null);
    const jsonStr = JSON.stringify(configObj);
    try {
      res.setHeader('X-Server-Signature', signResponse(jsonStr));
    } catch {}
    return res.json(configObj);
  } catch (err) {
    console.error('[AppApi] /config error:', err);
    return res.status(500).json({ error: 'server_error', message: err.message });
  }
});

module.exports = router;
