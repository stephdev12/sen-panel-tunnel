// Actions sur un client (table clients) et sur un compte Surfeo (table app_accounts).
// Les mêmes écrans servent à l'admin et au revendeur : seuls changent les comptes visibles
// (`find`) et la page de retour (`home`).
const db = require('../db/database');
const clientsLib = require('../lib/clients');
const quota = require('../lib/quota');
const surfeo = require('../lib/surfeo');
const system = require('../lib/system');
const types = require('../lib/types');
const audit = require('../lib/audit');
const usage = require('../lib/usage');
const npv = require('../lib/npv');

/** Client prêt à afficher : consommation, appareils en ligne, type et serveur. */
function viewClient(c, cache = {}) {
  const d = c._online != null ? { online: c._online, over: c._over } : quota.devicesOf(c);
  let type = null;
  try { type = types.resolveForClient(c); } catch { /* type supprimé */ }
  if (!cache.nodes) cache.nodes = new Map(db.prepare('SELECT id, name FROM nodes').all().map((n) => [n.id, n.name]));
  return {
    ...c,
    usageGb: c.usageGb !== undefined ? c.usageGb : clientsLib.clientUsageGb(c),
    online: d.online,
    over: d.over,
    typeName: type ? type.name : ({ xray: 'V2Ray', zivpn: 'ZiVPN' }[c.type] || 'SSH'),
    nodeName: cache.nodes.get(c.node_id) || 'Serveur principal'
  };
}

/** Comptes Surfeo prêts à afficher ; where/params limitent la liste. */
function viewSurfeo(where = '1 = 1', ...params) {
  const live = require('../lib/nodes').liveNodeIds();
  const devices = new Map();
  for (const d of db.prepare('SELECT * FROM app_account_devices ORDER BY id').all()) {
    if (!devices.has(d.app_account_id)) devices.set(d.app_account_id, []);
    devices.get(d.app_account_id).push(d);
  }
  return db.prepare(`
    SELECT a.*, p.name AS profile_name, r.username AS reseller_name, n.name AS node_name,
      (SELECT key_last4 FROM activation_keys k WHERE k.app_account_id = a.id AND k.status != 'revoked' ORDER BY k.id DESC LIMIT 1) AS key_last4,
      (SELECT status FROM activation_keys k WHERE k.app_account_id = a.id AND k.status != 'revoked' ORDER BY k.id DESC LIMIT 1) AS key_status
    FROM app_accounts a
    LEFT JOIN connection_profiles p ON p.id = a.profile_id
    LEFT JOIN resellers r ON r.id = a.reseller_id
    LEFT JOIN nodes n ON n.id = a.node_id
    WHERE ${where}
    ORDER BY COALESCE(NULLIF(a.client_name, ''), a.username) COLLATE NOCASE
  `).all(...params).map((a) => ({
    ...a,
    usageGb: usage.appBytes(a) / 1024 ** 3,
    online: surfeo.onlineDevices(a, live),
    devices: devices.get(a.id) || [],
    max_devices: a.max_devices || 2
  }));
}

/** Host et chemin propres au client : affichés si le revendeur les a remplis, ou si son type les demande. */
function wsOf(c) {
  if (c.type !== 'xray') return null;
  const t = types.resolveForClient(c);
  if (!c.ws_host && !(t && t.v2 && t.v2.ask === '1')) return null;
  return { host: c.ws_host || '', path: c.ws_path || '', defaultPath: (t && (t.v2.path || types.V2_DEFAULT_PATH[t.kind])) || '/vless' };
}

function clientActions(router, { find, home, actor, base }) {
  const run = (fn) => (req, res) => {
    const c = find(req, req.params.id);
    const to = c ? home(req, c) : base;
    try {
      if (!c) throw new Error('Client introuvable ou déjà supprimé.');
      return res.done(to, fn(c, req));
    } catch (e) { return res.fail(to, e); }
  };
  const page = (view, data) => (req, res) => {
    const c = find(req, req.params.id);
    if (!c) return res.status(404).render('message', { title: 'Client introuvable', text: 'Il a peut-être été supprimé.' });
    const npvOn = npv.enabled() && npv.supported(c);
    return res.sheet(view, { nav: 'clients', backTo: home(req, c), base, npvOn, ...data(c) });
  };

  router.get('/clients/:id', page('partials/client_detail', (c) => ({ c: viewClient(c), history: usage.last14('client', c), ws: wsOf(c) })));
  router.get('/clients/:id/sheet', page('partials/client_sheet', (c) => ({ c: viewClient(c), sheet: types.buildSheet(c) })));

  // NPV Tunnel : fichier bloqué sur le téléphone du client, ou lien à partager
  router.get('/clients/:id/npv', page('partials/npv_sheet', (c) => {
    const file = npv.fileOf(c.id);
    let text = null;
    try { if (file && !file.recipients) text = npv.sshText(c); } catch { /* serveur sans adresse */ }
    return { c, file, title: npv.titleOf(c), v2: npv.canSubscribe(c), pastable: !!file && npv.pastable(c, file), sshText: text };
  }));
  const npvAction = (fn) => async (req, res) => {
    const c = find(req, req.params.id);
    const to = c ? home(req, c) : base;
    try {
      if (!c) throw new Error('Client introuvable ou déjà supprimé.');
      await fn(c, req, res);
      req.session.openSheet = `${c.id}/npv`;
      return res.done(to, null);
    } catch (e) { return res.fail(to, e); }
  };
  router.post('/clients/:id/npv', npvAction((c, req, res) => npv.make(c, {
    kind: req.body.kind, audience: req.body.audience, keys: req.body.public_key, mobileOnly: req.body.mobile_only === '1'
  }, res.locals.panelBaseUrl, actor(req))));
  router.post('/clients/:id/npv/cancel', npvAction((c, req) => npv.cancel(c, actor(req))));

  router.post('/clients/:id/edit', run((c, req) => { clientsLib.editClient(c.id, req.body, actor(req)); return `« ${c.identifier} » enregistré.`; }));
  router.post('/clients/:id/renew', run((c, req) => {
    const r = clientsLib.renewClient(c.id, { days: req.body.days, resetUsage: req.body.reset_usage === '1' }, actor(req));
    return `« ${c.identifier} » est renouvelé jusqu'au ${require('../lib/ui').date(r.end)}.`;
  }));
  router.post('/clients/:id/password', run((c, req) => {
    const pwd = clientsLib.changeClientPassword(c.id, req.body.new_password, actor(req));
    req.session.openSheet = c.type === 'zivpn' ? null : `${c.id}/sheet`;
    return c.type === 'zivpn' ? `Nouveau mot de passe : ${pwd}` : 'Mot de passe changé. Renvoyez la fiche à votre client.';
  }));
  router.post('/clients/:id/reset-usage', run((c, req) => { clientsLib.resetClientUsage(c.id, actor(req)); return `Compteur de « ${c.identifier} » remis à zéro.`; }));
  router.post('/clients/:id/toggle-lock', run((c, req) => {
    const now = clientsLib.toggleLock(c.id, actor(req));
    return now === 'active' ? `« ${c.identifier} » est réactivé.` : (now === 'locked_manual' ? `« ${c.identifier} » est en pause.`
      : `La pause de « ${c.identifier} » est levée, mais son forfait est terminé : renouvelez-le.`);
  }));
  router.post('/clients/:id/delete', run((c, req) => { clientsLib.deleteClient(c.id, actor(req)); return `« ${c.identifier} » est supprimé.`; }));
}

function surfeoActions(router, { prefix, find, home, actor, base, byAdmin }) {
  const log = (req, acc, action, text) => { const a = actor(req); audit.log(a.type, a.name, action, text, acc.reseller_id || null); };
  const nameOf = (a) => a.client_name || a.username;
  const run = (fn) => (req, res) => {
    const a = find(req, req.params.id);
    const to = a ? home(req, a) : base;
    try {
      if (!a) throw new Error('Compte Surfeo introuvable ou déjà supprimé.');
      return res.done(to, fn(a, req));
    } catch (e) { return res.fail(to, e); }
  };
  const showKey = (req, a, k) => { req.session.createdKey = { name: nameOf(a), key: k.key, deviceId: a.device_id || '', maxDevices: a.max_devices || 2 }; };
  /** La demande de renouvellement du client est traitée ; son appli relit le forfait. */
  const settle = (a) => {
    try {
      if (a.reseller_id && require('../lib/clientLink').settleRequestsFor(a.id, a.reseller_id)) {
        db.prepare('UPDATE app_accounts SET config_rev = config_rev + 1 WHERE id = ?').run(a.id);
      }
    } catch (e) { console.warn('Demande de renouvellement :', e.message); }
  };

  router.get(prefix + '/:id(\\d+)', (req, res) => {
    const a = find(req, req.params.id);
    if (!a) return res.status(404).render('message', { title: 'Compte introuvable', text: 'Il a peut-être été supprimé.' });
    return res.sheet('partials/surfeo_detail', {
      nav: 'surfeo', backTo: home(req, a), base: prefixUrl(req), byAdmin, a: viewSurfeo('a.id = ?', a.id)[0], history: usage.last14('app', a)
    });
  });
  const prefixUrl = (req) => req.baseUrl + prefix;

  router.post(prefix + '/:id/edit', run((a, req) => {
    const r = surfeo.editAccount(a, req.body, { byAdmin });
    settle(a);
    log(req, a, 'app_account_edit', `Compte Surfeo « ${nameOf(a)} » modifié (fin : ${r.expiryDate || 'aucune'}, ${r.quotaGb || 'illimité'} Go, ${r.maxDev} appareil(s))`);
    return `« ${nameOf(a)} » enregistré.`;
  }));
  router.post(prefix + '/:id/renew', run((a, req) => {
    const r = surfeo.renewAccount(a, { days: req.body.days, resetUsage: req.body.reset_usage === '1' }, { byAdmin });
    settle(a);
    log(req, a, 'app_account_renew', `Compte Surfeo « ${nameOf(a)} » renouvelé de ${r.days} jour(s)`);
    return `« ${nameOf(a)} » est renouvelé jusqu'au ${require('../lib/ui').date(r.end)}.`;
  }));
  router.post(prefix + '/:id/reset-traffic', run((a, req) => {
    surfeo.resetTraffic(a);
    log(req, a, 'app_account_reset_traffic', `Compteur de « ${nameOf(a)} » remis à zéro`);
    return `Compteur de « ${nameOf(a)} » remis à zéro.`;
  }));
  router.post(prefix + '/:id/reset-devices', run((a, req) => {
    surfeo.resetDevices(a);
    log(req, a, 'app_account_reset_devices', `Téléphones de « ${nameOf(a)} » dissociés`);
    return `Les téléphones de « ${nameOf(a)} » sont dissociés. Donnez-lui une nouvelle clé pour en activer un autre.`;
  }));
  router.post(prefix + '/:id/regenerate-key', run((a, req) => {
    const k = surfeo.newKey(a);
    // compte révoqué : une nouvelle clé le rouvre
    if (a.state === 'revoked') db.prepare("UPDATE app_accounts SET state = 'pending', public_key = NULL WHERE id = ?").run(a.id);
    log(req, a, 'app_key_regenerate', `Nouvelle clé d'activation pour « ${nameOf(a)} »`);
    showKey(req, a, k);
    return null;
  }));
  router.post(prefix + '/:id/delete', run((a, req) => {
    surfeo.deleteAccount(a);
    log(req, a, 'app_account_delete', `Compte Surfeo « ${nameOf(a)} » supprimé`);
    return `« ${nameOf(a)} » est supprimé.`;
  }));

  if (!byAdmin) return;
  router.post(prefix + '/:id/change-device-id', run((a, req) => {
    const { formatDeviceId, validateDeviceId } = require('../lib/crockford');
    const id = formatDeviceId(req.body.new_device_id);
    if (!validateDeviceId(id)) throw new Error('ID d\'appareil invalide : recopiez-le tel qu\'affiché dans l\'appli Surfeo.');
    db.prepare("UPDATE app_accounts SET device_id = ?, public_key = NULL, state = 'pending' WHERE id = ?").run(id, a.id);
    const k = surfeo.newKey(a);
    log(req, a, 'app_change_device', `Téléphone de « ${nameOf(a)} » changé : ${a.device_id || 'aucun'} → ${id}`);
    showKey(req, { ...a, device_id: id }, k);
    return null;
  }));
  router.post(prefix + '/:id/revoke', run((a, req) => {
    db.prepare("UPDATE app_accounts SET state = 'revoked', online = 0 WHERE id = ?").run(a.id);
    db.prepare("UPDATE activation_keys SET status = 'revoked' WHERE app_account_id = ?").run(a.id);
    surfeo.local(a, () => system.lockSshUser(a.username));
    log(req, a, 'app_account_revoke', `Compte Surfeo « ${nameOf(a)} » révoqué`);
    return `« ${nameOf(a)} » est révoqué : sa clé ne marche plus. Une nouvelle clé le rouvrira.`;
  }));
}

/** Création d'un client classique depuis le formulaire partagé. */
function createClient(req, reseller, actor) {
  const b = req.body;
  if (b.type_id === 'zivpn') {
    const input = require('../lib/input');
    const days = input.int(b.duration_days, { def: 0, min: 0, max: 3650, label: 'Durée' });
    const r = clientsLib.createClient(reseller.id, {
      type: 'zivpn', password: b.password, quotaGb: b.quotaGb, protocols: ['zivpn'], expiryDate: days > 0 ? input.extend(null, days) : b.expiryDate
    }, actor);
    return `Compte ZiVPN créé. Mot de passe : ${r.identifier}`;
  }
  const created = clientsLib.createFromType(reseller.id, b, actor);
  req.session.openSheet = `${created.id}/sheet`; // sa fiche s'ouvre au retour sur la page
  return null;
}

/** Lit puis efface ce qui ne s'affiche qu'une fois (fiche du nouveau client, clé d'activation). */
function takeOnce(req, key) { const v = req.session[key] || null; if (v) req.session[key] = null; return v; }

module.exports = { clientActions, surfeoActions, viewClient, viewSurfeo, createClient, takeOnce };
