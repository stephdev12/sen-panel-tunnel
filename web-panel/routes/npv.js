/**
 * NPV Tunnel, côté client et sans connexion au panel :
 *   /npv/:token        le lien envoyé par le revendeur : une page dans un navigateur, les connexions
 *                      si on le colle dans NPV Tunnel
 *   /npv/:token/file   le fichier .npvs
 *   /sub/:token        l'abonnement lu par NPV (connexions + forfait)
 */
const express = require('express');
const npv = require('../lib/npv');

const router = express.Router();
const gone = (res) => res.status(404).render('message', { title: 'Lien annulé', text: 'Ce lien ne marche plus. Demandez-en un nouveau à votre revendeur.' });

/** Un navigateur, ou l'aperçu de lien d'une messagerie ; sinon c'est une application comme NPV (« ktor-client »). */
function isBrowser(req) {
  const ua = req.get('user-agent') || '';
  if (/ktor|okhttp|npv/i.test(ua)) return false;
  return /text\/html/i.test(req.get('accept') || '') || /whatsapp|facebook|telegram|twitter|snapchat|instagram|preview|bot\b/i.test(ua);
}
const send = (res, s) => res.set(s.headers).type('text/plain').send(s.body);

router.get('/npv/:token', (req, res) => {
  const o = npv.byToken(req.params.token);
  const app = !isBrowser(req);
  if (!o) return app ? res.status(404).type('text/plain').send('') : gone(res);
  if (app) {
    let s = null;
    try { s = npv.pasted(o); } catch { /* type ou serveur retiré */ }
    return s ? send(res, s) : res.status(403).type('text/plain').send('Ouvrez ce lien dans votre navigateur.');
  }
  return res.render('npv_file', {
    title: npv.titleOf(o.client), file: `/npv/${o.f.token}/file`, locked: !!o.f.recipients,
    link: npv.pastable(o.client, o.f) ? `${res.locals.panelBaseUrl}/npv/${o.f.token}` : null
  });
});

router.get('/npv/:token/file', async (req, res) => {
  const o = npv.byToken(req.params.token);
  if (!o) return gone(res);
  try {
    const file = await npv.download(o);
    return res.type('application/octet-stream').set('Content-Disposition', `attachment; filename="${npv.fileName(o.client)}"`).send(file);
  } catch (e) { return res.status(503).render('message', { title: 'Réessayez dans un instant', text: e.message }); }
});

router.get('/sub/:token', (req, res) => {
  let s = null;
  try { s = npv.subscription(req.params.token); } catch { /* type ou serveur retiré */ }
  if (!s) return res.status(404).type('text/plain').send('');
  return send(res, s);
});

module.exports = router;
