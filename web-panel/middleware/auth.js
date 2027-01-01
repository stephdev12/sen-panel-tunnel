// Accès aux espaces du panel. Le compte est relu en base à CHAQUE requête : un revendeur mis en
// pause ou supprimé, ou dont le mot de passe vient de changer, perd l'accès tout de suite.
const crypto = require('crypto');
const db = require('../db/database');

/** Empreinte du mot de passe gardée dans la session : si le mot de passe change, la session tombe. */
const stamp = (hash) => crypto.createHash('sha256').update(String(hash)).digest('hex').slice(0, 16);

function wantsJson(req) {
  return req.get('x-requested-with') === 'fetch' || (req.get('accept') || '').startsWith('application/json');
}

function deny(req, res, reason) {
  const go = () => {
    if (wantsJson(req)) return res.status(401).json({ error: 'login_required' });
    return res.redirect('/login' + (reason ? '?why=' + reason : ''));
  };
  if (req.session && req.session.role) return req.session.destroy(go);
  return go();
}

function requireAdmin(req, res, next) {
  const s = req.session;
  if (!s || s.role !== 'admin') return s && s.role === 'reseller' ? res.redirect('/reseller') : deny(req, res);
  const admin = db.prepare('SELECT * FROM admins WHERE id = ?').get(s.userId);
  if (!admin || (s.stamp && s.stamp !== stamp(admin.password_hash))) return deny(req, res, 'session');
  req.admin = admin;
  next();
}

function requireReseller(req, res, next) {
  const s = req.session;
  if (!s || s.role !== 'reseller') return s && s.role === 'admin' ? res.redirect('/admin') : deny(req, res);
  const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(s.userId);
  // L'admin en visite (« Voir son espace ») garde l'accès même si le revendeur est en pause
  if (s.impersonator) {
    const admin = db.prepare('SELECT password_hash FROM admins WHERE id = ?').get(s.impersonator.id);
    if (!admin || !reseller || (s.impersonator.stamp && s.impersonator.stamp !== stamp(admin.password_hash))) return deny(req, res, 'session');
  } else {
    if (!reseller || (s.stamp && s.stamp !== stamp(reseller.password_hash))) return deny(req, res, 'session');
    if (reseller.status !== 'active') return deny(req, res, 'paused');
  }
  req.reseller = reseller;
  next();
}

/**
 * Anti-CSRF : un formulaire envoyé depuis un AUTRE site ne peut pas agir avec la session ouverte
 * ici. Le navigateur annonce toujours l'origine d'un POST ; on ne compare que le nom d'hôte
 * (Nginx ne transmet pas le port).
 */
function sameOrigin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const site = req.get('sec-fetch-site');
  if (site === 'same-origin' || site === 'none') return next();
  const from = req.get('origin') || req.get('referer');
  let host = null;
  try { host = new URL(from).hostname; } catch { /* absent ou « null » */ }
  const mine = String(req.hostname || '').replace(/^\[|\]$/g, '');
  if (host && host.replace(/^\[|\]$/g, '') === mine && site !== 'cross-site') return next();
  return res.status(403).render('message', { title: 'Action refusée', text: 'Cette demande ne vient pas du panel. Revenez en arrière, rechargez la page et réessayez.' });
}

module.exports = { requireAdmin, requireReseller, sameOrigin, stamp, wantsJson };
