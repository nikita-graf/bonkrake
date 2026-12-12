import { LINE_TYPES, round2 } from './schema.js';

export const DEFAULT_TOP_N = 30;
export const PLASTIKSACK_RE = /^(oecoplan\s+)?plastiksack\b/i;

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

function computeItemPromoSavings(item, lineTotal) {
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

function computeUnitDelta(item, lineTotal) {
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
 * @param {{topN?: number}} [opts]
 * @returns {Object}
 */
export function aggregate(receipts = [], items = [], opts = {}) {
  const topN = opts.topN || DEFAULT_TOP_N;
  const totals = aggregateReceiptTotals(receipts);
  const receiptDeductions = { bon: 0, receipt_discount: 0, rounding: 0 };

  if (!items.length) {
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

  for (const item of items) {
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
