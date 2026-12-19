const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const db = require('../db/database');
const system = require('../lib/system');
const { validateDeviceId, formatDeviceId } = require('../lib/crockford');
const { createActivationKey } = require('../lib/activationKey');
const { requireAdmin } = require('../middleware/auth');
const audit = require('../lib/audit');
const expiry = require('../lib/expiry');

const router = express.Router();
router.use(requireAdmin);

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

// List app accounts
router.get('/', (req, res) => {
  const accounts = db.prepare(`
    SELECT a.*, p.name AS profile_name, p.version AS profile_version,
           r.username AS reseller_name,
           k.key_last4, k.status AS key_status
    FROM app_accounts a
    LEFT JOIN connection_profiles p ON a.profile_id = p.id
    LEFT JOIN resellers r ON a.reseller_id = r.id
    LEFT JOIN activation_keys k ON k.app_account_id = a.id AND k.status != 'revoked'
    ORDER BY a.id DESC
  `).all();

  const accountsWithUsage = accounts.map((a) => {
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
  req.session.createdKey = null; // show once

  res.render('admin/app_accounts', {
    accounts: accountsWithUsage,
    profiles,
    nodes: require('../lib/nodes').listWithStats(),
    createdKey,
    // Build the base URL dynamically from the incoming request so this works on any
    // server without any hardcoded domain: req.hostname is whatever domain/IP the
    // admin is currently browsing from (sen.surflab.space, 1.2.3.4, etc.), and
    // req.protocol reflects the actual scheme (https behind Nginx, or http locally).
    // We append the port only when it's non-standard (not 80/443).
    panelBaseUrl: (function() {
      const proto = req.protocol;                      // 'https' or 'http'
      const host  = req.hostname;                      // e.g. 'sen.surflab.space'
      const port  = process.env.PUBLIC_PORT || '';
      const isStdPort = !port || port === '80' || port === '443';
      return proto + '://' + host + (isStdPort ? '' : ':' + port);
    })(),
    error: req.query.error,
    success: req.query.success
  });
});

// Create app-linked account
router.post('/create', (req, res) => {
  try {
    const { username, password, device_id, type, profile_id, expiry_date, quota_gb, max_connections, max_devices } = req.body;
    if (!username || !profile_id) {
      throw new Error('Nom d\'utilisateur et profil de connexion sont requis.');
    }

    let formattedDeviceId = '';
    if (device_id && device_id.trim()) {
      formattedDeviceId = formatDeviceId(device_id.trim());
    }

    const maxDev = Math.max(1, parseInt(max_devices, 10) || 2);

    const profile = db.prepare('SELECT * FROM connection_profiles WHERE id = ?').get(profile_id);
    if (!profile) throw new Error('Profil de connexion sélectionné introuvable.');

    // Server of the account: its agent creates the SSH user there (empty = this machine, legacy)
    const surfeo = require('../lib/surfeo');
    // the profile points to a server; no manual choice (V2Ray: always a server with an agent)
    const nodeId = surfeo.isV2ray(profile) ? surfeo.v2rayNodeFor(profile) : surfeo.nodeForProfile(profile);
    surfeo.assertNameFree(username, nodeId);
    surfeo.assertProfileFits(profile, nodeId);

    const finalPassword = password && password.trim() ? password.trim() : system.randomPassword(16);
    if (!nodeId) {
      system.createSshUser({
        username,
        password: finalPassword,
        expiryDate: expiry_date || '',
        maxConnections: parseInt(max_connections, 10) || maxDev,
        quotaGb: quota_gb === '' ? null : parseFloat(quota_gb)
      });
    }

    // Generate a unique status_token for the public client status page
    const statusToken = crypto.randomBytes(16).toString('hex');

    // Insert into app_accounts
    const insertAccount = db.prepare(`
      INSERT INTO app_accounts (username, type, profile_id, device_id, state, quota_gb, expiry_date, password, max_devices, status_token, node_id)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)
    `).run(username, type || 'ssh', profile_id, formattedDeviceId, parseFloat(quota_gb) || 0, expiry_date || '', finalPassword, maxDev, statusToken, nodeId);

    const accountId = insertAccount.lastInsertRowid;

    if (formattedDeviceId) {
      db.prepare(`
        INSERT OR IGNORE INTO app_account_devices (app_account_id, device_id, device_platform, activated_at, last_active_at)
        VALUES (?, ?, 'manual', datetime('now'), datetime('now'))
      `).run(accountId, formattedDeviceId);
    }

    // Generate activation key
    const actKey = createActivationKey();
    db.prepare(`
      INSERT INTO activation_keys (app_account_id, key_hash, key_last4, status)
      VALUES (?, ?, ?, 'unused')
    `).run(accountId, actKey.keyHash, actKey.keyLast4);

    audit.log('admin', req.session.username, 'app_account_create', `Création du compte app "${username}" (max ${maxDev} appareils)`);

    // Store created key in session to display once
    req.session.createdKey = {
      username,
      deviceId: formattedDeviceId || 'Auto (à l\'activation)',
      maxDevices: maxDev,
      key: actKey.key,
      serverCode: actKey.serverCode
    };

    res.redirect('/admin/app-accounts?success=' + encodeURIComponent(`Compte ${username} créé avec succès.`));
  } catch (e) {
    res.redirect('/admin/app-accounts?error=' + encodeURIComponent(e.message));
  }
});

// Reset/unbind all devices for an account
router.post('/:id/reset-devices', (req, res) => {
  const id = req.params.id;
  try {
    const account = db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(id);
    if (!account) throw new Error('Compte introuvable.');

    db.prepare('DELETE FROM app_account_devices WHERE app_account_id = ?').run(id);
    db.prepare("UPDATE app_accounts SET device_id = '' WHERE id = ?").run(id);

    audit.log('admin', req.session.username, 'app_account_reset_devices', `Dissociation des appareils pour "${account.username}"`);

    res.redirect('/admin/app-accounts?success=' + encodeURIComponent(`Les appareils du compte ${account.username} ont été dissociés avec succès.`));
  } catch (e) {
    res.redirect('/admin/app-accounts?error=' + encodeURIComponent(e.message));
  }
});

// Reset traffic (Remettre le trafic à zéro en 1 clic)
router.post('/:id/reset-traffic', (req, res) => {
  const id = req.params.id;
  try {
    const account = db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(id);
    if (!account) throw new Error('Compte introuvable.');

    system.resetAppAccountUsage(account);
    require('../lib/surfeo').local(account, () => system.unlockSshUser(account.username));

    const isDateExpired = expiry.isExpired(account.expiry_date);
    if ((account.state === 'expired' || account.state === 'quota_exceeded') && !isDateExpired) {
      db.prepare("UPDATE app_accounts SET state = 'active' WHERE id = ?").run(id);
    }

    audit.log('admin', req.session.username, 'app_account_reset_traffic', `Trafic réinitialisé à zéro pour "${account.username}"`);
    res.redirect('/admin/app-accounts?success=' + encodeURIComponent(`Trafic remis à zéro avec succès pour ${account.username}.`));
  } catch (e) {
    res.redirect('/admin/app-accounts?error=' + encodeURIComponent(e.message));
  }
});

// Regenerate key
router.post('/:id/regenerate-key', (req, res) => {
  const id = req.params.id;
  try {
    const account = db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(id);
    if (!account) throw new Error('Compte introuvable.');

    // Revoke old keys
    db.prepare('UPDATE activation_keys SET status = \'revoked\' WHERE app_account_id = ?').run(id);

    // Generate new key
    const actKey = createActivationKey();
    db.prepare(`
      INSERT INTO activation_keys (app_account_id, key_hash, key_last4, status)
      VALUES (?, ?, ?, 'unused')
    `).run(id, actKey.keyHash, actKey.keyLast4);

    db.prepare('UPDATE app_accounts SET state = \'pending\', public_key = NULL WHERE id = ?').run(id);

    audit.log('admin', req.session.username, 'app_key_regenerate', `Régénération de la clé pour "${account.username}"`);

    req.session.createdKey = {
      username: account.username,
      deviceId: account.device_id,
      key: actKey.key,
      serverCode: actKey.serverCode
    };

    res.redirect('/admin/app-accounts?success=' + encodeURIComponent('Nouvelle clé générée.'));
  } catch (e) {
    res.redirect('/admin/app-accounts?error=' + encodeURIComponent(e.message));
  }
});

// Change device ID (app reinstallation)
router.post('/:id/change-device-id', (req, res) => {
  const id = req.params.id;
  try {
    const { new_device_id } = req.body;
    if (!new_device_id) throw new Error('Nouvel ID appareil requis.');

    const formatted = formatDeviceId(new_device_id);
    if (!validateDeviceId(formatted)) {
      throw new Error('Format d\'ID appareil invalide.');
    }

    const account = db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(id);
    if (!account) throw new Error('Compte introuvable.');

    // Update device ID and reset public key so the new device can activate
    db.prepare(`
      UPDATE app_accounts
      SET device_id = ?, public_key = NULL, state = 'pending'
      WHERE id = ?
    `).run(formatted, id);

    // Revoke old key and make a fresh key for this device
    db.prepare('UPDATE activation_keys SET status = \'revoked\' WHERE app_account_id = ?').run(id);
    const actKey = createActivationKey();
    db.prepare(`
      INSERT INTO activation_keys (app_account_id, key_hash, key_last4, status)
      VALUES (?, ?, ?, 'unused')
    `).run(id, actKey.keyHash, actKey.keyLast4);

    audit.log('admin', req.session.username, 'app_change_device', `Changement d'ID appareil pour "${account.username}": ${account.device_id} -> ${formatted}`);

    req.session.createdKey = {
      username: account.username,
      deviceId: formatted,
      key: actKey.key,
      serverCode: actKey.serverCode
    };

    res.redirect('/admin/app-accounts?success=' + encodeURIComponent(`ID appareil mis à jour pour ${account.username}.`));
  } catch (e) {
    res.redirect('/admin/app-accounts?error=' + encodeURIComponent(e.message));
  }
});

// Revoke account
// Edit / renew: expiry, quota, devices. Re-activates the account when it becomes valid again.
router.post('/:id/edit', (req, res) => {
  const id = req.params.id;
  try {
    const acc = db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(id);
    if (!acc) throw new Error('Compte Surfeo introuvable.');
    const quotaGb = req.body.quota_gb === '' || req.body.quota_gb == null ? 0 : (parseFloat(req.body.quota_gb) || 0);
    const expiryDate = req.body.expiry_date || '';
    const maxDev = Math.max(1, parseInt(req.body.max_devices, 10) || acc.max_devices || 2);

    require('../lib/surfeo').local(acc, () => system.renewSshUser(acc.username, expiryDate, maxDev, quotaGb > 0 ? quotaGb : 0));
    db.prepare('UPDATE app_accounts SET quota_gb = ?, expiry_date = ?, max_devices = ? WHERE id = ?')
      .run(quotaGb, expiryDate, maxDev, id);

    const usedGb = system.appAccountUsageBytes(acc) / Math.pow(1024, 3);
    const stillOver = quotaGb > 0 && usedGb >= quotaGb;
    if (['expired', 'quota_exhausted', 'quota_exceeded'].includes(acc.state) && !expiry.isExpired(expiryDate) && !stillOver) {
      db.prepare("UPDATE app_accounts SET state = 'active' WHERE id = ?").run(id);
      require('../lib/surfeo').local(acc, () => system.unlockSshUser(acc.username));
    }
    audit.log('admin', req.session.username, 'app_account_edit',
      `Compte Surfeo "${acc.username}" modifié (expiration ${expiryDate || 'jamais'}, quota ${quotaGb || 'illimité'} Go, ${maxDev} appareils)`, acc.reseller_id || null);
    res.redirect('/admin/app-accounts?success=' + encodeURIComponent(`Compte ${acc.username} mis à jour.`));
  } catch (e) {
    res.redirect('/admin/app-accounts?error=' + encodeURIComponent(e.message));
  }
});

router.post('/:id/revoke', (req, res) => {
  const id = req.params.id;
  try {
    const account = db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(id);
    if (!account) throw new Error('Compte introuvable.');

    db.prepare('UPDATE app_accounts SET state = \'revoked\' WHERE id = ?').run(id);
    db.prepare('UPDATE activation_keys SET status = \'revoked\' WHERE app_account_id = ?').run(id);

    audit.log('admin', req.session.username, 'app_account_revoke', `Révocation du compte app "${account.username}"`);
    res.redirect('/admin/app-accounts?success=' + encodeURIComponent(`Compte ${account.username} révoqué.`));
  } catch (e) {
    res.redirect('/admin/app-accounts?error=' + encodeURIComponent(e.message));
  }
});

// Delete account
router.post('/:id/delete', (req, res) => {
  const id = req.params.id;
  try {
    const account = db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(id);
    if (!account) throw new Error('Compte introuvable.');

    // Delete system user
    require('../lib/surfeo').local(account, () => system.deleteSshUser(account.username));

    db.prepare('DELETE FROM app_accounts WHERE id = ?').run(id);

    audit.log('admin', req.session.username, 'app_account_delete', `Suppression du compte app "${account.username}"`);
    res.redirect('/admin/app-accounts?success=' + encodeURIComponent(`Compte ${account.username} supprimé.`));
  } catch (e) {
    res.redirect('/admin/app-accounts?error=' + encodeURIComponent(e.message));
  }
});

module.exports = router;
