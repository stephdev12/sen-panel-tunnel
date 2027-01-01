// Types de compte : ce que les revendeurs choisissent en créant un client « appli classique ».
// Un type appartient à un serveur ; on peut le créer sur plusieurs serveurs en une fois.
const express = require('express');
const db = require('../db/database');
const types = require('../lib/types');
const nodes = require('../lib/nodes');
const audit = require('../lib/audit');
const ui = require('../lib/ui');
const { requireAdmin } = require('../middleware/auth');

const router = express.Router();
router.use(requireAdmin);

const HOME = '/admin/types';
const act = (fn) => (req, res) => { try { res.done(HOME, fn(req)); } catch (e) { res.fail(HOME, e); } };
const log = (req, action, text) => audit.log('admin', req.session.username, action, text, null);
const find = (id) => { const t = types.get(id); if (!t) throw new Error('Type introuvable.'); return t; };
const usedBy = (id) => db.prepare('SELECT COUNT(*) AS n FROM clients WHERE type_id = ? AND deleted = 0').get(id).n;

function fromBody(body) {
  return {
    name: body.name, kind: body.kind, lines: body.lines, note: body.note,
    v2: { address: body.v2_address, port: body.v2_port, host: body.v2_host, sni: body.v2_sni, tls: body.v2_tls, path: body.v2_path }
  };
}

/** Variables de chaque serveur, pour l'aperçu de la fiche pendant la création. */
function nodeVars() {
  return nodes.listWithStats().filter((n) => n.status !== 'disabled').map((n) => ({ id: n.id, name: n.name, vars: nodes.templateVars(n) }));
}

router.get('/', (req, res) => {
  const list = types.list().map((t) => ({ ...t, used: usedBy(t.id) }));
  res.render('admin/types', { nav: 'connections', types: list, nodes: nodes.listWithStats(), kinds: types.KINDS });
});

const form = (res, data) => res.sheet('partials/type_form', { nav: 'connections', backTo: HOME, kinds: types.KINDS, defaults: types.DEFAULT_LINES, defaultV2: types.DEFAULT_V2, paths: types.V2_DEFAULT_PATH, nodes: nodeVars(), noProfile: !db.prepare('SELECT 1 FROM connection_profiles LIMIT 1').get(), ...data });
router.get('/new', (req, res) => form(res, { t: null }));
router.get('/:id(\\d+)', (req, res) => {
  const t = types.get(req.params.id);
  if (!t) return res.redirect(HOME);
  return form(res, { t, used: usedBy(t.id) });
});

router.post('/', act((req) => {
  const ids = [].concat(req.body.node_ids || req.body.node_id || []).map((x) => parseInt(x, 10)).filter(Boolean);
  if (!ids.length) throw new Error('Choisissez au moins un serveur.');
  const base = fromBody(req.body);
  let profiles = 0;
  db.transaction(() => {
    for (const nodeId of ids) {
      const id = types.save({ ...base, nodeId, isActive: true });
      if (req.body.with_profile !== '1') continue;
      const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(nodeId);
      const p = types.toSurfeoProfile(types.get(id), node);
      if (!p) continue;
      // nom du serveur ajouté si le type est créé sur plusieurs
      const name = String(base.name).trim() + (ids.length > 1 ? ` (${node.name})` : '');
      db.prepare('INSERT INTO connection_profiles (name, type, is_active, params, version, node_id) VALUES (?, ?, 1, ?, 1, ?)')
        .run(name, p.type, JSON.stringify(p.params), node.is_local ? null : node.id);
      profiles += 1;
    }
  })();
  log(req, 'type_create', `Type « ${String(base.name).trim()} » créé sur ${ui.plural(ids.length, 'serveur')}`);
  return `« ${String(base.name).trim()} » est prêt sur ${ui.plural(ids.length, 'serveur')}.` + (profiles ? ' La connexion Surfeo aussi.' : '');
}));

router.post('/:id/edit', act((req) => {
  const t = find(req.params.id);
  types.save({ ...fromBody(req.body), kind: t.kind, id: t.id, nodeId: t.node_id, isActive: req.body.is_active === '1' });
  log(req, 'type_edit', `Type « ${req.body.name} » modifié`);
  return `« ${String(req.body.name).trim()} » enregistré.`;
}));

// Le même type sur d'autres serveurs : les variables ({cdn}, {ip}…) s'adaptent toutes seules
router.post('/:id/copy', act((req) => {
  const t = find(req.params.id);
  const ids = [].concat(req.body.node_ids || req.body.node_id || []).map((x) => parseInt(x, 10)).filter(Boolean);
  if (!ids.length) throw new Error('Choisissez au moins un serveur.');
  db.transaction(() => { for (const nodeId of ids) types.save({ nodeId, name: t.name, kind: t.kind, lines: t.lines, v2: t.v2, note: t.note, isActive: !!t.is_active }); })();
  log(req, 'type_copy', `Type « ${t.name} » copié sur ${ui.plural(ids.length, 'serveur')}`);
  return `« ${t.name} » copié sur ${ui.plural(ids.length, 'serveur')}.`;
}));

router.post('/:id/delete', act((req) => {
  const t = find(req.params.id);
  const used = usedBy(t.id);
  if (used > 0) {
    db.prepare('UPDATE client_types SET is_active = 0 WHERE id = ?').run(t.id);
    return `« ${t.name} » est désactivé. ${ui.plural(used, 'client')} l'utilise${used > 1 ? 'nt' : ''} encore : leur fiche reste visible.`;
  }
  db.prepare('DELETE FROM client_types WHERE id = ?').run(t.id);
  log(req, 'type_delete', `Type « ${t.name} » supprimé`);
  return `« ${t.name} » est supprimé.`;
}));

module.exports = router;
