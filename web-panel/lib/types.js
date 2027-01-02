// Client types: admin-defined presets, one set per server.
//
// A type belongs to ONE server and has a name. The same name can exist on several
// servers (e.g. "MTN WS" on Paris and on Frankfurt), each with its own settings.
// The reseller picks a name; the account goes to the least filled open server offering
// it, and the client's sheet (fiche) is built from THAT server's settings.
//
// Sheet lines are "Label: value" templates. Variables:
//   {user} {pass} {uuid} {expiry} {conn} {server} {ip} {domain} {cdn} {path} {link}
const db = require('../db/database');
const nodes = require('./nodes');

const KINDS = {
  ssh: { label: 'SSH WebSocket', clientType: 'ssh', icon: 'globe', apps: 'HTTP Custom, HTTP Injector, NPV Tunnel', text: 'Le plus courant. Le client recopie un host et un payload.' },
  v2ray_vless: { label: 'V2Ray VLESS', clientType: 'xray', icon: 'zap', apps: 'v2rayNG, NPV Tunnel, Hiddify', text: 'Le plus simple pour le client : un seul lien à coller.' },
  udp_custom: { label: 'UDP Custom', clientType: 'ssh', icon: 'radio', apps: 'UDP Custom', text: 'Une seule ligne à coller. Bon pour les appels et les jeux.' },
  v2ray_trojan: { label: 'V2Ray Trojan', clientType: 'xray', icon: 'shield-check', apps: 'v2rayNG, NPV Tunnel', text: 'Comme VLESS, à choisir si VLESS est bloqué.' }
};

const DEFAULT_LINES = {
  ssh: [
    'Utilisateur: {user}',
    'Mot de passe: {pass}',
    'Host: {cdn}',
    'Port: 80',
    'Payload: GET {path} HTTP/1.1[crlf]Host: {cdn}[crlf]Upgrade: websocket[crlf][crlf]',
    'Proxy: ',
    'SNI: ',
    'Expiration: {expiry}',
    'Appareils: {conn}'
  ].join('\n'),
  udp_custom: [
    'Utilisateur: {user}',
    'Mot de passe: {pass}',
    'UDP Custom: {ip}:1-65535@{user}:{pass}',
    'Expiration: {expiry}',
    'Appareils: {conn}'
  ].join('\n'),
  v2ray_vless: ['Lien: {link}', 'Chemin WebSocket: {path}', 'Expiration: {expiry}'].join('\n'),
  v2ray_trojan: ['Lien: {link}', 'Chemin WebSocket: {path}', 'Expiration: {expiry}'].join('\n')
};

// path: WebSocket path of the type (e.g. /s1/vless through a relay); empty = server default
const DEFAULT_V2 = { address: '{cdn}', port: '443', host: '{cdn}', sni: '{cdn}', tls: '1', insecure: '1', path: '', ask: '' };
// insecure : allowInsecure, allumé sauf '0' (aussi pour les types d'avant). Les applis au moteur Xray de mi-2026 ou
// plus récent, comme v2rayNG, refusent un lien qui le contient : l'admin peut alors l'éteindre dans le type.
// ask : '1' = le revendeur donne lui-même le host et l'UUID en créant le client ; le chemin reste celui du type
const V2_DEFAULT_PATH = { v2ray_vless: '/vless', v2ray_trojan: '/trojan' };

/** "/s1/vless" from "s1/vless", "" stays "" (server default). */
function cleanPath(p) {
  const s = String(p || '').trim().replace(/\s+/g, '');
  return s ? (s.startsWith('/') ? s : '/' + s) : '';
}

function parseFields(row) {
  let f = {};
  try { f = JSON.parse(row.fields || '{}'); } catch { /* ignore */ }
  return { lines: f.lines || DEFAULT_LINES[row.kind] || '', v2: { ...DEFAULT_V2, ...(f.v2 || {}) } };
}

function list() {
  return db.prepare(`
    SELECT t.*, n.name AS node_name, n.status AS node_status
    FROM client_types t LEFT JOIN nodes n ON n.id = t.node_id
    ORDER BY t.name COLLATE NOCASE, n.is_local DESC, n.id
  `).all().map((t) => ({ ...t, ...parseFields(t) }));
}

function get(id) {
  const t = db.prepare('SELECT * FROM client_types WHERE id = ?').get(id);
  return t ? { ...t, ...parseFields(t) } : null;
}

function save({ id, nodeId, name, kind, lines, v2, note, isActive }) {
  if (!KINDS[kind]) throw new Error('Choisissez une connexion.');
  if (!name || !String(name).trim()) throw new Error('Donnez un nom à ce type.');
  if (String(name).trim().length > 60) throw new Error('Nom trop long (60 caractères au maximum).');
  // (un ancien doublon reste modifiable : seul un nouveau nom est contrôlé)
  const before = id ? db.prepare('SELECT name FROM client_types WHERE id = ?').get(id) : null;
  const same = db.prepare('SELECT 1 FROM client_types WHERE node_id = ? AND name = ? COLLATE NOCASE AND id != ?').get(nodeId, String(name).trim(), id || 0);
  if (same && !(before && before.name === String(name).trim())) throw new Error(`Un type « ${String(name).trim()} » existe déjà sur ce serveur.`);
  if (!db.prepare('SELECT 1 FROM nodes WHERE id = ?').get(nodeId)) throw new Error('Serveur introuvable.');
  if (String(name).trim().startsWith('#')) throw new Error('Le nom d\'un type ne peut pas commencer par #.');
  const fields = JSON.stringify({
    lines: String(lines || '').replace(/\r/g, '').trim(),
    v2: kind.startsWith('v2ray') ? {
      address: (v2 && v2.address) || DEFAULT_V2.address,
      port: (v2 && v2.port) || DEFAULT_V2.port,
      host: (v2 && v2.host) || DEFAULT_V2.host,
      sni: (v2 && v2.sni) || DEFAULT_V2.sni,
      tls: v2 && v2.tls === '0' ? '0' : '1',
      insecure: v2 && v2.insecure === '0' ? '0' : '1',
      path: cleanPath(v2 && v2.path),
      ask: v2 && v2.ask === '1' ? '1' : ''
    } : undefined
  });
  if (id) {
    const write = () => db.prepare('UPDATE client_types SET node_id = ?, name = ?, kind = ?, fields = ?, note = ?, is_active = ? WHERE id = ?')
      .run(nodeId, String(name).trim(), kind, fields, note || '', isActive ? 1 : 0, id);
    if (!before || before.name === String(name).trim()) { write(); return id; }
    // les revendeurs qui ont ce type dans leur offre le gardent sous son nouveau nom
    const offers = require('./offers');
    offers.keepUsed(() => { write(); offers.typeRenamed(nodeId, before.name, String(name).trim()); });
    return id;
  }
  return db.prepare('INSERT INTO client_types (node_id, name, kind, fields, note, is_active) VALUES (?, ?, ?, ?, ?, ?)')
    .run(nodeId, String(name).trim(), kind, fields, note || '', isActive ? 1 : 0).lastInsertRowid;
}

/**
 * Supprime un type. Si des clients l'utilisent encore : ceux dont le serveur a déjà un type du même
 * nom passent sur celui-là (leur fiche ne change pas) ; s'il en reste, le type est seulement retiré
 * de la vente, sinon leur fiche serait perdue. Renvoie le nombre de clients qui l'utilisent encore.
 */
function remove(id) {
  return db.transaction(() => {
    const t = db.prepare('SELECT * FROM client_types WHERE id = ?').get(id);
    if (!t) return 0;
    const twin = db.prepare('SELECT id FROM client_types WHERE name = ? AND node_id = ? AND id != ?');
    const move = db.prepare('UPDATE clients SET type_id = ? WHERE id = ?');
    let left = 0;
    for (const c of db.prepare('SELECT id, node_id FROM clients WHERE type_id = ? AND deleted = 0').all(t.id)) {
      const same = twin.get(t.name, c.node_id, t.id);
      if (same && c.node_id !== t.node_id) move.run(same.id, c.id); else left += 1;
    }
    if (left) db.prepare('UPDATE client_types SET is_active = 0 WHERE id = ?').run(t.id);
    else db.prepare('DELETE FROM client_types WHERE id = ?').run(t.id);
    return left;
  })();
}

/** Type names a reseller may use (allowed_types = list of names). */
function allowedNames(reseller) {
  try { return JSON.parse(reseller.allowed_types || '[]'); } catch { return []; }
}

function namesForReseller(reseller) {
  const allowed = allowedNames(reseller);
  const active = db.prepare(`
    SELECT t.name, t.kind FROM client_types t JOIN nodes n ON n.id = t.node_id
    WHERE t.is_active = 1 AND n.status != 'disabled'
    GROUP BY t.name ORDER BY t.name COLLATE NOCASE
  `).all();
  return active.filter((t) => allowed.includes(t.name)).map((t) => ({ name: t.name, kind: t.kind, kindLabel: KINDS[t.kind] ? KINDS[t.kind].label : t.kind }));
}

/**
 * Servers offered to a reseller when creating an account, with the types available on each.
 * A server is listed only if it has at least one type this reseller is allowed to use.
 * `full` = closed or no room left (shown greyed in the UI, not selectable).
 */
function serversForReseller(reseller) {
  const allowed = allowedNames(reseller);
  if (!allowed.length) return [];
  const stats = new Map(nodes.listWithStats().map((n) => [n.id, n]));
  const rows = db.prepare('SELECT * FROM client_types WHERE is_active = 1').all()
    .filter((t) => allowed.includes(t.name));
  const byNode = new Map();
  for (const t of rows) {
    const n = stats.get(t.node_id);
    if (!n || n.status === 'disabled') continue;
    if (!byNode.has(n.id)) byNode.set(n.id, []);
    byNode.get(n.id).push({ id: t.id, name: t.name, kind: t.kind, kindLabel: KINDS[t.kind] ? KINDS[t.kind].label : t.kind });
  }
  const out = [];
  for (const [nodeId, list] of byNode) {
    const n = stats.get(nodeId);
    const full = n.status !== 'active' || n.accounts >= n.max_accounts;
    out.push({
      id: n.id,
      name: n.name,
      full,
      reason: n.status === 'closed' ? 'fermé' : (n.status !== 'active' ? 'indisponible' : (n.accounts >= n.max_accounts ? 'plein' : '')),
      accounts: n.accounts,
      maxAccounts: n.max_accounts,
      fillPct: n.fillPct,
      types: list.sort((a, b) => a.name.localeCompare(b.name))
    });
  }
  // Available servers first, then by fill level
  return out.sort((a, b) => (Number(a.full) - Number(b.full)) || (a.fillPct - b.fillPct) || a.name.localeCompare(b.name));
}

function allNames() {
  return db.prepare('SELECT name, MIN(kind) AS kind FROM client_types GROUP BY name ORDER BY name COLLATE NOCASE').all();
}

/** Server + type row for a new account of type `name` (least filled open server offering it). */
function pickForCreation(name) {
  const rows = db.prepare("SELECT * FROM client_types WHERE name = ? AND is_active = 1").all(name);
  if (!rows.length) throw new Error(`Le type « ${name} » n'est plus disponible.`);
  const stats = new Map(nodes.listWithStats().map((n) => [n.id, n]));
  const candidates = rows
    .map((t) => ({ type: t, node: stats.get(t.node_id) }))
    .filter((c) => c.node && c.node.status === 'active' && c.node.accounts < c.node.max_accounts)
    .sort((a, b) => (Number(b.node.isOnline) - Number(a.node.isOnline)) || (a.node.fillPct - b.node.fillPct));
  if (!candidates.length) throw new Error(`Tous les serveurs proposant « ${name} » sont pleins ou fermés.`);
  return { type: { ...candidates[0].type, ...parseFields(candidates[0].type) }, node: candidates[0].node };
}

/** The reseller's assigned server and the active types defined on it (what he can create). */
function resellerServerTypes(reseller) {
  if (!reseller || !reseller.node_id) return { node: null, types: [], full: false, hasTypes: false };
  const node = nodes.listWithStats().find((n) => n.id === reseller.node_id);
  if (!node) return { node: null, types: [], full: false, hasTypes: false };
  const types = db.prepare('SELECT * FROM client_types WHERE node_id = ? AND is_active = 1 ORDER BY name COLLATE NOCASE')
    .all(node.id)
    .map((t) => {
      const v2 = t.kind.startsWith('v2ray') ? parseFields(t).v2 : {};
      return { id: t.id, name: t.name, kind: t.kind, kindLabel: KINDS[t.kind] ? KINDS[t.kind].label : t.kind, ask: v2.ask === '1' };
    });
  const full = node.status !== 'active' || node.accounts >= node.max_accounts;
  const offers = require('./offers');
  const mine = offers.offersOf(reseller);
  const up = offers.parentOffers(reseller);
  const key = (t) => offers.low(t.name);
  return {
    node, full, hasTypes: types.length > 0,
    // offre par type : seuls les types que l'admin lui a donnés
    types: types.map((t) => ({ ...t, offer: mine ? mine.find((o) => o.key === key(t)) || null : null }))
      .filter((t) => (!mine || t.offer) && (!up || offers.findIn(up, key(t))))
  };
}

/** The type settings to show for a client: same type name, on the client's CURRENT server. */
function resolveForClient(client) {
  if (!client.type_id) return null;
  const original = db.prepare('SELECT * FROM client_types WHERE id = ?').get(client.type_id);
  if (!original) return null;
  const onServer = db.prepare('SELECT * FROM client_types WHERE name = ? AND node_id = ?').get(original.name, client.node_id);
  const t = onServer || original;
  return { ...t, ...parseFields(t) };
}

/**
 * Réglages SSH écrits dans les lignes du type : host, port, payload(s), proxy et SNI. Les libellés
 * sont libres (« Host », « Hôte SSH », « Payload Orange »…) et « adresse:port » est accepté.
 */
function sshSettings(type, fill) {
  const rows = type.lines.split('\n').map((l) => { const i = l.indexOf(':'); return i > 0 ? { label: l.slice(0, i).trim(), value: String(fill(l.slice(i + 1).trim())).trim() } : null; }).filter((r) => r && r.value);
  const all = (re) => rows.filter((r) => re.test(r.label));
  const split = (v) => { const m = String(v || '').match(/^(?:https?:\/\/)?([^:\s/@]+)(?::(\d{1,5}))?(?:[/@]|$)/); return m ? { host: m[1], port: parseInt(m[2], 10) || null } : { host: '', port: null }; };
  const proxyRe = /proxy/i;
  const payloads = all(/payload/i).map((r) => ({ name: r.label.replace(/payload/i, '').replace(/^[\s:·()-]+|[\s:·()-]+$/g, ''), value: r.value }));
  // « Host » d'abord, puis les autres façons de le dire, puis une ligne « adresse:port@nom:passe »
  const at = [/^host|^h[oô]te/i, /host|h[oô]te/i, /adresse|\bip\b/i, /serveur|server|ssh/i].flatMap(all).concat(rows.filter((r) => /^[\w.-]+:\d+@/.test(r.value))).filter((r) => !proxyRe.test(r.label) && !/payload/i.test(r.label))
    .map((r) => split(r.value)).find((x) => x.host.includes('.')) || split(fill('{cdn}'));
  const portRow = all(/\bport\b/i).find((r) => !proxyRe.test(r.label) && /^\d/.test(r.value));
  const proxyPort = all(proxyRe).find((r) => /port/i.test(r.label));
  const px = split((all(proxyRe).find((r) => !/port|payload/i.test(r.label)) || {}).value);
  return {
    host: at.host, port: (portRow && parseInt(portRow.value, 10)) || at.port || 80,
    sni: (all(/\bsni\b/i)[0] || { value: '' }).value, payloads, payload: payloads.length ? payloads[0].value : '',
    proxy: px.host && (px.port || proxyPort) ? { host: px.host, port: px.port || parseInt(proxyPort.value, 10) || 8080 } : null
  };
}

/**
 * Réglages d'un profil Surfeo équivalents à ce type sur ce serveur : en créant un type, l'admin
 * peut créer du même coup la connexion de l'appli Surfeo. null si l'appli n'a pas d'équivalent.
 */
function toSurfeoProfile(type, node) {
  const vars = nodes.templateVars(node);
  const fill = (v) => String(v || '').replace(/\{(\w+)\}/g, (all, k) => (k in vars ? vars[k] : '')).trim();
  const dns = ['1.1.1.1', '8.8.8.8'];
  if (type.kind.startsWith('v2ray')) {
    const protocol = type.kind === 'v2ray_vless' ? 'vless' : 'trojan';
    const tls = type.v2.tls !== '0';
    const address = fill(type.v2.address);
    if (!address) return null;
    return { type: 'v2ray', params: {
      protocol, address, port: parseInt(fill(type.v2.port), 10) || (tls ? 443 : 80), tls, sni: fill(type.v2.sni) || null, host: fill(type.v2.host) || address,
      hosts: [], path: fill(type.v2.path) || V2_DEFAULT_PATH[type.kind], insecure: tls && type.v2.insecure !== '0', pin: null, mux: 8, proxy: null, payload: null, dns
    } };
  }
  if (type.kind !== 'ssh') return null;
  const s = sshSettings(type, fill);
  if (!s.host) return null;
  return { type: 'ssh', params: {
    host: s.host, port: s.port, tls: s.port === 443, sni: s.sni || null,
    payload: s.payload || null, proxy: s.proxy ? { enabled: true, ...s.proxy } : { enabled: false, host: null, port: null },
    udpgwPort: 7300, dns
  } };
}

function fmtExpiry(v) {
  if (!v) return 'Jamais';
  const m = String(v).replace('.', ':').match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/);
  if (!m) return v;
  return `${m[3]}/${m[2]}/${m[1]}${m[4] ? ` ${m[4]}:${m[5]}` : ''}`;
}

/** Le client, son type et son serveur, avec de quoi remplir {host}, {user}, {pass}… */
function contextOf(client) {
  const node = client.node_id ? db.prepare('SELECT * FROM nodes WHERE id = ?').get(client.node_id) : null;
  const type = resolveForClient(client);
  const vars = {
    ...nodes.templateVars(node),
    user: client.identifier,
    pass: client.type === 'ssh' ? (client.secret || '') : '',
    uuid: client.type === 'xray' ? (client.secret || '') : '',
    expiry: fmtExpiry(client.expiry_date),
    conn: String(client.max_connections || 1)
  };
  const fill = (s) => String(s || '').replace(/\{(\w+)\}/g, (all, k) => (k in vars ? vars[k] : all));
  return { node, type, vars, fill };
}

/** Lien vless:// ou trojan:// du client ; le host donné par le revendeur passe avant celui du type, le chemin est toujours celui du type. */
function v2Link({ type, vars, fill }, client, name) {
  const v = type.v2;
  const tls = v.tls !== '0';
  const wsPath = fill(v.path) || V2_DEFAULT_PATH[type.kind] || '/vless';
  vars.path = wsPath; // {path} = this type's WebSocket path on its sheet
  vars.host = client.ws_host || fill(v.host);
  const q = new URLSearchParams({ security: tls ? 'tls' : 'none', type: 'ws', host: vars.host, path: wsPath });
  if (tls) q.set('sni', fill(v.sni));
  if (tls && v.insecure !== '0') { q.set('allowInsecure', '1'); q.set('insecure', '1'); } // les deux noms : chaque appli lit le sien
  if (type.kind === 'v2ray_vless') q.set('encryption', 'none');
  const scheme = type.kind === 'v2ray_vless' ? 'vless' : 'trojan';
  return `${scheme}://${client.secret}@${fill(v.address)}:${fill(v.port)}?${q.toString()}#${encodeURIComponent(name)}`;
}

/** Everything the reseller copies into NPV / HTTP Custom / v2rayNG. */
function buildSheet(client) {
  const ctx = contextOf(client);
  const { node, type, vars, fill } = ctx;
  if (type && type.kind && type.kind.startsWith('v2ray')) {
    vars.link = v2Link(ctx, client, type.name + '-' + client.identifier);
  }

  const template = type ? type.lines : (client.type === 'xray' ? DEFAULT_LINES.v2ray_vless : DEFAULT_LINES.ssh);
  const lines = String(template).split('\n').map((l) => {
    const i = l.indexOf(':');
    if (i <= 0) return null;
    return { label: l.slice(0, i).trim(), value: fill(l.slice(i + 1).trim()) };
  }).filter((l) => l && l.value !== '');

  const title = `${type ? type.name : (client.type === 'xray' ? 'V2Ray' : 'SSH')} · ${client.identifier}`;
  const copyAll = [`━━━ ${title} ━━━`, ...lines.map((l) => `${l.label} : ${l.value}`), node ? `Serveur : ${node.name}` : null]
    .filter(Boolean).join('\n');
  return { title, typeName: type ? type.name : null, kind: type ? type.kind : null, server: node ? node.name : null, link: vars.link || null, lines, copyAll };
}

module.exports = { KINDS, DEFAULT_LINES, DEFAULT_V2, V2_DEFAULT_PATH, list, get, save, remove, namesForReseller, serversForReseller, resellerServerTypes, allNames, pickForCreation, resolveForClient, toSurfeoProfile, buildSheet, contextOf, sshSettings, v2Link, cleanPath };
