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
const audit = require('./audit');
const expiry = require('./expiry');
const nodes = require('./nodes');

const SYSTEM_ACTOR = { type: 'system', name: 'system' };
const NODE_TYPES = new Set(['ssh', 'xray']);
const GB = Math.pow(1024, 3);

function getReseller(resellerId) {
  const r = db.prepare('SELECT * FROM resellers WHERE id = ?').get(resellerId);
  if (!r) throw new Error('Reseller introuvable.');
  return r;
}

function firstNonEmpty(v) {
  return Array.isArray(v) ? (v.find((x) => x != null && String(x).trim() !== '') ?? '') : v;
}

function assertIdentifierFree(identifier) {
  const taken = db.prepare('SELECT 1 FROM clients WHERE identifier = ? AND deleted = 0').get(identifier)
    || db.prepare('SELECT 1 FROM app_accounts WHERE username = ?').get(identifier);
  if (taken) throw new Error(`L'identifiant "${identifier}" est déjà utilisé.`);
}

function createClient(resellerId, input, actor) {
  actor = actor || SYSTEM_ACTOR;
  const reseller = getReseller(resellerId);
  const type = input.type;
  const quotaGb = input.quotaGb === '' || input.quotaGb == null ? null : parseFloat(input.quotaGb);
  const protocols = [].concat(input.protocols || []);
  const maxConnections = type === 'ssh' ? (parseInt(input.maxConnections, 10) || 1) : null;

  quota.assertCanCreateClient(reseller, { quotaGb, protocols, type, maxConnections });

  let identifier;
  let secret = null;
  let nodeId = null;

  if (NODE_TYPES.has(type)) {
    identifier = String(firstNonEmpty(input.username) || '').trim();
    system.validateUsername(identifier);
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
      throw new Error(`L'utilisateur système "${identifier}" existe déjà sur ce serveur.`);
    }
    if (type === 'ssh') {
      const pwd = String(firstNonEmpty(input.password) || '').trim();
      if (pwd && pwd.length < 4) throw new Error('Mot de passe trop court (minimum 4 caractères).');
      if (pwd && /[:\s]/.test(pwd)) throw new Error('Le mot de passe ne doit contenir ni espace ni « : ».');
      secret = pwd || system.randomPassword();
    } else {
      secret = crypto.randomUUID();
    }
  } else if (type === 'zivpn') {
    const pwd = String(firstNonEmpty(input.password) || '').trim();
    if (pwd !== '') {
      if (pwd.length < 3) throw new Error('Mot de passe ZiVPN trop court (min. 3 caractères).');
      identifier = pwd;
    } else {
      identifier = system.randomPassword(12);
    }
    zivpn.addPassword(identifier, { expires: input.expiryDate || 'never', quotaGb });
    secret = identifier;
  } else {
    throw new Error('Type de client invalide.');
  }

  const typeId = input.typeId ? parseInt(input.typeId, 10) || null : null;
  const statusToken = crypto.randomBytes(16).toString('hex');
  const info = db.prepare(`
    INSERT INTO clients (reseller_id, type, identifier, protocols, max_connections, quota_gb, expiry_date,
                         status, status_token, secret, node_id, type_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
  `).run(resellerId, type, identifier, JSON.stringify(protocols), maxConnections, quotaGb,
    input.expiryDate || null, statusToken, secret, nodeId, typeId);

  audit.log(actor.type, actor.name, 'client_create',
    `Création du compte ${labelOf(type)} "${identifier}" (reseller #${resellerId})`, resellerId);

  return { id: info.lastInsertRowid, identifier, password: secret, nodeId };
}

/**
 * Reseller flow: pick a type by name, fill name / password / duration / connections.
 * The account goes to the least filled open server offering this type.
 */
function createFromType(resellerId, body, actor) {
  const types = require('./types');
  const typesDb = require('../db/database');
  const nodesLib = require('./nodes');
  const reseller = getReseller(resellerId);

  // The reseller picked a server, then one of its types.
  const typeId = parseInt(body.type_id, 10);
  const type = typeId ? types.get(typeId) : null;
  if (!type || !type.is_active) throw new Error('Type indisponible. Rechargez la page.');
  const allowed = (() => { try { return JSON.parse(reseller.allowed_types || '[]'); } catch { return []; } })();
  if (!allowed.includes(type.name)) throw new Error('Ce type n\'est pas autorisé pour ce revendeur.');
  const node = nodesLib.listWithStats().find((n) => n.id === type.node_id);
  if (!node || node.status !== 'active') throw new Error('Ce serveur n\'accepte plus de nouveaux comptes.');
  if (node.accounts >= node.max_accounts) throw new Error(`Le serveur « ${node.name} » est plein. Choisissez-en un autre.`);

  let expiryDate = body.expiryDate || null;
  const days = parseInt(body.duration_days, 10);
  if (days > 0) {
    const d = new Date(Date.now() + days * 86400000);
    const p = (n) => String(n).padStart(2, '0');
    expiryDate = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  return createClient(resellerId, {
    type: types.KINDS[type.kind].clientType,
    username: body.username,
    password: body.password,
    maxConnections: body.maxConnections,
    quotaGb: body.quotaGb,
    expiryDate,
    protocols: [],
    typeId: type.id,
    nodeId: node.id
  }, actor);
}

function labelOf(type) {
  return type === 'xray' ? 'V2RAY' : type.toUpperCase();
}

function bankUsage(client) {
  const usageGb = clientUsageGb(client) || 0;
  if (usageGb > 0) {
    db.prepare('UPDATE resellers SET consumed_quota_gb = consumed_quota_gb + ? WHERE id = ?').run(usageGb, client.reseller_id);
  }
  return usageGb;
}

function getClient(clientId) {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(clientId);
  if (!client) throw new Error('Client introuvable.');
  return client;
}

function deleteClient(clientId, actor) {
  actor = actor || SYSTEM_ACTOR;
  const client = getClient(clientId);
  // Banked into the reseller's permanent consumed total, like before.
  const usageGb = bankUsage(client);

  if (client.type === 'zivpn') zivpn.removePassword(client.identifier);
  else if (!client.node_id && client.type === 'ssh') system.deleteSshUser(client.identifier);
  // node accounts: the agent removes the system user / V2Ray entry at its next sync

  db.prepare("UPDATE clients SET deleted = 1, deleted_at = datetime('now'), status = 'deleted', usage_at_deletion_gb = ?, online = 0 WHERE id = ?")
    .run(usageGb, clientId);

  audit.log(actor.type, actor.name, 'client_delete',
    `Suppression du compte ${labelOf(client.type)} "${client.identifier}"` +
    (usageGb > 0 ? ` (${usageGb.toFixed(3)} Go consommés conservés dans le total du reseller)` : ''),
    client.reseller_id);
}

function resetClientUsage(clientId, actor) {
  actor = actor || SYSTEM_ACTOR;
  const client = getClient(clientId);
  if (!NODE_TYPES.has(client.type)) {
    throw new Error('La remise à zéro n\'est disponible que pour les comptes SSH et V2Ray.');
  }
  const usageGb = bankUsage(client);
  db.prepare('UPDATE clients SET usage_bytes = 0 WHERE id = ?').run(client.id);
  if (client.status === 'locked_expired' && !expiry.isExpired(client.expiry_date)) {
    db.prepare("UPDATE clients SET status = 'active' WHERE id = ?").run(client.id);
  }
  audit.log(actor.type, actor.name, 'client_reset_usage',
    `Consommation remise à zéro pour "${client.identifier}"` +
    (usageGb > 0 ? ` (${usageGb.toFixed(3)} Go conservés dans le total du reseller)` : ''),
    client.reseller_id);
}

function editClient(clientId, input, actor) {
  actor = actor || SYSTEM_ACTOR;
  const client = getClient(clientId);

  const newQuotaGb = input.quotaGb === '' || input.quotaGb == null ? null : parseFloat(input.quotaGb);
  const newExpiry = input.expiryDate || null;
  const newMaxConn = input.maxConnections != null && input.maxConnections !== '' ? parseInt(input.maxConnections, 10) : client.max_connections;

  if (client.type === 'ssh' && newMaxConn > (client.max_connections || 0)) {
    quota.assertConnectionsWithinLimit(getReseller(client.reseller_id), newMaxConn, client.id);
  }
  if (client.type === 'zivpn') {
    zivpn.editMeta(client.identifier, { expires: newExpiry || 'never', quotaGb: newQuotaGb });
  }

  const usageGb = clientUsageGb(client);
  const stillExpired = expiry.isExpired(newExpiry) || (newQuotaGb != null && usageGb != null && usageGb >= newQuotaGb);
  let newStatus = client.status;
  let reactivated = false;
  if (client.status === 'locked_expired' && !stillExpired) {
    if (client.type === 'zivpn') zivpn.unlockPassword(client.identifier);
    newStatus = 'active';
    reactivated = true;
  }

  db.prepare('UPDATE clients SET quota_gb = ?, expiry_date = ?, max_connections = ?, status = ? WHERE id = ?')
    .run(newQuotaGb, newExpiry, newMaxConn, newStatus, clientId);

  audit.log(actor.type, actor.name, 'client_edit',
    `Modification du compte ${labelOf(client.type)} "${client.identifier}"` + (reactivated ? ' (réactivé après renouvellement)' : ''),
    client.reseller_id);
}

function lockClient(clientId, actor) {
  actor = actor || SYSTEM_ACTOR;
  const client = getClient(clientId);
  if (client.type === 'zivpn') zivpn.lockPassword(client.identifier);
  else if (!client.node_id && client.type === 'ssh') system.lockSshUser(client.identifier);
  db.prepare("UPDATE clients SET status = 'locked_manual' WHERE id = ?").run(clientId);
  audit.log(actor.type, actor.name, 'client_lock', `Verrouillage du compte ${labelOf(client.type)} "${client.identifier}"`, client.reseller_id);
}

function unlockClient(clientId, actor) {
  actor = actor || SYSTEM_ACTOR;
  const client = getClient(clientId);
  if (client.type === 'zivpn') zivpn.unlockPassword(client.identifier);
  else if (!client.node_id && client.type === 'ssh') system.unlockSshUser(client.identifier);
  db.prepare("UPDATE clients SET status = 'active' WHERE id = ?").run(clientId);
  audit.log(actor.type, actor.name, 'client_unlock', `Déverrouillage du compte ${labelOf(client.type)} "${client.identifier}"`, client.reseller_id);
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
    if (pwd && pwd.length < 4) throw new Error('Mot de passe trop court (minimum 4 caractères).');
    if (pwd && /[:\s]/.test(pwd)) throw new Error('Le mot de passe ne doit contenir ni espace ni « : ».');
    finalPassword = pwd || system.randomPassword();
    if (!client.node_id) system.changeSshPassword(client.identifier, finalPassword);
    db.prepare('UPDATE clients SET secret = ? WHERE id = ?').run(finalPassword, clientId);
  } else if (client.type === 'xray') {
    finalPassword = crypto.randomUUID();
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
    `Mot de passe changé pour le compte ${labelOf(client.type)} "${client.identifier}"`, client.reseller_id);
  return finalPassword;
}

function clientUsageGb(client) {
  if (NODE_TYPES.has(client.type)) {
    if (client.node_id) return (client.usage_bytes || 0) / GB;
    return system.readSshUsageBytes(client.identifier) / GB;
  }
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
  lockClient,
  unlockClient,
  clientUsageGb,
  getReseller,
  getDeletedClients,
  getClientPassword,
  changeClientPassword
};
