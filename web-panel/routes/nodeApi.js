// API used by sen-agent on every tunnel server (Bearer token per server).
const express = require('express');
const db = require('../db/database');
const nodes = require('../lib/nodes');
const offers = require('../lib/offers');

const router = express.Router();
router.use(express.json({ limit: '5mb' })); // l'import d'un ancien panel peut être gros

router.use((req, res, next) => {
  const auth = req.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const node = nodes.authenticate(token);
  if (!node) return res.status(401).json({ error: 'unauthorized' });
  req.node = node;
  next();
});

// Accounts that must exist on this server.
router.get('/state', (req, res) => {
  // Supprimé du panel : ses comptes sont ailleurs, il ne doit plus en garder aucun
  if (req.node.retired) return res.json({ node: { id: req.node.id, name: req.node.name, wsPath: req.node.ws_path }, accounts: [] });
  const rows = db.prepare(`
    SELECT id, identifier, type, secret, max_connections, status, expiry_date, quota_gb, usage_bytes, node_id
    FROM clients
    WHERE node_id = ? AND deleted = 0 AND type IN ('ssh', 'xray') AND secret IS NOT NULL
  `).all(req.node.id);
  // Surfeo accounts imported from this server (SSH users managed by its agent)
  const names = new Set(rows.map((r) => r.identifier));
  const surfeo = db.prepare(`
    SELECT a.id, a.username, a.password, a.max_devices, a.state, a.expiry_date, a.quota_gb, a.node_id, a.usage_bytes,
           a.reseller_id, a.v2ray_uuid, p.type AS profile_type
    FROM app_accounts a LEFT JOIN connection_profiles p ON p.id = a.profile_id
    WHERE a.node_id = ? AND a.password IS NOT NULL AND a.password != ''
  `).all(req.node.id).filter((a) => !names.has(a.username));
  const clientsLib = require('../lib/clients');
  const surfeoLib = require('../lib/surfeo');
  const usable = (a) => surfeoLib.isUsable(a);
  const accounts = surfeo.map((a) => (a.profile_type === 'v2ray'
      // V2Ray profile: an Xray user (VLESS / VMess / Trojan / Shadowsocks) instead of an SSH user
      ? { user: a.username, kind: 'xray', secret: surfeoLib.v2rayUuid(a), maxConn: a.max_devices || 2, active: usable(a), order: 1e9 + a.id }
      // each device opens PARALLEL sessions (lib/surfeo.js), so the limit is per device x PARALLEL
      : { user: a.username, kind: 'ssh', secret: a.password, maxConn: (a.max_devices || 2) * surfeoLib.PARALLEL, active: usable(a) }
    )).concat(rows.map((r, i) => ({
      order: i,
      user: r.identifier,
      kind: r.type,                 // ssh | xray
      secret: r.secret,             // SSH password or V2Ray UUID
      maxConn: r.max_connections || 1,
      // date et quota vérifiés ici aussi : pas d'attente du prochain passage de surveillance
      active: r.status === 'active' && clientsLib.ownStatus(r) === 'active'
    })));
  // Xray refuse de démarrer si deux utilisateurs ont le même nom (casse ignorée : « Aicha » = « aicha ») :
  // un seul doublon couperait TOUT le V2Ray du serveur. Le premier garde sa place, les suivants
  // sont mis en pause et signalés.
  const seen = new Set();
  const dupes = [];
  for (const e of accounts.filter((x) => x.kind === 'xray' && x.active)
    .sort((x, y) => (x.order || 0) - (y.order || 0))) {
    const k = String(e.user).toLowerCase();
    if (seen.has(k)) { e.active = false; dupes.push(e.user); } else seen.add(k);
  }
  accounts.forEach((e) => { delete e.order; });
  if (dupes.length) console.warn(`[nodeApi] serveur ${req.node.id} : noms V2Ray en double mis en pause (Xray les refuse) : ${dupes.join(', ')}`);
  res.json({
    node: { id: req.node.id, name: req.node.name, wsPath: req.node.ws_path },
    accounts
  });
});

// Traffic deltas (bytes since the previous report), online sessions and load.
router.post('/report', (req, res) => {
  const body = req.body || {};
  const nodeId = req.node.id;
  const usage = body.usage && typeof body.usage === 'object' ? body.usage : {};
  const online = body.online && typeof body.online === 'object' ? body.online : {};
  const reportId = typeof body.id === 'string' ? body.id.slice(0, 64) : null;
  // Scoped to this server: two imported servers may have accounts with the same name.
  const findClient = db.prepare('SELECT id, reseller_id FROM clients WHERE node_id = ? AND identifier = ? AND deleted = 0');
  const findApp = db.prepare('SELECT id, reseller_id FROM app_accounts WHERE node_id = ? AND username = ?');
  const addClient = db.prepare('UPDATE clients SET usage_bytes = usage_bytes + ? WHERE id = ? AND deleted = 0');
  const addApp = db.prepare('UPDATE app_accounts SET usage_bytes = usage_bytes + ? WHERE id = ?');
  const findForward = db.prepare('SELECT * FROM usage_forward WHERE node_id = ? AND username = ?');
  const bumpDaily = db.prepare(`INSERT INTO usage_daily (owner_kind, owner_id, day, bytes) VALUES (?, ?, ?, ?)
    ON CONFLICT(owner_kind, owner_id, day) DO UPDATE SET bytes = bytes + excluded.bytes`);
  const setOnline = db.prepare('UPDATE clients SET online = ? WHERE node_id = ? AND identifier = ? AND deleted = 0');
  const setAppOnline = db.prepare('UPDATE app_accounts SET online = ? WHERE node_id = ? AND username = ?');
  const today = require('../lib/usage').dayOf();
  const touched = { clientIds: new Set(), resellerIds: new Set() };
  const table = req.node.retired ? 'retired_nodes' : 'nodes';
  let duplicate = false;

  db.transaction(() => {
    // Un serveur renvoie le MÊME rapport (même id) tant qu'il n'a pas reçu la réponse : si on
    // l'a déjà compté (réponse perdue en route), on ne l'ajoute pas une deuxième fois.
    duplicate = !!(reportId && db.prepare(`SELECT last_report_id FROM ${table} WHERE id = ?`).get(nodeId).last_report_id === reportId);
    if (!duplicate) {
      for (const [user, bytes] of Object.entries(usage)) {
        const n = Math.floor(Number(bytes));
        if (!Number.isFinite(n) || n <= 0 || n >= 1e13) continue;
        const c = findClient.get(nodeId, user);
        if (c) {
          addClient.run(n, c.id); bumpDaily.run('client', c.id, today, n);
          touched.clientIds.add(c.id); touched.resellerIds.add(c.reseller_id);
          continue;
        }
        const a = findApp.get(nodeId, user);
        if (a) {
          addApp.run(n, a.id); bumpDaily.run('app', a.id, today, n);
          if (a.reseller_id) touched.resellerIds.add(a.reseller_id);
          continue;
        }
        // Compte supprimé ou déplacé entre-temps : ses derniers octets comptent quand même
        const f = findForward.get(nodeId, user);
        if (!f) continue;
        // (un compte déplacé puis supprimé n'a plus de compteur : c'est celui du revendeur qui avance)
        if (f.target_id && (f.kind === 'app' ? addApp : addClient).run(n, f.target_id).changes) {
          bumpDaily.run(f.kind, f.target_id, today, n);
          if (f.kind === 'client') touched.clientIds.add(f.target_id);
        } else if (f.reseller_id) {
          const col = f.kind === 'app' ? 'surfeo_consumed_quota_gb' : 'consumed_quota_gb';
          db.prepare(`UPDATE resellers SET ${col} = COALESCE(${col}, 0) + ? WHERE id = ?`).run(n / 1024 ** 3, f.reseller_id);
          (f.kind === 'app' ? offers.surfeo : offers).bank(f.reseller_id, f.type_name, n / 1024 ** 3);
        }
        if (f.reseller_id) touched.resellerIds.add(f.reseller_id);
      }
    }
    if (req.node.retired) {
      db.prepare('UPDATE retired_nodes SET last_report_id = COALESCE(?, last_report_id) WHERE id = ?').run(reportId, nodeId);
      return;
    }
    db.prepare('UPDATE clients SET online = 0 WHERE node_id = ? AND online != 0').run(nodeId);
    db.prepare('UPDATE app_accounts SET online = 0 WHERE node_id = ? AND online != 0').run(nodeId);
    for (const [user, count] of Object.entries(online)) {
      const n = Math.max(0, Math.min(10000, Math.floor(Number(count)) || 0));
      if (n > 0 && setOnline.run(n, nodeId, user).changes === 0) setAppOnline.run(n, nodeId, user);
    }
    const metrics = body.metrics && typeof body.metrics === 'object' ? body.metrics : {};
    const json = JSON.stringify(metrics);
    db.prepare("UPDATE nodes SET last_seen = datetime('now'), metrics = ?, ip = COALESCE(ip, ?), last_report_id = COALESCE(?, last_report_id) WHERE id = ?")
      .run(json.length <= 4000 ? json : '{}', typeof metrics.ip === 'string' ? metrics.ip.slice(0, 64) : null, reportId, nodeId);
  })();
  if (touched.clientIds.size || touched.resellerIds.size) {
    try { require('../cron/enforcement').afterReport({ clientIds: [...touched.clientIds], resellerIds: [...touched.resellerIds] }); }
    catch (e) { console.error('Quotas après rapport:', e.message); }
  }
  res.json({ ok: true, duplicate });
});

function importSurfeo(node, surfeo, resellerMap, result) {
  const crypto = require('crypto');
  // Connection profiles used by the imported accounts (copied, suffixed with the server name)
  const profileMap = new Map();
  for (const p of (surfeo.profiles || [])) {
    const name = `${p.name} (${node.name})`;
    const existing = db.prepare('SELECT id FROM connection_profiles WHERE name = ?').get(name);
    if (existing) { try { db.prepare('UPDATE connection_profiles SET node_id = COALESCE(node_id, ?) WHERE id = ?').run(node.id, existing.id); } catch {} profileMap.set(p.id, existing.id); continue; }
    const info = db.prepare('INSERT INTO connection_profiles (name, type, is_active, params, version, node_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(name, p.type || 'ssh', p.is_active ? 1 : 0, p.params || '{}', p.version || 1, node.id);
    profileMap.set(p.id, info.lastInsertRowid);
    result.surfeoProfiles += 1;
  }
  const fallbackProfile = db.prepare('SELECT id FROM connection_profiles WHERE is_active = 1 ORDER BY id LIMIT 1').get();

  const accountMap = new Map();
  for (const a of (surfeo.accounts || [])) {
    if (!a || !a.username) continue;
    const dup = db.prepare('SELECT id FROM app_accounts WHERE node_id = ? AND username = ?').get(node.id, a.username);
    if (dup) { accountMap.set(a.id, dup.id); result.surfeoSkipped += 1; continue; }
    let token = a.status_token;
    if (!token || db.prepare('SELECT 1 FROM app_accounts WHERE status_token = ?').get(token)) token = crypto.randomBytes(16).toString('hex');
    const profileId = profileMap.get(a.profile_id) || (fallbackProfile && fallbackProfile.id);
    if (!profileId) { result.surfeoSkipped += 1; continue; }
    const info = db.prepare(`
      INSERT INTO app_accounts (username, type, profile_id, device_id, public_key, state, created_at, activated_at, last_active_at,
                                app_version, quota_gb, expiry_date, password, reseller_id, max_devices, status_token, node_id, usage_bytes)
      VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(a.username, a.type || 'ssh', profileId, a.device_id || '', a.public_key || null, a.state || 'pending',
      a.created_at || null, a.activated_at || null, a.last_active_at || null, a.app_version || null,
      a.quota_gb || 0, a.expiry_date || '', a.password || null, resellerMap.get(a.reseller_id) || null,
      a.max_devices || 2, token, node.id, Math.max(0, parseInt(a.usage_bytes, 10) || 0));
    accountMap.set(a.id, info.lastInsertRowid);
    result.surfeoImported += 1;
  }

  for (const d of (surfeo.devices || [])) {
    const accId = accountMap.get(d.app_account_id);
    if (!accId) continue;
    db.prepare(`INSERT OR IGNORE INTO app_account_devices (app_account_id, device_id, device_platform, app_version, activated_at, last_active_at)
                VALUES (?, ?, ?, ?, ?, ?)`)
      .run(accId, d.device_id, d.device_platform || 'unknown', d.app_version || '1.0.0', d.activated_at || null, d.last_active_at || null);
  }
  for (const k of (surfeo.keys || [])) {
    const accId = accountMap.get(k.app_account_id);
    if (!accId || !k.key_hash) continue;
    if (db.prepare('SELECT 1 FROM activation_keys WHERE key_hash = ?').get(k.key_hash)) continue;
    db.prepare('INSERT INTO activation_keys (app_account_id, key_hash, key_last4, status) VALUES (?, ?, ?, ?)')
      .run(accId, k.key_hash, k.key_last4 || '----', k.status || 'unused');
    result.surfeoKeys += 1;
  }

  // Unused keys of the old panel stay valid here; its server code now resolves to this panel.
  const code = String(surfeo.serverCode || '').toUpperCase().replace(/[^A-Z0-9_-]/g, '') || null;
  db.prepare('UPDATE nodes SET key_secret = ?, server_code = ? WHERE id = ?').run(surfeo.keySecret || null, code, node.id);
  if (code) {
    const master = db.prepare('SELECT api_url FROM servers WHERE is_master = 1 ORDER BY id LIMIT 1').get()
      || db.prepare('SELECT api_url FROM servers ORDER BY id LIMIT 1').get();
    if (master && !db.prepare('SELECT 1 FROM servers WHERE code = ?').get(code)) {
      db.prepare('INSERT INTO servers (code, name, api_url, is_master, is_active) VALUES (?, ?, ?, 0, 1)').run(code, node.name, master.api_url);
    }
  }
  result.serverCode = code;
}

// One-time import of an old standalone panel (sen-node.sh --convert): its resellers keep
// their username and password, its clients are attached to this server. Re-running it
// skips what already exists, so it is safe to retry.
router.post('/import', (req, res) => {
  if (req.node.retired) return res.status(410).json({ error: 'Ce serveur a été supprimé du panel : ajoutez-le de nouveau, puis relancez la commande.' });
  const body = req.body || {};
  const resellers = Array.isArray(body.resellers) ? body.resellers : [];
  const clients = Array.isArray(body.clients) ? body.clients : [];
  const crypto = require('crypto');
  const audit = require('../lib/audit');
  const result = { resellersCreated: 0, resellersMerged: 0, clientsImported: 0, clientsSkipped: 0, zivpnSkipped: 0,
    surfeoImported: 0, surfeoSkipped: 0, surfeoProfiles: 0, surfeoKeys: 0, serverCode: null };
  const surfeo = body.surfeo && typeof body.surfeo === 'object' ? body.surfeo : null;
  const resellerMap = new Map(); // old id -> master id
  // A second run (e.g. to bring Surfeo accounts) must not add the resellers' history twice.
  const alreadyImported = !!(req.node.import_done || db.prepare('SELECT 1 FROM clients WHERE node_id = ? LIMIT 1').get(req.node.id));

  try {
    db.transaction(() => {
      for (const r of resellers) {
        if (!r || !r.username || !r.password_hash) continue;
        const existing = db.prepare('SELECT id, password_hash FROM resellers WHERE username = ?').get(r.username);
        if (existing) {
          resellerMap.set(r.id, existing.id);
          // Same reseller on several old panels, maybe with a different password on each
          if (r.password_hash !== existing.password_hash) {
            db.prepare('INSERT OR IGNORE INTO reseller_alt_passwords (reseller_id, password_hash, source) VALUES (?, ?, ?)')
              .run(existing.id, r.password_hash, req.node.name);
          }
          if (r.consumed_quota_gb > 0 && !alreadyImported) {
            db.prepare('UPDATE resellers SET consumed_quota_gb = consumed_quota_gb + ? WHERE id = ?').run(r.consumed_quota_gb, existing.id);
          }
          result.resellersMerged += 1;
          continue;
        }
        const info = db.prepare(`
          INSERT INTO resellers (username, password_hash, data_quota_gb, max_users, protocols, expiry_date, status,
                                 consumed_quota_gb, quota_reset_offset_gb, max_surfeo_users, surfeo_quota_gb, surfeo_expiry_date, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(r.username, r.password_hash, r.data_quota_gb ?? null, r.max_users || 10, r.protocols || '[]',
          r.expiry_date || null, r.status || 'active', r.consumed_quota_gb || 0, r.quota_reset_offset_gb || 0,
          r.max_surfeo_users ?? 5, r.surfeo_quota_gb ?? null, r.surfeo_expiry_date || null, (r.notes || '') + ` [importé de ${req.node.name}]`);
        resellerMap.set(r.id, info.lastInsertRowid);
        result.resellersCreated += 1;
      }

      for (const c of clients) {
        if (!c || !c.identifier) continue;
        if (c.type === 'zivpn') { result.zivpnSkipped += 1; continue; }
        if (!['ssh', 'xray'].includes(c.type) || !c.secret) { result.clientsSkipped += 1; continue; }
        const resellerId = resellerMap.get(c.reseller_id);
        if (!resellerId) { result.clientsSkipped += 1; continue; }
        const dup = db.prepare('SELECT 1 FROM clients WHERE node_id = ? AND identifier = ? AND deleted = 0').get(req.node.id, c.identifier);
        if (dup) { result.clientsSkipped += 1; continue; }
        let token = c.status_token;
        if (!token || db.prepare('SELECT 1 FROM clients WHERE status_token = ?').get(token)) token = crypto.randomBytes(16).toString('hex');
        db.prepare(`
          INSERT INTO clients (reseller_id, type, identifier, protocols, max_connections, quota_gb, expiry_date, status,
                               created_at, status_token, secret, node_id, usage_bytes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), ?, ?, ?, ?)
        `).run(resellerId, c.type, c.identifier, c.protocols || '[]', c.max_connections || 1, c.quota_gb ?? null,
          c.expiry_date || null, c.status || 'active', c.created_at || null, token, c.secret, req.node.id,
          Math.max(0, parseInt(c.usage_bytes, 10) || 0));
        result.clientsImported += 1;
      }

      if (surfeo) importSurfeo(req.node, surfeo, resellerMap, result);
      db.prepare('UPDATE nodes SET import_done = 1 WHERE id = ?').run(req.node.id);
    })();
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  audit.log('system', `import (${req.node.name})`, 'node_import',
    `Import de « ${req.node.name} » : ${result.resellersCreated} revendeur(s) créé(s), ${result.resellersMerged} fusionné(s), ${result.clientsImported} client(s), ${result.surfeoImported} compte(s) Surfeo`, null);
  res.json(result);
});

module.exports = router;
