const express = require('express');
const db = require('../db/database');
const { requireAdmin } = require('../middleware/auth');
const audit = require('../lib/audit');

const router = express.Router();
router.use(requireAdmin);

// V2Ray profile fields (form names v2_*). Users are Xray accounts created by the server's agent.
function v2rayParams(body) {
  const surfeo = require('../lib/surfeo');
  const protocol = surfeo.V2RAY_PROTOCOLS.includes(body.v2_protocol) ? body.v2_protocol : 'vless';
  const address = String(body.v2_address || '').trim();
  if (!address) throw new Error('Adresse du serveur V2Ray obligatoire.');
  let path = String(body.v2_path || '').trim() || surfeo.V2RAY_PATHS[protocol];
  if (!path.startsWith('/')) path = '/' + path;
  const tls = body.v2_tls === 'on' || body.v2_tls === 'true';
  return {
    protocol,
    address,
    port: parseInt(body.v2_port, 10) || (tls ? 443 : 80),
    tls,
    sni: String(body.v2_sni || '').trim() || null,
    host: String(body.v2_host || '').trim() || address,
    // spare hosts (one per line): Surfeo switches to the next one when a host is full or down
    hosts: [...new Set(String(body.v2_hosts || '').split(/[\s,;]+/).map((h) => h.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '')).filter(Boolean))],
    path,
    // self-signed certificate (HAProxy "sen"): pinned, the agent reports its fingerprint
    insecure: body.v2_insecure === 'on' || body.v2_insecure === 'true',
    pin: surfeo.normPin(body.v2_pin) || null,
    // mux : flux max par connexion WebSocket (0 = désactivé). Défaut 8.
    mux: Math.max(0, Math.min(16, body.v2_mux === undefined || body.v2_mux === '' ? 8 : (parseInt(body.v2_mux, 10) || 0))),
    // VLESS + proxy + payload: Surfeo connects to the proxy and sends the payload first
    proxy: v2rayProxy(body.v2_proxy),
    payload: String(body.v2_payload || '').replace(/\r/g, '').trim() || null,
    dns: body.v2_dns ? String(body.v2_dns).split(',').map((s) => s.trim()).filter(Boolean) : ['1.1.1.1', '8.8.8.8']
  };
}

/** "1.2.3.4:8080" / "proxy.net" / "[::1]:80" -> { enabled, host, port } or null. */
function v2rayProxy(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  const m = s.match(/^\[([^\]]+)\](?::(\d+))?$/) || s.match(/^([^:\s]+)(?::(\d+))?$/);
  if (!m) throw new Error('Proxy invalide : hôte:port attendu (ex. 10.0.0.1:8080).');
  const port = parseInt(m[2], 10) || 80;
  if (port < 1 || port > 65535) throw new Error('Port du proxy invalide.');
  return { enabled: true, host: m[1], port };
}

// "Apply to every account": a V2Ray profile only goes to accounts living on a server (agent).
function assignToAll(profile) {
  const where = profile.type === 'v2ray' ? ' WHERE node_id IS NOT NULL' : '';
  // config_rev + 1 : les appareils rechargent leur config (le nouveau profil peut avoir une version plus basse)
  return db.prepare('UPDATE app_accounts SET profile_id = ?, config_rev = config_rev + 1' + where).run(profile.id);
}

// List profiles
router.get('/', (req, res) => {
  const profiles = db.prepare(`
    SELECT p.*,
      (SELECT COUNT(*) FROM app_accounts WHERE profile_id = p.id) as user_count
    FROM connection_profiles p
    ORDER BY p.id DESC
  `).all();
  const totalUsers = db.prepare('SELECT COUNT(*) AS c FROM app_accounts').get().c;
  const currentWsPath = process.env.WS_PATH || '/sen';

  const nodeList = require('../lib/nodes').listWithStats();
  const nodeById = new Map(nodeList.map((n) => [n.id, n.name]));
  res.render('admin/profiles', {
    nodes: nodeList,
    profiles: profiles.map((p) => {
      let params = {};
      try { params = JSON.parse(p.params); } catch {}
      return { ...p, parsedParams: params, nodeName: p.node_id ? (nodeById.get(p.node_id) || '—') : 'Serveur principal' };
    }),
    totalUsers,
    currentWsPath,
    relays: require('../lib/settings').v2rayRelays(),
    relayOccupancy: require('../lib/relays').occupancy(),
    error: req.query.error,
    success: req.query.success
  });
});

// Relais V2Ray partagés : une seule liste, ajoutée aux hosts de secours de TOUS les profils V2Ray.
router.post('/relays', (req, res) => {
  try {
    const settings = require('../lib/settings');
    const list = settings.setV2rayRelays(req.body.relays || '');
    const cap = settings.setV2rayRelayCapacity(req.body.relay_capacity);
    audit.log('admin', req.session.username, 'v2ray_relays', `Relais V2Ray partagés mis à jour (${list.length}, limite ${cap || 'aucune'} appareils/relais)`);
    const capMsg = cap > 0 ? ` Limite : ${cap} appareils par relais (répartition stricte).` : ' Pas de limite par relais (rotation).';
    res.redirect('/admin/profiles?success=' + encodeURIComponent(`Relais partagés enregistrés (${list.length}).${capMsg} Les comptes V2Ray les reçoivent automatiquement.`));
  } catch (e) {
    res.redirect('/admin/profiles?error=' + encodeURIComponent(e.message));
  }
});

// Quick batch update for WebSocket host, path, port & payload
router.post('/quick-update-payload', (req, res) => {
  try {
    const { host, wspath, sni, port, apply_to_all } = req.body;
    if (!host && !wspath) throw new Error('Spécifiez au moins un hôte ou un chemin WebSocket.');

    const cleanWsPath = wspath ? (wspath.startsWith('/') ? wspath : '/' + wspath) : null;
    if (cleanWsPath) {
      try {
        const fs = require('fs');
        const path = require('path');
        const envPath = path.join(__dirname, '..', '.env');
        if (fs.existsSync(envPath)) {
          let envContent = fs.readFileSync(envPath, 'utf8');
          if (envContent.match(/^WS_PATH=/m)) {
            envContent = envContent.replace(/^WS_PATH=.*$/m, `WS_PATH=${cleanWsPath}`);
          } else {
            envContent += `\nWS_PATH=${cleanWsPath}\n`;
          }
          fs.writeFileSync(envPath, envContent, 'utf8');
        }
        process.env.WS_PATH = cleanWsPath;
        fs.mkdirSync('/etc/novaxtunnel', { recursive: true });
        fs.writeFileSync('/etc/novaxtunnel/wspath', cleanWsPath + '\n', 'utf8');
      } catch {}
    }

    const profiles = db.prepare("SELECT * FROM connection_profiles WHERE type = 'ssh'").all();
    let updatedCount = 0;
    const now = new Date().toISOString();

    for (const p of profiles) {
      let params = {};
      try { params = JSON.parse(p.params); } catch {}
      if (host) params.host = host.trim();
      if (port) params.port = parseInt(port, 10) || params.port;
      if (sni !== undefined && sni !== '') params.sni = sni.trim();

      const currentPath = cleanWsPath || process.env.WS_PATH || '/sen';
      params.payload = `GET ${currentPath} HTTP/1.1[crlf]Host: [host][crlf]Upgrade: websocket[crlf]Connection: Upgrade[crlf]User-Agent: [ua][crlf][crlf]`;

      const nextVersion = (p.version || 1) + 1;
      db.prepare(`
        UPDATE connection_profiles
        SET params = ?, version = ?, updated_at = ?
        WHERE id = ?
      `).run(JSON.stringify(params), nextVersion, now, p.id);
      updatedCount++;
    }

    const totalUsers = db.prepare('SELECT COUNT(*) AS c FROM app_accounts').get().c;
    audit.log('admin', req.session.username, 'profile_quick_update', `Mise à jour rapide des tunnels SSH (${updatedCount} profil(s) synchronisés avec ${totalUsers} utilisateurs)`);

    res.redirect('/admin/profiles?success=' + encodeURIComponent(`Mise à jour globale réussie ! ${updatedCount} profil(s) mis à jour. Les ${totalUsers} utilisateur(s) Surfeo recevront la nouvelle configuration automatiquement.`));
  } catch (e) {
    res.redirect('/admin/profiles?error=' + encodeURIComponent(e.message));
  }
});

// Create profile
router.post('/create', (req, res) => {
  try {
    const { name, type, host, port, tls, sni, payload, proxy_enabled, proxy_host, proxy_port, udpgwPort, dns, udp_server, udp_port, window, resolver, boostSlowdns, dnsForward, mode } = req.body;
    if (!name || !type) throw new Error('Nom et type obligatoires.');

    let paramsObj = {};
    if (type === 'v2ray') {
      paramsObj = v2rayParams(req.body);
    } else if (type === 'ssh') {
      paramsObj = {
        host: host || '',
        port: parseInt(port, 10) || 80,
        tls: tls === 'on' || tls === 'true',
        sni: sni || null,
        payload: payload || '',
        proxy: {
          enabled: proxy_enabled === 'on' || proxy_enabled === 'true',
          host: proxy_host || null,
          port: parseInt(proxy_port, 10) || null
        },
        udpgwPort: parseInt(udpgwPort, 10) || 7300,
        dns: dns ? dns.split(',').map((s) => s.trim()).filter(Boolean) : ['1.1.1.1', '8.8.8.8']
      };
    } else {
      paramsObj = {
        server: udp_server || '',
        port: parseInt(udp_port, 10) || 7300,
        window: parseInt(window, 10) || 2,
        resolver: resolver || '127.0.0.1:7300',
        boostSlowdns: boostSlowdns === 'on' || boostSlowdns === 'true',
        dnsForward: dnsForward === 'on' || dnsForward === 'true',
        mode: mode || 'SlowDNS'
      };
    }

    const nodeId = req.body.node_id ? parseInt(req.body.node_id, 10) || null : null;
    db.prepare(`
      INSERT INTO connection_profiles (name, type, is_active, params, version, node_id)
      VALUES (?, ?, 1, ?, 1, ?)
    `).run(name, type, JSON.stringify(paramsObj), nodeId);

    audit.log('admin', req.session.username, 'profile_create', `Création du profil "${name}" (${type})`);
    res.redirect('/admin/profiles?success=' + encodeURIComponent('Profil créé avec succès.'));
  } catch (e) {
    res.redirect('/admin/profiles?error=' + encodeURIComponent(e.message));
  }
});

// Edit profile (increments version!)
router.post('/:id/edit', (req, res) => {
  const id = req.params.id;
  try {
    const existing = db.prepare('SELECT * FROM connection_profiles WHERE id = ?').get(id);
    if (!existing) throw new Error('Profil introuvable.');

    const {
      name, is_active, host, port, tls, sni, payload, wspath,
      proxy_enabled, proxy_host, proxy_port, udpgwPort, dns,
      udp_server, udp_port, window, resolver, boostSlowdns, dnsForward, mode,
      apply_to_all
    } = req.body;

    let paramsObj = {};
    if (existing.type === 'v2ray') {
      paramsObj = v2rayParams(req.body);
    } else if (existing.type === 'ssh') {
      let finalPayload = payload || '';
      if (!finalPayload && wspath) {
        const cleanPath = wspath.startsWith('/') ? wspath : '/' + wspath;
        finalPayload = `GET ${cleanPath} HTTP/1.1[crlf]Host: [host][crlf]Upgrade: websocket[crlf]Connection: Upgrade[crlf]User-Agent: [ua][crlf][crlf]`;
      }
      paramsObj = {
        host: host || '',
        port: parseInt(port, 10) || 80,
        tls: tls === 'on' || tls === 'true',
        sni: sni || null,
        payload: finalPayload,
        proxy: {
          enabled: proxy_enabled === 'on' || proxy_enabled === 'true',
          host: proxy_host || null,
          port: parseInt(proxy_port, 10) || null
        },
        udpgwPort: parseInt(udpgwPort, 10) || 7300,
        dns: dns ? dns.split(',').map((s) => s.trim()).filter(Boolean) : ['1.1.1.1', '8.8.8.8']
      };
    } else {
      paramsObj = {
        server: udp_server || '',
        port: parseInt(udp_port, 10) || 7300,
        window: parseInt(window, 10) || 2,
        resolver: resolver || '127.0.0.1:7300',
        boostSlowdns: boostSlowdns === 'on' || boostSlowdns === 'true',
        dnsForward: dnsForward === 'on' || dnsForward === 'true',
        mode: mode || 'SlowDNS'
      };
    }

    const nextVersion = (existing.version || 1) + 1;
    const now = new Date().toISOString();

    db.prepare(`
      UPDATE connection_profiles
      SET name = ?, is_active = ?, params = ?, version = ?, node_id = ?, updated_at = ?
      WHERE id = ?
    `).run(
      name || existing.name,
      is_active === 'on' || is_active === '1' ? 1 : 0,
      JSON.stringify(paramsObj),
      nextVersion,
      req.body.node_id !== undefined ? (req.body.node_id ? parseInt(req.body.node_id, 10) || null : null) : existing.node_id,
      now,
      id
    );

    let extraMsg = '';
    if (apply_to_all === 'on' || apply_to_all === 'true' || apply_to_all === '1') {
      const updateResult = assignToAll(existing);
      extraMsg = ` et propagé à tous les ${updateResult.changes} compte(s) Surfeo`;
      audit.log('admin', req.session.username, 'profile_broadcast', `Profil "${name || existing.name}" propagé à ${updateResult.changes} comptes Surfeo`);
    }

    audit.log('admin', req.session.username, 'profile_edit', `Mise à jour du profil "${existing.name}" (version v${nextVersion})${extraMsg}`);
    res.redirect('/admin/profiles?success=' + encodeURIComponent(`Tunnel "${name || existing.name}" mis à jour avec succès (v${nextVersion})${extraMsg} !`));
  } catch (e) {
    res.redirect('/admin/profiles?error=' + encodeURIComponent(e.message));
  }
});

// Broadcast profile to all Surfeo user accounts in 1 click
router.post('/:id/broadcast', (req, res) => {
  const id = req.params.id;
  try {
    const existing = db.prepare('SELECT * FROM connection_profiles WHERE id = ?').get(id);
    if (!existing) throw new Error('Profil introuvable.');

    const nextVersion = (existing.version || 1) + 1;
    const now = new Date().toISOString();

    db.prepare(`
      UPDATE connection_profiles
      SET version = ?, updated_at = ?
      WHERE id = ?
    `).run(nextVersion, now, id);

    const accountsResult = assignToAll(existing);

    audit.log('admin', req.session.username, 'profile_broadcast', `Diffusion du tunnel "${existing.name}" à tous les comptes (${accountsResult.changes} utilisateurs synchronisés sur la version v${nextVersion})`);

    res.redirect('/admin/profiles?success=' + encodeURIComponent(`Tunnel "${existing.name}" diffusé à tous les utilisateurs ! ${accountsResult.changes} compte(s) Surfeo synchronisé(s) sur la version v${nextVersion}.`));
  } catch (e) {
    res.redirect('/admin/profiles?error=' + encodeURIComponent(e.message));
  }
});

// Delete profile, and the Surfeo accounts using it when confirmed (with_users=1)
router.post('/:id/delete', (req, res) => {
  const id = req.params.id;
  try {
    const existing = db.prepare('SELECT id, name FROM connection_profiles WHERE id = ?').get(id);
    if (!existing) throw new Error('Profil introuvable.');
    const accounts = db.prepare('SELECT * FROM app_accounts WHERE profile_id = ?').all(id);
    if (accounts.length && req.body.with_users !== '1') {
      throw new Error(`Ce profil est utilisé par ${accounts.length} compte(s) Surfeo : confirmez la suppression des comptes avec le profil.`);
    }

    const surfeo = require('../lib/surfeo');
    db.transaction(() => {
      for (const acc of accounts) surfeo.deleteAccount(acc);
      db.prepare('DELETE FROM connection_profiles WHERE id = ?').run(id);
    })();

    const names = accounts.map((a) => a.username);
    audit.log('admin', req.session.username, 'profile_delete',
      `Suppression du profil "${existing.name}"` + (names.length ? ` et de ${names.length} compte(s) Surfeo : ${names.slice(0, 30).join(', ')}${names.length > 30 ? '…' : ''}` : ''));
    res.redirect('/admin/profiles?success=' + encodeURIComponent(
      names.length ? `Profil « ${existing.name} » et ses ${names.length} compte(s) Surfeo supprimés.` : `Profil « ${existing.name} » supprimé.`));
  } catch (e) {
    res.redirect('/admin/profiles?error=' + encodeURIComponent(e.message));
  }
});

module.exports = router;
