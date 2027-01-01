import { ISO_DATE_RE, round2 } from './schema.js';
import { fetchSameOrigin, runWorkerPool } from './http.js';
import { downloadCsv } from './csv.js';
import { normalizeFilterKey, filterReceiptsAndItems, aggregate } from './aggregate.js';
import { searchItems, comparePeriods, priceHistory, cadence, queryReceipts } from './query.js';

export const DEFAULT_TIMEOUT_MS = 35000;
export const DEFAULT_CONCURRENCY = 6;
export const DEFAULT_RECONCILE_TOLERANCE = 0.06;
export const DEFAULT_IDLE_TTL_MS = 20 * 60 * 1000;
const FAILURE_REASON_MAX_LENGTH = 200;

function waitWithTimeout(promise, timeoutMs) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(resolve, timeoutMs))
  ]);
}

/**
 * Describe a failed fetch for output. Error text can quote the request URL, which may carry a token.
 */
function failureReason(err) {
  return String(err).replace(/\S*\?\S*/g, '[url]').slice(0, FAILURE_REASON_MAX_LENGTH);
}

function mergeQueryScope(baseOpts, subOpts) {
  const baseScope = {};
  if (baseOpts?.from) baseScope.from = baseOpts.from;
  if (baseOpts?.to) baseScope.to = baseOpts.to;
  if (baseOpts?.store) baseScope.store = baseOpts.store;
  if (baseOpts?.formats) baseScope.formats = baseOpts.formats;

  if (typeof subOpts === 'string' || subOpts instanceof RegExp || Array.isArray(subOpts)) {
    return { ...baseScope, query: subOpts };
  }
  if (subOpts && typeof subOpts === 'object') {
    return { ...baseScope, ...subOpts };
  }
  return baseScope;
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
    range: null,
    idleTimer: null,
    idleTtlMs: DEFAULT_IDLE_TTL_MS,
    receipts: [],
    items: [],
    noDetail: [],
    failed: [],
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

  function clearIdleTimer() {
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }

  function touchIdleTimer(ttlMs = state.idleTtlMs) {
    clearIdleTimer();
    const effective = Number.isFinite(Number(ttlMs)) ? Number(ttlMs) : state.idleTtlMs;
    if (effective > 0 && state.job?.state === 'done') {
      state.idleTimer = setTimeout(() => {
        cleanup();
      }, effective);
      state.idleTimer.unref?.();
    }
  }

  function resetState() {
    state.range = null;
    state.items = [];
    state.noDetail = [];
    state.failed = [];
    state.mismatches = [];
    state.odd = [];
    state.receipts = [];
  }

  function cleanup() {
    clearIdleTimer();
    runToken += 1;
    state.job = null;
    state.jobP = null;
    resetState();
    adapter.cleanup?.();
    if (typeof window !== 'undefined') {
      delete window.__bonkrake;
    }
  }

  function hasData(opts = {}) {
    if (state.job?.state !== 'done' || !state.range) return false;
    const o = opts && typeof opts === 'object' ? opts : {};
    if (o.from && state.range.from && o.from < state.range.from) return false;
    if (o.to && state.range.to && o.to > state.range.to) return false;
    if (!o.totalsOnly && state.range.totalsOnly) return false;
    if (state.range.storeKey && normalizeFilterKey(o.store) !== state.range.storeKey) return false;
    if (state.range.formatsKey && normalizeFilterKey(o.formats) !== state.range.formatsKey) return false;
    return true;
  }

  function getStatus() {
    return {
      source: state.source,
      job: state.job ? { ...state.job } : null,
      receiptCount: state.receipts.length,
      itemCount: state.items.length,
      loadedRange: state.range
        ? {
            from: state.range.from,
            to: state.range.to,
            totalsOnly: state.range.totalsOnly,
            filtered: Boolean(state.range.storeKey || state.range.formatsKey)
          }
        : null
    };
  }

  function finishPayload(extra, opts = {}) {
    const out = { ...state.job, ...extra };
    if (state.job?.state === 'done') {
      if (opts.aggregate) {
        const aggOpts = typeof opts.aggregate === 'object' ? mergeQueryScope(opts, opts.aggregate) : opts;
        out.summary = aggregate(state.receipts, state.items, aggOpts);
      }
      if (opts.search) {
        out.search = searchItems(state.receipts, state.items, mergeQueryScope(opts, opts.search));
      }
      if (opts.compare) {
        out.comparison = comparePeriods(state.receipts, state.items, mergeQueryScope(opts, opts.compare));
      }
      if (opts.priceHistory) {
        out.priceHistory = priceHistory(state.receipts, state.items, mergeQueryScope(opts, opts.priceHistory));
      }
      if (opts.cadence) {
        out.cadence = cadence(state.receipts, state.items, mergeQueryScope(opts, opts.cadence));
      }
      if (opts.receipts) {
        out.receipts = queryReceipts(state.receipts, state.items, mergeQueryScope(opts, opts.receipts));
      }
      if (opts.cleanup) {
        cleanup();
      } else {
        touchIdleTimer(opts.idleTtlMs ?? state.idleTtlMs);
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
      state.failed.push([rc.date, rc.store, rc.total, failureReason(err)]);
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

    if (opts.idleTtlMs !== undefined && Number.isFinite(Number(opts.idleTtlMs)) && Number(opts.idleTtlMs) >= 0) {
      state.idleTtlMs = Number(opts.idleTtlMs);
    }

    if (opts.reuse && hasData(opts)) {
      const inPeriod = filterReceiptsAndItems(state.receipts, [], opts).receipts.length;
      return finishPayload({ cached: true, inPeriod }, opts);
    }

    clearIdleTimer();
    const token = ++runToken;
    resetState();

    const rangeMeta = {
      from,
      to,
      storeKey: normalizeFilterKey(opts.store),
      formatsKey: normalizeFilterKey(opts.formats),
      totalsOnly: Boolean(totalsOnly)
    };

    const listRes = await adapter.fetchList({ ...opts, from, to }, helpers);
    if (token !== runToken) return { state: 'cancelled' };
    if (listRes.needsLogin) {
      state.job = { state: 'needs_login', done: 0, total: 0 };
      return state.job;
    }

    const receipts = listRes.receipts || [];
    state.receipts = receipts;

    if (totalsOnly) {
      state.range = rangeMeta;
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
          state.job.failed = state.failed;
          state.range = rangeMeta;
          state.job.state = 'done';
        }
      } catch (err) {
        if (token === runToken && state.job) {
          state.job.state = 'error ' + String(err);
        }
      } finally {
        // A superseded job must not wipe the adapter state of the run that replaced it.
        if (token === runToken) adapter.cleanup?.();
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
    hasData,
    aggregate: (opts) => {
      touchIdleTimer(state.idleTtlMs);
      return aggregate(state.receipts, state.items, opts);
    },
    searchItems: (opts) => {
      touchIdleTimer(state.idleTtlMs);
      return searchItems(state.receipts, state.items, opts);
    },
    comparePeriods: (opts) => {
      touchIdleTimer(state.idleTtlMs);
      return comparePeriods(state.receipts, state.items, opts);
    },
    priceHistory: (opts) => {
      touchIdleTimer(state.idleTtlMs);
      return priceHistory(state.receipts, state.items, opts);
    },
    cadence: (opts) => {
      touchIdleTimer(state.idleTtlMs);
      return cadence(state.receipts, state.items, opts);
    },
    receipts: (opts) => {
      touchIdleTimer(state.idleTtlMs);
      return queryReceipts(state.receipts, state.items, opts);
    },
    getStatus,
    downloadCsv: (filename) => {
      touchIdleTimer(state.idleTtlMs);
      return downloadCsv(state.items, filename);
    },
    cleanup
  };
}
