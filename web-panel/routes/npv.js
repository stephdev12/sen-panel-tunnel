/**
 * NPV Tunnel, côté client et sans connexion au panel :
 *   /npv/:token        la page envoyée par le revendeur
 *   /npv/:token/file   le fichier .npvs
 *   /sub/:token        l'abonnement lu par NPV (connexions + forfait)
 */
const express = require('express');
const npv = require('../lib/npv');

const router = express.Router();
const gone = (res) => res.status(404).render('message', { title: 'Lien annulé', text: 'Ce lien ne marche plus. Demandez-en un nouveau à votre revendeur.' });

/** Fichier d'avant la clé publique obligatoire : le même lien remarche quand le revendeur a collé la clé. */
const needsKey = (res) => res.status(403).render('message', {
  title: 'Il manque votre clé',
  text: 'Dans NPV Tunnel, touchez More, puis My public key, et envoyez cette clé à votre revendeur. Ce lien marchera ensuite.'
});

router.get('/npv/:token', (req, res) => {
  const o = npv.byToken(req.params.token);
  if (!o) return gone(res);
  if (!o.f.recipients) return needsKey(res);
  return res.render('npv_file', { title: npv.titleOf(o.client), file: `/npv/${o.f.token}/file` });
});

router.get('/npv/:token/file', async (req, res) => {
  const o = npv.byToken(req.params.token);
  if (!o) return gone(res);
  if (!o.f.recipients) return needsKey(res);
  try {
    const file = await npv.download(o);
    return res.type('application/octet-stream').set('Content-Disposition', `attachment; filename="${npv.fileName(o.client)}"`).send(file);
  } catch (e) { return res.status(503).render('message', { title: 'Réessayez dans un instant', text: e.message }); }
});

router.get('/sub/:token', (req, res) => {
  let s = null;
  try { s = npv.subscription(req.params.token); } catch { /* type ou serveur retiré */ }
  if (!s) return res.status(404).type('text/plain').send('');
  return res.set(s.headers).type('text/plain').send(s.body);
});

module.exports = router;
