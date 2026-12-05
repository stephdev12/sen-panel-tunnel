// Admin: tunnel servers (nodes) - add, install command, capacity, migration.
const express = require('express');
const db = require('../db/database');
const nodes = require('../lib/nodes');
const audit = require('../lib/audit');
const { requireAdmin } = require('../middleware/auth');

const router = express.Router();
router.use(requireAdmin);

const actor = (req) => ({ type: 'admin', name: req.session.username });
const back = (res, kind, msg) => res.redirect('/admin/nodes?' + kind + '=' + encodeURIComponent(msg));

router.get('/', (req, res) => {
  const list = nodes.listWithStats();
  const installFor = req.session.nodeInstall || null; // { id, token } shown once
  req.session.nodeInstall = null;
  let installCmd = null;
  if (installFor) {
    const node = list.find((n) => n.id === installFor.id);
    const master = res.locals.panelBaseUrl;
    const base = 'curl -fsSL https://raw.githubusercontent.com/stephdev12/sen-panel-tunnel/main/sen-node.sh | sudo bash -s -- '
      + `--master ${master} --token ${installFor.token}`;
    installCmd = {
      node,
      cmd: `${base} --ws-path ${node ? node.ws_path : '/sen'}`,
      // Server already installed: only give the agent the new token (fixes "401 Unauthorized")
      relink: `${base} --relink`
    };
  }
  res.render('admin/nodes', { nodes: list, installCmd, error: req.query.error, success: req.query.success });
});

router.post('/', (req, res) => {
  try {
    const { name, ip, domain, cdn_host, ws_path, max_accounts } = req.body;
    if (!name || !name.trim()) throw new Error('Donnez un nom au serveur.');
    const { id, token } = nodes.createNode({ name, ip, domain, cdnHost: cdn_host, wsPath: ws_path, maxAccounts: max_accounts });
    audit.log('admin', req.session.username, 'node_create', `Serveur "${name.trim()}" ajouté`, null);
    req.session.nodeInstall = { id, token };
    back(res, 'success', 'Serveur ajouté : lancez la commande ci-dessous sur ce VPS.');
  } catch (e) { back(res, 'error', e.message); }
});

router.post('/:id/edit', (req, res) => {
  try {
    const n = db.prepare('SELECT * FROM nodes WHERE id = ?').get(req.params.id);
    if (!n) throw new Error('Serveur introuvable.');
    const { name, ip, domain, cdn_host, ws_path, max_accounts, status } = req.body;
    const path = (ws_path || n.ws_path || '/sen').trim();
    db.prepare(`UPDATE nodes SET name = ?, ip = ?, domain = ?, cdn_host = ?, ws_path = ?, max_accounts = ?, status = ? WHERE id = ?`).run(
      (name || n.name).trim(), (ip || '').trim() || null, (domain || '').trim() || null, (cdn_host || '').trim() || null,
      path.startsWith('/') ? path : '/' + path,
      Math.max(1, parseInt(max_accounts, 10) || n.max_accounts),
      ['active', 'closed', 'disabled'].includes(status) ? status : n.status,
      n.id
    );
    audit.log('admin', req.session.username, 'node_edit', `Serveur "${n.name}" modifié`, null);
    back(res, 'success', 'Serveur mis à jour.');
  } catch (e) { back(res, 'error', e.message); }
});

router.post('/:id/token', (req, res) => {
  try {
    const n = db.prepare('SELECT * FROM nodes WHERE id = ?').get(req.params.id);
    if (!n) throw new Error('Serveur introuvable.');
    if (n.is_local) throw new Error('Le serveur principal gère son jeton automatiquement.');
    req.session.nodeInstall = { id: n.id, token: nodes.regenerateToken(n.id) };
    audit.log('admin', req.session.username, 'node_token', `Nouveau jeton pour "${n.name}"`, null);
    back(res, 'success', 'Nouveau jeton : relancez la commande d\'installation sur ce serveur (l\'ancien jeton ne marche plus).');
  } catch (e) { back(res, 'error', e.message); }
});

router.post('/:id/migrate', (req, res) => {
  try {
    const moved = nodes.migrateAccounts(parseInt(req.params.id, 10), parseInt(req.body.to_id, 10), actor(req));
    back(res, 'success', `${moved} compte(s) migré(s). Ils seront créés sur le nouveau serveur d'ici 30 s ; les clients doivent utiliser la configuration de ce serveur.`);
  } catch (e) { back(res, 'error', e.message); }
});

router.post('/:id/delete', (req, res) => {
  try {
    const n = db.prepare('SELECT * FROM nodes WHERE id = ?').get(req.params.id);
    if (!n) throw new Error('Serveur introuvable.');
    if (n.is_local) throw new Error('Le serveur principal ne peut pas être supprimé.');
    if (nodes.accountCount(n.id) > 0) throw new Error('Migrez d\'abord ses comptes vers un autre serveur.');
    db.prepare('DELETE FROM nodes WHERE id = ?').run(n.id);
    audit.log('admin', req.session.username, 'node_delete', `Serveur "${n.name}" supprimé`, null);
    back(res, 'success', 'Serveur supprimé.');
  } catch (e) { back(res, 'error', e.message); }
});

module.exports = router;
