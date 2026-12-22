/** Normalise SQLite "YYYY-MM-DD HH:MM:SS" or ISO 8601 string to a Date. */
function toDate(s: string): Date | null {
  const iso = s.replace(' ', 'T').endsWith('Z') ? s.replace(' ', 'T') : s.replace(' ', 'T') + 'Z';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d;
}

/**
 * Formats a SQLite datetime string (UTC) as "YYYY-MM-DD HH:MM" in the browser's
 * local timezone, without a timezone label. Returns '' for null/undefined.
 */
export function fmtDate(s: string | null | undefined): string {
  if (!s) return '';
  const d = toDate(s);
  if (!d) return '';
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

/**
 * Formats a SQLite datetime string (UTC) as "YYYY-MM-DD HH:MM" in UTC, without a
 * timezone label. Used only where the value must match an export (the logs table).
 */
export function fmtDateUtc(s: string | null | undefined): string {
  if (!s) return '';
  const d = toDate(s);
  return d ? d.toISOString().slice(0, 16).replace('T', ' ') : '';
}
