// Read-only protocol status for the admin "System" page. 
const { execFileSync } = require('child_process');

function systemdActive(unit) {
  try {
    execFileSync('systemctl', ['is-active', '--quiet', unit], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function commandExists(cmd) {
  try {
    execFileSync('bash', ['-c', `command -v ${cmd}`]);
    return true;
  } catch {
    return false;
  }
}

const PROTOCOLS = [
  { key: 'badvpn', label: 'Appels et jeux (UDPGW)', ports: 'UDP 7300', status: () => systemdActive('badvpn') },
  { key: 'udp_custom', label: 'UDP Custom', status: () => systemdActive('udp-custom') },
  { key: 'ssl_tunnel', label: 'Entrée web (ports 80 et 443)', status: () => systemdActive('haproxy') },
  { key: 'zivpn', label: 'ZiVPN', ports: 'UDP 5667', status: () => systemdActive('zivpn.service') },
  { key: 'dnstt', label: 'SlowDNS (DNSTT)', ports: 'Port 53', status: () => systemdActive('dnstt.service') },
  { key: 'pyproxy', label: 'Ancien proxy WebSocket', status: () => systemdActive('pyproxy-socks.service') || systemdActive('pyproxy-ws.service') },
  { key: 'xui', label: 'X-UI', status: () => commandExists('x-ui') }
];

function getProtocolsWithStatus() {
  return PROTOCOLS.map((p) => ({ key: p.key, label: p.label, ports: p.ports || '', active: p.status() }));
}

module.exports = { PROTOCOLS, getProtocolsWithStatus };
