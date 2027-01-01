// Clé API NPV Tunnel de l'administrateur : ajoutée, remplacée ou retirée ici, jamais réaffichée.
const express = require('express');
const npv = require('../lib/npv');
const audit = require('../lib/audit');
const { requireAdmin } = require('../middleware/auth');

const router = express.Router();
router.use(requireAdmin);
const HOME = '/admin/npv';

router.get('/', (req, res) => res.render('admin/npv', { nav: 'connections', npv: npv.status() }));
router.post('/', async (req, res) => {
  try {
    await npv.setKey(req.body.api_key);
    audit.log('admin', req.session.username, 'npv_key_set', 'Clé API NPV Tunnel enregistrée', null);
    return res.done(HOME, 'NPV Tunnel est activé pour tous vos revendeurs.');
  } catch (e) { return res.fail(HOME, e); }
});
router.post('/remove', (req, res) => {
  npv.removeKey();
  audit.log('admin', req.session.username, 'npv_key_remove', 'Clé API NPV Tunnel retirée', null);
  res.done(HOME, 'Clé retirée.');
});

module.exports = router;
