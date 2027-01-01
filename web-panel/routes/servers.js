// Annuaire de l'appli Surfeo : chaque clé d'activation commence par un code (ex. SEN), et
// l'appli cherche dans cette liste l'adresse du panel qui correspond.
const express = require('express');
const fs = require('fs');
const path = require('path');
const db = require('../db/database');
const { requireAdmin } = require('../middleware/auth');
const audit = require('../lib/audit');

const router = express.Router();
router.use(requireAdmin);

const HOME = '/admin/servers';
const act = (fn) => (req, res) => { try { res.done(HOME, fn(req)); } catch (e) { res.fail(HOME, e); } };
const log = (req, action, text) => audit.log('admin', req.session.username, action, text, null);
const find = (id) => { const s = db.prepare('SELECT * FROM servers WHERE id = ?').get(id); if (!s) throw new Error('Panel introuvable.'); return s; };

/** Recopie la liste dans servers.json, lu par l'appli. */
function sync() {
  try {
    const servers = {};
    for (const s of db.prepare('SELECT * FROM servers WHERE is_active = 1 ORDER BY is_master DESC, id').all()) {
      servers[s.code.toUpperCase()] = { name: s.name, api: [s.api_url], isMaster: Boolean(s.is_master) };
    }
    fs.writeFileSync(path.join(__dirname, '../../servers.json'), JSON.stringify({ version: 1, servers }, null, 2));
  } catch (e) { console.warn('servers.json :', e.message); }
}

router.get('/', (req, res) => res.render('admin/directory', { nav: 'more', servers: db.prepare('SELECT * FROM servers ORDER BY is_master DESC, id').all() }));

router.post('/create', act((req) => {
  const code = String(req.body.code || '').trim().toUpperCase();
  const name = String(req.body.name || '').trim().slice(0, 60);
  if (!/^[A-Z0-9]{2,12}$/.test(code)) throw new Error('Code invalide : 2 à 12 lettres ou chiffres, sans espace.');
  if (!name) throw new Error('Donnez un nom à ce panel.');
  let url;
  try { url = new URL(/^https?:\/\//i.test(String(req.body.api_url).trim()) ? String(req.body.api_url).trim() : 'https://' + String(req.body.api_url).trim()); } catch { throw new Error('Adresse invalide (ex. https://panel.exemple.com).'); }
  if (db.prepare('SELECT 1 FROM servers WHERE code = ?').get(code)) throw new Error(`Le code « ${code} » est déjà utilisé.`);
  db.prepare('INSERT INTO servers (code, name, api_url, is_master, is_active) VALUES (?, ?, ?, 0, 1)').run(code, name, url.href.replace(/\/+$/, ''));
  sync();
  log(req, 'server_create', `Panel « ${name} » (${code}) ajouté à l'annuaire`);
  return `« ${name} » est dans l'annuaire.`;
}));

router.post('/:id/toggle', act((req) => {
  const s = find(req.params.id);
  db.prepare('UPDATE servers SET is_active = ? WHERE id = ?').run(s.is_active ? 0 : 1, s.id);
  sync();
  log(req, 'server_toggle', `Panel « ${s.name} » ${s.is_active ? 'retiré' : 'remis'} dans l'annuaire`);
  return s.is_active ? `« ${s.name} » n'est plus visible par l'appli.` : `« ${s.name} » est de nouveau visible par l'appli.`;
}));

router.post('/:id/delete', act((req) => {
  const s = find(req.params.id);
  if (s.is_master) throw new Error('Le panel principal ne peut pas être supprimé.');
  db.prepare('DELETE FROM servers WHERE id = ?').run(s.id);
  sync();
  log(req, 'server_delete', `Panel « ${s.name} » (${s.code}) supprimé de l'annuaire`);
  return `« ${s.name} » est supprimé.`;
}));

module.exports = router;
