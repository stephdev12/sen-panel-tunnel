// Connexions de l'appli Surfeo (table connection_profiles) : lecture du formulaire et réglages.
const db = require('../db/database');
const surfeo = require('./surfeo');
const settings = require('./settings');
const input = require('./input');

const KINDS = {
  v2ray: { label: 'V2Ray', icon: 'zap', text: 'Conseillé : rapide, passe par vos relais (hosts).' },
  ssh: { label: 'SSH WebSocket', icon: 'globe', text: 'Classique : un host et un payload.' },
  udp: { label: 'UDP / SlowDNS', icon: 'radio', text: 'Dépannage, quand le reste est bloqué.' }
};
const DNS = ['1.1.1.1', '8.8.8.8'];
const on = (v) => v === '1' || v === 'on' || v === 'true';
const text = (v) => String(v || '').trim();
const host = (v) => settings.cleanHost(v);
const dnsList = (v) => { const l = text(v).split(/[\s,;]+/).filter(Boolean); return l.length ? l : DNS; };
const port = (v, def) => input.int(v, { def, min: 1, max: 65535, label: 'Port' });
const payloadFor = (path) => `GET ${path} HTTP/1.1[crlf]Host: [host][crlf]Upgrade: websocket[crlf]Connection: Upgrade[crlf]User-Agent: [ua][crlf][crlf]`;
const withSlash = (p) => (p && !p.startsWith('/') ? '/' + p : p);

/** "1.2.3.4:8080" / "proxy.net" / "[::1]:80" -> { enabled, host, port } ou null. */
function parseProxy(v) {
  const s = text(v);
  if (!s) return null;
  const m = s.match(/^\[([^\]]+)\](?::(\d+))?$/) || s.match(/^([^:\s]+)(?::(\d+))?$/);
  if (!m) throw new Error('Proxy invalide : écrivez hôte:port (ex. 10.0.0.1:8080).');
  return { enabled: true, host: m[1], port: port(m[2], 80) };
}
const proxyText = (p) => (p && p.host && p.enabled !== false ? `${p.host}:${p.port || 80}` : '');

/** Réglages envoyés à l'appli, à partir du formulaire. `old` : réglages actuels (modification). */
function read(type, b, old = {}) {
  if (type === 'v2ray') {
    const protocol = surfeo.V2RAY_PROTOCOLS.includes(b.protocol) ? b.protocol : 'vless';
    const address = host(b.host);
    if (!address) throw new Error('Indiquez le host (l\'adresse de connexion).');
    const tls = b.tls === undefined ? true : on(b.tls);
    return {
      protocol, address: host(b.address) || address, port: port(b.port, tls ? 443 : 80), tls,
      sni: text(b.sni) || null, host: address,
      // hosts de secours : Surfeo passe au suivant quand un host est plein ou en panne
      hosts: [...new Set(text(b.hosts).split(/[\s,;]+/).map(host).filter(Boolean))],
      path: withSlash(text(b.path)) || surfeo.V2RAY_PATHS[protocol],
      insecure: on(b.insecure), pin: surfeo.normPin(b.pin) || null,
      // mux : flux par connexion WebSocket (0 = désactivé)
      mux: input.int(b.mux, { def: 8, min: 0, max: 16, label: 'Mux' }),
      proxy: parseProxy(b.proxy), payload: text(b.payload).replace(/\r/g, '') || null, dns: dnsList(b.dns)
    };
  }
  if (type === 'ssh') {
    const h = host(b.host);
    if (!h) throw new Error('Indiquez le host (l\'adresse de connexion).');
    const tls = on(b.tls);
    return {
      host: h, port: port(b.port, tls ? 443 : 80), tls, sni: text(b.sni) || null,
      payload: text(b.payload) || payloadFor(withSlash(text(b.path)) || process.env.WS_PATH || '/sen'),
      proxy: parseProxy(b.proxy) || { enabled: false, host: null, port: null },
      udpgwPort: port(b.udpgw_port, old.udpgwPort || 7300), dns: dnsList(b.dns)
    };
  }
  if (type === 'udp') {
    const h = host(b.host);
    if (!h) throw new Error('Indiquez l\'adresse du serveur UDP.');
    return {
      server: h, port: port(b.port, 7300), window: input.int(b.window, { def: 2, min: 1, max: 64, label: 'Fenêtre' }),
      resolver: text(b.resolver) || '127.0.0.1:7300', boostSlowdns: on(b.boost_slowdns), dnsForward: on(b.dns_forward), mode: text(b.mode) || 'SlowDNS'
    };
  }
  throw new Error('Choisissez une connexion.');
}

/** Valeurs à remettre dans le formulaire. */
function toForm(type, p) {
  return {
    ...p, path: type === 'ssh' ? ((/^\S+\s+(\S+)\s+HTTP/.exec(p.payload || '') || [])[1] || '') : p.path, host: type === 'udp' ? p.server : (p.host || p.address || ''), address: p.address && p.address !== p.host ? p.address : '',
    hosts: (p.hosts || []).join('\n'), proxy: proxyText(p.proxy), dns: (p.dns || DNS).join(', ')
  };
}

/** Un serveur change de nom : ses connexions nommées « Orange (ancien nom) » suivent. */
function followNodeName(node, name) {
  const end = ` (${node.name})`.toLowerCase();
  for (const p of db.prepare(`SELECT id, name FROM connection_profiles WHERE node_id = ? ${node.is_local ? 'OR node_id IS NULL' : ''}`).all(node.id)) {
    if (p.name.toLowerCase().endsWith(end)) db.prepare('UPDATE connection_profiles SET name = ? WHERE id = ?').run(`${p.name.slice(0, -end.length)} (${name})`, p.id);
  }
}

module.exports = { KINDS, read, toForm, payloadFor, withSlash, followNodeName };
