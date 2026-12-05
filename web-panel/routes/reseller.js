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
  if (!reseller.is_subadmin) return next();
  const st = subadmin.stats(reseller);
  res.render('reseller/subadmin', {
    sub: reseller,
    st,
    nodes: nodesLib.listWithStats(),
    error: req.query.error,
    success: req.query.success
  });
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
    db.prepare('UPDATE resellers SET data_quota_gb = ?, max_users = ?, expiry_date = ?, node_id = ? WHERE id = ?')
      .run(quotaGb, parseInt(req.body.max_users, 10) || child.max_users, req.body.expiry_date || null, nodeId, child.id);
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

router.get('/', (req, res) => {
  const reseller = loadSelf(req);
  if (!reseller) return res.redirect('/login');
  const stats = quota.getResellerStats(reseller);
  const clients = stats.clients.map((c) => ({
    ...c,
    usageGb: clientsLib.clientUsageGb(c),
    connectionInfo: connectionInfo.buildConnectionInfo(c),
    password: clientsLib.getClientPassword(c),
    onlineCount: c._online
  }));
  const deletedClients = clientsLib.getDeletedClients(reseller.id);
  const activity = audit.recentByActor(reseller.id, 'reseller', 10);
  const allowedProtocols = config.PROTOCOLS.filter((p) => JSON.parse(reseller.protocols || '[]').includes(p.key));

  // Load Surfeo accounts for this reseller
  const surfeoAccounts = db.prepare(`
    SELECT a.*, p.name AS profile_name, p.version AS profile_version,
           k.key_last4, k.status AS key_status
    FROM app_accounts a
    LEFT JOIN connection_profiles p ON a.profile_id = p.id
    LEFT JOIN activation_keys k ON k.app_account_id = a.id AND k.status != 'revoked'
    WHERE a.reseller_id = ?
    ORDER BY a.id DESC
  `).all(reseller.id);

  const surfeoAccountsWithUsage = surfeoAccounts.map((a) => {
    const usedBytes = system.appAccountUsageBytes(a);
    const quotaGb = parseFloat(a.quota_gb) || 0;
    const quotaBytes = quotaGb > 0 ? Math.round(quotaGb * 1024 * 1024 * 1024) : 0;
    const percent = quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 100)) : 0;
    const devices = db.prepare('SELECT id, device_id, device_platform, app_version, last_active_at FROM app_account_devices WHERE app_account_id = ?').all(a.id);
    return {
      ...a,
      usedBytes,
      quotaBytes,
      percentUsed: percent,
      devices,
      max_devices: a.max_devices || 2
    };
  });

  const profiles = db.prepare('SELECT * FROM connection_profiles WHERE is_active = 1 ORDER BY name ASC').all();
  const createdKey = req.session.createdKey || null;
  req.session.createdKey = null;

  // Build base URL dynamically from the current request — works on any server
  const rPublicPort = process.env.PUBLIC_PORT || '';
  const rIsStdPort = !rPublicPort || rPublicPort === '80' || rPublicPort === '443';
  const panelBaseUrl = req.protocol + '://' + req.hostname + (rIsStdPort ? '' : ':' + rPublicPort);

  const typesLib = require('../lib/types');
  const resellerTypes = typesLib.namesForReseller(reseller);
  const serverTypes = typesLib.serversForReseller(reseller);
  const resellerServer = typesLib.resellerServerTypes(reseller);
  const autoSheetId = req.session.sheetClientId || null;
  req.session.sheetClientId = null;
  res.render('reseller/dashboard', {
    reseller, stats, clients, deletedClients, activity, allowedProtocols, resellerTypes, serverTypes, resellerServer, autoSheetId,
    surfeoAccounts: surfeoAccountsWithUsage, profiles, createdKey, panelBaseUrl,
    error: req.query.error, success: req.query.success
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
    if (!username || !device_id || !profile_id) {
      throw new Error('Nom d\'utilisateur, ID appareil et profil sont requis.');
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

    if (system.sshUserExistsOnSystem(username)) {
      throw new Error(`L'utilisateur système "${username}" existe déjà.`);
    }

    const finalPassword = password && password.trim() ? password.trim() : system.randomPassword(16);
    system.createSshUser({
      username,
      password: finalPassword,
      expiryDate: expiry_date || '',
      maxConnections: maxDev,
      quotaGb: quota_gb === '' ? null : parseFloat(quota_gb)
    });

    // Generate a unique status_token for the public client status page
    const crypto = require('crypto');
    const statusToken = crypto.randomBytes(16).toString('hex');

    const insertAccount = db.prepare(`
      INSERT INTO app_accounts (username, type, profile_id, device_id, state, quota_gb, expiry_date, password, reseller_id, max_devices, status_token)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)
    `).run(username, type || 'ssh', profile_id, formattedDeviceId, parseFloat(quota_gb) || 0, expiry_date || '', finalPassword, reseller.id, maxDev, statusToken);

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
    try { system.unlockSshUser(acc.username); } catch {}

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

router.post('/surfeo/:id/delete', (req, res) => {
  const reseller = loadSelf(req);
  const id = req.params.id;
  const acc = db.prepare('SELECT * FROM app_accounts WHERE id = ? AND reseller_id = ?').get(id, reseller.id);
  if (!acc) return res.redirect('/reseller?error=Compte Surfeo introuvable');

  // Bank consumed Surfeo GB before deleting so Surfeo quota accounting remains accurate
  const usedGb = system.appAccountUsageBytes(acc) / Math.pow(1024, 3);
  if (usedGb > 0) {
    db.prepare('UPDATE resellers SET surfeo_consumed_quota_gb = COALESCE(surfeo_consumed_quota_gb, 0) + ? WHERE id = ?')
      .run(usedGb, reseller.id);
  }

  system.deleteSshUser(acc.username);
  db.prepare('DELETE FROM app_accounts WHERE id = ?').run(id);
  res.redirect('/reseller?success=' + encodeURIComponent(`Compte Surfeo ${acc.username} supprimé.`));
});

module.exports = router;
