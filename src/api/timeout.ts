/**
 * Shared request-timeout machinery for the dashboard's fetch wrappers.
 *
 * The UI polls many endpoints; a stalled server must fail fast instead of
 * hanging the polling loops forever. Every wrapper (apiFetch, teFetch,
 * fetchAuthStatus) enforces REQUEST_TIMEOUT_MS via AbortController.
 */

/** Upper bound for a single dashboard request (client-side AbortController). */
export const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Rejected when a request exceeded REQUEST_TIMEOUT_MS. Typed apart from
 * ApiError (HTTP failure) and network failures so callers can react to it
 * (e.g. show a stale badge) without confusing it with other errors.
 */
export class ApiTimeoutError extends Error {
  readonly path: string;
  readonly timeoutMs: number;
  constructor(path: string, timeoutMs: number = REQUEST_TIMEOUT_MS) {
    super(`Request timed out after ${timeoutMs} ms (${path})`);
    this.name = "ApiTimeoutError";
    this.path = path;
    this.timeoutMs = timeoutMs;
  }
}

/** True when `err` is a client-side request timeout (not an HTTP/network error). */
export function isApiTimeoutError(err: unknown): err is ApiTimeoutError {
  return err instanceof ApiTimeoutError;
}
