import { ISO_DATE_RE, round2 } from './schema.js';
import { fetchSameOrigin, runWorkerPool } from './http.js';
import { downloadCsv } from './csv.js';
import { aggregate } from './aggregate.js';

export const DEFAULT_TIMEOUT_MS = 35000;
export const DEFAULT_CONCURRENCY = 6;
export const DEFAULT_RECONCILE_TOLERANCE = 0.06;

function waitWithTimeout(promise, timeoutMs) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(resolve, timeoutMs))
  ]);
}

/**
 * Create the unified browser/Node runtime around a retailer adapter.
 * @param {import('./schema.js').Adapter} adapter
 */
export function createRuntime(adapter) {
  const state = {
    source: adapter.name,
    job: null,
    jobP: null,
    receipts: [],
    items: [],
    noDetail: [],
    mismatches: [],
    odd: []
  };
  let runToken = 0;

  const helpers = { fetchSameOrigin };

  function assertAllowedOrigin() {
    const loc = typeof window !== 'undefined' && window?.location ? window.location : globalThis.location;
    if (adapter.allowedHosts?.length && typeof loc?.hostname === 'string') {
      if (loc.protocol !== 'https:' || !adapter.allowedHosts.includes(loc.hostname)) {
        throw new Error('Blocked origin');
      }
    }
  }

  function resetState() {
    state.items = [];
    state.noDetail = [];
    state.mismatches = [];
    state.odd = [];
    state.receipts = [];
  }

  function cleanup() {
    runToken += 1;
    state.job = null;
    state.jobP = null;
    resetState();
    adapter.cleanup?.();
    if (typeof window !== 'undefined') {
      delete window.__bonkrake;
    }
  }

  function getStatus() {
    return {
      source: state.source,
      job: state.job ? { ...state.job } : null,
      receiptCount: state.receipts.length,
      itemCount: state.items.length
    };
  }

  function finishPayload(extra, opts) {
    const out = { ...state.job, ...extra };
    if (state.job?.state === 'done') {
      if (opts.aggregate) {
        out.summary = aggregate(state.receipts, state.items, opts);
      }
      if (opts.cleanup) {
        cleanup();
      }
    }
    return out;
  }

  async function processReceipt(rc, token, tolerance) {
    if (token !== runToken) return;
    if (!rc.hasDetail) {
      state.noDetail.push([rc.date, rc.store, rc.total]);
      return;
    }
    try {
      const parsed = await adapter.fetchDetail(rc, helpers);
      if (token !== runToken) return;
      if (!parsed || parsed.noDetail) {
        state.noDetail.push([rc.date, rc.store, rc.total, parsed?.reason || 'no receipt']);
        return;
      }
      const rcItems = parsed.items || [];
      for (const item of rcItems) state.items.push(item);
      if (parsed.odd?.length) {
        for (const oddEntry of parsed.odd) state.odd.push(oddEntry);
      }
      const itemsSum = rcItems.reduce((sum, item) => sum + (Number(item.total) || 0), 0);
      if (Math.abs(itemsSum - rc.total) > tolerance) {
        state.mismatches.push([rc.receiptId, rc.date, rc.total, round2(itemsSum)]);
      }
    } catch (err) {
      if (token !== runToken) return;
      state.noDetail.push([rc.date, rc.store, rc.total, String(err)]);
    }
  }

  async function run(opts = {}) {
    assertAllowedOrigin();
    const {
      from,
      to,
      totalsOnly = false,
      concurrency = adapter.defaultConcurrency || DEFAULT_CONCURRENCY,
      timeoutMs = DEFAULT_TIMEOUT_MS
    } = opts;

    if (!ISO_DATE_RE.test(String(from || '')) || !ISO_DATE_RE.test(String(to || ''))) {
      throw new Error('from and to must be YYYY-MM-DD');
    }

    const token = ++runToken;
    resetState();

    const listRes = await adapter.fetchList({ ...opts, from, to }, helpers);
    if (token !== runToken) return { state: 'cancelled' };
    if (listRes.needsLogin) {
      state.job = { state: 'needs_login', done: 0, total: 0 };
      return state.job;
    }

    const receipts = listRes.receipts || [];
    state.receipts = receipts;

    if (totalsOnly) {
      state.job = { state: 'done', done: receipts.length, total: receipts.length, totalsOnly: true };
      return finishPayload({ inPeriod: receipts.length, ...(listRes.meta || {}) }, opts);
    }

    state.job = { state: 'running', done: 0, total: receipts.length };
    const tolerance = adapter.reconcileTolerance ?? DEFAULT_RECONCILE_TOLERANCE;

    state.jobP = (async () => {
      try {
        await runWorkerPool(
          receipts,
          concurrency,
          (rc) => processReceipt(rc, token, tolerance),
          () => {
            if (token === runToken && state.job) {
              state.job.done += 1;
            }
          }
        );

        if (token === runToken && state.job) {
          state.job.mismatches = state.mismatches;
          state.job.odd = state.odd;
          state.job.noDetail = state.noDetail;
          state.job.state = 'done';
        }
      } catch (err) {
        if (token === runToken && state.job) {
          state.job.state = 'error ' + String(err);
        }
      } finally {
        adapter.cleanup?.();
      }
    })();

    await waitWithTimeout(state.jobP, timeoutMs);
    return finishPayload({ inPeriod: receipts.length, ...(listRes.meta || {}) }, opts);
  }

  async function poll(opts = {}) {
    const timeoutMs = typeof opts === 'number' ? opts : (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (!state.jobP) return state.job;
    await waitWithTimeout(state.jobP, timeoutMs);
    return finishPayload({}, typeof opts === 'object' ? opts : {});
  }

  return {
    run,
    poll,
    aggregate: (opts) => aggregate(state.receipts, state.items, opts),
    getStatus,
    downloadCsv: (filename) => downloadCsv(state.items, filename),
    cleanup
  };
}
