// Surfeo - configuration partagée
// IMPORTANT: these paths intentionally match the ones used by menu.sh (the terminal panel)
// so the web panel and the terminal panel manage the SAME underlying SSH/ZiVPN accounts
// without conflicting or requiring any reinstall.

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const PANEL_DB_FILE = process.env.PANEL_DB_FILE || path.join(__dirname, 'db', 'panel.sqlite3');

// Secret des sessions. Un secret absent ou resté à sa valeur d'exemple est connu de tous :
// n'importe qui pourrait fabriquer une session admin. On en génère un, gardé à côté de la base.
const EXAMPLE_SECRETS = ['change-this-secret-in-.env', 'replace-this-with-a-long-random-string'];
function sessionSecret() {
  const s = process.env.SESSION_SECRET || '';
  if (s.length >= 16 && !EXAMPLE_SECRETS.includes(s)) return s;
  const file = path.join(path.dirname(PANEL_DB_FILE), 'session.key');
  try { const k = fs.readFileSync(file, 'utf8').trim(); if (k.length >= 32) return k; } catch { /* premier démarrage */ }
  const k = crypto.randomBytes(48).toString('hex');
  try { fs.writeFileSync(file, k + '\n', { mode: 0o600 }); } catch (e) { console.error('session.key :', e.message); }
  return k;
}

module.exports = {
  BRAND: 'Surfeo',
  VERSION: '4.0.0',

  // Web server
  PORT: process.env.PORT || 3000,
  SESSION_SECRET: sessionSecret(),
  // Valeur utilisée jusqu'ici pour les clés d'activation : elle ne doit JAMAIS changer sur une
  // installation existante (voir lib/activationKey.js)
  LEGACY_KEY_SECRET: process.env.ACTIVATION_KEY_SECRET || process.env.SESSION_SECRET || 'change-this-secret-in-.env',
  DOMAIN: process.env.DOMAIN || '',
  PUBLIC_PORT: process.env.PUBLIC_PORT || '',
  // Set to "true" in .env when the panel sits behind Nginx/TLS (the deploy script does this
  // automatically) so session cookies are marked Secure and Express trusts X-Forwarded-* headers.
  BEHIND_TLS_PROXY: String(process.env.BEHIND_TLS_PROXY || 'false').toLowerCase() === 'true',

  // TLS_MODE:
  //   "nginx" (default) - Nginx terminates TLS and reverse-proxies to the Node app on PORT.
  //   "node"             - the Node app itself terminates TLS using the domain's own certificate
  //                        (CERT_PATH/KEY_PATH) and listens directly on PUBLIC_PORT. No Nginx involved.
  TLS_MODE: (process.env.TLS_MODE || 'nginx').toLowerCase(),
  CERT_PATH: process.env.CERT_PATH || '',
  KEY_PATH: process.env.KEY_PATH || '',

  // Shared with menu.sh
  DB_DIR: '/etc/novaxtunnel',
  SSH_USERS_DB: '/etc/novaxtunnel/users.db', // format: username:password:expire_date:conn_limit:bandwidth_gb
  BANDWIDTH_DIR: '/etc/novaxtunnel/bandwidth', // <user>.usage files contain bytes used (maintained by menu.sh's bandwidth service)
  FF_USERS_GROUP: 'ffusers',

  ZIVPN_DIR: '/etc/zivpn',
  ZIVPN_CONFIG_FILE: '/etc/zivpn/config.json',
  ZIVPN_META_FILE: '/etc/zivpn/passwords_meta.json', // format matches menu.sh: { "password": {expires, quota_gb, created} }

  DNSTT_CONFIG_FILE: '/etc/novaxtunnel/dnstt_info.conf',
  EDGE_CERT_INFO_FILE: '/etc/novaxtunnel/edge_cert.conf', // written by terminal-panel menu.sh (EDGE_DOMAIN=...)
  EDGE_PUBLIC_HTTP_PORT: '80',
  EDGE_PUBLIC_TLS_PORT: '443',

  // Panel's own database (separate from the above - stores reseller/admin accounts & business rules)
  PANEL_DB_FILE,

  PROTOCOLS: [
    { key: 'ssh_ws', label: 'SSH WebSocket' },
    { key: 'ssh_udp', label: 'SSH UDP Custom' },
    { key: 'ssh_tls', label: 'SSH TLS' },
    { key: 'slowdns', label: 'SSH SlowDNS' },
    { key: 'zivpn', label: 'ZiVPN' },
    { key: 'v2ray', label: 'V2Ray' }
  ],

  // Bridge into the terminal panel (menu.sh) for admin-only system-level actions (protocol
  // installs, torrent blocking) that reuse the exact same tested bash logic instead of a
  // separate re-implementation. See lib/protocolManager.js.
  MENU_SCRIPT_PATH: '/usr/local/bin/menu'
};
