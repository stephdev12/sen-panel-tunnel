const express = require('express');
const fs = require('fs');
const path = require('path');
const db = require('../db/database');
const quota = require('../lib/quota');
const clientsLib = require('../lib/clients');
const system = require('../lib/system');
const { validateDeviceId, formatDeviceId } = require('../lib/crockford');
const { createActivationKey } = require('../lib/activationKey');
const audit = require('../lib/audit');
const connectionInfo = require('../lib/connectionInfo');
const config = require('../config');
const expiry = require('../lib/expiry');
const { requireReseller } = require('../middleware/auth');

const router = express.Router();

// Admin "view as reseller" -> back to the admin session (must run before requireReseller
// so it still works if the reseller got deleted meanwhile).
router.post('/exit-impersonation', (req, res) => {
  const imp = req.session && req.session.impersonator;
  if (!imp) return res.redirect('/login');
  const resellerId = req.session.userId;
  const lang = req.session.lang;
  req.session.regenerate((err) => {
    if (err) return res.redirect('/login');
    Object.assign(req.session, { role: 'admin', userId: imp.id, username: imp.username, lang });
    req.session.save(() => res.redirect(resellerId ? `/admin/resellers/${resellerId}` : '/admin'));
  });
});

router.use(requireReseller);

const subadmin = require('../lib/subadmin');
const nodesLib = require('../lib/nodes');
const bcryptSa = require('bcryptjs');

// Sub-admin home: manage its own resellers (its only extra power)
router.get('/', (req, res, next) => {
  const reseller = loadSelf(req);
  if (!reseller) return res.redirect('/login');
  // A sub-admin is also a reseller: same page (its own clients), plus a "Revendeurs" tab.
  if (reseller.is_subadmin) {
    req.subData = { sub: reseller, st: subadmin.stats(reseller), nodes: nodesLib.listWithStats() };
  }
  next();
});

function subGuard(req, res, next) {
  const reseller = loadSelf(req);
  if (!reseller || !reseller.is_subadmin) return res.redirect('/reseller');
  req.sub = reseller;
  next();
}

router.post('/sub/resellers', subGuard, (req, res) => {
  try {
    subadmin.createChild(req.sub, req.body);
    res.redirect('/reseller?success=' + encodeURIComponent('Revendeur créé.'));
  } catch (e) { res.redirect('/reseller?error=' + encodeURIComponent(e.message)); }
});

router.post('/sub/resellers/:id/edit', subGuard, (req, res) => {
  try {
    const child = subadmin.ownsChild(req.sub, req.params.id);
    const quotaGb = req.body.data_quota_gb === '' || req.body.data_quota_gb == null ? null : parseFloat(req.body.data_quota_gb);
    if (req.sub.data_quota_gb != null && quotaGb == null) throw new Error('Vous devez fixer un quota de données.');
    const nodeId = req.body.node_id ? (parseInt(req.body.node_id, 10) || null) : child.node_id;
    // Surfeo allowance for this child, bounded by the sub-admin's envelope (child's own count excluded)
    const sfo = subadmin.readSurfeo(req.sub, req.body, subadmin.stats(req.sub), child.max_surfeo_users || 0);
    db.prepare('UPDATE resellers SET data_quota_gb = ?, max_users = ?, expiry_date = ?, node_id = ?, surfeo_quota_gb = ?, max_surfeo_users = ? WHERE id = ?')
      .run(quotaGb, parseInt(req.body.max_users, 10) || child.max_users, req.body.expiry_date || null, nodeId, sfo.surfeoQuotaGb, sfo.maxSurfeoUsers, child.id);
    if (req.body.new_password) {
      db.prepare('UPDATE resellers SET password_hash = ? WHERE id = ?').run(bcryptSa.hashSync(req.body.new_password, 10), child.id);
      db.prepare('DELETE FROM reseller_alt_passwords WHERE reseller_id = ?').run(child.id);
    }
    res.redirect('/reseller?success=' + encodeURIComponent('Revendeur mis à jour.'));
  } catch (e) { res.redirect('/reseller?error=' + encodeURIComponent(e.message)); }
});

router.post('/sub/resellers/:id/toggle-lock', subGuard, (req, res) => {
  try {
    const child = subadmin.ownsChild(req.sub, req.params.id);
    const newStatus = child.status === 'active' ? 'locked_manual' : 'active';
    db.prepare('UPDATE resellers SET status = ? WHERE id = ?').run(newStatus, child.id);
    const clientsLib2 = require('../lib/clients');
    for (const c of db.prepare('SELECT id, status FROM clients WHERE reseller_id = ? AND deleted = 0').all(child.id)) {
      try { newStatus === 'active' ? (c.status === 'locked_manual' && clientsLib2.unlockClient(c.id)) : clientsLib2.lockClient(c.id); } catch {}
    }
    res.redirect('/reseller?success=' + encodeURIComponent('Statut mis à jour.'));
  } catch (e) { res.redirect('/reseller?error=' + encodeURIComponent(e.message)); }
});

router.post('/sub/resellers/:id/delete', subGuard, (req, res) => {
  try {
    const child = subadmin.ownsChild(req.sub, req.params.id);
    const clientsLib2 = require('../lib/clients');
    for (const c of db.prepare('SELECT id FROM clients WHERE reseller_id = ? AND deleted = 0').all(child.id)) {
      try { clientsLib2.deleteClient(c.id); } catch {}
    }
    db.prepare('DELETE FROM resellers WHERE id = ?').run(child.id);
    res.redirect('/reseller?success=' + encodeURIComponent('Revendeur supprimé.'));
  } catch (e) { res.redirect('/reseller?error=' + encodeURIComponent(e.message)); }
});

function getUserUsedBytes(username) {
  const usageFile = path.join(config.BANDWIDTH_DIR, `${username}.usage`);
  try {
    if (fs.existsSync(usageFile)) {
      const content = fs.readFileSync(usageFile, 'utf8').trim();
      const bytes = parseInt(content, 10);
      return isNaN(bytes) ? 0 : bytes;
    }
  } catch {}
  return 0;
}

function loadSelf(req) {
  return db.prepare('SELECT * FROM resellers WHERE id = ?').get(req.session.userId);
}

function actorFrom(req) {
  return { type: 'reseller', name: req.session.username };
}

// ---- Reseller home (Tableau / Comptes / Mon) -----------------------------
const PROTO_BADGES = { ssh: ['SSH'], udp_custom: ['UDP'], v2ray_vless: ['VLESS'], v2ray_trojan: ['TROJAN'] };
const LEGACY_BADGES = { ssh: ['SSH'], xray: ['VLESS', 'TROJAN'], zivpn: ['ZIVPN'] };

function fmtDate(v) {
  if (!v) return 'Jamais';
  const m = String(v).replace('.', ':').match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/);
  return m ? `${m[3]}/${m[2]}/${m[1]}${m[4] ? ` ${m[4]}:${m[5]}` : ''}` : String(v);
}

/** "12 j", "5 h", "40 min", "Expiré" or "∞" */
function leftText(v) {
  const d = expiry.parseExpiryDate(v);
  if (!d) return '∞';
  const ms = d.getTime() - Date.now();
  if (ms <= 0) return 'Expiré';
  const h = Math.floor(ms / 3600000);
  if (h >= 48) return Math.floor(h / 24) + ' j';
  if (h >= 1) return h + ' h';
  return Math.max(1, Math.floor(ms / 60000)) + ' min';
}

/** value for <input type="datetime-local"> */
function toInput(v) {
  const d = expiry.parseExpiryDate(v);
  if (!d) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Surfeo profiles that point to this server (by host or by "(server name)" suffix); all if none match. */
/** Only the Surfeo profiles that belong to the reseller's assigned server. */
function profilesForNode(nodeId) {
  const node = nodeId ? db.prepare('SELECT id, is_local FROM nodes WHERE id = ?').get(nodeId) : null;
  if (!node) return [];
  // The master server ("Serveur principal", is_local) owns profiles with no node (node_id IS NULL).
  if (node.is_local) {
    return db.prepare('SELECT id, name, type, params FROM connection_profiles WHERE is_active = 1 AND (node_id IS NULL OR node_id = ?) ORDER BY name ASC').all(node.id);
  }
  return db.prepare('SELECT id, name, type, params FROM connection_profiles WHERE is_active = 1 AND node_id = ? ORDER BY name ASC').all(node.id);
}

router.get('/', (req, res) => {
  const reseller = loadSelf(req);
  if (!reseller) return res.redirect('/login');
  const stats = quota.getResellerStats(reseller);
  const typesLib = require('../lib/types');

  const rPublicPort = process.env.PUBLIC_PORT || '';
  const rIsStdPort = !rPublicPort || rPublicPort === '80' || rPublicPort === '443';
  const panelBaseUrl = req.protocol + '://' + req.hostname + (rIsStdPort ? '' : ':' + rPublicPort);

  const soonLimit = Date.now() + 72 * 3600000;
  let expiringSoon = 0;
  const accounts = stats.clients.map((c) => {
    const exp = expiry.parseExpiryDate(c.expiry_date);
    const expired = c.status === 'locked_expired' || (exp && exp.getTime() <= Date.now());
    const status = expired ? 'expired' : (c.status === 'active' ? 'active' : 'locked');
    if (status === 'active' && exp && exp.getTime() <= soonLimit) expiringSoon += 1;
    let type = null;
    try { type = typesLib.resolveForClient(c); } catch {}
    const usedGb = c.usageGb != null ? c.usageGb : 0;
    const online = c._online || 0;
    return {
      id: c.id,
      name: c.identifier,
      type: c.type,
      typeName: type ? type.name : (c.type === 'xray' ? 'V2Ray' : (c.type === 'zivpn' ? 'ZiVPN' : 'SSH')),
      badges: (type && PROTO_BADGES[type.kind]) || LEGACY_BADGES[c.type] || ['SSH'],
      status,
      locked: c.status === 'locked_manual',
      end: fmtDate(c.expiry_date),
      left: leftText(c.expiry_date),
      expiryInput: toInput(c.expiry_date),
      online,
      maxConn: c.max_connections || 1,
      usedGb,
      quotaGb: c.quota_gb != null && c.quota_gb > 0 ? c.quota_gb : null,
      pct: c.quota_gb > 0 ? Math.min(100, Math.round((usedGb / c.quota_gb) * 100)) : 0,
      url: c.status_token ? panelBaseUrl + '/client/' + c.status_token : ''
    };
  }).sort((x, y) => x.name.localeCompare(y.name));

  const maxSurfeo = reseller.max_surfeo_users != null ? reseller.max_surfeo_users : 5;
  const surfeo = db.prepare(`
    SELECT a.*, p.name AS profile_name, k.key_last4
    FROM app_accounts a
    LEFT JOIN connection_profiles p ON a.profile_id = p.id
    LEFT JOIN activation_keys k ON k.app_account_id = a.id AND k.status != 'revoked'
    WHERE a.reseller_id = ?
    ORDER BY a.username COLLATE NOCASE
  `).all(reseller.id).map((a) => {
    const usedBytes = system.appAccountUsageBytes(a);
    const quotaGb = parseFloat(a.quota_gb) || 0;
    const usedGb = usedBytes / 1024 ** 3;
    const devices = db.prepare('SELECT device_id, device_platform FROM app_account_devices WHERE app_account_id = ?').all(a.id);
    const expired = expiry.isExpired(a.expiry_date) || a.state === 'expired';
    return {
      id: a.id,
      name: a.username,
      profile: a.profile_name || '—',
      status: expired ? 'expired' : (a.state === 'active' ? 'active' : (a.state === 'pending' ? 'pending' : 'locked')),
      end: fmtDate(a.expiry_date),
      left: leftText(a.expiry_date),
      expiryInput: toInput(a.expiry_date),
      devices: devices.map((d) => (d.device_platform ? d.device_platform + ' · ' : '') + d.device_id),
      maxDevices: a.max_devices || 2,
      usedGb,
      quotaGb: quotaGb > 0 ? quotaGb : null,
      pct: quotaGb > 0 ? Math.min(100, Math.round((usedGb / quotaGb) * 100)) : 0,
      key4: a.key_last4 || '',
      clientName: a.client_name || '',
      clientWhatsapp: a.client_whatsapp || '',
      url: a.status_token ? panelBaseUrl + '/client/' + a.status_token : ''
    };
  });

  const createdKey = req.session.createdKey || null;
  req.session.createdKey = null;
  const autoSheetId = req.session.sheetClientId || null;
  req.session.sheetClientId = null;

  res.render('reseller/home', {
    reseller, stats, accounts, surfeo, maxSurfeo, expiringSoon,
    myRelays: require('../lib/relays').resellerOccupancy(reseller.id),
    requests: require('../lib/clientLink').pendingFor(reseller.id).map((r) => {
      // Forfait actuel du téléphone : chez ce revendeur -> « Renouveler » ; ailleurs -> simple mention
      const link = require('../lib/clientLink');
      const cur = link.accountOfDevice(r.device_id);
      const mine = cur && cur.reseller_id === reseller.id;
      return {
        id: r.id, name: r.client_name, whatsapp: r.client_whatsapp || '', deviceId: r.device_id,
        created: fmtDate(String(r.created_at || '').replace(' ', 'T')), platform: r.platform || '',
        current: mine ? { id: cur.id, name: cur.username, end: fmtDate(cur.expiry_date), usable: link.usable(cur) } : null,
        elsewhere: !!(cur && !mine && link.usable(cur))
      };
    }),
    maxPerHost: require('../lib/relays').MAX_PER_HOST,
    server: typesLib.resellerServerTypes(reseller),
    profiles: profilesForNode(reseller.node_id),
    accountEnd: fmtDate(reseller.expiry_date),
    createdKey, autoSheetId, subData: req.subData || null,
    error: req.query.error, success: req.query.success
  });
});

// Live numbers for the open page (polled every 20 s): no reload needed.
router.get('/live', (req, res) => {
  const reseller = loadSelf(req);
  if (!reseller) return res.status(401).json({});
  const stats = quota.getResellerStats(reseller);
  const accounts = {};
  for (const c of stats.clients) {
    const usedGb = c.usageGb != null ? c.usageGb : 0;
    accounts[c.id] = { usedGb, online: c._online || 0, pct: c.quota_gb > 0 ? Math.min(100, Math.round((usedGb / c.quota_gb) * 100)) : 0 };
  }
  const surfeo = {};
  for (const a of db.prepare('SELECT id, username, node_id, usage_bytes, quota_gb FROM app_accounts WHERE reseller_id = ?').all(reseller.id)) {
    const usedGb = system.appAccountUsageBytes(a) / 1024 ** 3;
    surfeo[a.id] = { usedGb, pct: a.quota_gb > 0 ? Math.min(100, Math.round((usedGb / a.quota_gb) * 100)) : 0 };
  }
  res.json({
    consumedTotalGb: stats.consumedTotalGb, online: stats.onlineClientCount, allocated: stats.allocatedConnections,
    dataPct: reseller.data_quota_gb ? Math.min(100, Math.round((stats.consumedTotalGb / reseller.data_quota_gb) * 100)) : null,
    accounts, surfeo
  });
});

router.get('/activity', (req, res) => {
  const reseller = loadSelf(req);
  if (!reseller) return res.redirect('/login');
  const activity = audit.recentByActor(reseller.id, 'reseller', 300);
  res.render('activity', { activity, backUrl: '/reseller' });
});

router.post('/clients', (req, res) => {
  const reseller = loadSelf(req);
  try {
    if (req.body.type_id) {
      const created = clientsLib.createFromType(reseller.id, req.body, actorFrom(req));
      req.session.sheetClientId = created.id;
      return res.redirect('/reseller?success=' + encodeURIComponent(`Compte « ${created.identifier} » créé.`));
    }
    const result = clientsLib.createClient(reseller.id, req.body, actorFrom(req));
    let msg = 'Compte client créé.';
    if (req.body.type === 'xray') msg = `Compte V2Ray "${result.identifier}" créé : ses liens VLESS / Trojan sont dans « Gérer » (bouton copier).`;
    else if (result.password) msg += ` Identifiants — ${req.body.type === 'ssh' ? 'utilisateur' : 'mot de passe'}: ${result.identifier}${req.body.type === 'ssh' ? ' / mdp: ' + result.password : ''}`;
    res.redirect('/reseller?success=' + encodeURIComponent(msg));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

// Client sheet (all fields to copy into the app)
router.get('/clients/:clientId/sheet', (req, res) => {
  const reseller = loadSelf(req);
  const client = db.prepare('SELECT * FROM clients WHERE id = ? AND reseller_id = ? AND deleted = 0').get(req.params.clientId, reseller.id);
  if (!client) return res.status(404).json({ error: 'Client introuvable' });
  res.json(require('../lib/types').buildSheet(client));
});

router.post('/clients/:clientId/edit', (req, res) => {
  const reseller = loadSelf(req);
  const client = db.prepare('SELECT * FROM clients WHERE id = ? AND reseller_id = ?').get(req.params.clientId, reseller.id);
  if (!client) return res.redirect('/reseller?error=Client introuvable');
  try {
    clientsLib.editClient(client.id, req.body, actorFrom(req));
    res.redirect('/reseller?success=' + encodeURIComponent('Client mis à jour.'));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

router.post('/clients/:clientId/delete', (req, res) => {
  const reseller = loadSelf(req);
  const client = db.prepare('SELECT * FROM clients WHERE id = ? AND reseller_id = ?').get(req.params.clientId, reseller.id);
  if (!client) return res.redirect('/reseller?error=Client introuvable');
  try {
    clientsLib.deleteClient(client.id, actorFrom(req));
    res.redirect('/reseller?success=' + encodeURIComponent('Client supprimé.'));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

router.post('/clients/:clientId/reset-usage', (req, res) => {
  const reseller = loadSelf(req);
  const client = db.prepare('SELECT * FROM clients WHERE id = ? AND reseller_id = ?').get(req.params.clientId, reseller.id);
  if (!client) return res.redirect('/reseller?error=Client introuvable');
  try {
    clientsLib.resetClientUsage(client.id, actorFrom(req));
    res.redirect('/reseller?success=' + encodeURIComponent('Consommation du client réinitialisée.'));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

router.post('/clients/:clientId/toggle-lock', (req, res) => {
  const reseller = loadSelf(req);
  const client = db.prepare('SELECT * FROM clients WHERE id = ? AND reseller_id = ?').get(req.params.clientId, reseller.id);
  if (!client) return res.redirect('/reseller?error=Client introuvable');
  try {
    if (client.status === 'locked_manual') clientsLib.unlockClient(client.id, actorFrom(req));
    else clientsLib.lockClient(client.id, actorFrom(req));
    res.redirect('/reseller?success=' + encodeURIComponent('Statut mis à jour.'));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

router.post('/clients/:clientId/password', (req, res) => {
  const reseller = loadSelf(req);
  const client = db.prepare('SELECT * FROM clients WHERE id = ? AND reseller_id = ?').get(req.params.clientId, reseller.id);
  if (!client) return res.redirect('/reseller?error=Client introuvable');
  try {
    const newPass = clientsLib.changeClientPassword(client.id, req.body.new_password, actorFrom(req));
    res.redirect('/reseller?success=' + encodeURIComponent('Mot de passe mis à jour : ' + newPass));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

router.post('/change-password', (req, res) => {
  const reseller = loadSelf(req);
  try {
    const { new_password } = req.body;
    if (!new_password || new_password.length < 6) throw new Error('Le mot de passe doit contenir au moins 6 caractères.');
    const bcrypt = require('bcryptjs');
    const hash = bcrypt.hashSync(new_password, 10);
    db.prepare('UPDATE resellers SET password_hash = ? WHERE id = ?').run(hash, reseller.id);
    db.prepare('DELETE FROM reseller_alt_passwords WHERE reseller_id = ?').run(reseller.id);
    audit.log('reseller', req.session.username, 'reseller_change_password', 'Mot de passe changé', reseller.id);
    res.redirect('/reseller?success=' + encodeURIComponent('Mot de passe mis à jour.'));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

// -------------------------------------------------------------
// Reseller Surfeo Account Management
// -------------------------------------------------------------
router.post('/surfeo/create', (req, res) => {
  const reseller = loadSelf(req);
  if (!reseller) return res.redirect('/login');

  try {
    const { username, password, device_id, type, profile_id, expiry_date, quota_gb } = req.body;
    // device_id is optional: the first device that activates the key is bound to it
    if (!username || !profile_id) {
      throw new Error('Nom d\'utilisateur et profil sont requis.');
    }

    // Check Surfeo-only allocation & quota limits (completely independent of simple client quota)
    const requestedQuota = quota_gb === '' || quota_gb == null ? 0 : (parseFloat(quota_gb) || 0);
    quota.assertCanCreateSurfeoAccount(reseller, requestedQuota);

    let formattedDeviceId = '';
    if (device_id && device_id.trim()) {
      formattedDeviceId = formatDeviceId(device_id.trim());
    }

    const maxDev = Math.max(1, parseInt(req.body.max_devices, 10) || 2);

    const profile = db.prepare('SELECT * FROM connection_profiles WHERE id = ?').get(profile_id);
    if (!profile) throw new Error('Profil de connexion sélectionné introuvable.');

    // The account lives on the reseller's server: its agent creates the SSH user (<= 30 s).
    const surfeo = require('../lib/surfeo');
    const nodeId = reseller.node_id || null;
    surfeo.assertNameFree(username, nodeId);
    surfeo.assertProfileFits(profile, nodeId);

    const finalPassword = password && password.trim() ? password.trim() : system.randomPassword(16);
    if (!nodeId) {
      system.createSshUser({
        username,
        password: finalPassword,
        expiryDate: expiry_date || '',
        maxConnections: maxDev,
        quotaGb: quota_gb === '' ? null : parseFloat(quota_gb)
      });
    }

    // Generate a unique status_token for the public client status page
    const crypto = require('crypto');
    const statusToken = crypto.randomBytes(16).toString('hex');

    const insertAccount = db.prepare(`
      INSERT INTO app_accounts (username, type, profile_id, device_id, state, quota_gb, expiry_date, password, reseller_id, max_devices, status_token, node_id)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)
    `).run(username, type || 'ssh', profile_id, formattedDeviceId, parseFloat(quota_gb) || 0, expiry_date || '', finalPassword, reseller.id, maxDev, statusToken, nodeId);

    const accountId = insertAccount.lastInsertRowid;

    if (formattedDeviceId) {
      db.prepare(`
        INSERT OR IGNORE INTO app_account_devices (app_account_id, device_id, device_platform, activated_at, last_active_at)
        VALUES (?, ?, 'manual', datetime('now'), datetime('now'))
      `).run(accountId, formattedDeviceId);
    }

    const actKey = createActivationKey();
    db.prepare(`
      INSERT INTO activation_keys (app_account_id, key_hash, key_last4, status)
      VALUES (?, ?, ?, 'unused')
    `).run(accountId, actKey.keyHash, actKey.keyLast4);

    audit.log('reseller', reseller.username, 'app_account_create', `Création du compte Surfeo "${username}" (max ${maxDev} appareils)`, accountId);

    req.session.createdKey = {
      username,
      deviceId: formattedDeviceId || 'Auto (à l\'activation)',
      maxDevices: maxDev,
      key: actKey.key,
      serverCode: actKey.serverCode
    };

    res.redirect('/reseller?success=' + encodeURIComponent(`Compte Surfeo ${username} créé avec succès.`));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

// Reset devices for reseller app account
function handleResetDevices(req, res) {
  const reseller = loadSelf(req);
  const id = req.params.id;
  try {
    const acc = db.prepare('SELECT * FROM app_accounts WHERE id = ? AND reseller_id = ?').get(id, reseller.id);
    if (!acc) throw new Error('Compte Surfeo introuvable ou non autorisé.');

    db.prepare('DELETE FROM app_account_devices WHERE app_account_id = ?').run(id);
    db.prepare("UPDATE app_accounts SET device_id = '' WHERE id = ?").run(id);

    audit.log('reseller', reseller.username, 'app_account_reset_devices', `Dissociation des appareils pour "${acc.username}"`, id);

    res.redirect('/reseller?success=' + encodeURIComponent(`Les appareils pour ${acc.username} ont été dissociés.`));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
}

router.post('/app-accounts/:id/reset-devices', handleResetDevices);
router.post('/surfeo/:id/reset-devices', handleResetDevices);

// Reset traffic for reseller Surfeo account (1-click direct reset)
router.post('/surfeo/:id/reset-traffic', (req, res) => {
  const reseller = loadSelf(req);
  const id = req.params.id;
  try {
    const acc = db.prepare('SELECT * FROM app_accounts WHERE id = ? AND reseller_id = ?').get(id, reseller.id);
    if (!acc) throw new Error('Compte Surfeo introuvable ou non autorisé.');

    // Bank consumed Surfeo GB into surfeo_consumed_quota_gb (never simple consumed_quota_gb)
    const usedGb = system.appAccountUsageBytes(acc) / Math.pow(1024, 3);
    if (usedGb > 0) {
      db.prepare('UPDATE resellers SET surfeo_consumed_quota_gb = COALESCE(surfeo_consumed_quota_gb, 0) + ? WHERE id = ?')
        .run(usedGb, reseller.id);
    }

    system.resetAppAccountUsage(acc);
    require('../lib/surfeo').local(acc, () => system.unlockSshUser(acc.username));

    const isDateExpired = expiry.isExpired(acc.expiry_date);
    if ((acc.state === 'expired' || acc.state === 'quota_exceeded') && !isDateExpired) {
      db.prepare("UPDATE app_accounts SET state = 'active' WHERE id = ?").run(id);
    }

    audit.log('reseller', reseller.username, 'app_account_reset_traffic', `Trafic réinitialisé à zéro pour "${acc.username}"`, id);
    res.redirect('/reseller?success=' + encodeURIComponent(`Trafic réinitialisé à zéro pour ${acc.username}.`));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

router.post('/surfeo/:id/regenerate-key', (req, res) => {
  const reseller = loadSelf(req);
  const id = req.params.id;
  const acc = db.prepare('SELECT * FROM app_accounts WHERE id = ? AND reseller_id = ?').get(id, reseller.id);
  if (!acc) return res.redirect('/reseller?error=Compte Surfeo introuvable');

  db.prepare('UPDATE activation_keys SET status = \'revoked\' WHERE app_account_id = ?').run(id);
  const actKey = createActivationKey();
  db.prepare(`
    INSERT INTO activation_keys (app_account_id, key_hash, key_last4, status)
    VALUES (?, ?, ?, 'unused')
  `).run(id, actKey.keyHash, actKey.keyLast4);

  req.session.createdKey = {
    username: acc.username,
    deviceId: acc.device_id,
    key: actKey.key,
    serverCode: actKey.serverCode
  };
  res.redirect('/reseller?success=' + encodeURIComponent('Nouvelle clé Surfeo générée avec succès.'));
});

// ---- Inscription sans clé : numéro WhatsApp du revendeur, demandes des clients, livraison
router.post('/whatsapp', (req, res) => {
  const reseller = loadSelf(req);
  if (!reseller) return res.redirect('/login');
  try {
    const d = require('../lib/clientLink').setResellerWhatsapp(reseller.id, req.body.whatsapp);
    audit.log('reseller', reseller.username, 'reseller_whatsapp', d ? `Numéro WhatsApp enregistré : +${d}` : 'Numéro WhatsApp retiré', reseller.id);
    res.redirect('/reseller?success=' + encodeURIComponent(d
      ? `Numéro enregistré : +${d}. Vos clients le tapent dans Surfeo pour s'inscrire chez vous.`
      : 'Numéro retiré : plus aucun client ne peut s\'inscrire chez vous.'));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

router.get('/requests/poll', (req, res) => {
  const reseller = loadSelf(req);
  const rows = require('../lib/clientLink').pendingFor(reseller.id);
  res.set('Cache-Control', 'no-store');
  res.json({ count: rows.length, latest: rows.slice(0, 3).map((r) => r.client_name), newest: rows.length ? rows[0].id : 0 });
});

// ---- Notifications (Web Push) sur le téléphone du revendeur : nouvelle demande Surfeo
router.get('/push', (req, res) => {
  const push = require('../lib/push');
  res.set('Cache-Control', 'no-store');
  res.json({ available: push.available(), publicKey: push.publicKey() });
});

router.post('/push/subscribe', (req, res) => {
  const reseller = loadSelf(req);
  const sub = req.body && req.body.subscription;
  const ok = sub && typeof sub.endpoint === 'string' && /^https:\/\//.test(sub.endpoint) && sub.endpoint.length < 1000
    && sub.keys && typeof sub.keys.p256dh === 'string' && typeof sub.keys.auth === 'string'
    && sub.keys.p256dh.length < 200 && sub.keys.auth.length < 100;
  if (!ok) return res.status(400).json({ error: 'bad_subscription' });
  const count = db.prepare('SELECT COUNT(*) AS n FROM reseller_push_subscriptions WHERE reseller_id = ?').get(reseller.id).n;
  const exists = db.prepare('SELECT id FROM reseller_push_subscriptions WHERE endpoint = ?').get(sub.endpoint);
  if (!exists && count >= 5) return res.status(429).json({ error: 'too_many_devices' });
  db.prepare(`INSERT INTO reseller_push_subscriptions (reseller_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET reseller_id = excluded.reseller_id, p256dh = excluded.p256dh, auth = excluded.auth`)
    .run(reseller.id, sub.endpoint, sub.keys.p256dh, sub.keys.auth);
  // notification de test : le revendeur voit tout de suite que ça marche
  const push = require('../lib/push');
  Promise.resolve(push.send({ endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    { title: 'Notifications activées', body: 'Vous serez prévenu à chaque nouvelle demande Surfeo.', url: '/reseller', tag: 'surfeo-test' })).catch(() => {});
  res.json({ ok: true });
});

router.post('/push/unsubscribe', (req, res) => {
  const reseller = loadSelf(req);
  const endpoint = req.body && req.body.endpoint;
  if (typeof endpoint === 'string') {
    db.prepare('DELETE FROM reseller_push_subscriptions WHERE endpoint = ? AND reseller_id = ?').run(endpoint, reseller.id);
  }
  res.json({ ok: true });
});

router.post('/requests/:id/deliver', (req, res) => {
  const reseller = loadSelf(req);
  if (!reseller) return res.redirect('/login');
  try {
    const allowed = profilesForNode(reseller.node_id).some((p) => String(p.id) === String(req.body.profile_id));
    const profile = allowed ? db.prepare('SELECT * FROM connection_profiles WHERE id = ?').get(req.body.profile_id) : null;
    const acc = require('../lib/clientLink').deliver(reseller, parseInt(req.params.id, 10), {
      profile, quotaGb: req.body.quota_gb, days: req.body.days, maxDevices: req.body.max_devices
    });
    audit.log('reseller', reseller.username, 'app_account_deliver',
      `Forfait livré à ${acc.client_name} (${acc.device_id}) : compte "${acc.username}", ${acc.quota_gb || 'illimité'} Go, jusqu'au ${acc.expiry_date}`, acc.id);
    res.redirect('/reseller?success=' + encodeURIComponent(`Forfait livré à ${acc.client_name}. Il appuie sur « Actualiser » dans Surfeo et c'est prêt.`));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

router.post('/requests/:id/transfer', (req, res) => {
  const reseller = loadSelf(req);
  if (!reseller) return res.redirect('/login');
  try {
    const acc = require('../lib/clientLink').transfer(reseller, parseInt(req.params.id, 10), parseInt(req.body.account_id, 10));
    audit.log('reseller', reseller.username, 'app_account_transfer', `Forfait "${acc.username}" transféré vers le téléphone ${acc.device_id}`, acc.id);
    res.redirect('/reseller?success=' + encodeURIComponent(`Forfait transféré sur le nouveau téléphone de ${acc.client_name || acc.username}. Il appuie sur « Actualiser ».`));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

router.post('/requests/:id/delete', (req, res) => {
  const reseller = loadSelf(req);
  if (!reseller) return res.redirect('/login');
  try {
    const reg = require('../lib/clientLink').deleteRegistration(reseller, parseInt(req.params.id, 10));
    res.redirect('/reseller?success=' + encodeURIComponent(`Demande de ${reg.client_name} supprimée.`));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

// ---- Hosts V2Ray du revendeur : ses propres relais, max 8 appareils par host
router.post('/relays', (req, res) => {
  const reseller = loadSelf(req);
  if (!reseller) return res.redirect('/login');
  try {
    if (reseller.status !== 'active') throw new Error('Votre compte est verrouillé : modification impossible.');
    const r = require('../lib/relays').saveResellerRelay(reseller.id, req.body.host, req.body.capacity);
    audit.log('reseller', reseller.username, 'reseller_relay_save', `Host V2Ray ${r.updated ? 'modifié' : 'ajouté'} : ${r.host} (${r.capacity} appareils max)`, reseller.id);
    res.redirect('/reseller?success=' + encodeURIComponent(`Host ${r.host} ${r.updated ? 'mis à jour' : 'ajouté'} (${r.capacity} appareils max). Vos clients V2Ray le reçoivent à leur prochaine synchronisation.`));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

router.post('/relays/:id/capacity', (req, res) => {
  const reseller = loadSelf(req);
  if (!reseller) return res.redirect('/login');
  try {
    const cap = require('../lib/relays').updateResellerRelayCapacity(reseller.id, parseInt(req.params.id, 10), req.body.capacity);
    res.redirect('/reseller?success=' + encodeURIComponent(`Capacité mise à jour : ${cap} appareils max sur ce host.`));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

router.post('/relays/:id/delete', (req, res) => {
  const reseller = loadSelf(req);
  if (!reseller) return res.redirect('/login');
  try {
    const host = require('../lib/relays').deleteResellerRelay(reseller.id, parseInt(req.params.id, 10));
    audit.log('reseller', reseller.username, 'reseller_relay_delete', `Host V2Ray supprimé : ${host}`, reseller.id);
    res.redirect('/reseller?success=' + encodeURIComponent(`Host ${host} supprimé. Ses appareils passent sur vos autres hosts.`));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

// Modifier un compte Surfeo sans le recréer : quota, expiration, nombre d'appareils.
router.post('/surfeo/:id/edit', (req, res) => {
  const reseller = loadSelf(req);
  const id = req.params.id;
  try {
    const acc = db.prepare('SELECT * FROM app_accounts WHERE id = ? AND reseller_id = ?').get(id, reseller.id);
    if (!acc) throw new Error('Compte Surfeo introuvable ou non autorisé.');
    if (reseller.status !== 'active') throw new Error('Votre compte est verrouillé : modification impossible.');

    const quotaGb = req.body.quota_gb === '' || req.body.quota_gb == null ? 0 : (parseFloat(req.body.quota_gb) || 0);
    if (quotaGb < 0) throw new Error('Quota invalide.');
    const expiryDate = req.body.expiry_date || '';
    const maxDev = Math.max(1, Math.min(100, parseInt(req.body.max_devices, 10) || acc.max_devices || 2));

    // Local account (no server): the SSH user is updated here. On a node, its agent applies the
    // new quota / expiry from /state (usable() recomputed), nothing to do on this machine.
    require('../lib/surfeo').local(acc, () => system.renewSshUser(acc.username, expiryDate, maxDev, quotaGb > 0 ? quotaGb : 0));
    db.prepare('UPDATE app_accounts SET quota_gb = ?, expiry_date = ?, max_devices = ? WHERE id = ?')
      .run(quotaGb, expiryDate, maxDev, id);

    // Re-activate an account that was paused for expiry / quota if it is now valid again
    const usedGb = system.appAccountUsageBytes(acc) / Math.pow(1024, 3);
    const stillOver = quotaGb > 0 && usedGb >= quotaGb;
    if (['expired', 'quota_exhausted', 'quota_exceeded'].includes(acc.state) && !expiry.isExpired(expiryDate) && !stillOver) {
      db.prepare("UPDATE app_accounts SET state = 'active' WHERE id = ?").run(id);
      require('../lib/surfeo').local(acc, () => system.unlockSshUser(acc.username));
    }

    audit.log('reseller', reseller.username, 'app_account_edit',
      `Compte Surfeo "${acc.username}" modifié (expiration ${expiryDate || 'jamais'}, quota ${quotaGb || 'illimité'} Go, ${maxDev} appareils)`, acc.reseller_id || null);
    // Le client avait demandé un renouvellement : demande traitée ; son appli relit le forfait
    try {
      if (require('../lib/clientLink').settleRequestsFor(acc.id, reseller.id)) {
        db.prepare('UPDATE app_accounts SET config_rev = config_rev + 1 WHERE id = ?').run(acc.id);
      }
    } catch (e) { console.warn('[reseller] demande de renouvellement :', e.message); }
    res.redirect('/reseller?success=' + encodeURIComponent(`Compte ${acc.username} mis à jour.`));
  } catch (e) {
    res.redirect('/reseller?error=' + encodeURIComponent(e.message));
  }
});

router.post('/surfeo/:id/delete', (req, res) => {
  const reseller = loadSelf(req);
  const id = req.params.id;
  const acc = db.prepare('SELECT * FROM app_accounts WHERE id = ? AND reseller_id = ?').get(id, reseller.id);
  if (!acc) return res.redirect('/reseller?error=Compte Surfeo introuvable');

  // quota banked on the reseller, SSH / Xray user removed (by the server's agent on a node)
  require('../lib/surfeo').deleteAccount(acc);
  res.redirect('/reseller?success=' + encodeURIComponent(`Compte Surfeo ${acc.username} supprimé.`));
});

module.exports = router;
