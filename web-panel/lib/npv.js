/**
 * NPV Tunnel : fichiers .npvs chiffrés (API Creator) et abonnement qui affiche la consommation.
 *
 * En V2Ray, le client reçoit un abonnement (NPV montre son forfait : données, jours restants) ou la
 * connexion seule. En SSH, toujours la connexion seule : l'application refuse npvt-ssh:// dans un
 * abonnement (« unsupported protocol », vu sur la version 124.0.45), alors qu'un fichier l'accepte.
 * Le fichier ne s'ouvre que sur les téléphones dont la clé publique est donnée : sans clé, pas de fichier.
 * Chaque fichier créé compte dans la limite d'une clé API : on le garde, et on ne le refait que
 * si son contenu a changé.
 * Doc : https://api.npvtunnel.com/docs/
 */
const crypto = require('crypto');
const db = require('../db/database');
const input = require('./input');
const types = require('./types');
const usage = require('./usage');
const expiry = require('./expiry');
const ui = require('./ui');
const audit = require('./audit');

const API = process.env.NPV_API_URL || 'https://api.npvtunnel.com/v1/seal';
const REFRESH_HOURS = 1;
const KINDS = ['ssh', 'v2ray_vless', 'v2ray_trojan']; // UDP Custom et ZiVPN n'existent pas dans NPV
const b64u = (s) => Buffer.from(s, 'utf8').toString('base64url');
const today = () => new Date().toISOString().slice(0, 10); // NPV compte par jour UTC
/** Coupe un texte à `max` octets sans casser un caractère. */
const clip = (s, max) => { let t = String(s || '').trim(); while (Buffer.byteLength(t) > max) t = [...t].slice(0, -1).join(''); return t; };

// ---- Clés de l'administrateur
// Chaque clé crée un nombre limité de fichiers. On se sert de la première qui a de la place ; pleine,
// elle laisse la suivante travailler et repart à zéro 24 h après. Une clé jamais remplie repart avec
// le compteur de NPV, à minuit UTC.
const REST_MS = 24 * 3600 * 1000;
const DEFAULT_MAX = 50; // limite d'une clé gratuite chez NPV Tunnel
const freeAt = (k) => (k.full_at ? Date.parse(k.full_at) + REST_MS : 0);
const maxOf = (k) => Math.min(k.max_files, k.api_limit || Infinity);

/** Les clés avec leur compteur du moment. La clé elle-même ne sort jamais de ce fichier. */
function rows() {
  const day = today();
  for (const k of db.prepare('SELECT * FROM npv_keys').all()) {
    const restart = k.full_at ? Date.now() >= freeAt(k) : k.used > 0 && k.day !== day;
    if (restart) db.prepare('UPDATE npv_keys SET used = 0, full_at = NULL, day = ? WHERE id = ?').run(day, k.id);
  }
  return db.prepare('SELECT * FROM npv_keys ORDER BY id').all();
}
const ready = (k) => !k.refused && !k.full_at && k.used < maxOf(k);
const enabled = () => !!db.prepare('SELECT 1 FROM npv_keys LIMIT 1').get();

/** Pour la page de l'admin. */
function status() {
  const list = rows();
  const next = list.find(ready);
  const keys = list.map((k) => ({
    id: k.id, last4: k.api_key.slice(-4), max: k.max_files, limit: maxOf(k), capped: !!k.api_limit && k.api_limit < k.max_files, used: k.used,
    state: k.refused ? 'refused' : (!ready(k) ? 'full' : (k === next ? 'on' : 'wait')), freeAt: k.full_at ? new Date(freeAt(k)) : null
  }));
  const open = keys.filter((k) => k.state !== 'refused');
  return {
    enabled: keys.length > 0, keys, files: db.prepare('SELECT COUNT(*) AS n FROM npv_files WHERE recipients <> \'\'').get().n,
    used: open.reduce((a, k) => a + k.used, 0), limit: open.reduce((a, k) => a + k.limit, 0), empty: !next
  };
}

const ERRORS = {
  unauthorized: 'NPV Tunnel refuse la clé API. L\'administrateur doit en mettre une nouvelle.',
  rate_limited: 'Trop de fichiers demandés d\'un coup. Réessayez dans une minute.',
  too_many_active_requests: 'Trop de fichiers demandés d\'un coup. Réessayez dans une minute.',
  busy: 'NPV Tunnel est occupé. Réessayez dans une minute.',
  too_many_recipients: 'Trop de clés publiques : 100 au maximum.'
};

/** Appel à l'API. Renvoie le code HTTP et la réponse ; une erreur réseau devient un message clair. */
async function call(body, apiKey) {
  let res;
  try {
    res = await fetch(API, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
  } catch { throw new Error('NPV Tunnel ne répond pas. Réessayez dans un instant.'); }
  let json = {};
  try { json = await res.json(); } catch { /* réponse vide */ }
  return { status: res.status, json };
}

/** Essaie une clé : une demande vide ne compte pas dans la limite du jour. */
async function tryKey(k) {
  const r = await call({}, k);
  if (r.status === 401 || r.status === 403) throw new Error('NPV Tunnel ne reconnaît pas cette clé. Vérifiez qu\'elle est active.');
  if (r.status >= 500) throw new Error(ERRORS.busy);
}
const readMax = (v) => input.int(v, { def: DEFAULT_MAX, min: 1, max: 100000, label: 'Nombre de fichiers' });
const findKey = (id) => { const k = db.prepare('SELECT * FROM npv_keys WHERE id = ?').get(id); if (!k) throw new Error('Cette clé n\'est plus dans la liste.'); return k; };

async function addKey(value, max) {
  const k = String(value || '').trim();
  const files = readMax(max);
  if (!/^[\x21-\x7e]{16,256}$/.test(k)) throw new Error('Cette clé n\'est pas complète. Copiez-la en entier depuis le site de NPV Tunnel.');
  const known = () => { if (db.prepare('SELECT 1 FROM npv_keys WHERE api_key = ?').get(k)) throw new Error('Cette clé est déjà dans la liste.'); };
  known();
  await tryKey(k);
  known();
  db.prepare('INSERT INTO npv_keys (api_key, max_files) VALUES (?, ?)').run(k, files);
  return k.slice(-4);
}

/** Change le nombre de fichiers d'une clé. Une clé refusée est essayée de nouveau. */
async function editKey(id, max) {
  const files = readMax(max);
  const k = findKey(id);
  if (k.refused) await tryKey(k.api_key);
  db.prepare('UPDATE npv_keys SET max_files = ?, refused = 0 WHERE id = ?').run(files, k.id);
  rows();
  // plus de place qu'avant : elle reprend tout de suite (si NPV la dit pleine, elle se remettra au repos)
  db.prepare('UPDATE npv_keys SET full_at = NULL, api_limit = NULL WHERE id = ? AND used < max_files').run(k.id);
  markFull(k.id);
  return k.api_key.slice(-4);
}

function removeKey(id) { const k = findKey(id); db.prepare('DELETE FROM npv_keys WHERE id = ?').run(k.id); return k.api_key.slice(-4); }

/** Met la clé au repos si elle a atteint sa limite (ou si NPV vient de le dire). */
function markFull(id, force = false) {
  const k = db.prepare('SELECT * FROM npv_keys WHERE id = ?').get(id);
  if (!k || k.full_at || (!force && k.used < maxOf(k))) return;
  db.prepare('UPDATE npv_keys SET full_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  audit.log('system', 'système (NPV)', 'npv_key_full', `Clé NPV •••• ${k.api_key.slice(-4)} pleine : elle repart dans 24 h`, null);
}

/** Crée le fichier avec la première clé qui a de la place ; pleine ou refusée, on passe à la suivante. */
async function seal(body) {
  if (!enabled()) throw new Error('NPV Tunnel n\'est pas encore activé par l\'administrateur.');
  const tried = new Set();
  let busy = null;
  for (;;) {
    const k = rows().find((x) => ready(x) && !tried.has(x.id));
    if (!k) break;
    tried.add(k.id);
    // la place est prise avant l'appel : deux revendeurs en même temps ne dépassent pas la limite
    db.prepare('UPDATE npv_keys SET used = used + 1, day = ? WHERE id = ?').run(today(), k.id);
    const giveBack = () => db.prepare('UPDATE npv_keys SET used = MAX(0, used - 1) WHERE id = ?').run(k.id);
    let r;
    try { r = await call(body, k.api_key); } catch (e) { giveBack(); throw e; }
    const { status: code, json } = r;
    if (code === 200 && json.configs && json.configs[0] && json.configs[0].file) {
      db.prepare('UPDATE npv_keys SET used = MAX(used, ?), api_limit = COALESCE(?, api_limit) WHERE id = ?').run(json.configsCreatedToday || 0, json.dailyConfigLimit || null, k.id);
      markFull(k.id);
      return Buffer.from(json.configs[0].file, 'base64url');
    }
    giveBack();
    console.error('NPV', code, json.error, json.detail);
    if (json.error === 'daily_limit_reached') {
      if (json.dailyConfigLimit) db.prepare('UPDATE npv_keys SET api_limit = ? WHERE id = ?').run(json.dailyConfigLimit, k.id);
      markFull(k.id, true);
    } else if (code === 401 || code === 403) {
      db.prepare('UPDATE npv_keys SET refused = 1 WHERE id = ?').run(k.id);
      audit.log('system', 'système (NPV)', 'npv_key_refused', `NPV Tunnel refuse la clé •••• ${k.api_key.slice(-4)} : elle n'est plus utilisée`, null);
    } else if (['rate_limited', 'too_many_active_requests'].includes(json.error)) busy = ERRORS[json.error];
    else if (json.error === 'invalid_config' && /recipient/i.test(json.detail || '')) throw new Error('Cette clé publique n\'est pas bonne. Demandez à votre client de la recopier.');
    else throw new Error(ERRORS[json.error] || 'NPV Tunnel a refusé cette connexion. Vérifiez les réglages du type de compte.');
  }
  if (busy) throw new Error(busy);
  const list = rows();
  if (list.every((k) => k.refused)) throw new Error(ERRORS.unauthorized);
  const next = Math.min(...list.filter((k) => !k.refused).map((k) => freeAt(k) || Infinity));
  throw new Error(`La limite de fichiers NPV est atteinte.${Number.isFinite(next) ? ` Elle repart dans ${ui.leftMs(next - Date.now())}.` : ' Réessayez plus tard.'}`);
}

// ---- Connexion d'un client
function supported(client) {
  if (!client || !['ssh', 'xray'].includes(client.type) || !client.secret) return false;
  const t = types.resolveForClient(client);
  return !!t && KINDS.includes(t.kind);
}

/** NPV n'affiche le forfait que pour le V2Ray. */
const canSubscribe = (client) => client.type === 'xray';
const kindOf = (client, kind) => (kind === 'configs' || !canSubscribe(client) ? 'configs' : 'subscription');

const resellerOf = (client) => db.prepare('SELECT username, npv_brand, npv_message FROM resellers WHERE id = ?').get(client.reseller_id) || {};
const brandOf = (r) => r.npv_brand || r.username || 'Surfeo';

/** Nom affiché dans NPV : « Vortex aicha (20 Go) ». */
function titleOf(client) {
  return `${brandOf(resellerOf(client))} ${client.identifier}` + (client.quota_gb > 0 ? ` (${ui.size(client.quota_gb)})` : '');
}

/** Un compte SSH au format de NPV. Le mode se déduit des réglages : port 80 + payload = « SSH-Payload ». */
function sshLink(client, s, payload, name) {
  const tls = s.port === 443 || (!!s.sni && s.port !== 80);
  const mode = ['SSH', tls && 'TLS', s.proxy && 'Proxy', payload && 'Payload'].filter(Boolean);
  return 'npvt-ssh://' + Buffer.from(JSON.stringify({
    sshConfigType: mode.length > 1 ? mode.join('-') : 'SSH-Direct', remarks: name, sshHost: s.host, sshPort: s.port,
    sshUsername: client.identifier, sshPassword: client.secret, sni: tls ? s.sni || s.host : '', tlsVersion: 'DEFAULT',
    httpProxy: s.proxy ? `${s.proxy.host}:${s.proxy.port}` : '', authenticateProxy: false, proxyUsername: '', proxyPassword: '',
    payload, dnsTTMode: 'UDP', dnsServer: '', nameserver: '', publicKey: '', udpgwPort: 7300, udpgwTransparentDNS: true
  }), 'utf8').toString('base64');
}

/** Liens du client, un par ligne (un type SSH avec plusieurs payloads donne une connexion par payload). */
function linksOf(client, name) {
  const ctx = types.contextOf(client);
  if (!ctx.type || !KINDS.includes(ctx.type.kind)) throw new Error('Ce type de compte n\'existe pas dans NPV Tunnel.');
  if (ctx.type.kind !== 'ssh') {
    const link = types.v2Link(ctx, client, name);
    if (/@:/.test(link)) throw new Error('Le serveur n\'a pas encore d\'adresse. Prévenez votre administrateur.');
    return link;
  }
  const s = types.sshSettings(ctx.type, ctx.fill);
  if (!s.host) throw new Error('Le serveur n\'a pas encore d\'adresse. Prévenez votre administrateur.');
  return (s.payloads.length ? s.payloads : [{ name: '', value: '' }])
    .map((p, i) => sshLink(client, s, p.value, s.payloads.length > 1 ? `${name} ${p.name || i + 1}` : name)).join('\n');
}

// ---- Abonnement : /sub/<secret>
const subToken = (client) => {
  if (client.sub_token) return client.sub_token;
  const t = crypto.randomBytes(16).toString('hex');
  db.prepare('UPDATE clients SET sub_token = ? WHERE id = ?').run(t, client.id);
  client.sub_token = t;
  return t;
};

/** Ce que NPV télécharge : les connexions, et le forfait dans les en-têtes. null si le lien n'existe plus ou en SSH. */
function subscription(token) {
  const c = /^[a-f0-9]{32}$/.test(token || '') ? db.prepare('SELECT * FROM clients WHERE sub_token = ? AND deleted = 0').get(token) : null;
  return c && canSubscribe(c) && supported(c) ? subscriptionOf(c) : null;
}

function subscriptionOf(c) {
  const end = expiry.parseExpiryDate(c.expiry_date);
  const info = ['upload=0', `download=${usage.clientBytes(c)}`, `total=${c.quota_gb > 0 ? Math.round(c.quota_gb * 1024 ** 3) : 0}`];
  if (end) info.push(`expire=${Math.floor(end.getTime() / 1000)}`);
  return {
    body: Buffer.from(linksOf(c, types.resolveForClient(c).name), 'utf8').toString('base64'),
    headers: {
      'Subscription-Userinfo': info.join('; '),
      'Profile-Title': 'base64:' + Buffer.from(titleOf(c), 'utf8').toString('base64'),
      'Profile-Update-Interval': String(REFRESH_HOURS)
    }
  };
}

// ---- Fichier d'un client
/** Clés publiques NPV collées par le revendeur (points P-256 compressés), séparées comme on veut. */
function readRecipients(text) {
  const list = [...new Set(String(text || '').split(/[\s,;]+/).filter(Boolean))];
  if (!list.length) throw new Error('Collez la clé publique de votre client.');
  for (const k of list) {
    const raw = Buffer.from(k, 'base64url');
    try {
      if (raw.length !== 33 || !/^[\w-]{44}$/.test(k)) throw new Error('taille');
      crypto.ECDH.convertKey(raw, 'prime256v1', undefined, undefined, 'uncompressed');
    } catch { throw new Error('Cette clé publique n\'est pas complète. Votre client la copie dans NPV Tunnel : More → My public key.'); }
  }
  if (list.length > 100) throw new Error(ERRORS.too_many_recipients);
  return list;
}

/** NPV n'accepte qu'une adresse https avec un vrai nom de domaine (le certificat doit être reconnu). */
function assertPublicUrl(base) {
  let u;
  try { u = new URL(base); } catch { u = null; }
  if (!u || u.protocol !== 'https:' || /^[\d.]+$|^\[|^localhost$/.test(u.hostname)) {
    throw new Error('Pour afficher le forfait dans NPV, ouvrez le panel avec son nom de domaine en https. Sinon, choisissez « Connexion seule ».');
  }
}

/** Demande à envoyer à l'API et empreinte de ce qui compte (le nom et le message n'obligent pas à refaire). */
function bodyFor(client, f) {
  const keys = readRecipients(f.recipients);
  const r = resellerOf(client);
  const kind = kindOf(client, f.kind);
  const lock = {};
  if (f.mobile_only) lock.onlyMobileNetwork = true;
  // sans abonnement, NPV ne montre pas le forfait : le message d'ouverture donne la page de suivi
  const follow = kind === 'configs' && client.status_token ? `Ma consommation : ${f.base_url}/client/${client.status_token}` : '';
  const message = [clip(r.npv_message, 500 - Buffer.byteLength(follow)), follow].filter(Boolean).join('\n');
  if (message) lock.displayMessage = message;
  const body = { audience: 'recipients', recipientPublicKeys: keys };
  if (Object.keys(lock).length) body.lock = lock;
  let content;
  if (kind === 'subscription') {
    content = `${f.base_url}/sub/${subToken(client)}`;
    body.subscription = { url: content, name: clip(titleOf(client), 512), autoUpdateHours: REFRESH_HOURS };
  } else {
    content = linksOf(client, '');
    body.config = b64u(linksOf(client, titleOf(client)));
  }
  // même étiquette = le nouveau fichier remplace l'ancien dans l'appli du client
  body.label = 'surfeo-' + crypto.createHash('sha256').update(`${client.status_token}:${kind}`).digest('hex').slice(0, 20);
  return { body, fingerprint: crypto.createHash('sha256').update(JSON.stringify([kind, content, keys, !!f.mobile_only])).digest('hex') };
}

const fileOf = (clientId) => db.prepare('SELECT * FROM npv_files WHERE client_id = ?').get(clientId) || null;

const working = new Map(); // un seul appel à la fois par client (double clic, lien ouvert deux fois)
function once(clientId, fn) {
  if (!working.has(clientId)) working.set(clientId, fn().finally(() => working.delete(clientId)));
  return working.get(clientId);
}

/** Crée le fichier du client, ou rend celui qui existe déjà si rien n'a changé. */
function make(client, opts, baseUrl, actor) {
  const f = {
    kind: kindOf(client, opts.kind), mobile_only: opts.mobileOnly ? 1 : 0, base_url: baseUrl,
    recipients: readRecipients(opts.keys).join(' ')
  };
  if (!supported(client)) throw new Error('Ce type de compte n\'existe pas dans NPV Tunnel.');
  if (f.kind === 'subscription') assertPublicUrl(baseUrl);
  return once(client.id, async () => {
    const { body, fingerprint } = bodyFor(client, f);
    const old = fileOf(client.id);
    if (old && old.fingerprint === fingerprint) return old;
    const file = await seal(body);
    db.prepare(`INSERT INTO npv_files (client_id, token, kind, recipients, mobile_only, base_url, fingerprint, file) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(client_id) DO UPDATE SET kind = excluded.kind, recipients = excluded.recipients, mobile_only = excluded.mobile_only,
        base_url = excluded.base_url, fingerprint = excluded.fingerprint, file = excluded.file, created_at = datetime('now')`)
      .run(client.id, crypto.randomBytes(16).toString('hex'), f.kind, f.recipients, f.mobile_only, f.base_url, fingerprint, file);
    audit.log(actor.type, actor.name, 'npv_file', `Fichier NPV de « ${client.identifier} » créé, bloqué sur son téléphone`, client.reseller_id);
    return fileOf(client.id);
  });
}

/** Le client et son fichier, à partir du lien public. null si le lien est annulé ou le compte supprimé. */
function byToken(token) {
  const f = /^[a-f0-9]{32}$/.test(token || '') ? db.prepare('SELECT * FROM npv_files WHERE token = ?').get(token) : null;
  const client = f && db.prepare('SELECT * FROM clients WHERE id = ? AND deleted = 0').get(f.client_id);
  return client ? { f, client } : null;
}

/** Fichier à télécharger ; refait si le mot de passe, l'UUID ou le host du client a changé depuis. */
async function download({ f, client }) {
  if (!supported(client)) throw new Error('Ce compte n\'existe plus dans NPV Tunnel.');
  const { body, fingerprint } = bodyFor(client, f);
  if (fingerprint === f.fingerprint) return f.file;
  return once(client.id, async () => {
    const file = await seal(body);
    db.prepare("UPDATE npv_files SET fingerprint = ?, file = ?, created_at = datetime('now') WHERE client_id = ?").run(fingerprint, file, client.id);
    return file;
  }).then((r) => (Buffer.isBuffer(r) ? r : r.file));
}

/** Nom du fichier envoyé : « vortex-aicha.npvs ». */
function fileName(client) {
  const s = `${brandOf(resellerOf(client))}-${client.identifier}`.normalize('NFD').replace(/[^\w-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').toLowerCase();
  return `${s.slice(0, 60) || 'npv'}.npvs`;
}

/** Annule le lien de téléchargement et l'abonnement. */
function cancel(client, actor) {
  db.transaction(() => {
    db.prepare('DELETE FROM npv_files WHERE client_id = ?').run(client.id);
    db.prepare('UPDATE clients SET sub_token = NULL WHERE id = ?').run(client.id);
  })();
  audit.log(actor.type, actor.name, 'npv_cancel', `Lien NPV de « ${client.identifier} » annulé`, client.reseller_id);
}

module.exports = { DEFAULT_MAX, enabled, status, addKey, editKey, removeKey, supported, canSubscribe, titleOf, brandOf, linksOf, subscription, subToken, fileOf, make, byToken, download, fileName, cancel, clip };
