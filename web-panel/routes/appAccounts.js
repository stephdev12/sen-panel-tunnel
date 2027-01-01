// Comptes de l'appli Surfeo, vue administrateur : tous les comptes, de tous les revendeurs.
const express = require('express');
const db = require('../db/database');
const surfeo = require('../lib/surfeo');
const audit = require('../lib/audit');
const shared = require('./accountActions');
const { requireAdmin } = require('../middleware/auth');

const router = express.Router();
router.use(requireAdmin);

const HOME = '/admin/app-accounts';
const actor = (req) => ({ type: 'admin', name: req.session.username });
const activeProfiles = () => db.prepare(`
  SELECT p.*, COALESCE(n.name, 'Serveur principal') AS node_name FROM connection_profiles p LEFT JOIN nodes n ON n.id = p.node_id
  WHERE p.is_active = 1 ORDER BY p.name COLLATE NOCASE`).all();

router.get('/', (req, res) => {
  res.render('admin/surfeo', { nav: 'surfeo', accounts: shared.viewSurfeo(), hasProfiles: activeProfiles().length > 0, createdKey: shared.takeOnce(req, 'createdKey') });
});

router.get('/new', (req, res) => res.sheet('partials/surfeo_new', { nav: 'surfeo', backTo: HOME, action: HOME + '/create', profiles: activeProfiles(), r: null, st: null, maxSurfeo: null }));

router.post('/create', (req, res) => {
  try {
    const profile = db.prepare('SELECT * FROM connection_profiles WHERE id = ? AND is_active = 1').get(req.body.profile_id);
    if (!profile) throw new Error('Choisissez une connexion de la liste.');
    // le profil indique déjà son serveur : rien d'autre à choisir
    // (sans correspondance : le serveur principal, dont l'agent compte aussi le trafic)
    const nodeId = profile.node_id || surfeo.nodeForProfile(profile) || surfeo.v2rayNodeFor(profile);
    const k = surfeo.createAccount({ reseller: null, profile, nodeId, body: req.body });
    audit.log('admin', req.session.username, 'app_account_create', `Compte Surfeo « ${k.username} » créé (${k.maxDevices} appareil(s))`, null);
    req.session.createdKey = { name: k.username, key: k.key, deviceId: k.deviceId, maxDevices: k.maxDevices };
    res.done(HOME, null);
  } catch (e) { res.fail(HOME, e); }
});

const sub = express.Router();
shared.surfeoActions(sub, {
  prefix: '', base: HOME, actor, byAdmin: true,
  find: (req, id) => db.prepare('SELECT * FROM app_accounts WHERE id = ?').get(id),
  home: () => HOME
});
router.use(sub);

module.exports = router;
