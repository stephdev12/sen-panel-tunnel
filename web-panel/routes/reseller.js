// Espace revendeur (et sous-admin : mêmes pages, plus « Revendeurs »).
const express = require('express');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const db = require('../db/database');
const config = require('../config');
const quota = require('../lib/quota');
const locks = require('../lib/locks');
const audit = require('../lib/audit');
const input = require('../lib/input');
const types = require('../lib/types');
const nodesLib = require('../lib/nodes');
const subadmin = require('../lib/subadmin');
const relays = require('../lib/relays');
const surfeo = require('../lib/surfeo');
const link = require('../lib/clientLink');
const ui = require('../lib/ui');
const npv = require('../lib/npv');
const offers = require('../lib/offers');
const shared = require('./accountActions');
const { requireReseller, stamp } = require('../middleware/auth');

const router = express.Router();

// Fin de la visite d'un admin (avant requireReseller : marche même si le revendeur a été supprimé)
router.post('/exit-impersonation', (req, res) => {
  const imp = req.session && req.session.impersonator;
  if (!imp) return res.redirect('/login');
  const id = req.session.userId;
  return req.session.regenerate((err) => {
    if (err) return res.redirect('/login');
    Object.assign(req.session, { role: 'admin', userId: imp.id, username: imp.username, stamp: imp.stamp });
    return res.done(id ? `/admin/resellers/${id}` : '/admin/resellers', null);
  });
});

router.use(requireReseller);
router.use((req, res, next) => {
  res.locals.me = req.reseller;
  res.locals.pendingCount = link.pendingFor(req.reseller.id).length;
  next();
});

const actor = (req) => ({ type: 'reseller', name: req.session.username });
const log = (req, action, text) => audit.log('reseller', req.session.username, action, text, req.reseller.id);
const { maxSurfeoOf } = quota;
const zivpnFor = (r) => JSON.parse(r.protocols || '[]').includes('zivpn') && fs.existsSync(config.ZIVPN_CONFIG_FILE);

function assertActive(r) { if (r.status !== 'active') throw new Error('Votre compte est en pause : action impossible.'); }

/** Exécute une action puis revient à la page, avec un message clair en cas de refus. */
const act = (to, fn) => async (req, res) => {
  try { return res.done(to, await fn(req, res)); } catch (e) { return res.fail(to, e); }
};

/**
 * Connexions Surfeo qu'il peut vendre : celles de son serveur, et avec un quota par connexion seulement
 * celles que l'admin lui a données. `offer` = ce qu'il lui reste pour chacune.
 */
function profilesOf(reseller) {
  const node = reseller.node_id ? db.prepare('SELECT id, is_local FROM nodes WHERE id = ?').get(reseller.node_id) : null;
  if (!node) return [];
  const mine = offers.surfeo.offersOf(reseller);
  const up = offers.surfeo.parentOffers(reseller);
  // Les connexions sans serveur appartiennent au serveur principal
  return db.prepare(`SELECT * FROM connection_profiles WHERE is_active = 1 AND (node_id = ? ${node.is_local ? 'OR node_id IS NULL' : ''}) ORDER BY name COLLATE NOCASE`).all(node.id)
    .map((p) => { const key = offers.surfeo.keyOf({ profile_id: p.id }); return { ...p, key, offer: mine ? mine.find((o) => o.key === key) || null : null }; })
    .filter((p) => (!mine || p.offer) && (!up || offers.findIn(up, p.key)));
}
function pickProfile(reseller, id) {
  const p = profilesOf(reseller).find((x) => String(x.id) === String(id));
  if (!p) throw new Error('Choisissez une connexion de la liste.');
  return p;
}

/** Comptes qui se terminent dans les 3 jours. */
function endingSoon(list) {
  return list.filter((c) => { const d = ui.daysLeft(c.expiry_date); return d != null && d > 0 && d <= 3; });
}

/** Demandes de forfait envoyées depuis l'appli Surfeo. */
function requestsOf(reseller) {
  return link.pendingFor(reseller.id).map((r) => {
    // Forfait actuel du téléphone : chez ce revendeur -> « Renouveler » ; ailleurs -> simple mention
    const cur = link.accountOfDevice(r.device_id);
    const mine = cur && cur.reseller_id === reseller.id;
    return {
      ...r,
      current: mine ? { id: cur.id, name: cur.client_name || cur.username, end: cur.expiry_date, usable: link.usable(cur) } : null,
      elsewhere: !!(cur && !mine && link.usable(cur))
    };
  });
}

// ---- Accueil
router.get('/', (req, res) => {
  const r = req.reseller;
  const st = quota.getResellerStats(r);
  const cache = {};
  const clients = st.clients.map((c) => shared.viewClient(c, cache));
  const accounts = shared.viewSurfeo('a.reseller_id = ?', r.id);
  res.render('reseller/home', {
    nav: 'home', r, st, maxSurfeo: maxSurfeoOf(r), server: types.resellerServerTypes(r), requests: requestsOf(r),
    ending: [...endingSoon(clients).map((c) => ({ id: c.id, kind: 'clients', name: c.identifier, sub: c.typeName, end: c.expiry_date })),
      ...endingSoon(accounts.filter((a) => a.state !== 'revoked')).map((a) => ({ id: a.id, kind: 'surfeo', name: a.client_name || a.username, sub: 'Surfeo', end: a.expiry_date }))]
      .sort((a, b) => String(a.end).localeCompare(String(b.end))),
    stopped: clients.filter((c) => ['expired', 'quota'].includes(ui.clientState(c))).length,
    surfeoStopped: accounts.filter((a) => ['expired', 'quota', 'locked'].includes(ui.surfeoState(a))).length,
    sub: r.is_subadmin ? subadmin.stats(r) : null
  });
});

// Chiffres de la page ouverte, rafraîchis toutes les 20 s
router.get('/live', (req, res) => {
  const r = req.reseller;
  const st = quota.getResellerStats(r);
  const text = { online: ui.nb(st.onlineClientCount + st.surfeoOnlineCount, 0), used: ui.quotaText(st.total), surfeoUsed: ui.quotaText(st.surfeo) };
  const pct = {}; const on = {};
  if (st.total.quotaGb) pct.data = ui.pct(st.total.usedGb, st.total.quotaGb);
  if (st.surfeo.quotaGb) pct.surfeo = ui.pct(st.surfeo.usedGb, st.surfeo.quotaGb);
  for (const [k, list] of [['t', st.offers], ['s', st.surfeoOffers]]) {
    (list || []).forEach((o, i) => { text[k + i] = ui.offerText(o); if (o.quotaGb) pct[k + i] = ui.pct(o.usedGb, o.quotaGb); });
  }
  for (const c of st.clients) {
    text['c' + c.id] = ui.usageText(c.usageGb, c.quota_gb); text['co' + c.id] = onlineText(c._online, c.max_connections); on['co' + c.id] = c._online > 0;
    if (c.quota_gb > 0) pct['c' + c.id] = ui.pct(c.usageGb, c.quota_gb);
  }
  for (const a of shared.viewSurfeo('a.reseller_id = ?', r.id)) {
    text['a' + a.id] = ui.usageText(a.usageGb, a.quota_gb); text['ao' + a.id] = onlineText(a.online, a.max_devices); on['ao' + a.id] = a.online > 0;
    if (a.quota_gb > 0) pct['a' + a.id] = ui.pct(a.usageGb, a.quota_gb);
  }
  const rows = link.pendingFor(r.id);
  res.json({ text, pct, on, requests: rows.length, newest: rows.length ? rows[0].id : 0, latest: rows.length ? rows[0].client_name : '' });
});
function onlineText(n, max) { return max ? `${n}/${max} en ligne` : `${n} en ligne`; }

router.get('/activity', (req, res) => res.render('activity', { nav: 'settings', activity: audit.recentByActor(req.reseller.id, 'reseller', 300), backTo: '/reseller/settings' }));

// ---- Clients (HTTP Custom, v2rayNG…)
router.get('/clients', (req, res) => {
  const r = req.reseller;
  const st = quota.getResellerStats(r);
  const cache = {};
  const open = shared.takeOnce(req, 'openSheet');
  res.render('reseller/clients', {
    nav: 'clients', r, st, server: types.resellerServerTypes(r), zivpn: zivpnFor(r),
    clients: st.clients.map((c) => shared.viewClient(c, cache)).sort((a, b) => a.identifier.localeCompare(b.identifier)),
    autoload: open ? `/reseller/clients/${open}` : null
  });
});
router.get('/clients/new', (req, res) => {
  const r = req.reseller;
  res.sheet('partials/client_new', { nav: 'clients', backTo: '/reseller/clients', action: '/reseller/clients', r, server: types.resellerServerTypes(r), st: quota.getResellerStats(r), zivpn: zivpnFor(r), hosts: relays.recentHosts(r.id) });
});
router.post('/clients', act('/reseller/clients', (req) => shared.createClient(req, req.reseller, actor(req))));
shared.clientActions(router, {
  base: '/reseller/clients', actor,
  find: (req, id) => db.prepare('SELECT * FROM clients WHERE id = ? AND reseller_id = ? AND deleted = 0').get(id, req.reseller.id),
  home: () => '/reseller/clients'
});

// ---- Comptes Surfeo et demandes envoyées depuis l'appli
router.get('/surfeo', (req, res) => {
  const r = req.reseller;
  res.render('reseller/surfeo', {
    nav: 'surfeo', r, st: quota.getResellerStats(r), maxSurfeo: maxSurfeoOf(r), accounts: shared.viewSurfeo('a.reseller_id = ?', r.id),
    requests: requestsOf(r), createdKey: shared.takeOnce(req, 'createdKey')
  });
});
router.get('/surfeo/new', (req, res) => {
  const r = req.reseller;
  res.sheet('partials/surfeo_new', { nav: 'surfeo', backTo: '/reseller/surfeo', action: '/reseller/surfeo/create', profiles: profilesOf(r), nodes: null, r, st: quota.getResellerStats(r), maxSurfeo: maxSurfeoOf(r) });
});
router.post('/surfeo/create', act('/reseller/surfeo', (req) => {
  const k = surfeo.createAccount({ reseller: req.reseller, profile: pickProfile(req.reseller, req.body.profile_id), nodeId: req.reseller.node_id || null, body: req.body });
  log(req, 'app_account_create', `Compte Surfeo « ${k.username} » créé (${k.maxDevices} appareil(s))`);
  req.session.createdKey = { name: k.username, key: k.key, deviceId: k.deviceId, maxDevices: k.maxDevices };
  return null;
}));
shared.surfeoActions(router, {
  prefix: '/surfeo', base: '/reseller/surfeo', actor, byAdmin: false,
  find: (req, id) => db.prepare('SELECT * FROM app_accounts WHERE id = ? AND reseller_id = ?').get(id, req.reseller.id),
  home: () => '/reseller/surfeo'
});

router.get('/requests/:id(\\d+)', (req, res) => {
  const q = requestsOf(req.reseller).find((x) => x.id === parseInt(req.params.id, 10));
  if (!q) return res.status(404).render('message', { title: 'Demande introuvable', text: 'Elle a déjà été traitée.' });
  const r = req.reseller;
  return res.sheet('partials/request', {
    nav: 'surfeo', backTo: '/reseller/surfeo', q, r, profiles: profilesOf(r), st: quota.getResellerStats(r),
    accounts: db.prepare("SELECT id, username, client_name FROM app_accounts WHERE reseller_id = ? AND state != 'revoked' ORDER BY COALESCE(NULLIF(client_name, ''), username) COLLATE NOCASE").all(r.id)
  });
});
router.post('/requests/:id/deliver', act('/reseller/surfeo', (req) => {
  assertActive(req.reseller);
  const acc = link.deliver(req.reseller, parseInt(req.params.id, 10), {
    profile: pickProfile(req.reseller, req.body.profile_id), quotaGb: req.body.quota_gb, days: req.body.days, maxDevices: req.body.max_devices
  });
  log(req, 'app_account_deliver', `Forfait livré à ${acc.client_name} : ${acc.quota_gb || 'illimité'} Go, jusqu'au ${ui.date(acc.expiry_date)}`);
  return `Forfait livré à ${acc.client_name}. Il touche « Actualiser » dans Surfeo et c'est prêt.`;
}));
router.post('/requests/:id/transfer', act('/reseller/surfeo', (req) => {
  assertActive(req.reseller);
  const acc = link.transfer(req.reseller, parseInt(req.params.id, 10), parseInt(req.body.account_id, 10));
  log(req, 'app_account_transfer', `Forfait « ${acc.client_name || acc.username} » transféré sur un nouveau téléphone`);
  return `Forfait transféré sur le nouveau téléphone de ${acc.client_name || acc.username}. Il touche « Actualiser ».`;
}));
router.post('/requests/:id/delete', act('/reseller/surfeo', (req) => `Demande de ${link.deleteRegistration(req.reseller, parseInt(req.params.id, 10)).client_name} supprimée.`));

// ---- Revendeurs d'un sous-admin
const team = express.Router();
team.use((req, res, next) => (req.reseller.is_subadmin ? next() : res.redirect('/reseller')));
const openNodes = (current) => nodesLib.listWithStats().filter((n) => n.status !== 'disabled' || n.id === current);
team.get('/', (req, res) => {
  const sub = subadmin.stats(req.reseller);
  const names = new Map(db.prepare('SELECT id, name FROM nodes').all().map((n) => [n.id, n.name]));
  for (const c of sub.children) c.nodeName = names.get(c.node_id) || null;
  res.render('reseller/team', { nav: 'team', r: req.reseller, sub, createdLogin: shared.takeOnce(req, 'createdLogin') });
});
const childForm = (req, res, r) => {
  const nodes = openNodes(r && r.node_id);
  const sub = subadmin.stats(req.reseller);
  res.sheet('partials/reseller_form', {
    nav: 'team', backTo: '/reseller/team', r, sub, nodes, zivpn: false, subadmins: [], strays: 0, fixed: { zivpn: null, other: null },
    stats: r ? quota.getResellerStats(r) : null, groups: offers.formGroups(nodes, r, sub.offers),
    surfeo: { groups: offers.surfeo.formGroups(nodes, r, sub.surfeoOffers), strays: 0, other: null, fresh: offers.surfeo.fresh(r) }, action: r ? `/reseller/team/${r.id}/edit` : '/reseller/team'
  });
};
team.get('/new', (req, res) => childForm(req, res, null));
team.get('/:id(\\d+)', (req, res) => { try { return childForm(req, res, subadmin.ownsChild(req.reseller, req.params.id)); } catch { return res.redirect('/reseller/team'); } });
team.post('/', act('/reseller/team', (req, res) => {
  subadmin.createChild(req.reseller, req.body);
  req.session.createdLogin = { name: String(req.body.username).trim(), password: req.body.password, url: res.locals.panelBaseUrl };
  return null;
}));
team.post('/:id/edit', act('/reseller/team', (req) => {
  const c = subadmin.ownsChild(req.reseller, req.params.id);
  subadmin.editChild(req.reseller, c, req.body);
  return `« ${c.username} » enregistré.`;
}));
team.post('/:id/toggle-lock', act('/reseller/team', (req) => {
  const c = subadmin.ownsChild(req.reseller, req.params.id);
  return locks.toggleReseller(c, actor(req)) === 'active' ? `${c.username} est réactivé, ses clients aussi.` : `${c.username} et ses clients sont en pause.`;
}));
team.post('/:id/delete', act('/reseller/team', (req) => {
  const c = subadmin.ownsChild(req.reseller, req.params.id);
  locks.deleteReseller(c, actor(req));
  log(req, 'subadmin_delete_reseller', `Revendeur « ${c.username} » supprimé avec tous ses comptes`);
  return `${c.username} et ses comptes sont supprimés.`;
}));
router.use('/team', team);

// ---- Réglages
router.get('/settings', (req, res) => {
  const r = req.reseller;
  res.render('reseller/settings', { nav: 'settings', r, server: types.resellerServerTypes(r), relays: relays.resellerOccupancy(r.id), maxPerHost: relays.MAX_PER_HOST, maxSurfeo: maxSurfeoOf(r), npvOn: npv.enabled() });
});

router.post('/change-password', async (req, res) => {
  const to = '/reseller/settings';
  try {
    const visiting = !!req.session.impersonator;
    if (!visiting && !await checkPassword(req.reseller, req.body.current_password)) throw new Error('Mot de passe actuel incorrect.');
    subadmin.setPassword(req.reseller.id, input.panelPassword(req.body.new_password));
    if (!visiting) req.session.stamp = stamp(db.prepare('SELECT password_hash FROM resellers WHERE id = ?').get(req.reseller.id).password_hash);
    log(req, 'reseller_change_password', 'Mot de passe changé');
    return res.done(to, 'Mot de passe changé. Les autres sessions sont fermées.');
  } catch (e) { return res.fail(to, e); }
});
async function checkPassword(r, pwd) {
  const hashes = [r.password_hash, ...db.prepare('SELECT password_hash FROM reseller_alt_passwords WHERE reseller_id = ?').all(r.id).map((x) => x.password_hash)];
  for (const h of hashes) if (await bcrypt.compare(String(pwd || ''), h).catch(() => false)) return true;
  return false;
}

// Numéro WhatsApp : les clients le tapent dans Surfeo pour s'inscrire chez ce revendeur
router.post('/whatsapp', act('/reseller/settings', (req) => {
  const d = link.setResellerWhatsapp(req.reseller.id, req.body.whatsapp);
  log(req, 'reseller_whatsapp', d ? `Numéro WhatsApp enregistré : +${d}` : 'Numéro WhatsApp retiré');
  return d ? `Numéro +${d} enregistré.` : 'Numéro retiré : plus aucun client ne peut s\'inscrire chez vous.';
}));

// Ce que ses clients voient dans NPV Tunnel : le nom de son activité et un message
router.post('/npv', act('/reseller/settings', (req) => {
  const name = npv.clip(String(req.body.brand || '').replace(/\s+/g, ' '), 60);
  const message = npv.clip(req.body.message, 400);
  db.prepare('UPDATE resellers SET npv_brand = ?, npv_message = ? WHERE id = ?').run(name || null, message || null, req.reseller.id);
  log(req, 'reseller_npv', `Nom affiché dans NPV Tunnel : ${name || req.reseller.username}`);
  return 'Enregistré. Le nom change chez vos clients abonnés à leur prochaine actualisation.';
}));

// Hosts V2Ray du revendeur : ses propres relais, 8 appareils au maximum par host
router.post('/relays', act('/reseller/settings', (req) => {
  assertActive(req.reseller);
  const r = relays.saveResellerRelay(req.reseller.id, req.body.host, req.body.capacity);
  log(req, 'reseller_relay_save', `Host V2Ray ${r.updated ? 'modifié' : 'ajouté'} : ${r.host} (${r.capacity} appareils)`);
  return `${r.host} ${r.updated ? 'mis à jour' : 'ajouté'}. Vos clients V2Ray le reçoivent à leur prochaine connexion.`;
}));
router.post('/relays/:id/capacity', act('/reseller/settings', (req) => `Limite : ${relays.updateResellerRelayCapacity(req.reseller.id, parseInt(req.params.id, 10), req.body.capacity)} appareils sur ce host.`));
router.post('/relays/:id/delete', act('/reseller/settings', (req) => {
  const host = relays.deleteResellerRelay(req.reseller.id, parseInt(req.params.id, 10));
  log(req, 'reseller_relay_delete', `Host V2Ray supprimé : ${host}`);
  return `${host} supprimé. Ses appareils passent sur vos autres hosts.`;
}));

// Notifications sur le téléphone du revendeur : nouvelle demande Surfeo
router.get('/push', (req, res) => { const push = require('../lib/push'); res.json({ available: push.available(), publicKey: push.publicKey() }); });
router.post('/push/subscribe', (req, res) => {
  const push = require('../lib/push');
  const sub = push.cleanSubscription(req.body && req.body.subscription);
  if (!sub) return res.status(400).json({ error: 'bad_subscription' });
  const count = db.prepare('SELECT COUNT(*) AS n FROM reseller_push_subscriptions WHERE reseller_id = ?').get(req.reseller.id).n;
  if (!db.prepare('SELECT id FROM reseller_push_subscriptions WHERE endpoint = ?').get(sub.endpoint) && count >= 5) return res.status(429).json({ error: 'too_many_devices' });
  db.prepare(`INSERT INTO reseller_push_subscriptions (reseller_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET reseller_id = excluded.reseller_id, p256dh = excluded.p256dh, auth = excluded.auth`)
    .run(req.reseller.id, sub.endpoint, sub.p256dh, sub.auth);
  // notification de test : le revendeur voit tout de suite que ça marche
  Promise.resolve(push.send(sub, { title: 'Notifications activées', body: 'Vous serez prévenu à chaque nouvelle demande Surfeo.', url: '/reseller/surfeo', tag: 'surfeo-test' })).catch(() => {});
  return res.json({ ok: true });
});
router.post('/push/unsubscribe', (req, res) => {
  const endpoint = req.body && req.body.endpoint;
  if (typeof endpoint === 'string') db.prepare('DELETE FROM reseller_push_subscriptions WHERE endpoint = ? AND reseller_id = ?').run(endpoint, req.reseller.id);
  res.json({ ok: true });
});

module.exports = router;
