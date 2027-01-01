require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const express = require('express');
const session = require('express-session');
const SqliteSessionStore = require('./lib/sessionStore');
const helmet = require('helmet');
const path = require('path');
const fs = require('fs');
const https = require('https');
const cron = require('node-cron');

const config = require('./config');
require('./db/database'); // bootstraps schema + default admin

const { runEnforcement } = require('./cron/enforcement');
const { sameOrigin } = require('./middleware/auth');
const ui = require('./lib/ui');

const app = express();
app.disable('x-powered-by');

// The panel usually runs behind Nginx (TLS termination + reverse proxy). Trusting the
// proxy lets Express read the real client IP (X-Forwarded-For) for rate limiting/logging,
// and lets it know the original connection was HTTPS so "Secure" cookies work correctly.
// In TLS_MODE=node, the Node process terminates TLS itself, so there is no proxy to trust,
// but the connection is still genuinely HTTPS - cookies must still be marked Secure.
const servesHttpsDirectly = config.TLS_MODE === 'node';
if (config.BEHIND_TLS_PROXY) app.set('trust proxy', 1);
const useSecureCookies = config.BEHIND_TLS_PROXY || servesHttpsDirectly;

// Aucun script dans les pages : tout le JavaScript vient de /js. Un texte malveillant affiché
// quelque part (nom de client, note…) ne peut donc pas s'exécuter.
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      scriptSrcAttr: ["'none'"],
      styleSrc: ["'self'", "'unsafe-inline'"], // largeurs des barres (style="--v:42%")
      imgSrc: ["'self'", 'data:'],
      fontSrc: ["'self'"],
      connectSrc: ["'self'"],
      workerSrc: ["'self'"],
      manifestSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'none'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"]
    }
  },
  // « same-origin » : le lien de suivi d'un client ne fuit pas vers d'autres sites, et le
  // navigateur annonce bien l'origine des formulaires (contrôle anti-CSRF)
  referrerPolicy: { policy: 'same-origin' },
  hsts: false // réglé par Nginx ; un certificat auto-signé + HSTS rendrait le panel inaccessible
}));

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
if (process.env.NODE_ENV !== 'development') app.enable('view cache');

// Fichiers du design : adresse avec version (?v=…) donc gardés en cache ; le reste est revérifié
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, file) {
    const long = res.req && res.req.query && res.req.query.v && !file.endsWith('.html');
    res.set('Cache-Control', long ? 'public, max-age=31536000, immutable' : 'public, max-age=3600');
  }
}));

// Pages and live data are never cached (browser, CDN): consumption must always be current.
app.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// API des serveurs : jeton propre à chaque serveur, pas de session. Montée avant le lecteur
// JSON général car elle seule accepte de gros envois (import d'un ancien panel).
app.use('/api/node/v1', require('./routes/nodeApi'));

app.use(express.json({ limit: '100kb', verify: (req, res, buf) => { req.rawBody = buf.toString('utf8'); } }));
app.use('/api/app/v1', require('./routes/appApi'));

app.use(express.urlencoded({ extended: false, limit: '200kb', parameterLimit: 2000 }));
// Un champ envoyé deux fois ne garde que sa dernière valeur (case à cocher précédée de son « non »).
// Seuls les champs « …_ids » sont des listes.
app.use((req, res, next) => {
  for (const [k, v] of Object.entries(req.body || {})) if (Array.isArray(v) && !k.endsWith('_ids')) req.body[k] = v[v.length - 1];
  next();
});

// Valeurs disponibles dans toutes les pages
app.use((req, res, next) => {
  Object.assign(res.locals, ui.helpers, {
    brand: config.BRAND,
    version: config.VERSION,
    assetV: ui.assetVersion,
    currentPath: req.path,
    role: null, username: null, impersonator: null,
    success: null, error: null
  });
  // Adresse publique du panel, quel que soit le domaine ou l'IP utilisé
  const port = process.env.PUBLIC_PORT || '';
  const std = !port || port === '80' || port === '443';
  res.locals.panelBaseUrl = req.protocol + '://' + req.hostname + (std ? '' : ':' + port);
  next();
});

app.use(sameOrigin);
// Pages publiques du client (suivi, fichier et abonnement NPV Tunnel) : sans session ni cookie
app.use('/client', require('./routes/client'));
app.use(require('./routes/npv'));

app.use(session({
  name: 'surfeo.sid',
  store: new SqliteSessionStore({ dbPath: path.join(path.dirname(config.PANEL_DB_FILE), 'sessions.sqlite3') }),
  secret: config.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  rolling: true, // 12 h sans activité
  cookie: {
    maxAge: 1000 * 60 * 60 * 12,
    httpOnly: true,
    sameSite: 'lax',
    secure: useSecureCookies
  }
}));

app.use((req, res, next) => {
  const s = req.session || {};
  res.locals.role = s.role || null;
  res.locals.username = s.username || null;
  res.locals.impersonator = s.impersonator || null;
  // Message affiché une fois après une action (gardé dans la session, pas dans l'adresse)
  if (s.flash && req.method === 'GET' && !require('./middleware/auth').wantsJson(req)) {
    res.locals[s.flash.kind] = s.flash.text;
    delete s.flash;
  }
  const { wantsJson } = require('./middleware/auth');
  // Fin d'une action : message + retour à la page. Envoyé par la page (fetch), on répond en JSON ;
  // une erreur s'affiche alors dans le formulaire, sans perdre ce qui a été saisi.
  res.done = (to, text, kind = 'success') => {
    if (kind === 'error' && wantsJson(req)) return res.status(422).json({ error: String(text) });
    if (req.session && text) req.session.flash = { kind, text: String(text).slice(0, 600) };
    const go = () => (wantsJson(req) ? res.json({ ok: true, to }) : res.redirect(303, to));
    return req.session ? req.session.save(go) : go();
  };
  // Feuille (détail d'un client, formulaire…) : seule si demandée par la page, sinon page complète
  res.sheet = (view, data) => res.render(wantsJson(req) ? view : 'sheet_page', { ...data, sheetView: view });
  res.fail = (to, e) => res.done(to, e && e.message ? e.message : String(e), 'error');
  next();
});

app.get('/', (req, res) => {
  if (req.session.role === 'admin') return res.redirect('/admin');
  if (req.session.role === 'reseller') return res.redirect('/reseller');
  res.redirect('/login');
});

// Public - no login required
app.get('/about', (req, res) => res.render('about'));

app.use(require('./routes/auth'));
app.use('/admin/profiles', require('./routes/profiles'));
app.use('/admin/servers', require('./routes/servers'));
app.use('/admin/nodes', require('./routes/nodes'));
app.use('/admin/types', require('./routes/types'));
app.use('/admin/npv', require('./routes/npvAdmin'));
app.use('/admin/app-accounts', require('./routes/appAccounts'));
app.use('/admin', require('./routes/admin'));
app.use('/reseller', require('./routes/reseller'));

app.use((req, res) => res.status(404).render('message', { title: 'Page introuvable', text: 'Cette page n\'existe pas ou a été déplacée.' }));

// Une erreur imprévue ne montre jamais de détails techniques
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error('Erreur', req.method, req.path, err);
  if (res.headersSent) return res.end();
  if (req.path.startsWith('/api/')) return res.status(status).json({ error: status === 500 ? 'server_error' : 'bad_request' });
  res.status(status).render('message', { title: 'Un problème est survenu', text: 'L\'action n\'a pas abouti. Réessayez ; si cela continue, prévenez votre administrateur.' });
});

// Multi-server model: this machine is the "Serveur principal" node; existing clients are
// attached to it once. Accounts (SSH and V2Ray) are applied by sen-agent on every node.
try { require('./lib/nodes').ensureLocalNode(); } catch (e) { console.error('Nœud local :', e.message); }

// Run enforcement once at boot, then every 2 minutes.
const enforce = () => { try { runEnforcement(); } catch (e) { console.error('Enforcement error:', e.message); } };
enforce();
cron.schedule('*/2 * * * *', enforce);

// Data alerts (push notifications) for clients who turned them on from their status page
const { runPushAlerts } = require('./cron/pushAlerts');
cron.schedule('*/2 * * * *', () => { runPushAlerts().catch((e) => console.error('Alertes push :', e.message)); });

if (servesHttpsDirectly) {
  if (!config.CERT_PATH || !config.KEY_PATH || !fs.existsSync(config.CERT_PATH) || !fs.existsSync(config.KEY_PATH)) {
    console.error('TLS_MODE=node mais CERT_PATH/KEY_PATH sont manquants ou introuvables.');
    console.error('  CERT_PATH:', config.CERT_PATH || '(vide)');
    console.error('  KEY_PATH :', config.KEY_PATH || '(vide)');
    process.exit(1);
  }
  const httpsOptions = {
    cert: fs.readFileSync(config.CERT_PATH),
    key: fs.readFileSync(config.KEY_PATH)
  };
  https.createServer(httpsOptions, app).listen(config.PORT, () => {
    console.log(`Surfeo : panel en ligne sur https://0.0.0.0:${config.PORT} (TLS_MODE=node, sans Nginx)`);
  });
} else {
  app.listen(config.PORT, '127.0.0.1', () => {
    console.log(`Surfeo : panel en ligne sur http://127.0.0.1:${config.PORT} (derrière Nginx)`);
  });
}

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection (panel kept running):', reason);
});
