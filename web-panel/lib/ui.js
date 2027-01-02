// Petits outils d'affichage, disponibles dans toutes les pages (voir server.js).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const expiry = require('./expiry');

const PUBLIC = path.join(__dirname, '..', 'public');

// Version des fichiers du design : change à chaque mise à jour, le navigateur recharge alors tout
const assetVersion = (() => {
  const h = crypto.createHash('sha1');
  for (const dir of ['css', 'js', 'img', 'fonts']) {
    try { for (const f of fs.readdirSync(path.join(PUBLIC, dir)).sort()) h.update(fs.readFileSync(path.join(PUBLIC, dir, f))); } catch { /* dossier absent */ }
  }
  return h.digest('hex').slice(0, 10);
})();

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nb = (n, max = 1) => Number(n || 0).toLocaleString('fr-FR', { maximumFractionDigits: max });
const plural = (n, one, many) => `${nb(n, 0)} ${n > 1 ? (many || one + 's') : one}`;

/** Une icône : icon('users') */
const icon = (name, cls = '') => `<svg class="ic ${cls}" aria-hidden="true"><use href="/img/icons.svg?v=${assetVersion}#${name}"></use></svg>`;

const UNITS = ['o', 'Ko', 'Mo', 'Go', 'To', 'Po'];
/** { n: "12,4", u: "Go" } à partir d'octets */
function bytesParts(b) {
  let v = Math.max(0, Number(b) || 0); let i = 0;
  while (v >= 1000 && i < UNITS.length - 1) { v /= 1024; i += 1; }
  if (!v) return { n: '0', u: 'Go' };
  return { n: nb(v, v >= 100 || i < 2 ? 0 : 1), u: UNITS[i] };
}
const bytes = (b) => { const p = bytesParts(b); return `${p.n} ${p.u}`; };
const size = (gb) => bytes((Number(gb) || 0) * 1024 ** 3);
const sizeParts = (gb) => bytesParts((Number(gb) || 0) * 1024 ** 3);
/** « 12 Go sur 50 Go » / « 12 Go, sans limite » */
const usageText = (usedGb, quotaGb) => (quotaGb > 0 ? `${size(usedGb)} sur ${size(quotaGb)}` : `${size(usedGb)} · illimité`);

/** « 12 Go consommés, 38 Go restants » pour une offre ou un total */
const quotaText = (o) => (o.leftGb == null ? `${size(o.usedGb)} consommés` : `${size(o.usedGb)} consommés, ${size(o.leftGb)} restants`);
/** Une ligne d'offre : « 12 Go sur 50 Go · 4 places sur 10 » */
const offerText = (o) => [o.measured === false ? '' : (o.quotaGb ? `${size(o.usedGb)} sur ${size(o.quotaGb)}` : `${size(o.usedGb)}, sans limite`), `${plural(o.places, o.unit)} sur ${nb(o.max, 0)}`].filter(Boolean).join(' · ');
/** Ce qu'il reste à vendre sur une ligne : « 38 Go, 6 places restants », ou pourquoi elle est fermée */
function offerLeft(o) {
  if (o.blocked) return o.blocked === 'expired' ? 'Terminé' : 'Données épuisées';
  if (!o.placesLeft) return o.unit === 'place' ? 'Plus de place' : 'Plus de compte libre';
  const end = o.leftGb != null || o.unit === 'compte' ? 'restant' : 'restante';
  return [o.leftGb != null ? size(o.leftGb) : '', plural(o.placesLeft, o.unit)].filter(Boolean).join(', ') + ' ' + end + (o.leftGb != null || o.placesLeft > 1 ? 's' : '');
}

/** « 14/05/2026 à 18:30 » ; vide = « Sans fin » */
function date(v) {
  const m = String(v || '').replace('.', ':').match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/);
  if (!m) return v ? String(v) : 'Sans fin';
  return `${m[3]}/${m[2]}/${m[1]}${m[4] ? ` à ${m[4]}:${m[5]}` : ''}`;
}

/** Date enregistrée en UTC par la base (datetime('now')) -> « il y a 5 min » */
function ago(v) {
  const t = Date.parse(String(v || '').replace(' ', 'T') + 'Z');
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return 'à l\'instant';
  if (s < 3600) return `il y a ${Math.floor(s / 60)} min`;
  if (s < 86400) return `il y a ${Math.floor(s / 3600)} h`;
  if (s < 7 * 86400) return `il y a ${Math.floor(s / 86400)} j`;
  const d = new Date(t);
  return `le ${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
}

const leftMs = (ms) => {
  const h = Math.floor(ms / 3600000);
  if (h >= 48) return plural(Math.round(ms / 86400000), 'jour');
  return h >= 1 ? h + ' h' : Math.max(1, Math.floor(ms / 60000)) + ' min';
};
/** Temps restant avant la fin : « 12 jours », « 5 h », « Terminé », « Sans fin » */
function left(v) {
  const d = expiry.parseExpiryDate(v);
  if (!d) return 'Sans fin';
  const ms = d.getTime() - Date.now();
  return ms <= 0 ? 'Terminé' : leftMs(ms);
}
const daysLeft = (v) => { const d = expiry.parseExpiryDate(v); return d ? Math.ceil((d.getTime() - Date.now()) / 86400000) : null; };

/** Valeur d'un <input type="datetime-local"> */
function dateInput(v) {
  const d = expiry.parseExpiryDate(v);
  return d ? require('./input').toStored(d) : '';
}

const pct = (used, total) => (total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0);

/**
 * Barre de consommation : verte/bleue, puis orange dès 75 % et rouge dès 90 %.
 * Le pourcentage est écrit dans la barre : la couleur n'est jamais la seule information.
 */
function meter(used, total, { cls = '', label = 'Consommation', live = '' } = {}) {
  if (!(total > 0)) return `<div class="meter free ${cls}" aria-hidden="true"><i></i></div>`;
  const p = pct(used, total);
  const tone = p >= 90 ? 'bad' : (p >= 75 ? 'warn' : '');
  return `<div class="meter ${p ? tone : 'zero'} ${cls}" role="progressbar" aria-label="${esc(label)}" aria-valuenow="${p}" aria-valuemin="0" aria-valuemax="100" style="--v:${p}%"${live ? ` data-live-meter="${esc(live)}"` : ''}><i></i><b>${p} %</b></div>`;
}

const PILLS = {
  active: ['ok', 'Actif'], pending: ['info', 'À activer'], expired: ['bad', 'Terminé'], quota: ['bad', 'Quota atteint'],
  locked: ['warn', 'En pause'], revoked: ['mute', 'Révoqué'], off: ['mute', 'Désactivé'], full: ['warn', 'Complet'],
  closed: ['warn', 'Fermé aux nouveaux'], online: ['ok', 'En ligne'], offline: ['bad', 'Hors ligne']
};
/** Pastille d'état : point de couleur + mot */
const pill = (state, text) => { const p = PILLS[state] || ['mute', state]; return `<span class="pill ${p[0]}">${esc(text || p[1])}</span>`; };

/** État d'un client (table clients) en langage courant */
function clientState(c) {
  if (c.status === 'locked_expired') {
    return c.quota_gb > 0 && c.usageGb != null && c.usageGb >= c.quota_gb && !expiry.isExpired(c.expiry_date) ? 'quota' : 'expired';
  }
  if (c.status !== 'active') return 'locked';
  return expiry.isExpired(c.expiry_date) ? 'expired' : 'active';
}
/** État d'un compte Surfeo (table app_accounts) */
function surfeoState(a) {
  if (a.state === 'revoked') return 'revoked';
  if (expiry.isExpired(a.expiry_date)) return 'expired';
  if (a.state === 'pending') return 'pending';
  if (a.state === 'active') return 'active';
  if (a.state === 'expired') return 'expired';
  // arrêté alors qu'il lui reste des données : c'est l'offre de son revendeur qui est épuisée ou terminée
  return a.usageGb != null && !(a.quota_gb > 0 && a.usageGb >= a.quota_gb) ? 'locked' : 'quota';
}

const initials = (s) => esc(String(s || '?').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').map((w) => w[0]).slice(0, 2).join('').toUpperCase() || '?');

const helpers = {
  esc, nb, plural, icon, leftMs, bytes, bytesParts, size, sizeParts, usageText, quotaText, offerText, offerLeft, date, ago, left, daysLeft, dateInput, pct, meter, pill,
  clientState, surfeoState, initials
};

module.exports = { ...helpers, helpers, assetVersion };
