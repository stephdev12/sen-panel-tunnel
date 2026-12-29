const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db/database');
const quota = require('../lib/quota');
const clientsLib = require('../lib/clients');
const audit = require('../lib/audit');
const connectionInfo = require('../lib/connectionInfo');
const config = require('../config');
const system = require('../lib/system');
const expiry = require('../lib/expiry');
const { requireAdmin } = require('../middleware/auth');
const systemInfo = require('../lib/systemInfo');

const router = express.Router();
router.use(requireAdmin);

function actorFrom(req) {
  return { type: 'admin', name: req.session.username };
}

function daysUntil(dateStr) {
  if (!dateStr) return null;
  const d = new Date(String(dateStr).replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return null;
  return Math.ceil((d.getTime() - Date.now()) / 86400000);
}

router.get('/', (req, res) => {
  const resellers = db.prepare('SELECT * FROM resellers ORDER BY created_at DESC').all();
  const enriched = resellers.map((r) => {
    const stats = quota.getResellerStats(r);
    const quotaPct = r.data_quota_gb ? Math.min(100, Math.round((stats.consumedTotalGb / r.data_quota_gb) * 100)) : null;
    const surfeoPct = r.surfeo_quota_gb ? Math.min(100, Math.round((stats.surfeoConsumedTotalGb / r.surfeo_quota_gb) * 100)) : null;
    return { ...r, stats, quotaPct, surfeoPct, daysLeft: daysUntil(r.expiry_date) };
  });

  // Alerts: what needs the admin's attention right now
  const alerts = [];
  const health = systemInfo.getHealth();
  if (!health.limiter) {
    alerts.push({ level: 'danger', icon: 'gauge', resellerId: null, text: 'Compteur de consommation arrêté : les quotas ne bougent plus' });
  }
  for (const r of enriched) {
    if (r.status !== 'active') alerts.push({ level: 'danger', icon: 'lock', resellerId: r.id, text: `${r.username} : compte verrouillé` });
    else if (r.daysLeft != null && r.daysLeft <= 7) alerts.push({ level: 'warning', icon: 'calendar-clock', resellerId: r.id, text: `${r.username} : expire dans ${Math.max(0, r.daysLeft)} j` });
    if (r.quotaPct != null && r.quotaPct >= 85) alerts.push({ level: r.quotaPct >= 100 ? 'danger' : 'warning', icon: 'database', resellerId: r.id, text: `${r.username} : quota simple à ${r.quotaPct}%` });
    if (r.surfeoPct != null && r.surfeoPct >= 85) alerts.push({ level: r.surfeoPct >= 100 ? 'danger' : 'warning', icon: 'smartphone', resellerId: r.id, text: `${r.username} : quota Surfeo à ${r.surfeoPct}%` });
  }

  const totals = {
    resellers: enriched.length,
    resellersActive: enriched.filter((r) => r.status === 'active').length,
    clients: enriched.reduce((a, r) => a + r.stats.activeClientCount, 0),
    clientsLocked: enriched.reduce((a, r) => a + r.stats.lockedClientCount, 0),
    online: enriched.reduce((a, r) => a + r.stats.onlineClientCount, 0),
    capacity: enriched.reduce((a, r) => a + (r.max_users || 0), 0),
    consumedGb: enriched.reduce((a, r) => a + r.stats.consumedTotalGb, 0),
    surfeoGb: enriched.reduce((a, r) => a + (r.stats.surfeoConsumedTotalGb || 0), 0),
    surfeoAccounts: db.prepare('SELECT COUNT(*) AS n FROM app_accounts').get().n,
    surfeoActive: db.prepare("SELECT COUNT(*) AS n FROM app_accounts WHERE state = 'active'").get().n
  };
  // Grand total of all consumption: resellers' clients and Surfeo, plus Surfeo accounts
  // created by the admin (no reseller), plus the quota handed out to resellers.
  const usageLib = require('../lib/usage');
  let adminSurfeoGb = 0;
  for (const a of db.prepare('SELECT id, username, node_id, usage_bytes FROM app_accounts WHERE reseller_id IS NULL').all()) {
    adminSurfeoGb += usageLib.appBytes(a) / 1024 ** 3;
  }
  totals.surfeoGb += adminSurfeoGb;
  totals.totalGb = totals.consumedGb + totals.surfeoGb;
  totals.quotaGb = enriched.reduce((a, r) => a + (r.data_quota_gb || 0), 0);
  totals.surfeoQuotaGb = enriched.reduce((a, r) => a + (r.surfeo_quota_gb || 0), 0);
  totals.unlimited = enriched.filter((r) => r.data_quota_gb == null).length;

  // Per server (accounts currently on it; accounts without a server count on the main one)
  const nodeList = require('../lib/nodes').listWithStats();
  const localNode = nodeList.find((n) => n.is_local);
  const perNode = new Map(nodeList.map((n) => [n.id, { name: n.name, gb: 0 }]));
  const bucket = (nodeId) => perNode.get(nodeId || (localNode && localNode.id));
  for (const c of db.prepare("SELECT id, identifier, node_id, usage_bytes FROM clients WHERE deleted = 0 AND type IN ('ssh','xray')").all()) {
    const b = bucket(c.node_id); if (b) b.gb += usageLib.clientBytes(c) / 1024 ** 3;
  }
  for (const a of db.prepare('SELECT id, username, node_id, usage_bytes FROM app_accounts').all()) {
    const b = bucket(a.node_id); if (b) b.gb += usageLib.appBytes(a) / 1024 ** 3;
  }
  totals.perNode = [...perNode.values()].filter((n) => n.gb > 0).sort((x, y) => y.gb - x.gb);

  const topConsumers = [...enriched]
    .sort((a, b) => (b.stats.consumedTotalGb + (b.stats.surfeoConsumedTotalGb || 0)) - (a.stats.consumedTotalGb + (a.stats.surfeoConsumedTotalGb || 0)))
    .slice(0, 5);

  res.render('admin/dashboard', {
    resellers: enriched,
    nodes: nodeList,
    protocols: config.PROTOCOLS,
    activity: audit.recent(null, 8),
    alerts,
    totals,
    topConsumers,
    health,
    uptime: systemInfo.getUptime(),
    error: req.query.error,
    success: req.query.success
  });
});

router.post('/users/create', (req, res) => {
  try {
    const { username, password, conn_limit, bandwidth_gb, expiry_date } = req.body;
    if (!username || !password) throw new Error('Nom d\'utilisateur et mot de passe requis.');
    system.createSshUser({
      username: username.trim(),
      password: password.trim(),
      expiryDate: expiry_date || null,
      maxConnections: parseInt(conn_limit, 10) || 1,
      quotaGb: bandwidth_gb ? parseFloat(bandwidth_gb) : null
    });
    audit.log(actorFrom(req), 'create_ssh_user', `Created SSH user ${username}`);
    res.redirect('/admin?success=' + encodeURIComponent(`Utilisateur ${username} créé avec succès.`));
  } catch (e) {
    res.redirect('/admin?error=' + encodeURIComponent(e.message));
  }
});

router.post('/users/:username/reset-quota', (req, res) => {
  try {
    const { username } = req.params;
    system.resetSshUsage(username);
    try { system.unlockSshUser(username); } catch {}

    const client = db.prepare('SELECT * FROM clients WHERE identifier = ? AND deleted = 0').get(username);
    if (client) {
      const isDateExpired = expiry.isExpired(client.expiry_date);
      if (client.status === 'locked_expired' && !isDateExpired) {
        db.prepare("UPDATE clients SET status = 'active' WHERE id = ?").run(client.id);
      }
    }

    const appAcc = db.prepare('SELECT * FROM app_accounts WHERE username = ?').get(username);
    if (appAcc && (appAcc.state === 'expired' || appAcc.state === 'quota_exceeded')) {
      const isDateExpired = expiry.isExpired(appAcc.expiry_date);
      if (!isDateExpired) {
        db.prepare("UPDATE app_accounts SET state = 'active' WHERE id = ?").run(appAcc.id);
      }
    }

    audit.log(actorFrom(req), 'reset_ssh_quota', `Trafic remis à zéro pour l'utilisateur ${username}`);
    const back = req.header('Referer') || '/admin';
    const sep = back.includes('?') ? '&' : '?';
    res.redirect(back + sep + 'success=' + encodeURIComponent(`Trafic réinitialisé à zéro pour ${username}.`));
  } catch (e) {
    res.redirect('/admin?error=' + encodeURIComponent(e.message));
  }
});

router.post('/users/:username/delete', (req, res) => {
  try {
    const { username } = req.params;
    system.deleteSshUser(username);
    audit.log(actorFrom(req), 'delete_ssh_user', `Deleted SSH user ${username}`);
    res.redirect('/admin?success=' + encodeURIComponent(`Utilisateur ${username} supprimé avec succès.`));
  } catch (e) {
    res.redirect('/admin?error=' + encodeURIComponent(e.message));
  }
});

router.get('/activity', (req, res) => {
  const activity = audit.recent(null, 300);
  res.render('activity', { activity, backUrl: '/admin' });
});

router.post('/resellers', (req, res) => {
  try {
    const { username, password, max_users, data_quota_gb, max_surfeo_users, surfeo_quota_gb, expiry_date, notes, node_id } = req.body;
    const protocols = [].concat(req.body.protocols || []);
    if (!username || !password) throw new Error('Nom d\'utilisateur et mot de passe requis.');
    const nodeId = node_id ? (parseInt(node_id, 10) || null) : null;
    const isSubadmin = req.body.is_subadmin === '1' ? 1 : 0;
    const childLimit = parseInt(req.body.child_limit, 10) || 0;

    const hash = bcrypt.hashSync(password, 10);
    const info = db.prepare(`
      INSERT INTO resellers (username, password_hash, data_quota_gb, max_users, max_surfeo_users, surfeo_quota_gb, protocols, expiry_date, notes, node_id, is_subadmin, child_limit)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      username,
      hash,
      data_quota_gb === '' ? null : parseFloat(data_quota_gb),
      parseInt(max_users, 10) || 10,
      max_surfeo_users === '' ? 5 : (parseInt(max_surfeo_users, 10) || 0),
      surfeo_quota_gb === '' ? null : (parseFloat(surfeo_quota_gb) || null),
      JSON.stringify(protocols),
      expiry_date || null,
      notes || '',
      nodeId,
      isSubadmin,
      childLimit
    );

    audit.log('admin', req.session.username, 'reseller_create', `Création du reseller "${username}"`, info.lastInsertRowid);
    res.redirect('/admin?success=' + encodeURIComponent('Reseller créé avec succès.'));
  } catch (e) {
    res.redirect('/admin?error=' + encodeURIComponent(e.message));
  }
});

router.get('/resellers/:id', (req, res) => {
  const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(req.params.id);
  if (!reseller) return res.redirect('/admin?error=Reseller introuvable');
  const stats = quota.getResellerStats(reseller);
  const clientsWithUsage = stats.clients.map((c) => ({
    ...c,
    usageGb: clientsLib.clientUsageGb(c),
    connectionInfo: connectionInfo.buildConnectionInfo(c),
    password: clientsLib.getClientPassword(c),
    onlineCount: c._online
  }));
  const deletedClients = clientsLib.getDeletedClients(reseller.id);
  const activity = audit.recent(reseller.id, 10);

  const typesLib = require('../lib/types');
  const autoSheetId = req.session.sheetClientId || null;
  req.session.sheetClientId = null;
  res.render('admin/reseller_detail', {
    resellerRelays: require('../lib/relays').resellerOccupancy(reseller.id),
    reseller, stats, clients: clientsWithUsage, deletedClients, activity, protocols: config.PROTOCOLS,
    resellerTypes: typesLib.namesForReseller(reseller), serverTypes: typesLib.serversForReseller(reseller),
    resellerServer: typesLib.resellerServerTypes(reseller), nodes: require('../lib/nodes').listWithStats(),
    allTypeNames: typesLib.allNames(), autoSheetId,
    error: req.query.error, success: req.query.success
  });
});

router.post('/resellers/:id/edit', (req, res) => {
  const id = req.params.id;
  try {
    const { max_users, data_quota_gb, max_surfeo_users, surfeo_quota_gb, expiry_date, notes, new_password } = req.body;
    const protocols = [].concat(req.body.protocols || []);
    const allowedTypes = [].concat(req.body.allowed_types || []).filter(Boolean);
    const nodeId = req.body.node_id ? (parseInt(req.body.node_id, 10) || null) : null;
    const isSubadmin = req.body.is_subadmin === '1' ? 1 : 0;
    const childLimit = parseInt(req.body.child_limit, 10) || 0;
    db.prepare('UPDATE resellers SET allowed_types = ?, node_id = ?, is_subadmin = ?, child_limit = ? WHERE id = ?')
      .run(JSON.stringify(allowedTypes), nodeId, isSubadmin, childLimit, id);

    db.prepare(`
      UPDATE resellers SET max_users = ?, data_quota_gb = ?, max_surfeo_users = ?, surfeo_quota_gb = ?, protocols = ?, expiry_date = ?, notes = ?
      WHERE id = ?
    `).run(
      parseInt(max_users, 10) || 10,
      data_quota_gb === '' ? null : parseFloat(data_quota_gb),
      max_surfeo_users === '' ? 5 : (parseInt(max_surfeo_users, 10) || 0),
      surfeo_quota_gb === '' ? null : (parseFloat(surfeo_quota_gb) || null),
      JSON.stringify(protocols),
      expiry_date || null,
      notes || '',
      id
    );

    if (new_password) {
      const hash = bcrypt.hashSync(new_password, 10);
      db.prepare('UPDATE resellers SET password_hash = ? WHERE id = ?').run(hash, id);
      db.prepare('DELETE FROM reseller_alt_passwords WHERE reseller_id = ?').run(id);
    }

    audit.log('admin', req.session.username, 'reseller_edit', 'Paramètres du reseller mis à jour' + (new_password ? ' (mot de passe changé)' : ''), id);
    res.redirect(`/admin/resellers/${id}?success=` + encodeURIComponent('Reseller mis à jour.'));
  } catch (e) {
    res.redirect(`/admin/resellers/${id}?error=` + encodeURIComponent(e.message));
  }
});

// Dedicated reseller password form (the detail page already posted here, but the route was
// missing and returned a 404).
router.post('/resellers/:id/password', (req, res) => {
  const id = req.params.id;
  try {
    const { new_password } = req.body;
    if (!new_password || new_password.length < 6) throw new Error('Le mot de passe doit contenir au moins 6 caractères.');
    const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(id);
    if (!reseller) throw new Error('Reseller introuvable.');
    db.prepare('UPDATE resellers SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(new_password, 10), id);
    db.prepare('DELETE FROM reseller_alt_passwords WHERE reseller_id = ?').run(id);
    audit.log('admin', req.session.username, 'reseller_password', `Mot de passe du reseller "${reseller.username}" changé`, id);
    res.redirect(`/admin/resellers/${id}?success=` + encodeURIComponent('Mot de passe du reseller mis à jour.'));
  } catch (e) {
    res.redirect(`/admin/resellers/${id}?error=` + encodeURIComponent(e.message));
  }
});

// "View as reseller": the admin opens the reseller's own dashboard to help/support them.
// The admin identity is kept in session.impersonator; a banner offers to switch back.
router.post('/resellers/:id/impersonate', (req, res) => {
  const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(req.params.id);
  if (!reseller) return res.redirect('/admin?error=' + encodeURIComponent('Reseller introuvable.'));
  const admin = { id: req.session.userId, username: req.session.username };
  const lang = req.session.lang;
  audit.log('admin', admin.username, 'reseller_impersonate', `Connexion à l'espace du reseller "${reseller.username}"`, reseller.id);
  req.session.regenerate((err) => {
    if (err) return res.redirect('/admin?error=' + encodeURIComponent('Session indisponible.'));
    Object.assign(req.session, { role: 'reseller', userId: reseller.id, username: reseller.username, impersonator: admin, lang });
    req.session.save(() => res.redirect('/reseller'));
  });
});

// Bulk-assign a server (and therefore its types) to many resellers at once
router.post('/resellers/bulk-assign', (req, res) => {
  try {
    const ids = [].concat(req.body.reseller_ids || []).map((x) => parseInt(x, 10)).filter(Boolean);
    const nodeId = req.body.node_id ? (parseInt(req.body.node_id, 10) || null) : null;
    if (!ids.length) throw new Error('Sélectionnez au moins un revendeur.');
    if (!nodeId) throw new Error('Choisissez un serveur.');
    if (!db.prepare('SELECT 1 FROM nodes WHERE id = ?').get(nodeId)) throw new Error('Serveur introuvable.');
    const upd = db.prepare('UPDATE resellers SET node_id = ? WHERE id = ? AND is_subadmin = 0');
    let n = 0;
    db.transaction(() => { for (const id of ids) n += upd.run(nodeId, id).changes; })();
    audit.log('admin', req.session.username, 'reseller_bulk_assign', `Serveur attribué à ${n} revendeur(s)`, null);
    res.redirect('/admin?success=' + encodeURIComponent(`${n} revendeur(s) rattaché(s) au serveur.`));
  } catch (e) { res.redirect('/admin?error=' + encodeURIComponent(e.message)); }
});

router.post('/resellers/:id/toggle-lock', (req, res) => {
  const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(req.params.id);
  const newStatus = reseller.status === 'active' ? 'locked_manual' : 'active';
  db.prepare('UPDATE resellers SET status = ? WHERE id = ?').run(newStatus, reseller.id);
  audit.log('admin', req.session.username, 'reseller_toggle_lock',
    `Reseller "${reseller.username}" ${newStatus === 'active' ? 'déverrouillé' : 'verrouillé'} manuellement`, reseller.id);

  const activeClients = db.prepare('SELECT * FROM clients WHERE reseller_id = ? AND deleted = 0').all(reseller.id);
  for (const c of activeClients) {
    try {
      if (newStatus === 'locked_manual') clientsLib.lockClient(c.id, actorFrom(req));
      else if (c.status !== 'locked_manual') clientsLib.unlockClient(c.id, actorFrom(req));
    } catch { /* keep going even if one account fails */ }
  }
  res.redirect(`/admin/resellers/${reseller.id}?success=` + encodeURIComponent('Statut du reseller mis à jour.'));
});

router.post('/resellers/:id/delete', (req, res) => {
  const id = req.params.id;
  try {
    const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(id);
    const activeClients = db.prepare('SELECT * FROM clients WHERE reseller_id = ? AND deleted = 0').all(id);
    for (const c of activeClients) {
      try { clientsLib.deleteClient(c.id, actorFrom(req)); } catch { /* continue cleanup */ }
    }
    db.prepare('DELETE FROM resellers WHERE id = ?').run(id);
    audit.log('admin', req.session.username, 'reseller_delete', `Suppression du reseller "${reseller ? reseller.username : id}" et de tous ses comptes`, null);
    res.redirect('/admin?success=' + encodeURIComponent('Reseller et ses comptes supprimés.'));
  } catch (e) {
    res.redirect('/admin?error=' + encodeURIComponent(e.message));
  }
});

router.post('/change-password', (req, res) => {
  try {
    const { new_password } = req.body;
    if (!new_password || new_password.length < 6) throw new Error('Le mot de passe doit contenir au moins 6 caractères.');
    const hash = bcrypt.hashSync(new_password, 10);
    db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(hash, req.session.userId);
    audit.log('admin', req.session.username, 'admin_change_password', 'Mot de passe admin changé', null);
    res.redirect('/admin?success=' + encodeURIComponent('Mot de passe admin mis à jour.'));
  } catch (e) {
    res.redirect('/admin?error=' + encodeURIComponent(e.message));
  }
});

router.get('/clients/:clientId/sheet', (req, res) => {
  const client = db.prepare('SELECT * FROM clients WHERE id = ? AND deleted = 0').get(req.params.clientId);
  if (!client) return res.status(404).json({ error: 'Client introuvable' });
  res.json(require('../lib/types').buildSheet(client));
});

router.post('/resellers/:id/clients', (req, res) => {
  const resellerId = req.params.id;
  try {
    if (req.body.type_id) {
      const created = clientsLib.createFromType(resellerId, req.body, actorFrom(req));
      req.session.sheetClientId = created.id;
      return res.redirect(`/admin/resellers/${resellerId}?success=` + encodeURIComponent(`Compte « ${created.identifier} » créé.`));
    }
    clientsLib.createClient(resellerId, req.body, actorFrom(req));
    res.redirect(`/admin/resellers/${resellerId}?success=` + encodeURIComponent('Compte client créé.'));
  } catch (e) {
    res.redirect(`/admin/resellers/${resellerId}?error=` + encodeURIComponent(e.message));
  }
});

router.post('/clients/:clientId/edit', (req, res) => {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.clientId);
  try {
    clientsLib.editClient(req.params.clientId, req.body, actorFrom(req));
    res.redirect(`/admin/resellers/${client.reseller_id}?success=` + encodeURIComponent('Client mis à jour.'));
  } catch (e) {
    res.redirect(`/admin/resellers/${client.reseller_id}?error=` + encodeURIComponent(e.message));
  }
});

router.post('/clients/:clientId/delete', (req, res) => {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.clientId);
  try {
    clientsLib.deleteClient(req.params.clientId, actorFrom(req));
    res.redirect(`/admin/resellers/${client.reseller_id}?success=` + encodeURIComponent('Client supprimé.'));
  } catch (e) {
    res.redirect(`/admin/resellers/${client.reseller_id}?error=` + encodeURIComponent(e.message));
  }
});

router.post('/clients/:clientId/reset-usage', (req, res) => {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.clientId);
  try {
    clientsLib.resetClientUsage(req.params.clientId, actorFrom(req));
    res.redirect(`/admin/resellers/${client.reseller_id}?success=` + encodeURIComponent('Consommation du client réinitialisée.'));
  } catch (e) {
    res.redirect(`/admin/resellers/${client.reseller_id}?error=` + encodeURIComponent(e.message));
  }
});

router.post('/resellers/:id/reset-quota', (req, res) => {
  const id = req.params.id;
  try {
    const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(id);
    if (!reseller) throw new Error('Reseller introuvable.');

    // Purely a *display* reset: clients and their live usage are left completely untouched,
    // and the historical "consommé par comptes supprimés" figure is untouched too. We just
    // capture the reseller's current raw total (live usage + everything banked so far) into
    // quota_reset_offset_gb, which getResellerStats() subtracts back out - so the displayed
    // consumed total drops to 0 right now, then grows again only from what's consumed from
    // this point forward, like zeroing an odometer trip counter.
    const statsBefore = quota.getResellerStats(reseller);
    const rawTotalGb = statsBefore.consumedTotalGb + (reseller.quota_reset_offset_gb || 0);
    db.prepare('UPDATE resellers SET quota_reset_offset_gb = ? WHERE id = ?').run(rawTotalGb, id);

    // Si le revendeur était bloqué pour dépassement de quota et n'a pas dépassé sa date d'expiration, le réactiver
    if (reseller.status === 'locked_expired') {
      const isDateExpired = expiry.isExpired(reseller.expiry_date);
      if (!isDateExpired) {
        db.prepare("UPDATE resellers SET status = 'active' WHERE id = ?").run(id);
      }
    }

    audit.log('admin', req.session.username, 'reseller_reset_quota',
      `Quota simple consommé remis à zéro pour "${reseller.username}" (consommation précédente : ${statsBefore.consumedTotalGb.toFixed(1)} Go)`, id);
    res.redirect(`/admin/resellers/${id}?success=` + encodeURIComponent('Quota de consommation simple du revendeur réinitialisé avec succès.'));
  } catch (e) {
    res.redirect(`/admin/resellers/${id}?error=` + encodeURIComponent(e.message));
  }
});

router.post('/resellers/:id/reset-surfeo-quota', (req, res) => {
  const id = req.params.id;
  try {
    const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(id);
    if (!reseller) throw new Error('Reseller introuvable.');

    const statsBefore = quota.getResellerStats(reseller);
    const rawSurfeoTotalGb = statsBefore.surfeoConsumedTotalGb + (reseller.surfeo_quota_reset_offset_gb || 0);
    db.prepare('UPDATE resellers SET surfeo_quota_reset_offset_gb = ? WHERE id = ?').run(rawSurfeoTotalGb, id);

    audit.log('admin', req.session.username, 'reseller_reset_surfeo_quota',
      `Quota Surfeo consommé remis à zéro pour "${reseller.username}" (consommation précédente : ${statsBefore.surfeoConsumedTotalGb.toFixed(1)} Go)`, id);
    res.redirect(`/admin/resellers/${id}?success=` + encodeURIComponent('Quota de consommation Surfeo du revendeur réinitialisé avec succès.'));
  } catch (e) {
    res.redirect(`/admin/resellers/${id}?error=` + encodeURIComponent(e.message));
  }
});

router.post('/clients/:clientId/toggle-lock', (req, res) => {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.clientId);
  try {
    if (client.status === 'locked_manual') clientsLib.unlockClient(req.params.clientId, actorFrom(req));
    else clientsLib.lockClient(req.params.clientId, actorFrom(req));
    res.redirect(`/admin/resellers/${client.reseller_id}?success=` + encodeURIComponent('Statut mis à jour.'));
  } catch (e) {
    res.redirect(`/admin/resellers/${client.reseller_id}?error=` + encodeURIComponent(e.message));
  }
});

router.post('/clients/:clientId/password', (req, res) => {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.clientId);
  try {
    const newPass = clientsLib.changeClientPassword(req.params.clientId, req.body.new_password, actorFrom(req));
    res.redirect(`/admin/resellers/${client.reseller_id}?success=` + encodeURIComponent('Mot de passe mis à jour : ' + newPass));
  } catch (e) {
    res.redirect(`/admin/resellers/${client.reseller_id}?error=` + encodeURIComponent(e.message));
  }
});

// ---- System management: Protocol Manager / Traffic Monitor / Block Torrent ----
// Mirrors the terminal panel (menu.sh)'s equivalent menu items - admin-only, since these
// are server-wide infrastructure changes, not per-reseller/per-client account management.
// Protocol status is READ-ONLY here (see lib/protocolManager.js) - installing/uninstalling
// stays in the terminal panel, which can ask the domain/port/version questions some of
// them need.
const protocolManager = require('../lib/protocolManager');
const trafficMonitor = require('../lib/trafficMonitor');
const torrentBlock = require('../lib/torrentBlock');

router.get('/system', (req, res) => {
  const iface = trafficMonitor.getDefaultInterface();
  res.render('admin/system', {
    protocols: protocolManager.getProtocolsWithStatus(),
    iface,
    totals: iface ? trafficMonitor.getTotalsSinceBoot(iface) : { rx: null, tx: null },
    vnstatInstalled: trafficMonitor.vnstatAvailable(),
    torrentBlockEnabled: torrentBlock.isEnabled(),
    osName: systemInfo.getOsName(),
    serverIp: systemInfo.getServerIp(),
    uptime: systemInfo.getUptime(),
    error: req.query.error, success: req.query.success
  });
});

router.get('/system/traffic', async (req, res) => {
  const iface = trafficMonitor.getDefaultInterface();
  if (!iface) return res.json({ error: 'no_interface' });
  const rate = await trafficMonitor.getLiveRate(iface);
  const totals = trafficMonitor.getTotalsSinceBoot(iface);
  res.json({ iface, rate, totals });
});

router.post('/system/torrent-block', (req, res) => {
  try {
    const enabled = torrentBlock.setEnabled(req.body.enabled === '1');
    audit.log('admin', req.session.username, 'torrent_block_toggle', `Torrent blocking ${enabled ? 'enabled' : 'disabled'}`, null);
    res.redirect('/admin/system?success=' + encodeURIComponent(enabled ? 'Torrent blocking enabled.' : 'Torrent blocking disabled.'));
  } catch (e) {
    res.redirect('/admin/system?error=' + encodeURIComponent(e.message));
  }
});

module.exports = router;
