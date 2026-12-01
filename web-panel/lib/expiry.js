/**
 * Shared expiration date/time helpers.
 * Handles both date-only ("YYYY-MM-DD", valid through 23:59:59 local time)
 * and datetime ("YYYY-MM-DDTHH:MM" / "YYYY-MM-DD HH:MM", exact minute).
 */

function normalizeExpiryStr(expiryDateStr) {
  if (!expiryDateStr) return '';
  let s = String(expiryDateStr).trim();
  if (!s || s.toLowerCase() === 'never') return '';
  // Convert users.db dot-encoded time (YYYY-MM-DDTHH.MM) back to colon
  s = s.replace(/^(\d{4}-\d{2}-\d{2}[T ]\d{2})\.(\d{2})(?::(\d{2}))?$/, (_, p, m, sec) =>
    sec ? `${p}:${m}:${sec}` : `${p}:${m}`
  );
  return s;
}

function parseExpiryDate(expiryDateStr) {
  const s = normalizeExpiryStr(expiryDateStr);
  if (!s) return null;

  // Date-only: YYYY-MM-DD -> end of that day in local time (23:59:59.999)
  const dateOnly = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    const [, y, m, d] = dateOnly;
    return new Date(Number(y), Number(m) - 1, Number(d), 23, 59, 59, 999);
  }

  // Datetime: YYYY-MM-DD[T ]HH:MM[:SS] -> local time
  const dt = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (dt) {
    const [, y, m, d, hh, mm, ss] = dt;
    return new Date(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), Number(ss || 0), 0);
  }

  const parsed = new Date(s);
  return isNaN(parsed.getTime()) ? null : parsed;
}

function isExpired(expiryDateStr, now = new Date()) {
  const exp = parseExpiryDate(expiryDateStr);
  if (!exp) return false;
  return exp < now;
}

/** Date portion YYYY-MM-DD for Linux `chage -E` (empty string if none) */
function toChageDate(expiryDateStr) {
  const s = normalizeExpiryStr(expiryDateStr);
  if (!s) return '';
  return s.slice(0, 10);
}

/** Colon-safe encoding for /etc/novaxtunnel/users.db (uses ':' as field separator) */
function toUsersDbValue(expiryDateStr) {
  const s = normalizeExpiryStr(expiryDateStr);
  if (!s) return '';
  return s.replace(/:/g, '.');
}

/** ISO-8601 timestamp for mobile API responses */
function toApiIso(expiryDateStr) {
  const exp = parseExpiryDate(expiryDateStr);
  return exp ? exp.toISOString() : null;
}

module.exports = {
  normalizeExpiryStr,
  parseExpiryDate,
  isExpired,
  toChageDate,
  toUsersDbValue,
  toApiIso
};
