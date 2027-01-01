export const DEFAULT_MAX_RETRIES = 1;
export const DEFAULT_MAX_RETRIES_429 = 2;
export const DEFAULT_RETRY_MS = 1500;
export const DEFAULT_RETRY_MS_429 = 3000;

/**
 * Detect unauthenticated responses or login-page redirects on JSON endpoints.
 * @param {Response|Object|null|undefined} res
 * @returns {boolean}
 */
export function isLoginRedirect(res) {
  if (!res) return true;
  if (res.type === 'opaqueredirect') return true;
  if (res.status >= 300 && res.status < 400) return true;
  if (res.status === 401 || res.status === 403) return true;
  const contentType = (res.headers?.get?.('content-type') || '').toLowerCase();
  return !contentType.includes('json');
}

function createStatusError(status) {
  const err = new Error('HTTP ' + status);
  err.status = status;
  return err;
}

/**
 * Pick the wait before the next retry. A list gives one wait per attempt; its last entry repeats.
 * @param {number|number[]} waits
 * @param {number} attempt zero-based index of the attempt that just failed
 * @returns {number}
 */
function retryDelay(waits, attempt) {
  return Array.isArray(waits) ? waits[Math.min(attempt, waits.length - 1)] : waits;
}

/**
 * Same-origin read-only fetch helper with HTTP 429/transient retry and optional login detection.
 * @param {string} url
 * @param {Object} [opts] `retryMs` and `retryMs429` take a fixed wait or a list of waits per attempt; `cache` is passed to fetch when given
 * @returns {Promise<{needsLogin?: boolean, data?: any}>}
 */
export async function fetchSameOrigin(url, opts = {}) {
  const target = String(url || '');
  if (!target.startsWith('/') || target.startsWith('//')) {
    throw new Error('Blocked non-relative URL');
  }
  const {
    responseType = 'json',
    allowNeedsLogin = false,
    maxRetries = DEFAULT_MAX_RETRIES,
    maxRetries429 = DEFAULT_MAX_RETRIES_429,
    retryMs = DEFAULT_RETRY_MS,
    retryMs429 = DEFAULT_RETRY_MS_429,
    cache,
    fetchImpl = globalThis.fetch
  } = opts;

  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetchImpl(target, {
        method: 'GET',
        credentials: 'same-origin',
        redirect: 'manual',
        ...(cache && { cache })
      });
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        if (allowNeedsLogin) return { needsLogin: true };
        throw new Error('Unexpected redirect');
      }
      if (allowNeedsLogin && isLoginRedirect(res)) {
        return { needsLogin: true };
      }
      if (res.status === 429 || !res.ok) {
        throw createStatusError(res.status);
      }
      if (responseType === 'text') return { data: await res.text() };
      if (responseType === 'arrayBuffer') return { data: await res.arrayBuffer() };
      return { data: await res.json() };
    } catch (err) {
      const is429 = err?.status === 429;
      const limit = is429 ? maxRetries429 : maxRetries;
      if (attempt >= limit) throw err;
      await new Promise((resolve) => setTimeout(resolve, retryDelay(is429 ? retryMs429 : retryMs, attempt)));
    }
  }
}

/**
 * Run async tasks over an array using a sliding worker pool.
 * @template T
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T) => Promise<void>} workerFn
 * @param {(item: T) => void} [onDone]
 */
export async function runWorkerPool(items, concurrency, workerFn, onDone) {
  const count = Math.min(Math.max(1, concurrency | 0), items.length);
  if (count === 0) return;
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (nextIndex < items.length) {
        const current = items[nextIndex++];
        await workerFn(current);
        if (onDone) onDone(current);
      }
    })
  );
}
