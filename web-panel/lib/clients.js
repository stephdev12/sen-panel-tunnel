// Client accounts.
//
// SSH and V2Ray accounts follow the multi-server model: the panel only records the wanted
// state (server, password/UUID, active or locked) and the agent of that server applies it
// within ~30 s; traffic comes back from the agents into clients.usage_bytes.
// ZiVPN accounts stay local to the master (legacy behaviour).
const crypto = require('crypto');
const db = require('../db/database');
const system = require('./system');
const zivpn = require('./zivpn');
const quota = require('./quota');
const offers = require('./offers');
const audit = require('./audit');
const expiry = require('./expiry');
const nodes = require('./nodes');
const input_ = require('./input');

const SYSTEM_ACTOR = { type: 'system', name: 'system' };
const NODE_TYPES = new Set(['ssh', 'xray']);
const GB = Math.pow(1024, 3);

function getReseller(resellerId) {
  const r = db.prepare('SELECT * FROM resellers WHERE id = ?').get(resellerId);
  if (!r) throw new Error('Revendeur introuvable.');
  return r;
}

function firstNonEmpty(v) {
  return Array.isArray(v) ? (v.find((x) => x != null && String(x).trim() !== '') ?? '') : v;
}

function assertIdentifierFree(identifier) {
  // casse ignorée : pour Xray « Aicha » et « aicha » sont le même utilisateur
  const taken = db.prepare('SELECT 1 FROM clients WHERE identifier = ? COLLATE NOCASE AND deleted = 0').get(identifier)
    || db.prepare('SELECT 1 FROM app_accounts WHERE username = ? COLLATE NOCASE').get(identifier);
  if (taken) throw new Error(`Le nom « ${identifier} » est déjà utilisé.`);
}

/** UUID choisi par le revendeur ; vide = tiré au hasard. */
function readUuid(v, clientId = 0) {
  const s = String(firstNonEmpty(v) || '').trim().toLowerCase();
  if (!s) return crypto.randomUUID();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)) throw new Error('UUID invalide. Laissez vide : il est créé tout seul.');
  const taken = db.prepare('SELECT 1 FROM clients WHERE secret = ? AND deleted = 0 AND id != ?').get(s, clientId)
    || db.prepare('SELECT 1 FROM app_accounts WHERE v2ray_uuid = ?').get(s);
  if (taken) throw new Error('Cet UUID sert déjà à un autre compte. Laissez vide : il est créé tout seul.');
  return s;
}

/** Host WebSocket donné par le revendeur (en modification, vide = celui du type). Le chemin vient toujours du type. */
function readWsHost(body, required) {
  if (!input_.blank(body.ws_host)) return require('./relays').cleanRelayHost(body.ws_host);
  if (required) throw new Error('Indiquez le host WebSocket.');
  return null;
}

function createClient(resellerId, input, actor) {
  actor = actor || SYSTEM_ACTOR;
  const reseller = getReseller(resellerId);
  const type = input.type;
  const quotaGb = input_.quotaGb(input.quotaGb);
  const expiryDate = input_.date(input.expiryDate);
  const protocols = [].concat(input.protocols || []);
  // V2Ray : nombre d'appareils attendu (vide = non précisé), il sert à signaler un compte partagé
  const maxConnections = type === 'zivpn' ? null
    : input_.int(input.maxConnections, { def: type === 'ssh' ? 1 : null, min: 1, max: 1000, label: 'Nombre d\'appareils' });

  const typeId = input.typeId ? parseInt(input.typeId, 10) || null : null;
  quota.assertCanCreateClient(reseller, { quotaGb, protocols, type, maxConnections, typeId });

  let identifier;
  let secret = null;
  let nodeId = null;

  if (NODE_TYPES.has(type)) {
    identifier = String(firstNonEmpty(input.username) || '').trim();
    system.validateUsername(identifier);
    system.assertNotReserved(identifier);
    assertIdentifierFree(identifier);
    let node;
    if (input.nodeId) {
      node = nodes.listWithStats().find((n) => n.id === Number(input.nodeId));
      if (!node || node.status !== 'active') throw new Error('Serveur indisponible pour de nouveaux comptes.');
    } else {
      node = nodes.pickNodeForNewAccount();
    }
    nodeId = node.id;
    if (node.is_local && system.sshUserExistsOnSystem(identifier)) {
      throw new Error(`Le nom « ${identifier} » est déjà pris sur ce serveur.`);
    }
    if (type === 'ssh') {
      const pwd = String(firstNonEmpty(input.password) || '').trim();
      secret = pwd ? system.checkTunnelPassword(pwd) : system.randomPassword();
    } else {
      secret = readUuid(input.uuid);
    }
  } else if (type === 'zivpn') {
    const pwd = String(firstNonEmpty(input.password) || '').trim();
    if (pwd !== '') {
      if (pwd.length < 3) throw new Error('Mot de passe ZiVPN trop court (min. 3 caractères).');
      identifier = pwd;
    } else {
      identifier = system.randomPassword(12);
    }
    zivpn.addPassword(identifier, { expires: expiryDate || 'never', quotaGb });
    secret = identifier;
  } else {
    throw new Error('Type de client invalide.');
  }

  const statusToken = crypto.randomBytes(16).toString('hex');
  const info = db.prepare(`
    INSERT INTO clients (reseller_id, type, identifier, protocols, max_connections, quota_gb, expiry_date,
                         status, status_token, secret, node_id, type_id, ws_host)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
  `).run(resellerId, type, identifier, JSON.stringify(protocols), maxConnections, quotaGb,
    expiryDate, statusToken, secret, nodeId, typeId, input.wsHost || null);

  audit.log(actor.type, actor.name, 'client_create',
    `Client « ${identifier} » créé (${labelOf(type)})`, resellerId);

  return { id: info.lastInsertRowid, identifier, password: secret, nodeId };
}

/**
 * Reseller flow: pick a type by name, fill name / password / duration / connections.
 * The account goes to the least filled open server offering this type.
 */
function createFromType(resellerId, body, actor) {
  const types = require('./types');
  const nodesLib = require('./nodes');
  const reseller = getReseller(resellerId);
  if (!reseller.node_id) throw new Error('Aucun serveur attribué à ce revendeur. L\'administrateur doit en définir un.');

  // The server is the reseller's assigned one; he only chose a type on it.
  const typeId = parseInt(body.type_id, 10);
  const type = typeId ? types.get(typeId) : null;
  if (!type || !type.is_active || type.node_id !== reseller.node_id) throw new Error('Type indisponible. Rechargez la page.');
  const node = nodesLib.listWithStats().find((n) => n.id === reseller.node_id);
  if (!node || node.status !== 'active') throw new Error('Votre serveur n\'accepte plus de nouveaux comptes. Contactez l\'administrateur.');
  if (node.accounts >= node.max_accounts) throw new Error('Votre serveur est plein. Contactez l\'administrateur.');

  const asks = type.kind.startsWith('v2ray') && type.v2.ask === '1';
  // duration_days : 0 ou vide = la date choisie (vide = sans fin)
  const days = input_.int(body.duration_days, { def: 0, min: 0, max: 3650, label: 'Durée' });
  const expiryDate = days > 0 ? input_.extend(null, days) : input_.date(body.expiryDate);
  return createClient(resellerId, {
    type: types.KINDS[type.kind].clientType,
    username: body.username,
    password: body.password,
    maxConnections: body.maxConnections,
    quotaGb: body.quotaGb,
    expiryDate,
    protocols: [],
    uuid: asks ? body.uuid : null,
    wsHost: asks ? readWsHost(body, true) : null,
    typeId: type.id,
    nodeId: node.id
  }, actor);
}

function labelOf(type) {
  return type === 'xray' ? 'V2RAY' : type.toUpperCase();
}

function bankUsage(client, usageGb = clientUsageGb(client) || 0) {
  if (usageGb > 0) {
    db.prepare('UPDATE resellers SET consumed_quota_gb = consumed_quota_gb + ? WHERE id = ?').run(usageGb, client.reseller_id);
    offers.bank(client.reseller_id, offers.nameOf(client), usageGb);
  }
  return usageGb;
}

/** Client existant et non supprimé (un double clic sur « Supprimer » comptait la consommation deux fois). */
function getClient(clientId) {
  const client = db.prepare('SELECT * FROM clients WHERE id = ? AND deleted = 0').get(clientId);
  if (!client) throw new Error('Client introuvable ou déjà supprimé.');
  return client;
}

/** État voulu d'un client d'après sa date et son quota (sans tenir compte du revendeur). */
function ownStatus(client) {
  if (expiry.isExpired(client.expiry_date)) return 'locked_expired';
  const used = clientUsageGb(client);
  if (client.quota_gb > 0 && used != null && used >= client.quota_gb) return 'locked_expired';
  return 'active';
}

/** Change l'état d'un client ; sur un serveur, l'agent l'applique à sa prochaine synchro. */
function setStatus(client, status) {
  if (client.status === status) return;
  const wasActive = client.status === 'active';
  const isActive = status === 'active';
  if (wasActive !== isActive) {
    if (client.type === 'zivpn') (isActive ? zivpn.unlockPassword : zivpn.lockPassword)(client.identifier);
    else if (!client.node_id && client.type === 'ssh') (isActive ? system.unlockSshUser : system.lockSshUser)(client.identifier);
  }
  db.prepare(`UPDATE clients SET status = ?${isActive ? '' : ', online = 0'} WHERE id = ?`).run(status, client.id);
  client.status = status;
}

/** État après un renouvellement ou une remise à zéro (un verrou posé à la main reste en place). */
function refreshStatus(clientId) {
  const client = getClient(clientId);
  if (client.status === 'locked_manual') return client.status;
  let want = ownStatus(client);
  const reseller = getReseller(client.reseller_id);
  if (want === 'active' && (reseller.status !== 'active' || offers.blocker(reseller)(client))) want = 'locked_reseller';
  setStatus(client, want);
  return want;
}

function deleteClient(clientId, actor) {
  actor = actor || SYSTEM_ACTOR;
  const client = getClient(clientId);
  const usageGb = clientUsageGb(client) || 0;
  // node accounts: the agent removes the system user / V2Ray entry at its next sync
  if (client.type === 'zivpn') zivpn.removePassword(client.identifier);
  else if (!client.node_id && client.type === 'ssh') system.deleteSshUser(client.identifier);
  db.transaction(() => {
    const r = db.prepare("UPDATE clients SET deleted = 1, deleted_at = datetime('now'), status = 'deleted', usage_at_deletion_gb = ?, online = 0 WHERE id = ? AND deleted = 0")
      .run(usageGb, client.id);
    if (!r.changes) return;
    // gardé dans le total du revendeur et dans celui de son type
    bankUsage(client, usageGb);
    nodes.forwardUsage(client.node_id, client.identifier, 'client', null, client.reseller_id, offers.nameOf(client));
  })();

  audit.log(actor.type, actor.name, 'client_delete',
    `Client « ${client.identifier} » supprimé` + (usageGb > 0 ? ` (${usageGb.toFixed(1)} Go gardés dans le total du revendeur)` : ''),
    client.reseller_id);
}

/** Compteur à zéro ; ce qui a été consommé reste compté dans l'enveloppe du revendeur. */
function zeroUsage(client) {
  if (!NODE_TYPES.has(client.type)) throw new Error('Remise à zéro possible seulement pour les comptes SSH et V2Ray.');
  let usageGb = 0;
  db.transaction(() => {
    const fresh = getClient(client.id);
    usageGb = bankUsage(fresh);
    db.prepare('UPDATE clients SET usage_bytes = 0 WHERE id = ?').run(client.id);
    db.prepare("UPDATE push_subscriptions SET notified_low = 0, notified_empty = 0 WHERE owner_kind = 'client' AND owner_id = ?").run(client.id);
  })();
  if (!client.node_id && client.type === 'ssh') system.resetSshUsage(client.identifier);
  return usageGb;
}

function resetClientUsage(clientId, actor) {
  actor = actor || SYSTEM_ACTOR;
  const client = getClient(clientId);
  const usageGb = zeroUsage(client);
  refreshStatus(client.id);
  audit.log(actor.type, actor.name, 'client_reset_usage',
    `Consommation de « ${client.identifier} » remise à zéro` +
    (usageGb > 0 ? ` (${usageGb.toFixed(1)} Go gardés dans le total du revendeur)` : ''),
    client.reseller_id);
}

/** Renouvelle un client : +N jours (ajoutés à ce qu'il lui reste) et, au choix, compteur à zéro. */
function renewClient(clientId, { days, resetUsage }, actor) {
  actor = actor || SYSTEM_ACTOR;
  const client = getClient(clientId);
  const reseller = getReseller(client.reseller_id);
  if (reseller.status !== 'active') throw new Error('Ce compte revendeur est en pause : renouvellement impossible.');
  const n = input_.int(days, { def: 30, min: 1, max: 3650, label: 'Durée' });
  quota.assertClientFits(reseller, client, client.quota_gb, { alreadyUsedGb: resetUsage ? 0 : clientUsageGb(client) || 0 });
  const end = input_.extend(client.expiry_date, n);
  if (resetUsage && NODE_TYPES.has(client.type)) zeroUsage(client);
  db.prepare('UPDATE clients SET expiry_date = ? WHERE id = ?').run(end, client.id);
  if (client.type === 'zivpn') zivpn.editMeta(client.identifier, { expires: end, quotaGb: client.quota_gb });
  else if (!client.node_id && client.type === 'ssh') system.renewSshUser(client.identifier, end, client.max_connections, client.quota_gb);
  refreshStatus(client.id);
  audit.log(actor.type, actor.name, 'client_renew',
    `Client « ${client.identifier} » renouvelé de ${n} jour(s)` + (resetUsage ? ', compteur remis à zéro' : ''), client.reseller_id);
  return { identifier: client.identifier, end };
}

function editClient(clientId, body, actor) {
  actor = actor || SYSTEM_ACTOR;
  const client = getClient(clientId);
  const newQuotaGb = input_.quotaGb(body.quotaGb);
  const newExpiry = input_.date(body.expiryDate);
  const newMaxConn = input_.int(body.maxConnections, { def: client.max_connections, min: 1, max: 1000, label: 'Nombre d\'appareils' });
  const reseller = getReseller(client.reseller_id);

  if (client.type === 'ssh' && newMaxConn > (client.max_connections || 0)) {
    quota.assertConnectionsWithinLimit(reseller, newMaxConn, client.id);
  }
  // Une hausse du quota doit tenir dans ce qu'il reste au revendeur (une baisse est toujours permise)
  if (newQuotaGb != null && client.quota_gb > 0 && newQuotaGb > client.quota_gb) {
    quota.assertClientFits(reseller, client, newQuotaGb, { alreadyUsedGb: clientUsageGb(client) || 0 });
  }

  // Host : présent seulement dans le formulaire d'un client V2Ray qui a les siens
  const wsHost = client.type === 'xray' && body.ws_host !== undefined ? readWsHost(body) : client.ws_host;

  db.prepare('UPDATE clients SET quota_gb = ?, expiry_date = ?, max_connections = ?, ws_host = ? WHERE id = ?')
    .run(newQuotaGb, newExpiry, newMaxConn, wsHost, client.id);
  if (client.type === 'zivpn') zivpn.editMeta(client.identifier, { expires: newExpiry || 'never', quotaGb: newQuotaGb });
  else if (!client.node_id && client.type === 'ssh') system.renewSshUser(client.identifier, newExpiry, newMaxConn, newQuotaGb || 0);

  const before = client.status;
  const after = refreshStatus(client.id);
  audit.log(actor.type, actor.name, 'client_edit',
    `Client « ${client.identifier} » modifié` + (before !== 'active' && after === 'active' ? ' (remis en service)' : ''),
    client.reseller_id);
}

/** Pourquoi un client est en pause avec son revendeur. */
function pauseReason(client) {
  const r = getReseller(client.reseller_id);
  const why = r.status === 'active' ? offers.blocker(r)(client) : null;
  if (!why) return 'En pause parce que le compte du revendeur est en pause. Il reviendra tout seul.';
  return `En pause : « ${why.name} » est ${why.reason === 'expired' ? 'arrivé à sa date de fin' : 'épuisé'} ${why.parent ? 'chez le sous-admin' : 'dans l\'offre du revendeur'}. Il reviendra tout seul après la recharge.`;
}

/** Bouton « Mettre en pause / Réactiver ». Retourne le nouvel état. */
function toggleLock(clientId, actor) {
  actor = actor || SYSTEM_ACTOR;
  const client = getClient(clientId);
  if (client.status === 'locked_expired') throw new Error(`« ${client.identifier} » est arrivé à sa fin (date ou quota) : renouvelez-le pour le remettre en service.`);
  if (client.status === 'locked_reseller') throw new Error(pauseReason(client));
  if (client.status === 'active') {
    setStatus(client, 'locked_manual');
    audit.log(actor.type, actor.name, 'client_lock', `Client « ${client.identifier} » mis en pause`, client.reseller_id);
    return 'locked_manual';
  }
  db.prepare("UPDATE clients SET status = 'locked_reseller' WHERE id = ?").run(client.id); // verrou manuel levé
  const now = refreshStatus(client.id);
  audit.log(actor.type, actor.name, 'client_unlock', `Client « ${client.identifier} » réactivé`, client.reseller_id);
  return now;
}

/** Blocage automatique (fin de validité ou quota). Retourne true si l'état a changé. */
function enforceClient(client) {
  if (client.status !== 'active') return false;
  if (ownStatus(client) === 'active') return false;
  const expired = expiry.isExpired(client.expiry_date);
  setStatus(client, 'locked_expired');
  audit.log('system', expired ? 'système (expiration)' : 'système (quota)', expired ? 'client_lock_expired' : 'client_lock_quota',
    expired ? `Client « ${client.identifier} » arrivé à sa date de fin : accès coupé`
      : `Client « ${client.identifier} » a consommé ses ${client.quota_gb} Go : accès coupé`, client.reseller_id);
  return true;
}

function getClientPassword(client) {
  if (client.secret) return client.secret;
  if (client.type === 'ssh') return system.getSshPassword(client.identifier);
  if (client.type === 'zivpn') return client.identifier;
  return null;
}

function changeClientPassword(clientId, newPassword, actor) {
  actor = actor || SYSTEM_ACTOR;
  const client = getClient(clientId);
  let finalPassword;
  if (client.type === 'ssh') {
    const pwd = String(newPassword || '').trim();
    finalPassword = pwd ? system.checkTunnelPassword(pwd) : system.randomPassword();
    if (!client.node_id) system.changeSshPassword(client.identifier, finalPassword);
    db.prepare('UPDATE clients SET secret = ? WHERE id = ?').run(finalPassword, clientId);
  } else if (client.type === 'xray') {
    finalPassword = readUuid(newPassword, clientId);
    db.prepare('UPDATE clients SET secret = ? WHERE id = ?').run(finalPassword, clientId);
  } else if (client.type === 'zivpn') {
    if (!newPassword || newPassword.length < 3) throw new Error('Mot de passe ZiVPN trop court (min. 3 caractères).');
    zivpn.renamePassword(client.identifier, newPassword);
    db.prepare('UPDATE clients SET identifier = ?, secret = ? WHERE id = ?').run(newPassword, newPassword, clientId);
    finalPassword = newPassword;
  } else {
    throw new Error('Type de client invalide.');
  }
  audit.log(actor.type, actor.name, 'client_password_change',
    `Mot de passe de « ${client.identifier} » changé`, client.reseller_id);
  return finalPassword;
}

function clientUsageGb(client) {
  if (NODE_TYPES.has(client.type)) return require('./usage').clientBytes(client) / GB;
  return null;
}

function getDeletedClients(resellerId) {
  return db.prepare('SELECT * FROM clients WHERE reseller_id = ? AND deleted = 1 ORDER BY deleted_at DESC').all(resellerId);
}

module.exports = {
  createClient,
  createFromType,
  deleteClient,
  resetClientUsage,
  editClient,
  renewClient,
  toggleLock,
  pauseReason,
  setStatus,
  ownStatus,
  refreshStatus,
  enforceClient,
  getClient,
  clientUsageGb,
  getReseller,
  getDeletedClients,
  getClientPassword,
  changeClientPassword
};
