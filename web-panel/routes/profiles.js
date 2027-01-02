// Connexions de l'appli Surfeo : création guidée, relais partagés, diffusion aux comptes.
const express = require('express');
const fs = require('fs');
const path = require('path');
const db = require('../db/database');
const audit = require('../lib/audit');
const input = require('../lib/input');
const nodes = require('../lib/nodes');
const offers = require('../lib/offers');
const profiles = require('../lib/profiles');
const relays = require('../lib/relays');
const settings = require('../lib/settings');
const surfeo = require('../lib/surfeo');
const ui = require('../lib/ui');
const { requireAdmin } = require('../middleware/auth');

const router = express.Router();
router.use(requireAdmin);

const HOME = '/admin/profiles';
const act = (fn) => (req, res) => { try { res.done(HOME, fn(req)); } catch (e) { res.fail(HOME, e); } };
const log = (req, action, text) => audit.log('admin', req.session.username, action, text, null);
const find = (id) => { const p = db.prepare('SELECT * FROM connection_profiles WHERE id = ?').get(id); if (!p) throw new Error('Connexion introuvable.'); return p; };
const parse = (p) => { try { return JSON.parse(p.params) || {}; } catch { return {}; } };
// connection_profiles.type : tout ce qui n'est ni ssh ni v2ray est traité comme UDP par l'appli
const kindOf = (p) => (p.type === 'ssh' || p.type === 'v2ray' ? p.type : 'udp');

/**
 * Donne la connexion à tous les comptes. V2Ray : seulement ceux qui sont sur un serveur avec agent.
 * Un revendeur qui a un quota par connexion (lui ou son sous-admin), mais pas pour celle-ci, garde les
 * siennes : sinon ses comptes sortiraient de ses quotas.
 */
function assignToAll(profile) {
  const key = offers.surfeo.keyOf({ profile_id: profile.id });
  const keep = db.prepare('SELECT * FROM resellers').all().filter((r) => !offers.surfeo.covers(r, key)).map((r) => r.id);
  const where = 'COALESCE(reseller_id, 0) NOT IN (SELECT value FROM json_each(?))' + (profile.type === 'v2ray' ? ' AND node_id IS NOT NULL' : '');
  // config_rev + 1 : les appareils rechargent leur config (le nouveau profil peut avoir une version plus basse)
  const given = offers.keepUsed(() => db.prepare('UPDATE app_accounts SET profile_id = ?, config_rev = config_rev + 1 WHERE ' + where).run(profile.id, JSON.stringify(keep)).changes);
  const kept = db.prepare('SELECT COUNT(*) AS n FROM app_accounts WHERE profile_id != ? AND reseller_id IN (SELECT value FROM json_each(?))').get(profile.id, JSON.stringify(keep)).n;
  return { given, kept };
}

/** Sans numéro : le serveur principal. */
const serverOf = (nodeId) => nodeId || (db.prepare('SELECT id FROM nodes WHERE is_local = 1').get() || {}).id || null;

/** Une connexion n'est vendue que par les revendeurs à qui l'admin l'a donnée : on le rappelle s'il en manque. */
function tell(nodeId, id) {
  const n = offers.surfeo.missing([serverOf(nodeId)], offers.surfeo.nameOf({ profile_id: id }));
  return n ? ` Donnez-lui un quota dans les réglages de vos revendeurs (${n} ne l'${n > 1 ? 'ont' : 'a'} pas encore).` : '';
}

/** Serveur choisi dans le formulaire : vide = serveur principal (enregistré sans numéro). */
function readNode(v) {
  const id = input.int(v, { def: null, min: 1, label: 'Serveur' });
  if (!id) return null;
  const n = db.prepare('SELECT id, is_local FROM nodes WHERE id = ?').get(id);
  if (!n) throw new Error('Serveur introuvable.');
  return n.is_local ? null : n.id;
}

router.get('/', (req, res) => {
  const names = new Map(nodes.listWithStats().map((n) => [n.id, n.name]));
  const count = new Map(db.prepare('SELECT profile_id, COUNT(*) AS n FROM app_accounts GROUP BY profile_id').all().map((r) => [r.profile_id, r.n]));
  res.render('admin/profiles', {
    nav: 'connections', kinds: profiles.KINDS,
    profiles: db.prepare('SELECT * FROM connection_profiles ORDER BY name COLLATE NOCASE').all().map((p) => ({
      ...p, kind: kindOf(p), cfg: parse(p), used: count.get(p.id) || 0, nodeName: names.get(p.node_id) || 'Serveur principal'
    })),
    totalUsers: db.prepare('SELECT COUNT(*) AS n FROM app_accounts').get().n,
    relays: settings.v2rayRelays(), occupancy: relays.occupancy()
  });
});

const form = (res, data) => res.sheet('partials/profile_form', {
  nav: 'connections', backTo: HOME, kinds: profiles.KINDS, paths: surfeo.V2RAY_PATHS, payloadFor: profiles.payloadFor,
  nodes: nodes.listWithStats().filter((n) => n.status !== 'disabled').map((n) => ({ id: n.id, name: n.name, is_local: n.is_local, vars: nodes.templateVars(n) })), ...data
});
router.get('/new', (req, res) => form(res, { p: null, f: {} }));
router.get('/:id(\\d+)', (req, res) => {
  const p = db.prepare('SELECT * FROM connection_profiles WHERE id = ?').get(req.params.id);
  if (!p) return res.redirect(HOME);
  return form(res, {
    p: { ...p, kind: kindOf(p) }, f: profiles.toForm(kindOf(p), parse(p)),
    used: db.prepare('SELECT COUNT(*) AS n FROM app_accounts WHERE profile_id = ?').get(p.id).n,
    totalUsers: db.prepare('SELECT COUNT(*) AS n FROM app_accounts').get().n
  });
});
router.get('/relays', (req, res) => res.sheet('partials/relays_form', { nav: 'connections', backTo: HOME, relays: settings.v2rayRelays(), occupancy: relays.occupancy() }));
router.get('/address', (req, res) => res.sheet('partials/address_form', { nav: 'connections', backTo: HOME, currentWsPath: process.env.WS_PATH || '/sen', count: db.prepare("SELECT COUNT(*) AS n FROM connection_profiles WHERE type = 'ssh'").get().n }));

function readName(v) {
  const name = String(v || '').trim();
  if (!name) throw new Error('Donnez un nom à cette connexion.');
  if (name.length > 60) throw new Error('Nom trop long (60 caractères au maximum).');
  return name;
}

router.post('/create', act((req) => {
  const kind = req.body.kind || req.body.type;
  const name = readName(req.body.name);
  const params = profiles.read(kind, req.body);
  const nodeId = readNode(req.body.node_id);
  const id = db.prepare('INSERT INTO connection_profiles (name, type, is_active, params, version, node_id) VALUES (?, ?, 1, ?, 1, ?)')
    .run(name, kind, JSON.stringify(params), nodeId).lastInsertRowid;
  log(req, 'profile_create', `Connexion Surfeo « ${name} » créée`);
  return `« ${name} » est prête.` + tell(nodeId, id);
}));

router.post('/:id/edit', act((req) => {
  const p = find(req.params.id);
  const name = readName(req.body.name);
  const params = { ...parse(p), ...profiles.read(kindOf(p), req.body, parse(p)) };
  const nodeId = readNode(req.body.node_id);
  offers.keepUsed(() => {
    const sold = () => offers.surfeo.nameOf({ profile_id: p.id });
    const before = sold();
    db.prepare('UPDATE connection_profiles SET name = ?, is_active = ?, params = ?, version = ?, node_id = ?, updated_at = ? WHERE id = ?')
      .run(name, req.body.is_active === '1' ? 1 : 0, JSON.stringify(params), (p.version || 1) + 1, nodeId, new Date().toISOString(), p.id);
    // les revendeurs qui l'ont dans leur offre la gardent sous son nouveau nom
    if (sold() !== before) offers.surfeo.renamedOn(serverOf(p.node_id), before, sold());
  });
  const used = db.prepare('SELECT COUNT(*) AS n FROM app_accounts WHERE profile_id = ?').get(p.id).n;
  log(req, 'profile_edit', `Connexion Surfeo « ${name} » modifiée`);
  return `« ${name} » enregistrée.` + (used ? ` ${ui.plural(used, 'compte')} la reçoi${used > 1 ? 'vent' : 't'} à la prochaine connexion.` : '');
}));

router.post('/:id/broadcast', act((req) => {
  const p = find(req.params.id);
  db.prepare('UPDATE connection_profiles SET version = ?, updated_at = ? WHERE id = ?').run((p.version || 1) + 1, new Date().toISOString(), p.id);
  const { given, kept } = assignToAll(p);
  log(req, 'profile_broadcast', `Connexion « ${p.name} » donnée à tous les comptes (${given})`);
  return `« ${p.name} » est maintenant la connexion de ${ui.plural(given, 'compte')}.`
    + (kept ? ` ${ui.plural(kept, 'compte')} garde${kept > 1 ? 'nt la leur' : ' la sienne'} : « ${p.name} » n'est pas dans l'offre de leur revendeur.` : '');
}));

// Supprime aussi les comptes qui l'utilisent, seulement si c'est confirmé
router.post('/:id/delete', act((req) => {
  const p = find(req.params.id);
  const accounts = db.prepare('SELECT * FROM app_accounts WHERE profile_id = ?').all(p.id);
  if (accounts.length && req.body.with_users !== '1') throw new Error(`${ui.plural(accounts.length, 'compte')} utilise${accounts.length > 1 ? 'nt' : ''} cette connexion : cochez la case pour les supprimer aussi.`);
  db.transaction(() => {
    for (const a of accounts) surfeo.deleteAccount(a);
    db.prepare('DELETE FROM connection_profiles WHERE id = ?').run(p.id);
  })();
  log(req, 'profile_delete', `Connexion « ${p.name} » supprimée` + (accounts.length ? ` avec ${ui.plural(accounts.length, 'compte')} : ${accounts.slice(0, 30).map((a) => a.username).join(', ')}` : ''));
  return `« ${p.name} » est supprimée` + (accounts.length ? `, avec ${ui.plural(accounts.length, 'compte')}.` : '.');
}));

// Relais V2Ray partagés : une seule liste, ajoutée aux hosts de secours de toutes les connexions V2Ray
router.post('/relays', act((req) => {
  const list = settings.setV2rayRelays(req.body.relays || '');
  const cap = settings.setV2rayRelayCapacity(input.int(req.body.relay_capacity, { def: 0, min: 0, max: 1000, label: 'Appareils par relais' }));
  log(req, 'v2ray_relays', `Relais V2Ray partagés : ${list.length}, ${cap ? cap + ' appareils par relais' : 'sans limite'}`);
  return `${ui.plural(list.length, 'relais', 'relais')} enregistré${list.length > 1 ? 's' : ''}` + (cap ? `, ${cap} appareils au maximum sur chacun.` : ', sans limite d\'appareils.');
}));

// Changer d'un coup le host et le chemin de toutes les connexions SSH (nouveau domaine, par exemple)
router.post('/address', act((req) => {
  const b = req.body;
  const h = settings.cleanHost(b.host);
  const ws = profiles.withSlash(String(b.path || '').trim());
  if (!h && !ws) throw new Error('Indiquez au moins le nouveau host ou le nouveau chemin.');
  if (ws && !/^\/[a-zA-Z0-9/_.-]*$/.test(ws)) throw new Error('Chemin invalide : lettres, chiffres, / et tirets.');
  if (ws) saveWsPath(ws);
  const list = db.prepare("SELECT * FROM connection_profiles WHERE type = 'ssh'").all();
  const upd = db.prepare('UPDATE connection_profiles SET params = ?, version = ?, updated_at = ? WHERE id = ?');
  db.transaction(() => {
    for (const p of list) {
      const params = parse(p);
      if (h) params.host = h;
      if (!input.blank(b.port)) params.port = input.int(b.port, { min: 1, max: 65535, label: 'Port' });
      if (!input.blank(b.sni)) params.sni = String(b.sni).trim();
      // seul le chemin change : le reste d'un payload personnalisé est gardé
      if (ws) params.payload = /^\S+\s+\S+\s+HTTP\/1\.[01]/.test(params.payload || '') ? params.payload.replace(/^(\S+\s+)\S+/, `$1${ws}`) : profiles.payloadFor(ws);
      upd.run(JSON.stringify(params), (p.version || 1) + 1, new Date().toISOString(), p.id);
    }
  })();
  log(req, 'profile_quick_update', `Adresse changée sur ${ui.plural(list.length, 'connexion')} SSH`);
  return `${ui.plural(list.length, 'connexion')} SSH mise${list.length > 1 ? 's' : ''} à jour. Les téléphones la reçoivent à la prochaine connexion.`;
}));

/** Chemin WebSocket du serveur principal : .env du panel et fichier lu par le proxy. */
function saveWsPath(ws) {
  process.env.WS_PATH = ws;
  try {
    const env = path.join(__dirname, '..', '.env');
    if (fs.existsSync(env)) {
      const old = fs.readFileSync(env, 'utf8');
      fs.writeFileSync(env, /^WS_PATH=/m.test(old) ? old.replace(/^WS_PATH=.*$/m, `WS_PATH=${ws}`) : `${old.trimEnd()}\nWS_PATH=${ws}\n`);
    }
    fs.mkdirSync('/etc/novaxtunnel', { recursive: true });
    fs.writeFileSync('/etc/novaxtunnel/wspath', ws + '\n');
  } catch (e) { console.warn('Chemin WebSocket :', e.message); }
}

module.exports = router;
