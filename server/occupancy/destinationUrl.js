/**
 * One canonical form for a harness destination URL, shared by the helper
 * adapters and the dashboard's alias table. Lowercase scheme and host, path
 * compared literally, no trailing slash, no userinfo, query or fragment.
 *
 * A session's URL comes from a tool's own configuration, so userinfo is
 * dropped rather than rejected: a credential must never travel in a row. An
 * alias-table entry is operator input, so `isCleanDestinationUrl` additionally
 * refuses one that carried userinfo at all.
 */
export const DESTINATION_MAX_CHARS = 2048;
const ALLOWED = new Set(['http:', 'https:']);

export function canonicalDestinationUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > DESTINATION_MAX_CHARS) return null;
  if (value.trim() !== value || /[\x00-\x20\x7f]/.test(value)) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!ALLOWED.has(url.protocol) || !url.hostname) return null;
  if (url.search || url.hash) return null;
  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host.toLowerCase()}${pathname}`;
}

/** True when the raw value is already a canonical destination URL with no userinfo. */
export function isCleanDestinationUrl(value) {
  const canonical = canonicalDestinationUrl(value);
  if (canonical === null || canonical !== value) return false;
  try {
    const url = new URL(value);
    return url.username === '' && url.password === '';
  } catch {
    return false;
  }
}
