// Surfeo accounts in the multi-server model.
//
// An app account with node_id lives on that tunnel server: its SSH user is created,
// locked (state) and deleted by the server's sen-agent from /api/node/v1/state.
// Only legacy accounts without node_id are handled on this machine (lib/system).
const db = require('../db/database');
const system = require('./system');

function isLocal(acc) { return !acc || !acc.node_id; }

/** Same name already used on that server (client or Surfeo account)? */
function assertNameFree(username, nodeId) {
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{2,31}$/.test(username || '')) {
    throw new Error('Nom invalide : 3 à 32 caractères, lettres, chiffres, - ou _, commence par une lettre.');
  }
  if (!nodeId) {
    if (system.sshUserExistsOnSystem(username)) throw new Error(`L'utilisateur système "${username}" existe déjà.`);
    return;
  }
  const taken = db.prepare('SELECT 1 FROM clients WHERE node_id = ? AND identifier = ? AND deleted = 0').get(nodeId, username)
    || db.prepare('SELECT 1 FROM app_accounts WHERE node_id = ? AND username = ?').get(nodeId, username);
  if (taken) throw new Error(`Le nom "${username}" est déjà utilisé sur ce serveur.`);
  const node = db.prepare('SELECT is_local FROM nodes WHERE id = ?').get(nodeId);
  if (node && node.is_local && system.sshUserExistsOnSystem(username)) {
    throw new Error(`L'utilisateur système "${username}" existe déjà.`);
  }
}

/** Runs fn (a lib/system call) only for accounts handled on this machine. */
function local(acc, fn) {
  if (isLocal(acc)) { try { fn(); } catch (e) { console.error('Surfeo local', acc && acc.username, e.message); } }
}

module.exports = { isLocal, assertNameFree, local };
