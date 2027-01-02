// Types de compte : ce que les revendeurs choisissent en créant un client « appli classique ».
// Un type appartient à un serveur ; on peut le créer sur plusieurs serveurs en une fois.
const express = require('express');
const db = require('../db/database');
const types = require('../lib/types');
const offers = require('../lib/offers');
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
    v2: { address: body.v2_address, port: body.v2_port, host: body.v2_host, sni: body.v2_sni, tls: body.v2_tls, insecure: body.v2_insecure, path: body.v2_path, ask: body.v2_ask }
  };
}

/** Variables de chaque serveur, pour l'aperçu de la fiche pendant la création. */
function nodeVars() {
  return nodes.listWithStats().filter((n) => n.status !== 'disabled').map((n) => ({ id: n.id, name: n.name, vars: nodes.templateVars(n) }));
}

router.get('/', (req, res) => {
  const list = types.list().map((t) => ({ ...t, used: usedBy(t.id) }));
  // Un groupe par serveur, même vide : on voit d'un coup d'œil où il manque des types
  const servers = nodes.listWithStats().map((n) => ({ key: 's' + n.id, name: n.name, types: list.filter((t) => t.node_id === n.id) }));
  const orphans = list.filter((t) => !t.node_name);
  if (orphans.length) servers.push({ key: 's0', name: 'Serveur supprimé', types: orphans });
  res.render('admin/types', { nav: 'connections', types: list, servers, kinds: types.KINDS });
});

const form = (res, data) => res.sheet('partials/type_form', { nav: 'connections', backTo: HOME, kinds: types.KINDS, defaults: types.DEFAULT_LINES, defaultV2: types.DEFAULT_V2, paths: types.V2_DEFAULT_PATH, nodes: nodeVars(), noProfile: !db.prepare('SELECT 1 FROM connection_profiles LIMIT 1').get(), ...data });
router.get('/new', (req, res) => form(res, { t: null }));
router.get('/:id(\\d+)', (req, res) => {
  const t = types.get(req.params.id);
  if (!t) return res.redirect(HOME);
  return form(res, { t, used: usedBy(t.id) });
});

/** Un type n'est vendu que par les revendeurs à qui l'admin l'a donné : on le rappelle s'il en manque. */
function tell(nodeIds, name) {
  const key = offers.low(name);
  const n = db.prepare('SELECT * FROM resellers WHERE per_type = 1').all().filter((r) => nodeIds.includes(r.node_id) && !offers.offersOf(r).some((o) => o.key === key)).length;
  return n ? ` Donnez-lui un quota dans les réglages de vos revendeurs (${n} ne l'${n > 1 ? 'ont' : 'a'} pas encore).` : '';
}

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
  return `« ${String(base.name).trim()} » est prêt sur ${ui.plural(ids.length, 'serveur')}.` + (profiles ? ' La connexion Surfeo aussi.' : '') + tell(ids, base.name);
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
  return `« ${t.name} » copié sur ${ui.plural(ids.length, 'serveur')}.` + tell(ids, t.name);
}));

const keptText = (n) => `${ui.plural(n, 'client')} l'utilise${n > 1 ? 'nt' : ''} encore : il n'est plus proposé, mais leur fiche reste visible.`;
router.post('/:id/delete', act((req) => {
  const t = find(req.params.id);
  const left = types.remove(t.id);
  log(req, 'type_delete', left ? `Type « ${t.name} » désactivé (encore utilisé)` : `Type « ${t.name} » supprimé`);
  return left ? `« ${t.name} » est désactivé. ${keptText(left)}` : `« ${t.name} » est supprimé.`;
}));

// Plusieurs types d'un coup (cases cochées dans la liste)
router.post('/delete', act((req) => {
  const chosen = [...new Set([].concat(req.body.type_ids || []).map((x) => parseInt(x, 10)))].map((id) => types.get(id)).filter(Boolean);
  if (!chosen.length) throw new Error('Cochez au moins un type.');
  const kept = [];
  db.transaction(() => { for (const t of chosen) if (types.remove(t.id)) kept.push(t.name); })();
  const gone = chosen.length - kept.length;
  log(req, 'type_delete', `${ui.plural(gone, 'type')} supprimé(s)` + (kept.length ? `, ${kept.length} désactivé(s) car encore utilisé(s)` : '') + ` : ${chosen.slice(0, 30).map((t) => t.name).join(', ')}`);
  return [gone && `${ui.plural(gone, 'type')} supprimé${gone > 1 ? 's' : ''}.`,
    kept.length && `${kept.length === 1 ? `« ${kept[0]} » sert` : `${kept.length} servent`} encore à des clients : désactivé${kept.length > 1 ? 's' : ''}, plus proposé${kept.length > 1 ? 's' : ''} aux revendeurs.`].filter(Boolean).join(' ');
}));

module.exports = router;
