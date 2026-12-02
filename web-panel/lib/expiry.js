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

/**
 * Date for Linux `chage -E` (empty string if none): the day AFTER the expiry date.
 * Linux refuses logins from 00:00 UTC on the `chage -E` day, so using the expiry day itself
 * cut clients off up to a full day early (a client expiring at 18:00 could not reconnect
 * after any drop from midnight on). The exact expiry minute is enforced by the limiter
 * and the panel; the system date is only a safety net.
 */
function toChageDate(expiryDateStr) {
  const s = normalizeExpiryStr(expiryDateStr);
  if (!s) return '';
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  const next = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1));
  return next.toISOString().slice(0, 10);
}

/** Same as toChageDate, in days since 1970-01-01 (the format stored in /etc/shadow). */
function toShadowDays(expiryDateStr) {
  const d = toChageDate(expiryDateStr);
  if (!d) return null;
  return Math.floor(Date.parse(d + 'T00:00:00Z') / 86400000);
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
  toShadowDays,
  toUsersDbValue,
  toApiIso
};
