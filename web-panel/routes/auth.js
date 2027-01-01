const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const db = require('../db/database');
const audit = require('../lib/audit');
const { stamp } = require('../middleware/auth');

const router = express.Router();

const WHY = {
  session: 'Votre session a pris fin. Reconnectez-vous.',
  paused: 'Votre compte est en pause. Contactez votre administrateur.'
};
const TOO_MANY = 'Trop d\'essais. Réessayez dans 15 minutes.';

const page = (res, error, username) => res.render('login', { error: error || null, notice: null, username: username || '' });

// Par adresse IP : 20 échecs par quart d'heure (plusieurs revendeurs partagent souvent la même IP)
const byIp = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req) => !!req.loginOk,
  handler: (req, res) => { res.status(429); page(res, TOO_MANY); }
});

// Par identifiant : 8 échecs par quart d'heure, même si l'attaquant change d'adresse IP
const failures = new Map();
const WINDOW = 15 * 60 * 1000;
setInterval(() => { const now = Date.now(); for (const [k, f] of failures) if (f.until < now) failures.delete(k); }, WINDOW).unref();
function blocked(key) { const f = failures.get(key); return !!(f && f.until > Date.now() && f.n >= 8); }
function fail(key) {
  const f = failures.get(key);
  if (!f || f.until < Date.now()) failures.set(key, { n: 1, until: Date.now() + WINDOW });
  else f.n += 1;
}

// Comparé quand l'identifiant n'existe pas : la réponse prend le même temps, on ne devine pas les noms
const DUMMY = bcrypt.hashSync('surfeo-inexistant', 10);
const check = (pwd, hash) => bcrypt.compare(pwd, hash).catch(() => false);

router.get('/login', (req, res) => {
  if (req.session && req.session.role === 'admin') return res.redirect('/admin');
  if (req.session && req.session.role === 'reseller') return res.redirect('/reseller');
  res.render('login', { error: null, notice: WHY[req.query.why] || null, username: '' });
});

router.post('/login', byIp, async (req, res) => {
  const username = typeof req.body.username === 'string' ? req.body.username.trim().slice(0, 64) : '';
  const password = typeof req.body.password === 'string' ? req.body.password.slice(0, 200) : '';
  if (!username || !password) return page(res, 'Entrez votre identifiant et votre mot de passe.', username);
  const key = username.toLowerCase();
  if (blocked(key)) { res.status(429); return page(res, TOO_MANY, username); }

  function open(data, to) {
    req.loginOk = true;
    failures.delete(key);
    // Nouvel identifiant de session à la connexion (fixation de session)
    req.session.regenerate((err) => {
      if (err) return page(res, 'Erreur du serveur, réessayez.', username);
      Object.assign(req.session, data);
      req.session.save(() => res.redirect(to));
    });
  }

  const admin = db.prepare('SELECT * FROM admins WHERE username = ?').get(username);
  if (admin && await check(password, admin.password_hash)) {
    audit.log('admin', admin.username, 'login', `Connexion de l'administrateur « ${admin.username} »`, null);
    return open({ role: 'admin', userId: admin.id, username: admin.username, stamp: stamp(admin.password_hash) }, '/admin');
  }

  const reseller = db.prepare('SELECT * FROM resellers WHERE username = ?').get(username)
    || db.prepare('SELECT * FROM resellers WHERE username = ? COLLATE NOCASE').get(username);
  if (reseller) {
    let ok = await check(password, reseller.password_hash);
    // Revendeur fusionné : le mot de passe de chacun de ses anciens panels marche aussi
    if (!ok) {
      for (const alt of db.prepare('SELECT password_hash FROM reseller_alt_passwords WHERE reseller_id = ?').all(reseller.id)) {
        if (await check(password, alt.password_hash)) { ok = true; break; }
      }
    }
    if (ok) {
      if (reseller.status !== 'active') return page(res, WHY.paused, username);
      return open({ role: 'reseller', userId: reseller.id, username: reseller.username, stamp: stamp(reseller.password_hash) }, '/reseller');
    }
  } else if (!admin) await check(password, DUMMY);

  fail(key);
  return page(res, 'Identifiant ou mot de passe incorrect.', username);
});

router.post('/logout', (req, res) => {
  if (!req.session) return res.redirect('/login');
  req.session.destroy(() => { res.clearCookie('surfeo.sid'); res.redirect('/login'); });
});

module.exports = router;
