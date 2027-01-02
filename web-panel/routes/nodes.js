// Serveurs : ajout, commande d'installation, capacité, déplacement complet, suppression.
const express = require('express');
const db = require('../db/database');
const nodes = require('../lib/nodes');
const migration = require('../lib/migration');
const offers = require('../lib/offers');
const profiles = require('../lib/profiles');
const audit = require('../lib/audit');
const input = require('../lib/input');
const { takeOnce } = require('./accountActions');
const { requireAdmin } = require('../middleware/auth');

const router = express.Router();
router.use(requireAdmin);

const HOME = '/admin/nodes';
const RAW = 'https://raw.githubusercontent.com/stephdev12/sen-panel-tunnel/main';
// badvpn n'utilise qu'un cœur par instance : une instance par cœur, même port pour les clients
const UDPGW = `curl -fsSL ${RAW}/sen-udpgw.sh | sudo bash -s -- install --instances $(nproc)`;
const act = (fn) => (req, res) => { try { res.done(HOME, fn(req)); } catch (e) { res.fail(HOME, e); } };
const log = (req, action, text) => audit.log('admin', req.session.username, action, text, null);
const who = (req) => ({ type: 'admin', name: req.session.username });
const find = (id) => { const n = db.prepare('SELECT * FROM nodes WHERE id = ?').get(id); if (!n) throw new Error('Serveur introuvable.'); return n; };

/** Nom de domaine ou adresse IP, sans https:// ni chemin. Ces valeurs vont dans la commande d'installation. */
function host(v, label) {
  const s = String(v || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  if (s && !/^[a-zA-Z0-9.:_-]{1,253}$/.test(s)) throw new Error(`${label} invalide : un domaine ou une adresse IP est attendu.`);
  return s || null;
}
function wsPath(v, def) {
  const s = String(v || def || '/sen').trim();
  const p = s.startsWith('/') ? s : '/' + s;
  if (!/^\/[a-zA-Z0-9/_.-]*$/.test(p)) throw new Error('Chemin WebSocket invalide : lettres, chiffres, / et tirets.');
  return p;
}

router.get('/', (req, res) => {
  const list = nodes.listWithStats();
  const once = takeOnce(req, 'nodeInstall'); // { id, token } montré une seule fois
  let install = null;
  if (once) {
    const node = list.find((n) => n.id === once.id);
    const base = `curl -fsSL ${RAW}/sen-node.sh | sudo bash -s -- --master ${res.locals.panelBaseUrl} --token ${once.token}`;
    install = { node, cmd: `${base} --ws-path ${node ? node.ws_path : '/sen'}`, relink: `${base} --relink`, renewed: !!once.renewed };
  }
  res.render('admin/nodes', { nav: 'nodes', nodes: list, install, moved: takeOnce(req, 'nodeMoved') });
});

router.get('/new', (req, res) => res.sheet('partials/node_form', { nav: 'nodes', backTo: HOME, n: null }));
router.get('/:id(\\d+)', (req, res) => {
  const list = nodes.listWithStats();
  const n = list.find((x) => x.id === parseInt(req.params.id, 10));
  if (!n) return res.redirect(HOME);
  return res.sheet('partials/node_form', { nav: 'nodes', backTo: HOME, n, udpgw: UDPGW, others: list.some((x) => x.id !== n.id && x.status !== 'disabled') });
});

router.post('/', act((req) => {
  const b = req.body;
  const name = String(b.name || '').trim().slice(0, 60);
  if (!name) throw new Error('Donnez un nom au serveur.');
  const { id, token } = nodes.createNode({
    name, ip: host(b.ip, 'Adresse IP'), domain: host(b.domain, 'Domaine'), cdnHost: host(b.cdn_host, 'Domaine conseillé'),
    wsPath: wsPath(b.ws_path), maxAccounts: input.int(b.max_accounts, { def: 300, min: 1, max: 100000, label: 'Capacité' })
  });
  log(req, 'node_create', `Serveur « ${name} » ajouté`);
  req.session.nodeInstall = { id, token };
  return null;
}));

router.post('/:id/edit', act((req) => {
  const n = find(req.params.id);
  const b = req.body;
  const name = String(b.name || n.name).trim().slice(0, 60) || n.name;
  const write = () => db.prepare('UPDATE nodes SET name = ?, ip = ?, domain = ?, cdn_host = ?, ws_path = ?, max_accounts = ?, status = ? WHERE id = ?').run(
    name, host(b.ip, 'Adresse IP'), host(b.domain, 'Domaine'), host(b.cdn_host, 'Domaine conseillé'), wsPath(b.ws_path, n.ws_path),
    input.int(b.max_accounts, { def: n.max_accounts, min: 1, max: 100000, label: 'Capacité' }),
    ['active', 'closed', 'disabled'].includes(b.status) ? b.status : n.status, n.id
  );
  if (name === n.name) write(); else offers.keepUsed(() => { write(); profiles.followNodeName(n, name); });
  log(req, 'node_edit', `Serveur « ${n.name} » modifié`);
  return 'Serveur enregistré.';
}));

router.post('/:id/token', act((req) => {
  const n = find(req.params.id);
  if (n.is_local) throw new Error('Le serveur principal gère son jeton tout seul.');
  req.session.nodeInstall = { id: n.id, token: nodes.regenerateToken(n.id), renewed: true };
  log(req, 'node_token', `Nouvelle commande d'installation pour « ${n.name} »`);
  return null;
}));

/** Écran « tout déplacer » / « supprimer » : ce qu'il y a dessus, et quel serveur le reprend. */
const moveSheet = (remove) => (req, res) => {
  const list = nodes.listWithStats();
  const n = list.find((x) => x.id === parseInt(req.params.id, 10));
  if (!n || (remove && n.is_local)) return res.redirect(HOME);
  const has = migration.inventory(n);
  // Le meilleur choix d'abord : en ligne, ouvert, avec assez de place
  const rank = (t) => (t.isOnline ? 4 : 0) + (t.closed ? 0 : 2) + (t.free >= has.clients ? 1 : 0);
  const targets = list.filter((x) => x.id !== n.id && x.status !== 'disabled')
    .map((x) => ({ id: x.id, name: x.name, isOnline: x.isOnline, closed: x.status === 'closed', free: x.max_accounts - x.accounts }))
    .sort((a, b) => (rank(b) - rank(a)) || (b.free - a.free));
  return res.sheet('partials/node_move', { nav: 'nodes', backTo: HOME, n, has, targets, remove });
};
router.get('/:id(\\d+)/move', moveSheet(false));
router.get('/:id(\\d+)/delete', moveSheet(true));

const moveAll = (req, remove) => {
  const toId = parseInt(req.body.to_id, 10);
  if (!toId) throw new Error('Choisissez le serveur qui reprend ses comptes.');
  req.session.nodeMoved = migration.move(find(req.params.id).id, toId, { remove, actor: who(req) });
  return null; // le bilan s'ouvre au retour sur la page
};
router.post('/:id/migrate', act((req) => moveAll(req, false)));
router.post('/:id/delete', act((req) => (req.body.to_id ? moveAll(req, true) : `« ${migration.removeEmpty(find(req.params.id).id, who(req))} » est supprimé.`)));

module.exports = router;
