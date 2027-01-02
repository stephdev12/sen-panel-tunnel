// Clés API NPV Tunnel de l'administrateur : ajoutées, réglées ou retirées ici, jamais réaffichées.
const express = require('express');
const npv = require('../lib/npv');
const audit = require('../lib/audit');
const { requireAdmin } = require('../middleware/auth');

const router = express.Router();
router.use(requireAdmin);
const HOME = '/admin/npv';
const act = (fn) => async (req, res) => { try { return res.done(HOME, await fn(req)); } catch (e) { return res.fail(HOME, e); } };
const log = (req, action, text) => audit.log('admin', req.session.username, action, text, null);

router.get('/', (req, res) => res.render('admin/npv', { nav: 'connections', npv: npv.status(), defaultMax: npv.DEFAULT_MAX }));
router.get('/:id(\\d+)', (req, res) => {
  const k = npv.status().keys.find((x) => x.id === Number(req.params.id));
  return k ? res.sheet('partials/npv_key', { nav: 'connections', backTo: HOME, k }) : res.redirect(HOME);
});

router.post('/', act(async (req) => {
  const first = !npv.enabled();
  const last4 = await npv.addKey(req.body.api_key, req.body.max_files);
  log(req, 'npv_key_set', `Clé NPV •••• ${last4} ajoutée`);
  return first ? 'NPV Tunnel est activé pour tous vos revendeurs.' : 'Clé ajoutée. Elle prend le relais quand les autres sont pleines.';
}));
router.post('/:id(\\d+)', act(async (req) => {
  const last4 = await npv.editKey(Number(req.params.id), req.body.max_files);
  log(req, 'npv_key_edit', `Clé NPV •••• ${last4} réglée`);
  return 'Enregistré.';
}));
router.post('/:id(\\d+)/remove', act((req) => {
  const last4 = npv.removeKey(Number(req.params.id));
  log(req, 'npv_key_remove', `Clé NPV •••• ${last4} retirée`);
  return 'Clé retirée.';
}));

module.exports = router;
