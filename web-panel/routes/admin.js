// Espace administrateur : accueil, revendeurs, leurs clients, système, compte.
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
const offers = require('../lib/offers');
const nodesLib = require('../lib/nodes');
const subadmin = require('../lib/subadmin');
const usageLib = require('../lib/usage');
const systemInfo = require('../lib/systemInfo');
const ui = require('../lib/ui');
const shared = require('./accountActions');
const { requireAdmin, stamp } = require('../middleware/auth');

const router = express.Router();
router.use(requireAdmin);

const GB = 1024 ** 3;
const actor = (req) => ({ type: 'admin', name: req.session.username });
const getReseller = (id) => db.prepare('SELECT * FROM resellers WHERE id = ?').get(id);
const zivpnInstalled = () => fs.existsSync(config.ZIVPN_CONFIG_FILE);

function withStats(r) {
  const stats = quota.getResellerStats(r);
  return {
    ...r, stats, daysLeft: ui.daysLeft(r.expiry_date),
    quotaPct: !r.per_type && r.data_quota_gb > 0 ? ui.pct(stats.envelopeConsumedGb, r.data_quota_gb) : null,
    surfeoPct: !r.surfeo_per_profile && r.surfeo_quota_gb > 0 ? ui.pct(stats.surfeoEnvelopeConsumedGb, r.surfeo_quota_gb) : null
  };
}

/** Ce qui demande l'attention de l'admin, du plus grave au moins grave. */
function buildAlerts(resellers, nodeList, health) {
  const out = [];
  const add = (level, icon, text, detail, href) => out.push({ level, icon, text, detail, href });
  if (!health.limiter && nodeList.some((n) => n.is_local && n.accounts + n.surfeoAccounts > 0)) {
    add('bad', 'gauge', 'Compteur arrêté sur le serveur principal', 'Il est relancé automatiquement toutes les 2 minutes.', '/admin/system');
  }
  for (const n of nodeList) {
    if (n.status !== 'disabled' && !n.isOnline) {
      if (n.last_seen) add('bad', 'server', `${n.name} ne répond plus`, `Dernier signe ${ui.ago(n.last_seen)}`, '/admin/nodes');
      else add('warn', 'server', `${n.name} n'est pas encore connecté`, 'Lancez la commande d\'installation', '/admin/nodes');
    } else if (n.status === 'active' && n.fillPct >= 90) {
      add('warn', 'server', `${n.name} est presque plein`, `${n.accounts} comptes sur ${n.max_accounts}`, '/admin/nodes');
    }
  }
  const npv = require('../lib/npv').status();
  for (const k of npv.keys) if (k.state === 'refused') add('bad', 'key-round', `Clé NPV •••• ${k.last4} refusée`, 'NPV Tunnel ne la reconnaît plus', '/admin/npv');
  if (npv.enabled && npv.empty) add('warn', 'key-round', 'Toutes vos clés NPV sont pleines', 'Ajoutez une clé, ou attendez qu\'elles repartent', '/admin/npv');
  for (const r of resellers) {
    const href = '/admin/resellers/' + r.id;
    if (r.status !== 'active') add('bad', 'lock', `${r.username} est en pause`, r.lock_reason === 'quota' ? 'Enveloppe épuisée' : (r.lock_reason === 'expired' ? 'Date de fin dépassée' : (r.lock_reason === 'parent' ? 'Son sous-admin est en pause' : 'Mis en pause à la main')), href);
    else if (r.daysLeft != null && r.daysLeft <= 7) add('warn', 'calendar', `${r.username} se termine bientôt`, r.daysLeft <= 1 ? 'Moins d\'un jour' : `Dans ${r.daysLeft} jours`, href);
    if (r.status === 'active' && r.quotaPct >= 85) add('warn', 'database', `${r.username} a consommé ${r.quotaPct} % de son enveloppe`, ui.usageText(r.stats.envelopeConsumedGb, r.data_quota_gb), href);
    const common = !r.stats.surfeoOffers && r.stats.surfeo.max > 0 ? [{ ...r.stats.surfeo, name: 'Surfeo', common: true }] : [];
    if (r.status === 'active') for (const o of [...(r.stats.offers || []), ...(r.stats.surfeoOffers || []).map((x) => ({ ...x, name: `Surfeo ${x.name}` })), ...common]) {
      const days = ui.daysLeft(o.end);
      const pct = ui.pct(o.usedGb, o.quotaGb);
      if (o.blocked === 'expired') add('bad', 'calendar', `${r.username} : « ${o.name} » est terminé`, o.who === 'client' ? 'Ses clients de ce type sont en pause' : 'Ses comptes Surfeo sont en pause', href);
      else if (days != null && days <= 7) add('warn', 'calendar', `${r.username} : « ${o.name} » se termine bientôt`, days <= 1 ? 'Moins d\'un jour' : `Dans ${days} jours`, href);
      if (!o.common && o.quotaGb && pct >= 85) add(o.blocked ? 'bad' : 'warn', 'database', `${r.username} : « ${o.name} » à ${pct} %`, ui.usageText(o.usedGb, o.quotaGb), href);
    }
    if (r.surfeoPct >= 85) add(r.surfeoPct >= 100 ? 'bad' : 'warn', 'smartphone', `${r.username} : enveloppe Surfeo à ${r.surfeoPct} %`, ui.usageText(r.stats.surfeoEnvelopeConsumedGb, r.surfeo_quota_gb), href);
  }
  return out.sort((a, b) => (a.level === 'bad' ? 0 : 1) - (b.level === 'bad' ? 0 : 1));
}

// ---- Accueil
function homeData() {
  const resellers = db.prepare('SELECT * FROM resellers').all().map(withStats);
  const nodeList = nodesLib.listWithStats();
  const sum = (fn) => resellers.reduce((a, r) => a + fn(r), 0);
  const perNode = new Map(nodeList.map((n) => [n.id, { id: n.id, name: n.name, gb: 0 }]));
  const local = nodeList.find((n) => n.is_local);
  const add = (nodeId, gb) => { const b = perNode.get(nodeId || (local && local.id)); if (b) b.gb += gb; };
  for (const c of db.prepare("SELECT id, identifier, node_id, usage_bytes FROM clients WHERE deleted = 0 AND type IN ('ssh','xray')").all()) add(c.node_id, usageLib.clientBytes(c) / GB);
  let adminSurfeoGb = 0;
  for (const a of db.prepare('SELECT id, username, node_id, usage_bytes, reseller_id FROM app_accounts').all()) {
    const gb = usageLib.appBytes(a) / GB;
    add(a.node_id, gb);
    if (!a.reseller_id) adminSurfeoGb += gb;
  }
  const days = new Map(db.prepare("SELECT day, SUM(bytes) AS b FROM usage_daily WHERE day >= date('now', '-15 days') GROUP BY day").all().map((d) => [d.day, d.b]));
  const history = Array.from({ length: 14 }, (_, i) => {
    const d = new Date(); d.setDate(d.getDate() - (13 - i));
    const key = usageLib.dayOf(d);
    return { date: key, bytes: days.get(key) || 0 };
  });
  return {
    resellers, nodeList, history,
    totals: {
      resellers: resellers.length,
      resellersPaused: resellers.filter((r) => r.status !== 'active').length,
      clients: sum((r) => r.stats.activeClientCount),
      clientsLocked: sum((r) => r.stats.lockedClientCount),
      online: nodeList.reduce((a, n) => a + n.onlineSessions + n.surfeoOnline, 0),
      surfeo: db.prepare('SELECT COUNT(*) AS n FROM app_accounts').get().n,
      surfeoOnline: nodeList.reduce((a, n) => a + n.surfeoOnline, 0),
      consumedGb: sum((r) => r.stats.consumedTotalGb),
      surfeoGb: sum((r) => r.stats.surfeoConsumedTotalGb) + adminSurfeoGb
    },
    perNode: [...perNode.values()].filter((n) => n.gb > 0).sort((a, b) => b.gb - a.gb),
    top: resellers.map((r) => ({ id: r.id, name: r.username, gb: r.stats.consumedTotalGb + r.stats.surfeoConsumedTotalGb })).filter((r) => r.gb > 0).sort((a, b) => b.gb - a.gb).slice(0, 5)
  };
}

router.get('/', (req, res) => {
  const d = homeData();
  res.render('admin/home', { nav: 'home', ...d, alerts: buildAlerts(d.resellers, d.nodeList, systemInfo.getHealth()), activity: audit.recent(null, 6), hasTypes: types.list().length > 0 });
});

router.get('/live', (req, res) => {
  const { totals } = homeData();
  const total = ui.sizeParts(totals.consumedGb + totals.surfeoGb);
  res.json({ text: { online: ui.nb(totals.online, 0), clients: ui.nb(totals.clients, 0), surfeo: ui.nb(totals.surfeo, 0), total: total.n } });
});

router.get('/activity', (req, res) => res.render('activity', { nav: 'more', activity: audit.recent(null, 300), backTo: '/admin' }));

// ---- Revendeurs
router.get('/resellers', (req, res) => {
  const list = db.prepare('SELECT * FROM resellers ORDER BY username COLLATE NOCASE').all().map(withStats);
  const names = new Map(list.map((r) => [r.id, r.username]));
  const nodeNames = new Map(db.prepare('SELECT id, name FROM nodes').all().map((n) => [n.id, n.name]));
  res.render('admin/resellers', {
    nav: 'resellers', nodes: nodesLib.listWithStats(), createdLogin: shared.takeOnce(req, 'createdLogin'),
    resellers: list.map((r) => ({ ...r, parentName: names.get(r.parent_id) || null, nodeName: nodeNames.get(r.node_id) || null }))
  });
});

const formData = (r = null) => {
  const nodes = nodesLib.listWithStats();
  const byKey = new Map(((r && offers.offersOf(r)) || []).map((o) => [o.key, o]));
  const zivpnOn = zivpnInstalled() || byKey.has(offers.ZIVPN);
  return {
  nodes, zivpn: zivpnInstalled(), stats: r ? quota.getResellerStats(r) : null, groups: offers.formGroups(nodes, r), strays: r ? offers.strays(r) : 0,
  surfeo: {
    groups: offers.surfeo.formGroups(nodes, r), strays: r ? offers.surfeo.strays(r) : 0, fresh: offers.surfeo.fresh(r),
    other: { offer: ((r && offers.surfeo.offersOf(r)) || []).find((o) => o.key === offers.OTHER) || null }
  },
  fixed: { zivpn: zivpnOn ? { offer: byKey.get(offers.ZIVPN) || null } : null, other: { offer: byKey.get(offers.OTHER) || null } },
  subadmins: db.prepare('SELECT id, username FROM resellers WHERE is_subadmin = 1 ORDER BY username COLLATE NOCASE').all()
  };
};
router.get('/resellers/new', (req, res) => res.sheet('partials/reseller_form', { nav: 'resellers', backTo: '/admin/resellers', r: null, action: '/admin/resellers', sub: null, ...formData() }));

/** Interrupteur : champ caché « 0 » + case « 1 ». Absent du formulaire : valeur par défaut. */
const checked = (v, def = false) => (v === undefined ? def : [].concat(v).includes('1'));

/** Champs communs à la création et à la modification d'un revendeur par l'admin. */
function readReseller(body, current) {
  const nodeId = input.int(body.node_id, { def: null, min: 1, label: 'Serveur' });
  if (nodeId && !db.prepare('SELECT 1 FROM nodes WHERE id = ?').get(nodeId)) throw new Error('Serveur introuvable.');
  const isSub = body.is_subadmin === '1' ? 1 : 0;
  if (!isSub && current && current.is_subadmin && subadmin.children(current.id).length) {
    throw new Error('Ce sous-admin a des revendeurs : supprimez-les ou rattachez-les ailleurs avant de changer son rôle.');
  }
  if (isSub && current && current.parent_id) throw new Error('Ce revendeur dépend d\'un sous-admin : détachez-le avant d\'en faire un sous-admin.');
  // Rattacher un revendeur à un sous-admin (ou l'en détacher)
  let parentId = current ? current.parent_id || null : null;
  if (body.parent_id !== undefined && !isSub) {
    parentId = input.int(body.parent_id, { def: null, min: 1, label: 'Sous-admin' });
    if (parentId && !db.prepare('SELECT 1 FROM resellers WHERE id = ? AND is_subadmin = 1 AND id != ?').get(parentId, current ? current.id : 0)) throw new Error('Sous-admin introuvable.');
  }
  // un revendeur créé avant garde son quota commun tant que l'admin ne choisit pas « un quota par type »
  const perType = !current || !!current.per_type || checked(body.per_type);
  const list = perType ? offers.read(body, { nodeId, current }) : null;
  // pareil pour Surfeo, connexion par connexion ; un revendeur qui n'avait pas Surfeo n'a rien à convertir
  const fresh = offers.surfeo.fresh(current);
  const perProfile = !current || !!current.surfeo_per_profile || fresh || checked(body.surfeo_per_profile);
  const profiles = perProfile ? offers.surfeo.read(body, { nodeId, current }) : null;
  const surfeoOn = !perProfile && checked(body.surfeo_on, true);
  if (!current && nodeId && !list.length && !profiles.length) throw new Error('Activez au moins un type ou une connexion Surfeo.');
  const proto = new Set(JSON.parse((current && current.protocols) || '[]'));
  if (perType ? list.some((o) => o.key === offers.ZIVPN) : body.zivpn === '1') proto.add('zivpn'); else if (perType || body.zivpn === '0') proto.delete('zivpn');
  return {
    nodeId, isSub, parentId, offers: list, profiles: fresh && !profiles.length ? null : profiles,
    maxUsers: input.int(body.max_users, { def: current ? current.max_users || 10 : 10, min: 1, max: 100000, label: 'Nombre de clients' }),
    quotaGb: perType ? null : input.quotaGb(body.data_quota_gb, 'Enveloppe de données'),
    maxSurfeo: surfeoOn ? input.int(body.max_surfeo_users, { def: 5, min: 0, max: 100000, label: 'Nombre de comptes Surfeo' }) : 0,
    surfeoGb: surfeoOn ? input.quotaGb(body.surfeo_quota_gb, 'Enveloppe Surfeo') : null,
    surfeoEnd: surfeoOn ? input.date(body.surfeo_expiry_date) : null,
    expiry: input.date(body.expiry_date),
    notes: String(body.notes || '').slice(0, 1000),
    childLimit: isSub ? input.int(body.child_limit, { def: 0, min: 0, max: 10000, label: 'Nombre de revendeurs' }) : 0,
    protocols: JSON.stringify([...proto])
  };
}

router.post('/resellers', (req, res) => {
  try {
    const username = input.panelUsername(req.body.username);
    const password = input.panelPassword(req.body.password);
    subadmin.assertNameFree(username);
    const f = readReseller(req.body, null);
    const hash = bcrypt.hashSync(password, 10);
    const info = db.transaction(() => {
      const row = db.prepare(`
        INSERT INTO resellers (username, password_hash, max_surfeo_users, surfeo_quota_gb, surfeo_expiry_date, protocols, expiry_date, notes, node_id, is_subadmin, child_limit, parent_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(username, hash, f.maxSurfeo, f.surfeoGb, f.surfeoEnd, f.protocols, f.expiry, f.notes, f.nodeId, f.isSub, f.childLimit, f.parentId);
      offers.save(row.lastInsertRowid, f.offers);
      offers.surfeo.save(row.lastInsertRowid, f.profiles);
      return row;
    })();
    audit.log('admin', req.session.username, 'reseller_create', `${f.isSub ? 'Sous-admin' : 'Revendeur'} « ${username} » créé`, info.lastInsertRowid);
    req.session.createdLogin = { name: username, password, url: res.locals.panelBaseUrl };
    res.done('/admin/resellers', null);
  } catch (e) { res.fail('/admin/resellers', e); }
});

// Donner le même serveur à plusieurs revendeurs d'un coup
router.post('/resellers/bulk-assign', (req, res) => {
  try {
    const ids = [].concat(req.body.reseller_ids || []).map((x) => parseInt(x, 10)).filter(Boolean);
    const nodeId = parseInt(req.body.node_id, 10) || null;
    if (!ids.length) throw new Error('Cochez au moins un revendeur.');
    const node = nodeId && db.prepare('SELECT name FROM nodes WHERE id = ?').get(nodeId);
    if (!node) throw new Error('Choisissez un serveur.');
    const upd = db.prepare('UPDATE resellers SET node_id = ? WHERE id = ?');
    db.transaction(() => { for (const id of ids) upd.run(nodeId, id); })();
    audit.log('admin', req.session.username, 'reseller_bulk_assign', `Serveur « ${node.name} » attribué à ${ids.length} revendeur(s)`, null);
    res.done('/admin/resellers', `${ui.plural(ids.length, 'revendeur')} sur ${node.name}.`);
  } catch (e) { res.fail('/admin/resellers', e); }
});

router.get('/resellers/:id(\\d+)', (req, res) => {
  const r = getReseller(req.params.id);
  if (!r) return res.status(404).render('message', { title: 'Revendeur introuvable', text: 'Il a peut-être été supprimé.' });
  const full = withStats(r);
  const cache = {};
  const open = shared.takeOnce(req, 'openSheet');
  res.render('admin/reseller', {
    nav: 'resellers', r: full, st: full.stats,
    clients: full.stats.clients.map((c) => shared.viewClient(c, cache)).sort((a, b) => a.identifier.localeCompare(b.identifier)),
    surfeo: shared.viewSurfeo('a.reseller_id = ?', r.id),
    parent: r.parent_id ? getReseller(r.parent_id) : null,
    children: subadmin.children(r.id).map(withStats),
    server: types.resellerServerTypes(r), zivpn: JSON.parse(r.protocols || '[]').includes('zivpn') && zivpnInstalled(),
    relays: require('../lib/relays').resellerOccupancy(r.id),
    deleted: require('../lib/clients').getDeletedClients(r.id).slice(0, 50), activity: audit.recent(r.id, 8),
    autoload: open ? `/admin/clients/${open}` : null,
    createdKey: shared.takeOnce(req, 'createdKey')
  });
});

router.get('/resellers/:id/edit', (req, res) => {
  const r = getReseller(req.params.id);
  if (!r) return res.redirect('/admin/resellers');
  res.sheet('partials/reseller_form', { nav: 'resellers', backTo: '/admin/resellers/' + r.id, r, action: `/admin/resellers/${r.id}/edit`, sub: null, ...formData(r) });
});

router.get('/resellers/:id/clients/new', (req, res) => {
  const r = getReseller(req.params.id);
  if (!r) return res.redirect('/admin/resellers');
  res.sheet('partials/client_new', {
    nav: 'resellers', backTo: '/admin/resellers/' + r.id, action: `/admin/resellers/${r.id}/clients`, r, server: types.resellerServerTypes(r), st: quota.getResellerStats(r),
    zivpn: JSON.parse(r.protocols || '[]').includes('zivpn') && zivpnInstalled(), hosts: require('../lib/relays').recentHosts(r.id)
  });
});

/** Applique tout de suite les quotas d'un revendeur et de ceux qui dépendent de lui. */
const enforceNow = (id) => require('../cron/enforcement').afterReport({ resellerIds: [id, ...subadmin.children(id).map((c) => c.id)] });

const onReseller = (fn) => (req, res) => {
  const r = getReseller(req.params.id);
  const to = r ? '/admin/resellers/' + r.id : '/admin/resellers';
  try {
    if (!r) throw new Error('Revendeur introuvable.');
    return fn(r, req, res, to);
  } catch (e) { return res.fail(to, e); }
};

router.post('/resellers/:id/edit', onReseller((r, req, res, to) => {
  const f = readReseller(req.body, r);
  const password = input.blank(req.body.new_password) ? null : input.panelPassword(req.body.new_password);
  offers.keepUsed(() => {
    db.prepare(`UPDATE resellers SET max_users = ?, data_quota_gb = ?, max_surfeo_users = ?, surfeo_quota_gb = ?, surfeo_expiry_date = ?, protocols = ?, expiry_date = ?, notes = ?,
      node_id = ?, is_subadmin = ?, child_limit = ?, parent_id = ? WHERE id = ?`)
      .run(f.maxUsers, f.quotaGb, f.maxSurfeo, f.surfeoGb, f.surfeoEnd, f.protocols, f.expiry, f.notes, f.nodeId, f.isSub, f.childLimit, f.parentId, r.id);
    if (f.offers) offers.save(r.id, f.offers);
    if (f.profiles) offers.surfeo.save(r.id, f.profiles);
  });
  if (password) subadmin.setPassword(r.id, password);
  audit.log('admin', req.session.username, 'reseller_edit', `Réglages de « ${r.username} » modifiés` + (password ? ' (mot de passe changé)' : ''), r.id);
  enforceNow(r.id); // plus de quota ou de temps : remis en service tout de suite
  res.done(to, 'Réglages enregistrés.');
}));

router.post('/resellers/:id/password', onReseller((r, req, res, to) => {
  subadmin.setPassword(r.id, input.panelPassword(req.body.new_password));
  audit.log('admin', req.session.username, 'reseller_password', `Mot de passe de « ${r.username} » changé`, r.id);
  res.done(to, 'Mot de passe changé.');
}));

router.post('/resellers/:id/toggle-lock', onReseller((r, req, res, to) => {
  const now = locks.toggleReseller(r, actor(req));
  res.done(to, now === 'active' ? `${r.username} est réactivé, ses clients aussi.` : `${r.username} et ses clients sont en pause.`);
}));

router.post('/resellers/:id/delete', onReseller((r, req, res) => {
  locks.deleteReseller(r, actor(req));
  audit.log('admin', req.session.username, 'reseller_delete', `Revendeur « ${r.username} » supprimé avec tous ses comptes`, null);
  res.done('/admin/resellers', `${r.username} et ses comptes sont supprimés.`);
}));

/**
 * Remise à zéro du compteur d'un revendeur. Ses clients gardent leur propre consommation : on
 * retient seulement le total du moment, et le compteur repart de là (comme un compteur de trajet).
 */
function resetCounter(kind) {
  return onReseller((r, req, res, to) => {
    const app = kind === 'surfeo';
    const st = quota.getResellerStats(r);
    db.transaction(() => {
      locks.bankToParent(r, { data: !app, app });
      if (app) {
        db.prepare('UPDATE resellers SET surfeo_quota_reset_offset_gb = ?, children_surfeo_consumed_gb = 0 WHERE id = ?')
          .run(st.surfeoConsumedTotalGb + (r.surfeo_quota_reset_offset_gb || 0), r.id);
        offers.surfeo.reset(r);
      } else {
        db.prepare('UPDATE resellers SET quota_reset_offset_gb = ?, children_consumed_gb = 0 WHERE id = ?')
          .run(st.consumedTotalGb + (r.quota_reset_offset_gb || 0), r.id);
        offers.reset(r);
      }
      // l'enveloppe d'un sous-admin comprend celle de ses revendeurs : leurs compteurs repartent aussi
      if (r.is_subadmin) {
        for (const c of subadmin.children(r.id)) {
          const cs = quota.getResellerStats(c);
          db.prepare(`UPDATE resellers SET ${app ? 'surfeo_quota_reset_offset_gb' : 'quota_reset_offset_gb'} = ? WHERE id = ?`)
            .run(app ? cs.surfeoConsumedTotalGb + (c.surfeo_quota_reset_offset_gb || 0) : cs.consumedTotalGb + (c.quota_reset_offset_gb || 0), c.id);
        }
      }
    })();
    const before = ui.size(app ? st.surfeo.usedGb : st.total.usedGb);
    audit.log('admin', req.session.username, app ? 'reseller_reset_surfeo_quota' : 'reseller_reset_quota',
      `Compteur${app ? ' Surfeo' : ''} de « ${r.username} » remis à zéro (il était à ${before})`, r.id);
    enforceNow(r.id);
    res.done(to, `Compteur remis à zéro (il était à ${before}).`);
  });
}
router.post('/resellers/:id/reset-quota', resetCounter('data'));
router.post('/resellers/:id/reset-surfeo-quota', resetCounter('surfeo'));
// Un seul type, ou une seule connexion Surfeo : les autres gardent leur compteur
const resetLine = (engine) => onReseller((r, req, res, to) => {
  const o = (engine.offersOf(r) || []).find((x) => x.key === String(req.body.key || ''));
  if (!o) throw new Error('Cette ligne n\'est plus dans son offre.');
  const before = ui.size(engine.reset(r, o.key));
  audit.log('admin', req.session.username, engine === offers ? 'reseller_reset_quota' : 'reseller_reset_surfeo_quota', `Compteur « ${o.name} » de « ${r.username} » remis à zéro (il était à ${before})`, r.id);
  enforceNow(r.id);
  res.done(to, `« ${o.name} » repart à zéro (il était à ${before}).`);
});
router.post('/resellers/:id/reset-type', resetLine(offers));
router.post('/resellers/:id/reset-connection', resetLine(offers.surfeo));

// « Voir son espace » : l'admin ouvre l'espace du revendeur pour l'aider. Un bandeau permet de revenir.
router.post('/resellers/:id/impersonate', onReseller((r, req, res) => {
  const admin = { id: req.session.userId, username: req.session.username, stamp: stamp(req.admin.password_hash) };
  audit.log('admin', admin.username, 'reseller_impersonate', `Visite de l'espace de « ${r.username} »`, r.id);
  req.session.regenerate((err) => {
    if (err) return res.fail('/admin/resellers', 'Session indisponible, réessayez.');
    Object.assign(req.session, { role: 'reseller', userId: r.id, username: r.username, impersonator: admin });
    return res.done('/reseller', null);
  });
}));

router.post('/resellers/:id/clients', onReseller((r, req, res, to) => res.done(to, shared.createClient(req, r, actor(req)))));
shared.clientActions(router, {
  base: '/admin/clients', actor,
  find: (req, id) => db.prepare('SELECT * FROM clients WHERE id = ? AND deleted = 0').get(id),
  home: (req, c) => '/admin/resellers/' + c.reseller_id
});

// ---- Mon compte
router.get('/account', (req, res) => res.render('admin/account', { nav: 'more' }));
router.post('/change-password', async (req, res) => {
  try {
    if (!await bcrypt.compare(String(req.body.current_password || ''), req.admin.password_hash)) throw new Error('Mot de passe actuel incorrect.');
    const hash = bcrypt.hashSync(input.panelPassword(req.body.new_password), 10);
    db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(hash, req.admin.id);
    req.session.stamp = stamp(hash); // cette session reste ouverte, les autres se ferment
    audit.log('admin', req.session.username, 'admin_change_password', 'Mot de passe de l\'administrateur changé', null);
    res.done('/admin/account', 'Mot de passe changé. Les autres sessions sont fermées.');
  } catch (e) { res.fail('/admin/account', e); }
});

// ---- Système (serveur principal). Installer un protocole se fait dans le panel terminal (menu).
const protocolManager = require('../lib/protocolManager');
const trafficMonitor = require('../lib/trafficMonitor');
const torrentBlock = require('../lib/torrentBlock');

router.get('/system', (req, res) => {
  const iface = trafficMonitor.getDefaultInterface();
  res.render('admin/system', {
    nav: 'more', protocols: protocolManager.getProtocolsWithStatus(), iface,
    totals: iface ? trafficMonitor.getTotalsSinceBoot(iface) : { rx: null, tx: null },
    torrentBlockEnabled: torrentBlock.isEnabled(), health: systemInfo.getHealth(),
    osName: systemInfo.getOsName(), serverIp: systemInfo.getServerIp(), uptime: systemInfo.getUptime()
  });
});

router.get('/system/live', async (req, res) => {
  const iface = trafficMonitor.getDefaultInterface();
  const r = iface ? await trafficMonitor.getLiveRate(iface) : null;
  const h = systemInfo.getHealth();
  const cpu = Math.round(h.cpuPct || 0); const mem = Math.round(h.memUsedPct || 0);
  const text = { cpu: String(cpu), mem: String(mem) };
  if (!r) return res.json({ text, pct: { cpu, mem } });
  const mbps = (b) => ui.nb(b * 8 / 1e6, 1);
  return res.json({ text: { ...text, down: mbps(r.rxBps), up: mbps(r.txBps), rx: ui.bytes(r.rxTotal), tx: ui.bytes(r.txTotal) }, pct: { cpu, mem } });
});

router.post('/system/torrent-block', (req, res) => {
  try {
    const on = torrentBlock.setEnabled(req.body.enabled === '1');
    audit.log('admin', req.session.username, 'torrent_block_toggle', `Blocage des torrents ${on ? 'activé' : 'désactivé'}`, null);
    res.done('/admin/system', on ? 'Les torrents sont bloqués.' : 'Les torrents ne sont plus bloqués.');
  } catch (e) { res.fail('/admin/system', e); }
});

module.exports = router;
