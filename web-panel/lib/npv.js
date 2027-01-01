/**
 * NPV Tunnel : fichiers .npvs chiffrés (API Creator) et abonnement qui affiche la consommation.
 *
 * En V2Ray, le client reçoit un abonnement (NPV montre son forfait : données, jours restants) ou la
 * connexion seule. En SSH, toujours la connexion seule : l'application refuse npvt-ssh:// dans un
 * abonnement (« unsupported protocol », vu sur la version 124.0.45), alors qu'un fichier l'accepte.
 * Le fichier s'ouvre sur tous les téléphones ou seulement sur ceux dont la clé publique est donnée.
 * Chaque fichier créé compte dans la limite du jour de la clé : on le garde, et on ne le refait que
 * si son contenu a changé.
 * Doc : https://api.npvtunnel.com/docs/
 */
const crypto = require('crypto');
const db = require('../db/database');
const settings = require('./settings');
const types = require('./types');
const usage = require('./usage');
const expiry = require('./expiry');
const ui = require('./ui');
const audit = require('./audit');

const API = process.env.NPV_API_URL || 'https://api.npvtunnel.com/v1/seal';
const REFRESH_HOURS = 1;
const KINDS = ['ssh', 'v2ray_vless', 'v2ray_trojan']; // UDP Custom et ZiVPN n'existent pas dans NPV
const b64u = (s) => Buffer.from(s, 'utf8').toString('base64url');
const today = () => new Date().toISOString().slice(0, 10); // la limite repart à minuit UTC
/** Coupe un texte à `max` octets sans casser un caractère. */
const clip = (s, max) => { let t = String(s || '').trim(); while (Buffer.byteLength(t) > max) t = [...t].slice(0, -1).join(''); return t; };

// ---- Clé de l'administrateur
const key = () => settings.get('npv_api_key', '') || '';
const enabled = () => !!key();

/** Pour la page de l'admin ; la clé elle-même n'est jamais renvoyée. */
function status() {
  let u = {};
  try { u = JSON.parse(settings.get('npv_usage', '{}')) || {}; } catch { /* illisible */ }
  return { enabled: enabled(), last4: key().slice(-4), used: u.day === today() ? u.used : 0, limit: u.limit || null, files: db.prepare('SELECT COUNT(*) AS n FROM npv_files').get().n };
}

const ERRORS = {
  unauthorized: 'NPV Tunnel refuse la clé API. L\'administrateur doit en mettre une nouvelle.',
  daily_limit_reached: 'La limite de fichiers NPV du jour est atteinte. Elle repart à minuit (heure UTC).',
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

/** Enregistre la clé après l'avoir essayée : une demande vide ne compte pas dans la limite du jour. */
async function setKey(value) {
  const k = String(value || '').trim();
  if (!/^[\x21-\x7e]{16,256}$/.test(k)) throw new Error('Cette clé n\'est pas complète. Copiez-la en entier depuis le site de NPV Tunnel.');
  const r = await call({}, k);
  if (r.status === 401 || r.status === 403) throw new Error('NPV Tunnel ne reconnaît pas cette clé. Vérifiez qu\'elle est active.');
  if (r.status >= 500) throw new Error(ERRORS.busy);
  if (k !== key()) settings.set('npv_usage', '{}');
  settings.set('npv_api_key', k);
}
function removeKey() { settings.set('npv_api_key', ''); settings.set('npv_usage', '{}'); }

async function seal(body) {
  if (!enabled()) throw new Error('NPV Tunnel n\'est pas encore activé par l\'administrateur.');
  const { status: code, json } = await call(body, key());
  if (code === 200 && json.configs && json.configs[0] && json.configs[0].file) {
    settings.set('npv_usage', JSON.stringify({ day: today(), used: json.configsCreatedToday || 0, limit: json.dailyConfigLimit || null }));
    return Buffer.from(json.configs[0].file, 'base64url');
  }
  if (json.error === 'daily_limit_reached') {
    const limit = json.dailyConfigLimit || status().limit;
    settings.set('npv_usage', JSON.stringify({ day: today(), used: limit || 0, limit }));
  }
  console.error('NPV', code, json.error, json.detail);
  if (json.error === 'invalid_config' && /recipient/i.test(json.detail || '')) throw new Error('Cette clé publique n\'est pas bonne. Demandez à votre client de la recopier.');
  throw new Error(ERRORS[json.error] || 'NPV Tunnel a refusé cette connexion. Vérifiez les réglages du type de compte.');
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
  const r = resellerOf(client);
  const kind = kindOf(client, f.kind);
  const lock = {};
  if (f.mobile_only) lock.onlyMobileNetwork = true;
  // sans abonnement, NPV ne montre pas le forfait : le message d'ouverture donne la page de suivi
  const follow = kind === 'configs' && client.status_token ? `Ma consommation : ${f.base_url}/client/${client.status_token}` : '';
  const message = [clip(r.npv_message, 500 - Buffer.byteLength(follow)), follow].filter(Boolean).join('\n');
  if (message) lock.displayMessage = message;
  const keys = f.recipients ? f.recipients.split(' ') : [];
  const body = { audience: keys.length ? 'recipients' : 'everyone' };
  if (Object.keys(lock).length) body.lock = lock;
  if (keys.length) body.recipientPublicKeys = keys;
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
    recipients: opts.audience === 'recipients' ? readRecipients(opts.keys).join(' ') : ''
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
    audit.log(actor.type, actor.name, 'npv_file', `Fichier NPV de « ${client.identifier} » créé (${f.recipients ? 'bloqué sur son téléphone' : 'lien à partager'})`, client.reseller_id);
    return fileOf(client.id);
  });
}

/** Le client et son fichier, à partir du lien public. null si le lien est annulé ou le compte supprimé. */
function byToken(token) {
  const f = /^[a-f0-9]{32}$/.test(token || '') ? db.prepare('SELECT * FROM npv_files WHERE token = ?').get(token) : null;
  const client = f && db.prepare('SELECT * FROM clients WHERE id = ? AND deleted = 0').get(f.client_id);
  return client ? { f, client } : null;
}

/**
 * Lien collé directement dans NPV : l'application attend des connexions, pas une page. Possible
 * seulement en V2Ray, et jamais pour un fichier bloqué sur un téléphone.
 */
const pastable = (client, f) => canSubscribe(client) && !f.recipients;
function pasted({ f, client }) { return pastable(client, f) && supported(client) ? subscriptionOf(client) : null; }

/** SSH : le texte npvt-ssh:// que le revendeur peut copier, puis le client coller dans NPV. */
const sshText = (client) => (client.type === 'ssh' ? linksOf(client, titleOf(client)) : null);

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

module.exports = { enabled, status, setKey, removeKey, supported, canSubscribe, pastable, pasted, sshText, titleOf, brandOf, linksOf, subscription, subToken, fileOf, make, byToken, download, fileName, cancel, clip };
