// V2Ray (Xray-core) accounts: VLESS + Trojan over WebSocket, behind HAProxy/CloudFront.
//
// - Xray listens on 127.0.0.1 only; HAProxy routes the /vless and /trojan paths to it.
// - Each client = one entry in both inbounds, same UUID (VLESS id = Trojan password),
//   "email" = client identifier, which is also the key of its traffic statistics.
// - The config file is the source of truth for restarts; live changes go through the
//   Xray API (no disconnection of other users), with a restart as fallback.
// - Traffic is read every 30 s (statsquery -reset) and added to the same
//   /etc/novaxtunnel/bandwidth/<name>.usage files as SSH accounts, so quotas, expiry
//   enforcement and dashboards work unchanged.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const config = require('../config');

const XRAY_BIN = '/usr/local/bin/xray';
const XRAY_CONFIG = '/usr/local/etc/xray/config.json';
const SETTINGS_FILE = '/etc/novaxtunnel/xray.conf';

const TAG_VLESS = 'vless-ws';
const TAG_TROJAN = 'trojan-ws';
// Surfeo V2Ray profiles also use VMess and Shadowsocks (same users, same UUID). Kept in line
// with the agent (agent/sen-agent.py), which manages this file on servers with an agent.
const TAG_VMESS = 'vmess-ws';
const TAG_SS = 'ss-ws';
const SS_METHOD = 'chacha20-ietf-poly1305';
const USER_TAGS = [TAG_VLESS, TAG_TROJAN, TAG_VMESS, TAG_SS];

function readShellVars(file) {
  const out = {};
  try {
    fs.readFileSync(file, 'utf8').split('\n').forEach((line) => {
      const m = line.match(/^([A-Z_]+)="?([^"\n]*)"?$/);
      if (m) out[m[1]] = m[2].trim();
    });
  } catch { /* not configured yet */ }
  return out;
}

/** Public connection settings written by sen-v2ray.sh (address, host, SNI, port, TLS, paths). */
function getSettings() {
  const v = readShellVars(SETTINGS_FILE);
  const host = v.XRAY_HOST || '';
  return {
    address: v.XRAY_ADDRESS || host,
    host,
    sni: v.XRAY_SNI || host,
    port: parseInt(v.XRAY_PORT, 10) || 443,
    tls: (v.XRAY_TLS || '1') !== '0',
    vlessPath: v.XRAY_VLESS_PATH || '/vless',
    trojanPath: v.XRAY_TROJAN_PATH || '/trojan',
    vlessPort: parseInt(v.XRAY_VLESS_PORT, 10) || 10001,
    trojanPort: parseInt(v.XRAY_TROJAN_PORT, 10) || 10002,
    vmessPath: v.XRAY_VMESS_PATH || '/vmess',
    ssPath: v.XRAY_SS_PATH || '/ss',
    vmessPort: parseInt(v.XRAY_VMESS_PORT, 10) || 10003,
    ssPort: parseInt(v.XRAY_SS_PORT, 10) || 10004,
    apiPort: parseInt(v.XRAY_API_PORT, 10) || 10085
  };
}

function isInstalled() {
  return fs.existsSync(XRAY_BIN) && fs.existsSync(SETTINGS_FILE);
}

function newSecret() {
  return crypto.randomUUID();
}

function activeUsers() {
  const db = require('../db/database');
  return db.prepare("SELECT identifier, secret FROM clients WHERE type = 'xray' AND deleted = 0 AND status = 'active' AND secret IS NOT NULL")
    .all()
    .map((r) => ({ email: r.identifier, id: r.secret }));
}

function buildConfig(users) {
  const s = getSettings();
  const wsInbound = (tag, port, protocol, wsPath, clients) => ({
    tag,
    listen: '127.0.0.1',
    port,
    protocol,
    settings: protocol === 'vless' ? { clients, decryption: 'none' }
      : (protocol === 'shadowsocks' ? { clients, network: 'tcp,udp' } : { clients }),
    // real client IP from X-Forwarded-For (CloudFront / relays) for the online count
    streamSettings: { network: 'ws', security: 'none', wsSettings: { path: wsPath }, sockopt: { trustedXForwardedFor: ['X-Forwarded-For'] } },
    sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'] }
  });
  return {
    log: { loglevel: 'warning', access: 'none' },
    api: { tag: 'api', services: ['HandlerService', 'StatsService'] },
    stats: {},
    policy: {
      levels: { 0: { statsUserUplink: true, statsUserDownlink: true, statsUserOnline: true, handshake: 8, connIdle: 600, bufferSize: 512 } },
      system: { statsInboundUplink: false, statsInboundDownlink: false }
    },
    inbounds: [
      { tag: 'api', listen: '127.0.0.1', port: s.apiPort, protocol: 'dokodemo-door', settings: { address: '127.0.0.1' } },
      wsInbound(TAG_VLESS, s.vlessPort, 'vless', s.vlessPath, users.map((u) => ({ id: u.id, email: u.email, level: 0 }))),
      wsInbound(TAG_TROJAN, s.trojanPort, 'trojan', s.trojanPath, users.map((u) => ({ password: u.id, email: u.email, level: 0 }))),
      wsInbound(TAG_VMESS, s.vmessPort, 'vmess', s.vmessPath, users.map((u) => ({ id: u.id, email: u.email, level: 0 }))),
      wsInbound(TAG_SS, s.ssPort, 'shadowsocks', s.ssPath, users.map((u) => ({ password: u.id, method: SS_METHOD, email: u.email, level: 0 })))
    ],
    outbounds: [
      { tag: 'direct', protocol: 'freedom', settings: { domainStrategy: 'UseIPv4' } },
      { tag: 'blocked', protocol: 'blackhole' }
    ],
    routing: {
      domainStrategy: 'AsIs',
      rules: [
        { type: 'field', inboundTag: ['api'], outboundTag: 'api' },
        // Never let clients reach the server's own local services or private networks
        { type: 'field', ip: ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10', '::1/128', 'fc00::/7', 'fe80::/10'], outboundTag: 'blocked' },
        { type: 'field', protocol: ['bittorrent'], outboundTag: 'blocked' }
      ]
    }
  };
}

function readAppliedUsers() {
  try {
    const cfg = JSON.parse(fs.readFileSync(XRAY_CONFIG, 'utf8'));
    const inbound = (cfg.inbounds || []).find((i) => i.tag === TAG_VLESS);
    return ((inbound && inbound.settings && inbound.settings.clients) || []).map((c) => ({ email: c.email, id: c.id }));
  } catch {
    return [];
  }
}

// Go's flag parser stops at the first positional argument: flags must come first.
function api(sub, flags, positional) {
  const s = getSettings();
  return execFileSync(XRAY_BIN, ['api', sub, `--server=127.0.0.1:${s.apiPort}`, ...flags, ...positional],
    { timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
}

function restart() {
  try { execFileSync('systemctl', ['restart', 'xray'], { timeout: 15000, stdio: 'ignore' }); } catch { /* reported by status */ }
}

/**
 * Makes Xray match the database: writes the config file, then applies only the
 * difference through the API (other users stay connected). Falls back to a restart.
 */
function sync() {
  if (!isInstalled()) return { skipped: true };
  const wanted = activeUsers();
  const applied = readAppliedUsers();
  const key = (u) => `${u.email}|${u.id}`;
  const wantedKeys = new Set(wanted.map(key));
  const appliedKeys = new Set(applied.map(key));
  const toRemove = applied.filter((u) => !wantedKeys.has(key(u)));
  const toAdd = wanted.filter((u) => !appliedKeys.has(key(u)));

  fs.mkdirSync(path.dirname(XRAY_CONFIG), { recursive: true });
  const tmp = XRAY_CONFIG + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(buildConfig(wanted), null, 2));
  fs.renameSync(tmp, XRAY_CONFIG);
  try { fs.chmodSync(XRAY_CONFIG, 0o644); } catch { /* ignore */ }

  if (toRemove.length === 0 && toAdd.length === 0) return { added: 0, removed: 0 };

  try {
    if (toRemove.length) {
      const emails = [...new Set(toRemove.map((u) => u.email))];
      for (const tag of USER_TAGS) {
        try { api('rmu', [`-tag=${tag}`], emails); } catch { /* not present */ }
      }
    }
    if (toAdd.length) {
      const partial = buildConfig(toAdd);
      const file = path.join(require('os').tmpdir(), `xray-adu-${process.pid}-${Date.now()}.json`);
      fs.writeFileSync(file, JSON.stringify({ inbounds: partial.inbounds.filter((i) => i.tag !== 'api') }));
      try { api('adu', [], [file]); } finally { try { fs.unlinkSync(file); } catch { /* ignore */ } }
    }
    return { added: toAdd.length, removed: toRemove.length, live: true };
  } catch (e) {
    console.error('Xray API indisponible, redémarrage :', e.message);
    restart();
    return { added: toAdd.length, removed: toRemove.length, live: false };
  }
}

function syncQuietly() {
  try { return sync(); } catch (e) { console.error('Xray sync:', e.message); return null; }
}

function isRunning() {
  try {
    execFileSync('systemctl', ['is-active', '--quiet', 'xray'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// ---- traffic accounting -------------------------------------------------------------

function addUsage(name, bytes) {
  if (!bytes || bytes <= 0 || !/^[a-zA-Z][a-zA-Z0-9_-]{2,31}$/.test(name)) return;
  fs.mkdirSync(config.BANDWIDTH_DIR, { recursive: true });
  const writeAtomic = (file, value) => {
    fs.writeFileSync(file + '.tmp', `${value}\n`);
    fs.renameSync(file + '.tmp', file);
  };
  const read = (file) => {
    try { const n = parseInt(fs.readFileSync(file, 'utf8').trim(), 10); return Number.isFinite(n) ? n : 0; } catch { return 0; }
  };
  const usageFile = path.join(config.BANDWIDTH_DIR, `${name}.usage`);
  writeAtomic(usageFile, read(usageFile) + bytes);
  const d = new Date();
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const dailyFile = path.join(config.BANDWIDTH_DIR, `${name}-${day}.usage`);
  writeAtomic(dailyFile, read(dailyFile) + bytes);
}

let collecting = false;
function collectStats() {
  if (collecting || !isInstalled()) return;
  // With the local sen-agent running, IT reads (and resets) the Xray counters and reports
  // them to the database; reading them here too would split the bytes between the two.
  if (fs.existsSync('/etc/novaxtunnel/agent.conf')) return;
  collecting = true;
  const s = getSettings();
  execFile(XRAY_BIN, ['api', 'statsquery', `--server=127.0.0.1:${s.apiPort}`, '-pattern', 'user>>>', '-reset'],
    { timeout: 10000 }, (err, stdout) => {
      collecting = false;
      if (err || !stdout) return;
      let data;
      try { data = JSON.parse(stdout); } catch { return; }
      const perUser = new Map();
      for (const st of (data.stat || [])) {
        const m = /^user>>>(.+)>>>traffic>>>(uplink|downlink)$/.exec(st.name || '');
        if (!m) continue;
        const v = parseInt(st.value, 10) || 0;
        perUser.set(m[1], (perUser.get(m[1]) || 0) + v);
      }
      perUser.forEach((bytes, name) => {
        try { addUsage(name, bytes); } catch (e) { console.error('Xray usage', name, e.message); }
      });
    });
}

function startCollector() {
  setInterval(collectStats, 30 * 1000).unref();
}

// ---- client links -------------------------------------------------------------------

function links(client) {
  const s = getSettings();
  if (!client.secret || !s.host) return null;
  const common = new URLSearchParams({
    security: s.tls ? 'tls' : 'none',
    type: 'ws',
    host: s.host
  });
  if (s.tls) common.set('sni', s.sni);
  const vlessQ = new URLSearchParams(common); vlessQ.set('encryption', 'none'); vlessQ.set('path', s.vlessPath);
  const trojanQ = new URLSearchParams(common); trojanQ.set('path', s.trojanPath);
  const label = encodeURIComponent(`SEN-${client.identifier}`);
  return {
    settings: s,
    vless: `vless://${client.secret}@${s.address}:${s.port}?${vlessQ.toString()}#${label}`,
    trojan: `trojan://${client.secret}@${s.address}:${s.port}?${trojanQ.toString()}#${label}`
  };
}

module.exports = {
  isInstalled,
  isRunning,
  getSettings,
  newSecret,
  sync,
  syncQuietly,
  collectStats,
  startCollector,
  links,
  buildConfig
};
