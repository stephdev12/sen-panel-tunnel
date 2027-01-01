// Consommation, appareils en ligne et limites d'un revendeur.
// Partout : quota vide ou 0 = illimité.
const db = require('../db/database');
const format = require('./format');

const GB = Math.pow(1024, 3);
const hasQuota = (gb) => gb != null && Number(gb) > 0;

function getActiveClients(resellerId) {
  return db.prepare('SELECT * FROM clients WHERE reseller_id = ? AND deleted = 0').all(resellerId);
}

function getAllocatedQuotaSum(resellerId) {
  return db.prepare(
    'SELECT COALESCE(SUM(quota_gb), 0) AS total FROM clients WHERE reseller_id = ? AND deleted = 0 AND quota_gb IS NOT NULL'
  ).get(resellerId).total;
}

// Somme des connexions simultanées allouées aux clients SSH
function getAllocatedConnectionsSum(resellerId, excludeClientId) {
  return db.prepare(
    `SELECT COALESCE(SUM(max_connections), 0) AS total FROM clients
     WHERE reseller_id = ? AND deleted = 0 AND type = 'ssh' AND id != ?`
  ).get(resellerId, excludeClientId || -1).total;
}

/**
 * Appareils connectés d'un client.
 *  - serveur muet depuis 2 min : 0 (avant, le dernier chiffre connu restait affiché)
 *  - SSH : borné à sa limite, le serveur coupe lui-même la connexion en trop
 *  - V2Ray : chiffre réel (adresses IP distinctes), `over` signale un partage de compte
 */
function devicesOf(client, { liveNodes, localCounts } = {}) {
  const live = liveNodes || require('./nodes').liveNodeIds();
  let n = 0;
  if (client.node_id) n = live.has(client.node_id) ? (client.online || 0) : 0;
  else if (client.type === 'ssh') n = (localCounts ? localCounts() : require('./system').getOnlineSshCounts()).get(client.identifier) || 0;
  const max = client.max_connections || 0;
  if (client.type === 'ssh') return { online: max ? Math.min(n, max) : n, over: false };
  return { online: n, over: max > 0 && n > max };
}

function getResellerStats(reseller) {
  const active = getActiveClients(reseller.id);
  const usage = require('./usage');
  const liveNodes = require('./nodes').liveNodeIds();
  let counts = null;
  const localCounts = () => (counts || (counts = require('./system').getOnlineSshCounts()));

  let consumedActiveGb = 0;
  let onlineTotal = 0;
  let onlineAccounts = 0;
  let lockedCount = 0;
  let expiredCount = 0;

  const clientsWithLive = active.map((c) => {
    const usageGb = c.type === 'ssh' || c.type === 'xray' ? usage.clientBytes(c) / GB : null;
    if (usageGb != null) consumedActiveGb += usageGb;
    const d = devicesOf(c, { liveNodes, localCounts });
    onlineTotal += d.online;
    if (d.online) onlineAccounts += 1;
    if (c.status !== 'active') lockedCount += 1;
    if (c.status === 'locked_expired') expiredCount += 1;
    return { ...c, _online: d.online, _over: d.over, usageGb };
  });

  // Consommation réelle totale du revendeur pour les clients simples UNIQUEMENT
  const consumedTotalGb = Math.max(0, consumedActiveGb + (reseller.consumed_quota_gb || 0) - (reseller.quota_reset_offset_gb || 0));

  // Décompte strictement séparé pour les comptes Surfeo (app_accounts)
  let surfeoActiveGb = 0;
  let surfeoOnline = 0;
  const appAccounts = db.prepare('SELECT * FROM app_accounts WHERE reseller_id = ?').all(reseller.id);
  for (const a of appAccounts) {
    surfeoActiveGb += usage.appBytes(a) / GB;
    surfeoOnline += require('./surfeo').onlineDevices(a, liveNodes);
  }
  const surfeoConsumedTotalGb = Math.max(
    0, surfeoActiveGb + (reseller.surfeo_consumed_quota_gb || 0) - (reseller.surfeo_quota_reset_offset_gb || 0));

  // Un sous-admin partage son enveloppe avec ses revendeurs
  let envelopeGb = consumedTotalGb;
  let surfeoEnvelopeGb = surfeoConsumedTotalGb;
  if (reseller.is_subadmin) {
    envelopeGb += reseller.children_consumed_gb || 0;
    surfeoEnvelopeGb += reseller.children_surfeo_consumed_gb || 0;
    for (const child of db.prepare('SELECT * FROM resellers WHERE parent_id = ?').all(reseller.id)) {
      const st = getResellerStats({ ...child, is_subadmin: 0 });
      envelopeGb += st.consumedTotalGb;
      surfeoEnvelopeGb += st.surfeoConsumedTotalGb;
    }
  }

  return {
    activeClientCount: active.length,
    onlineClientCount: onlineTotal,
    onlineAccountCount: onlineAccounts,
    lockedClientCount: lockedCount,
    expiredClientCount: expiredCount,
    allocatedQuotaGb: getAllocatedQuotaSum(reseller.id),
    consumedByDeletedGb: reseller.consumed_quota_gb || 0,
    consumedTotalGb,
    envelopeConsumedGb: envelopeGb,
    remainingRealGb: hasQuota(reseller.data_quota_gb) ? Math.max(0, reseller.data_quota_gb - envelopeGb) : null,
    totalCommittedGb: consumedTotalGb,
    allocatedConnections: getAllocatedConnectionsSum(reseller.id),
    clients: clientsWithLive,
    surfeoAccountCount: appAccounts.length,
    surfeoOnlineCount: surfeoOnline,
    surfeoConsumedTotalGb,
    surfeoEnvelopeConsumedGb: surfeoEnvelopeGb,
    surfeoRemainingGb: hasQuota(reseller.surfeo_quota_gb) ? Math.max(0, reseller.surfeo_quota_gb - surfeoEnvelopeGb) : null
  };
}

/** Consommation qui compte contre le quota : la sienne, plus celle de ses revendeurs (sous-admin). */
function envelope(reseller) {
  const st = getResellerStats(reseller);
  return { consumedGb: st.envelopeConsumedGb, surfeoGb: st.surfeoEnvelopeConsumedGb, stats: st };
}

// Vérifie que la somme des connexions simultanées ne dépasse pas max_users
function assertConnectionsWithinLimit(reseller, maxConnections, excludeClientId) {
  const already = getAllocatedConnectionsSum(reseller.id, excludeClientId);
  if (already + (maxConnections || 0) > reseller.max_users) {
    const remaining = Math.max(0, reseller.max_users - already);
    throw new Error(`Votre offre permet ${reseller.max_users} appareil(s) en tout pour vos clients SSH. Il vous en reste ${remaining} à attribuer.`);
  }
}

/** Le quota demandé tient-il dans ce qui reste au revendeur ? alreadyUsedGb : déjà consommé par ce client. */
function assertQuotaFits(reseller, requestedGb, { alreadyUsedGb = 0, stats = null } = {}) {
  if (!hasQuota(reseller.data_quota_gb)) return;
  const st = stats || getResellerStats(reseller);
  if (st.remainingRealGb <= 0) {
    throw new Error(`Votre enveloppe de ${reseller.data_quota_gb} Go est entièrement consommée. Contactez votre administrateur pour recharger.`);
  }
  const toCome = Math.max(0, (requestedGb || 0) - alreadyUsedGb);
  if (hasQuota(requestedGb) && toCome > st.remainingRealGb + 1e-6) {
    throw new Error(`Il vous reste ${format.formatDataSize(st.remainingRealGb, 'fr')} : ce quota est trop grand.`);
  }
}

// Vérifie si le revendeur a le droit de créer ce client selon son quota réel
function assertCanCreateClient(reseller, { quotaGb, protocols, maxConnections, type }) {
  if (reseller.status !== 'active') throw new Error('Ce compte revendeur est en pause : création impossible.');
  const stats = getResellerStats(reseller);
  if (stats.activeClientCount >= reseller.max_users) {
    throw new Error(`Limite atteinte : ${reseller.max_users} client(s) au maximum.`);
  }
  const allowedProtocols = JSON.parse(reseller.protocols || '[]');
  for (const p of protocols || []) {
    if (!allowedProtocols.includes(p)) throw new Error(`Protocole non autorisé pour votre compte : ${p}`);
  }
  if (type === 'ssh') assertConnectionsWithinLimit(reseller, maxConnections);
  assertQuotaFits(reseller, quotaGb, { stats });
}

/** Le quota Surfeo demandé tient-il dans l'enveloppe Surfeo du revendeur ? */
function assertSurfeoQuotaFits(reseller, requestedGb, { alreadyUsedGb = 0, stats = null } = {}) {
  if (!hasQuota(reseller.surfeo_quota_gb)) return;
  const st = stats || getResellerStats(reseller);
  if (st.surfeoRemainingGb <= 0) {
    throw new Error(`Votre enveloppe Surfeo de ${reseller.surfeo_quota_gb} Go est entièrement consommée.`);
  }
  const toCome = Math.max(0, (requestedGb || 0) - alreadyUsedGb);
  if (hasQuota(requestedGb) && toCome > st.surfeoRemainingGb + 1e-6) {
    throw new Error(`Il vous reste ${format.formatDataSize(st.surfeoRemainingGb, 'fr')} pour Surfeo : ce quota est trop grand.`);
  }
}

/**
 * Création d'un compte Surfeo : utilise UNIQUEMENT les limites Surfeo (max_surfeo_users et
 * surfeo_quota_gb), jamais le quota des clients simples (data_quota_gb).
 */
function assertCanCreateSurfeoAccount(reseller, requestedQuotaGb) {
  if (reseller.status !== 'active') throw new Error('Ce compte revendeur est en pause : création impossible.');
  const stats = getResellerStats(reseller);
  const maxSurfeo = reseller.max_surfeo_users != null ? reseller.max_surfeo_users : 5;
  if (stats.surfeoAccountCount >= maxSurfeo) {
    throw new Error(maxSurfeo > 0 ? `Limite atteinte : ${maxSurfeo} compte(s) Surfeo au maximum.` : 'Votre offre ne comprend pas de comptes Surfeo.');
  }
  assertSurfeoQuotaFits(reseller, requestedQuotaGb, { stats });
}

module.exports = {
  hasQuota,
  getActiveClients,
  getAllocatedQuotaSum,
  getAllocatedConnectionsSum,
  devicesOf,
  getResellerStats,
  envelope,
  assertQuotaFits,
  assertSurfeoQuotaFits,
  assertCanCreateClient,
  assertCanCreateSurfeoAccount,
  assertConnectionsWithinLimit
};
