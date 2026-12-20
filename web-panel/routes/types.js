// Admin: client types (per-server presets used by resellers to create accounts).
const express = require('express');
const db = require('../db/database');
const types = require('../lib/types');
const nodes = require('../lib/nodes');
const audit = require('../lib/audit');
const { requireAdmin } = require('../middleware/auth');

const router = express.Router();
router.use(requireAdmin);

const back = (res, kind, msg) => res.redirect('/admin/types?' + kind + '=' + encodeURIComponent(msg));

function fromBody(body, id) {
  return {
    id,
    nodeId: parseInt(body.node_id, 10),
    name: body.name,
    kind: body.kind,
    lines: body.lines,
    v2: { address: body.v2_address, port: body.v2_port, host: body.v2_host, sni: body.v2_sni, tls: body.v2_tls, path: body.v2_path },
    note: body.note,
    isActive: body.is_active === '1'
  };
}

router.get('/', (req, res) => {
  res.render('admin/types', {
    types: types.list(),
    nodes: nodes.listWithStats(),
    kinds: types.KINDS,
    defaults: types.DEFAULT_LINES,
    defaultV2: types.DEFAULT_V2,
    error: req.query.error,
    success: req.query.success
  });
});

router.post('/', (req, res) => {
  try {
    types.save(fromBody(req.body));
    audit.log('admin', req.session.username, 'type_create', `Type « ${req.body.name} » créé`, null);
    back(res, 'success', 'Type créé.');
  } catch (e) { back(res, 'error', e.message); }
});

router.post('/:id/edit', (req, res) => {
  try {
    if (!types.get(req.params.id)) throw new Error('Type introuvable.');
    types.save(fromBody(req.body, req.params.id));
    audit.log('admin', req.session.username, 'type_edit', `Type « ${req.body.name} » modifié`, null);
    back(res, 'success', 'Type mis à jour.');
  } catch (e) { back(res, 'error', e.message); }
});

// Same type on another server (then adjust host/payload there)
router.post('/:id/copy', (req, res) => {
  try {
    const t = types.get(req.params.id);
    if (!t) throw new Error('Type introuvable.');
    const to = parseInt(req.body.node_id, 10);
    if (db.prepare('SELECT 1 FROM client_types WHERE name = ? AND node_id = ?').get(t.name, to)) {
      throw new Error('Ce serveur a déjà un type portant ce nom.');
    }
    types.save({ nodeId: to, name: t.name, kind: t.kind, lines: t.lines, v2: t.v2, note: t.note, isActive: !!t.is_active });
    back(res, 'success', `Type « ${t.name} » copié. Vérifiez ses réglages pour ce serveur.`);
  } catch (e) { back(res, 'error', e.message); }
});

router.post('/:id/delete', (req, res) => {
  try {
    const t = types.get(req.params.id);
    if (!t) throw new Error('Type introuvable.');
    const used = db.prepare('SELECT COUNT(*) AS n FROM clients WHERE type_id = ? AND deleted = 0').get(t.id).n;
    if (used > 0) {
      db.prepare('UPDATE client_types SET is_active = 0 WHERE id = ?').run(t.id);
      return back(res, 'success', `Type désactivé (${used} compte(s) l'utilisent encore, il reste visible dans leur fiche).`);
    }
    db.prepare('DELETE FROM client_types WHERE id = ?').run(t.id);
    audit.log('admin', req.session.username, 'type_delete', `Type « ${t.name} » supprimé`, null);
    back(res, 'success', 'Type supprimé.');
  } catch (e) { back(res, 'error', e.message); }
});

module.exports = router;
