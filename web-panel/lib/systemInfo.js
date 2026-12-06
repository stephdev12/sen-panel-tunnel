// OS name / public IP / uptime for the admin System page - the same three facts the
// terminal panel's banner shows. Public IP is cached in-process (fetched once per server
// start) since it practically never changes and re-fetching on every page load would add
// needless external-network latency to opening this page.
const fs = require('fs');
const os = require('os');

// CPU sampler: average and busiest core over the last 5 s (os.cpus() deltas).
const _cpu = { pct: null, maxCore: null, prev: null };
function sampleCpu() {
  try {
    const now = require('os').cpus().map((c) => c.times);
    if (_cpu.prev && _cpu.prev.length === now.length) {
      let tot = 0; let idle = 0; let max = 0;
      now.forEach((t, i) => {
        const p = _cpu.prev[i];
        const dt = (t.user + t.nice + t.sys + t.irq + t.idle) - (p.user + p.nice + p.sys + p.irq + p.idle);
        const di = t.idle - p.idle;
        tot += dt; idle += di;
        if (dt > 0) max = Math.max(max, Math.round(100 * (dt - di) / dt));
      });
      if (tot > 0) { _cpu.pct = Math.max(0, Math.min(100, Math.round(100 * (tot - idle) / tot))); _cpu.maxCore = max; }
    }
    _cpu.prev = now;
  } catch { /* no /proc */ }
}
sampleCpu();
setInterval(sampleCpu, 5000).unref();
const { execFileSync } = require('child_process');

let cachedServerIp = null;

function getOsName() {
  try {
    const raw = fs.readFileSync('/etc/os-release', 'utf8');
    const match = raw.match(/^PRETTY_NAME="(.+)"$/m);
    if (match) return match[1];
  } catch { /* not on Linux, or file missing */ }
  return `${os.type()} ${os.release()}`;
}

function getServerIp() {
  if (cachedServerIp) return cachedServerIp;
  try {
    cachedServerIp = execFileSync('curl', ['-s', '-4', '--max-time', '3', 'icanhazip.com'])
      .toString().trim();
  } catch { /* offline, or curl unavailable */ }
  if (!cachedServerIp) {
    const nets = os.networkInterfaces();
    for (const iface of Object.values(nets)) {
      for (const addr of iface || []) {
        if (addr.family === 'IPv4' && !addr.internal) { cachedServerIp = addr.address; break; }
      }
      if (cachedServerIp) break;
    }
  }
  if (!cachedServerIp) cachedServerIp = 'unavailable';
  return cachedServerIp;
}

// Formats os.uptime() (seconds) the same way as the terminal panel's `uptime -p` (e.g.
// "3 days, 4 hours, 12 minutes") so both panels read consistently.
function getUptime() {
  let totalSeconds = Math.floor(os.uptime());
  const days = Math.floor(totalSeconds / 86400); totalSeconds -= days * 86400;
  const hours = Math.floor(totalSeconds / 3600); totalSeconds -= hours * 3600;
  const minutes = Math.floor(totalSeconds / 60);

  const parts = [];
  if (days > 0) parts.push(`${days} day${days !== 1 ? 's' : ''}`);
  if (hours > 0) parts.push(`${hours} hour${hours !== 1 ? 's' : ''}`);
  if (minutes > 0 || parts.length === 0) parts.push(`${minutes} minute${minutes !== 1 ? 's' : ''}`);
  return parts.join(', ');
}

/**
 * Limiter heartbeat (/etc/novaxtunnel/bandwidth/.heartbeat, written each round):
 * "<epoch> <users online> <sessions> <bytes this round> <round seconds>".
 * Returns null when the file does not exist (older limiter).
 */
function getLimiterHeartbeat() {
  try {
    const raw = fs.readFileSync('/etc/novaxtunnel/bandwidth/.heartbeat', 'utf8').trim().split(/\s+/).map(Number);
    if (!Number.isFinite(raw[0])) return null;
    return {
      ageSec: Math.max(0, Math.round(Date.now() / 1000 - raw[0])),
      users: raw[1] || 0,
      sessions: raw[2] || 0,
      bytes: raw[3] || 0,
      roundSec: raw[4] || 0
    };
  } catch { return null; }
}

// Live server health for the admin overview: CPU load, RAM, disk and the turbo engine.
function getHealth() {
  const cpus = os.cpus().length || 1;
  const load = os.loadavg();
  let memTotal = os.totalmem();
  let memAvail = os.freemem();
  try {
    const mi = fs.readFileSync('/proc/meminfo', 'utf8');
    const t = mi.match(/^MemTotal:\s+(\d+)/m);
    const a = mi.match(/^MemAvailable:\s+(\d+)/m);
    if (t) memTotal = parseInt(t[1], 10) * 1024;
    if (a) memAvail = parseInt(a[1], 10) * 1024;
  } catch { /* non-Linux */ }
  let diskPct = null;
  try {
    const df = execFileSync('df', ['-P', '/']).toString().trim().split('\n')[1].split(/\s+/);
    diskPct = parseInt(df[4], 10);
  } catch { /* df unavailable */ }
  let limiter = true;
  try {
    limiter = execFileSync('systemctl', ['is-active', 'novaxtunnel-limiter'], { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().trim() === 'active';
  } catch { limiter = false; }
  const heartbeat = getLimiterHeartbeat();
  // Running but no round for 5 minutes = stuck: counts as down.
  if (limiter && heartbeat && heartbeat.ageSec > 300) limiter = false;
  let turbo = false;
  try {
    turbo = execFileSync('systemctl', ['is-active', 'senproxy-ws'], { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().trim() === 'active';
  } catch { /* inactive or no systemd */ }
  return {
    cpus,
    load1: load[0],
    // Real CPU use (sampled every 5 s); the load average is only a fallback before the first sample
    cpuPct: _cpu.pct != null ? _cpu.pct : Math.min(100, Math.round((load[0] / cpus) * 100)),
    cpuMaxCore: _cpu.maxCore,
    memTotal,
    memUsedPct: Math.round(((memTotal - memAvail) / memTotal) * 100),
    diskPct,
    turbo,
    limiter,
    heartbeat,
    v2ray: (() => {
      try {
        const xray = require('./xray');
        return xray.isInstalled() ? (xray.isRunning() ? 'actif' : 'ARRÊTÉ') : null;
      } catch { return null; }
    })()
  };
}

module.exports = { getOsName, getServerIp, getUptime, getHealth, getLimiterHeartbeat };
