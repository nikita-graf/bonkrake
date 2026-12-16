import { LINE_TYPES, round2 } from './schema.js';

export const DEFAULT_TOP_N = 30;
export const PLASTIKSACK_RE = /^(oecoplan\s+)?plastiksack\b/i;

export function clampInt(val, def, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/**
 * Match text against a substring, RegExp, or array of patterns.
 * @param {unknown} text
 * @param {string|RegExp|Array<string|RegExp>|null|undefined} pattern
 * @returns {boolean}
 */
export function matchesPattern(text, pattern) {
  if (pattern == null || pattern === '') return true;
  if (Array.isArray(pattern)) {
    return pattern.length === 0 || pattern.some((p) => matchesPattern(text, p));
  }
  const s = String(text || '');
  if (pattern instanceof RegExp) {
    const stateful = pattern.global || pattern.sticky;
    if (stateful) pattern.lastIndex = 0;
    const ok = pattern.test(s);
    if (stateful) pattern.lastIndex = 0;
    return ok;
  }
  return s.toLowerCase().includes(String(pattern).toLowerCase());
}

/**
 * Canonical string key for store/formats filter equality checks.
 * @param {unknown} val
 * @returns {string}
 */
export function normalizeFilterKey(val) {
  if (val == null || val === '') return '';
  if (val instanceof RegExp) return `re:${val.source}/${val.flags}`;
  if (Array.isArray(val)) {
    return val.length ? `arr:${[...val].map(String).sort().join(',')}` : '';
  }
  return `str:${String(val).toLowerCase()}`;
}

/**
 * Filter receipts and line items by optional date range, store, formats, and VAT code.
 * @param {Array<Object>} [receipts]
 * @param {Array<Object>} [items]
 * @param {{from?: string, to?: string, store?: string|RegExp|Array, formats?: string[], vat?: string|string[]}} [opts]
 * @returns {{receipts: Array<Object>, items: Array<Object>}}
 */
export function filterReceiptsAndItems(receipts = [], items = [], opts = {}) {
  const { from, to, store, formats, vat } = opts || {};
  const hasFormats = Array.isArray(formats) && formats.length > 0;
  const hasVat = Array.isArray(vat) ? vat.length > 0 : Boolean(vat);
  if (!from && !to && !store && !hasFormats && !hasVat) {
    return { receipts, items };
  }

  const matchScope = (row) => {
    const d = String(row.date || '').slice(0, 10);
    if (from && d < from) return false;
    if (to && d > to) return false;
    if (store && !matchesPattern(row.store, store)) return false;
    if (hasFormats && !formats.includes(row.format)) return false;
    return true;
  };

  const matchVat = (v) => {
    if (!hasVat) return true;
    const s = String(v || '');
    if (Array.isArray(vat)) return vat.some((x) => String(x).toLowerCase() === s.toLowerCase());
    return s.toLowerCase() === String(vat).toLowerCase();
  };

  return {
    receipts: receipts.filter(matchScope),
    items: items.filter((it) => matchScope(it) && (!hasVat || matchVat(it.vat)))
  };
}

function addToBucket(map, key, amount) {
  const current = map.get(key) || { key, receipts: 0, spend: 0 };
  current.receipts += 1;
  current.spend += amount;
  map.set(key, current);
}

function sortBucketsBySpend(map, label) {
  return [...map.values()]
    .map((bucket) => ({ [label]: bucket.key, receipts: bucket.receipts, spend: round2(bucket.spend) }))
    .sort((a, b) => b.spend - a.spend);
}

function aggregateReceiptTotals(receipts) {
  const monthMap = new Map();
  const storeMap = new Map();
  const formatMap = new Map();
  let totalSpend = 0;
  let noDetailCount = 0;

  for (const rc of receipts) {
    const amount = Number(rc.total) || 0;
    totalSpend += amount;
    if (!rc.hasDetail) noDetailCount += 1;
    const month = String(rc.date || '').slice(0, 7) || 'unknown';
    addToBucket(monthMap, month, amount);
    addToBucket(storeMap, rc.store || 'unknown', amount);
    if (rc.format) addToBucket(formatMap, rc.format, amount);
  }

  return {
    receipts: receipts.length,
    spend: round2(totalSpend),
    avgBasket: receipts.length ? round2(totalSpend / receipts.length) : 0,
    noDetailCount,
    byMonth: [...monthMap.values()]
      .map((bucket) => ({ month: bucket.key, receipts: bucket.receipts, spend: round2(bucket.spend) }))
      .sort((a, b) => a.month.localeCompare(b.month)),
    byStore: sortBucketsBySpend(storeMap, 'store'),
    byFormat: sortBucketsBySpend(formatMap, 'format')
  };
}

export function computeItemPromoSavings(item, lineTotal) {
  if (item.source === 'migros') {
    const saved = Number(item.saved);
    return Number.isFinite(saved) && saved > 0 ? saved : 0;
  }
  if (item.source === 'coop') {
    const unitPrice = Number(item.unitPrice);
    const promoPrice = Number(item.promoPrice);
    if (Number.isFinite(promoPrice) && Number.isFinite(unitPrice)) {
      const qty = Number(item.qty);
      const isWeighed = Number.isFinite(qty) && qty !== 0 && !Number.isInteger(qty);
      const regular = isWeighed ? unitPrice : unitPrice * (Number.isFinite(qty) && qty !== 0 ? qty : 1);
      const diff = regular - lineTotal;
      return diff > 0 ? diff : 0;
    }
  }
  return 0;
}

export function computeUnitDelta(item, lineTotal) {
  const qty = Number(item.qty);
  if (Number.isFinite(qty) && qty !== 0) {
    if (Number.isInteger(qty)) return qty;
    return qty < 0 ? -1 : 1;
  }
  return lineTotal < 0 ? -1 : 1;
}

/**
 * Aggregate receipts (and optional line items) into spending summaries and product rankings.
 * @param {Array<Object>} [receipts]
 * @param {Array<Object>} [items]
 * @param {{topN?: number, from?: string, to?: string, store?: string|RegExp|Array, formats?: string[], vat?: string|string[]}} [opts]
 * @returns {Object}
 */
export function aggregate(receipts = [], items = [], opts = {}) {
  const scoped = filterReceiptsAndItems(receipts, items, opts);
  const scopedReceipts = scoped.receipts;
  const scopedItems = scoped.items;
  const topN = clampInt(opts?.topN, DEFAULT_TOP_N, 1, 200);
  const totals = aggregateReceiptTotals(scopedReceipts);
  const receiptDeductions = { bon: 0, receipt_discount: 0, rounding: 0 };

  if (!scopedItems.length) {
    return {
      totals,
      promoSavings: 0,
      receiptDeductions,
      topBySpend: [],
      topByReceipts: [],
      topByUnits: []
    };
  }

  let promoSavings = 0;
  const productMap = new Map();
  const lastItemByReceipt = new Map();
  const lastMatchingItem = new Map();

  for (const item of scopedItems) {
    const lineType = item.lineType || LINE_TYPES.ITEM;
    const lineTotal = Number(item.total) || 0;

    if (
      lineType === LINE_TYPES.BON ||
      lineType === LINE_TYPES.RECEIPT_DISCOUNT ||
      lineType === LINE_TYPES.ROUNDING
    ) {
      receiptDeductions[lineType] = round2((receiptDeductions[lineType] || 0) + lineTotal);
      if ((lineType === LINE_TYPES.BON || lineType === LINE_TYPES.RECEIPT_DISCOUNT) && lineTotal < 0) {
        promoSavings += Math.abs(lineTotal);
      }
      continue;
    }

    if (lineType === LINE_TYPES.ITEM_DISCOUNT) {
      if (lineTotal < 0) promoSavings += Math.abs(lineTotal);
      const matchKey = `${item.source}|${item.receiptId}|${item.appliesTo || ''}`;
      const target =
        (item.appliesTo ? lastMatchingItem.get(matchKey) : null) ||
        lastItemByReceipt.get(`${item.source}|${item.receiptId}`);
      if (target) {
        target.spend += lineTotal;
      }
      continue;
    }

    if (lineType !== LINE_TYPES.ITEM) continue;

    promoSavings += computeItemPromoSavings(item, lineTotal);

    const useArtId = item.source === 'lidl' && item.artId;
    const productKey = useArtId ? `lidl:art:${item.artId}` : `${item.source}:${item.name}`;
    let entry = productMap.get(productKey);
    if (!entry) {
      entry = {
        source: item.source,
        name: item.name || '',
        artId: item.artId || '',
        spend: 0,
        units: 0,
        receiptSet: new Set()
      };
      productMap.set(productKey, entry);
    } else if ((item.name || '').length > entry.name.length) {
      entry.name = item.name;
    }

    entry.spend += lineTotal;
    entry.units += computeUnitDelta(item, lineTotal);
    if (item.receiptId != null && item.receiptId !== '') {
      entry.receiptSet.add(String(item.receiptId));
    }

    lastItemByReceipt.set(`${item.source}|${item.receiptId}`, entry);
    if (item.name) {
      lastMatchingItem.set(`${item.source}|${item.receiptId}|${item.name}`, entry);
    }
  }

  const allProducts = [...productMap.values()].map((product) => ({
    source: product.source,
    name: product.name,
    artId: product.artId,
    spend: round2(product.spend),
    receipts: product.receiptSet.size,
    units: product.units
  }));

  return {
    totals,
    promoSavings: round2(promoSavings),
    receiptDeductions,
    topBySpend: [...allProducts].sort((a, b) => b.spend - a.spend).slice(0, topN),
    topByReceipts: allProducts
      .filter((p) => !PLASTIKSACK_RE.test(p.name))
      .sort((a, b) => b.receipts - a.receipts || b.spend - a.spend)
      .slice(0, topN),
    topByUnits: [...allProducts].sort((a, b) => b.units - a.units || b.spend - a.spend).slice(0, topN)
  };
}
