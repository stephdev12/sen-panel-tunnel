// Lecture des champs de formulaire. Une valeur invalide est REFUSÉE avec un message clair :
// avant, « 10 Go » mal tapé ou négatif devenait « illimité » et une date illisible « jamais ».
const expiry = require('./expiry');

const blank = (v) => v == null || String(v).trim() === '';

/** Quota en Go. Vide ou 0 = illimité (null). « 1,5 » accepté. */
function quotaGb(v, label = 'Quota') {
  if (blank(v)) return null;
  const s = String(v).trim().replace(',', '.').replace(/\s*(go|gb)$/i, '');
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`${label} invalide : indiquez un nombre de Go (ex. 10), ou laissez vide pour illimité.`);
  const n = parseFloat(s);
  if (n > 1e6) throw new Error(`${label} trop grand.`);
  return n > 0 ? n : null;
}

/** Nombre entier entre min et max. Vide = valeur par défaut. */
function int(v, { def = null, min = 0, max = 1e6, label = 'Nombre' } = {}) {
  if (blank(v)) return def;
  const s = String(v).trim();
  if (!/^-?\d+$/.test(s)) throw new Error(`${label} invalide : un nombre entier est attendu.`);
  const n = parseInt(s, 10);
  if (n < min) throw new Error(`${label} : ${min} au minimum.`);
  if (n > max) throw new Error(`${label} : ${max} au maximum.`);
  return n;
}

/** Date d'expiration (champ date ou date + heure). Vide = jamais (null). */
function date(v, label = 'Date d\'expiration') {
  if (blank(v)) return null;
  const s = String(v).trim().replace(' ', 'T');
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::\d{2})?)?$/);
  if (!m) throw new Error(`${label} invalide.`);
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3]) || Number(m[4] || 0) > 23 || Number(m[5] || 0) > 59) {
    throw new Error(`${label} invalide : cette date n'existe pas.`);
  }
  return m[4] ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}` : `${m[1]}-${m[2]}-${m[3]}`;
}

/** Mot de passe d'un espace du panel (admin, sous-admin, revendeur). */
function panelPassword(v) {
  const s = String(v || '');
  if (s.length < 8) throw new Error('Le mot de passe doit contenir au moins 8 caractères.');
  if (Buffer.byteLength(s) > 72) throw new Error('Mot de passe trop long (72 caractères maximum).');
  return s;
}

/** Nom de connexion d'un espace du panel. */
function panelUsername(v) {
  const s = String(v || '').trim();
  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(s)) {
    throw new Error('Nom invalide : 3 à 32 caractères, lettres sans accent, chiffres, point, tiret.');
  }
  return s;
}

/** « 2026-05-01T12:30 » pour une date JS (heure du serveur). */
function toStored(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Date dans `days` jours, comptés depuis la fin actuelle si elle est encore à venir. */
function extend(currentExpiry, days) {
  const cur = expiry.parseExpiryDate(currentExpiry);
  const from = cur && cur.getTime() > Date.now() ? cur.getTime() : Date.now();
  return toStored(new Date(from + days * 86400000));
}

module.exports = { blank, quotaGb, int, date, panelPassword, panelUsername, toStored, extend };
