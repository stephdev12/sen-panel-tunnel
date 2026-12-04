#!/usr/bin/env node
// Reseller passwords are stored as bcrypt hashes: they cannot be read back.
// This tool lists resellers, and with --reset gives them NEW passwords to hand out.
//
//   node deploy/reseller-passwords.js                    list (no change)
//   node deploy/reseller-passwords.js --reset all        new password for every reseller
//   node deploy/reseller-passwords.js --reset choco,ali  new password for these ones
//
// New passwords are printed and saved to /root/revendeurs-<date>.csv (readable by root only).
// The old passwords (including those from the old panels) stop working immediately.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');

const db = new Database(path.join(__dirname, '..', 'db', 'panel.sqlite3'));
const args = process.argv.slice(2);
const resetIdx = args.indexOf('--reset');
const target = resetIdx >= 0 ? (args[resetIdx + 1] || '') : null;

const resellers = db.prepare(`
  SELECT r.id, r.username, r.status,
         (SELECT COUNT(*) FROM clients c WHERE c.reseller_id = r.id AND c.deleted = 0) AS clients,
         (SELECT COUNT(*) FROM app_accounts a WHERE a.reseller_id = r.id) AS surfeo
  FROM resellers r ORDER BY r.username COLLATE NOCASE
`).all();

function newPassword(len = 10) {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  let out = '';
  const bytes = crypto.randomBytes(len);
  for (let i = 0; i < len; i++) out += chars[bytes[i] % chars.length];
  return out;
}

const pad = (s, n) => String(s).padEnd(n);

if (target === null) {
  console.log(pad('REVENDEUR', 22) + pad('STATUT', 16) + pad('CLIENTS', 9) + 'SURFEO');
  resellers.forEach((r) => console.log(pad(r.username, 22) + pad(r.status, 16) + pad(r.clients, 9) + r.surfeo));
  console.log(`\n${resellers.length} revendeur(s). Les mots de passe ne sont pas lisibles (chiffrés).`);
  console.log('Pour en générer de nouveaux : --reset all   ou   --reset nom1,nom2');
  process.exit(0);
}

if (!target) {
  console.error('Précisez --reset all ou --reset nom1,nom2');
  process.exit(1);
}

const wanted = target === 'all' ? null : new Set(target.split(',').map((s) => s.trim()).filter(Boolean));
const chosen = resellers.filter((r) => !wanted || wanted.has(r.username));
if (wanted) {
  const unknown = [...wanted].filter((n) => !resellers.some((r) => r.username === n));
  if (unknown.length) console.error('Introuvable(s) : ' + unknown.join(', '));
}
if (!chosen.length) { console.error('Aucun revendeur à modifier.'); process.exit(1); }

const rows = [];
const setPwd = db.prepare('UPDATE resellers SET password_hash = ? WHERE id = ?');
const clearAlt = (() => { try { return db.prepare('DELETE FROM reseller_alt_passwords WHERE reseller_id = ?'); } catch { return null; } })();
const audit = db.prepare("INSERT INTO audit_log (actor_type, actor_name, action, message, reseller_id) VALUES ('admin', 'console', 'reseller_password', ?, ?)");
db.transaction(() => {
  for (const r of chosen) {
    const pwd = newPassword();
    setPwd.run(bcrypt.hashSync(pwd, 10), r.id);
    if (clearAlt) clearAlt.run(r.id);
    audit.run(`Nouveau mot de passe généré pour "${r.username}" (console)`, r.id);
    rows.push({ username: r.username, password: pwd });
  }
})();

const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
const file = `/root/revendeurs-${stamp}.csv`;
fs.writeFileSync(file, 'revendeur;mot_de_passe\n' + rows.map((r) => `${r.username};${r.password}`).join('\n') + '\n', { mode: 0o600 });

console.log(pad('REVENDEUR', 22) + 'NOUVEAU MOT DE PASSE');
rows.forEach((r) => console.log(pad(r.username, 22) + r.password));
console.log(`\n${rows.length} mot(s) de passe changé(s). Liste enregistrée dans ${file} (supprimez-la après distribution).`);
