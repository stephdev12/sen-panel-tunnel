// Serveurs : ajout, commande d'installation, capacité, déplacement des comptes.
const express = require('express');
const db = require('../db/database');
const nodes = require('../lib/nodes');
const audit = require('../lib/audit');
const input = require('../lib/input');
const ui = require('../lib/ui');
const { takeOnce } = require('./accountActions');
const { requireAdmin } = require('../middleware/auth');

const router = express.Router();
router.use(requireAdmin);

const HOME = '/admin/nodes';
const RAW = 'https://raw.githubusercontent.com/stephdev12/sen-panel-tunnel/main';
const act = (fn) => (req, res) => { try { res.done(HOME, fn(req)); } catch (e) { res.fail(HOME, e); } };
const log = (req, action, text) => audit.log('admin', req.session.username, action, text, null);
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
  res.render('admin/nodes', { nav: 'nodes', nodes: list, install });
});

router.get('/new', (req, res) => res.sheet('partials/node_form', { nav: 'nodes', backTo: HOME, n: null }));
router.get('/:id(\\d+)', (req, res) => {
  const list = nodes.listWithStats();
  const n = list.find((x) => x.id === parseInt(req.params.id, 10));
  if (!n) return res.redirect(HOME);
  return res.sheet('partials/node_form', { nav: 'nodes', backTo: HOME, n, others: list.filter((x) => x.id !== n.id && x.status !== 'disabled') });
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
  db.prepare('UPDATE nodes SET name = ?, ip = ?, domain = ?, cdn_host = ?, ws_path = ?, max_accounts = ?, status = ? WHERE id = ?').run(
    String(b.name || n.name).trim().slice(0, 60), host(b.ip, 'Adresse IP'), host(b.domain, 'Domaine'), host(b.cdn_host, 'Domaine conseillé'), wsPath(b.ws_path, n.ws_path),
    input.int(b.max_accounts, { def: n.max_accounts, min: 1, max: 100000, label: 'Capacité' }),
    ['active', 'closed', 'disabled'].includes(b.status) ? b.status : n.status, n.id
  );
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

router.post('/:id/migrate', act((req) => {
  const from = find(req.params.id);
  const to = find(parseInt(req.body.to_id, 10));
  const moved = nodes.migrateAccounts(from.id, to.id, { type: 'admin', name: req.session.username });
  return `${ui.plural(moved, 'compte')} déplacé${moved > 1 ? 's' : ''} vers ${to.name}. Renvoyez la nouvelle fiche aux clients.`;
}));

router.post('/:id/delete', act((req) => {
  const n = find(req.params.id);
  if (n.is_local) throw new Error('Le serveur principal ne peut pas être supprimé.');
  if (nodes.accountCount(n.id) > 0) throw new Error('Déplacez d\'abord ses comptes vers un autre serveur.');
  const sfo = db.prepare('SELECT COUNT(*) AS n FROM app_accounts WHERE node_id = ?').get(n.id).n;
  if (sfo > 0) throw new Error(`${ui.plural(sfo, 'compte')} Surfeo sont encore sur ce serveur : supprimez-les d'abord.`);
  db.prepare('DELETE FROM nodes WHERE id = ?').run(n.id);
  log(req, 'node_delete', `Serveur « ${n.name} » supprimé`);
  return `« ${n.name} » est supprimé.`;
}));

module.exports = router;
