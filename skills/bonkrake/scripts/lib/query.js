import { ISO_DATE_RE, LINE_TYPES, round2 } from './schema.js';
import {
  PLASTIKSACK_RE,
  aggregate,
  clampInt,
  matchesPattern,
  filterReceiptsAndItems,
  computeItemPromoSavings,
  computeUnitDelta
} from './aggregate.js';

function round1(n) {
  return Math.round(n * 10) / 10;
}

function getProductKey(it) {
  return it.source === 'lidl' && it.artId ? `lidl:art:${it.artId}` : `${it.source}:${it.name}`;
}

function resolvePurchasedItems(items = []) {
  const records = [];
  const longestNames = new Map();
  const lastRecordByReceipt = new Map();
  const lastMatchingRecord = new Map();

  for (const it of items) {
    const lineType = it.lineType || LINE_TYPES.ITEM;
    const lineTotal = Number(it.total) || 0;

    if (lineType === LINE_TYPES.ITEM_DISCOUNT) {
      const matchKey = `${it.source}|${it.receiptId}|${it.appliesTo || ''}`;
      const target =
        (it.appliesTo ? lastMatchingRecord.get(matchKey) : null) ||
        lastRecordByReceipt.get(`${it.source}|${it.receiptId}`);
      if (target) {
        target.discount = round2(target.discount + lineTotal);
        target.netTotal = round2(target.grossTotal + target.discount);
        if (lineTotal < 0) {
          target.promoSaved = round2(target.promoSaved + Math.abs(lineTotal));
          target.isPromo = true;
        }
      }
      continue;
    }

    if (lineType !== LINE_TYPES.ITEM) continue;

    const q = Number(it.qty);
    const isWeighed = Number.isFinite(q) && q !== 0 && !Number.isInteger(q);
    const units = computeUnitDelta(it, lineTotal);
    const promoSaved = computeItemPromoSavings(it, lineTotal);
    const productKey = getProductKey(it);
    const name = it.name || '';
    const prevLongest = longestNames.get(productKey) || '';
    if (name.length > prevLongest.length) {
      longestNames.set(productKey, name);
    } else if (!longestNames.has(productKey)) {
      longestNames.set(productKey, prevLongest);
    }

    const upNum = Number(it.unitPrice);
    const rec = {
      source: it.source,
      date: String(it.date || '').slice(0, 10),
      store: it.store || '',
      format: it.format || '',
      receiptId: it.receiptId,
      name,
      artId: it.artId || '',
      vat: it.vat || '',
      extra: it.extra || '',
      productKey,
      qty: Number.isFinite(q) && q !== 0 ? q : null,
      isWeighed,
      units,
      grossTotal: lineTotal,
      discount: 0,
      netTotal: lineTotal,
      listUnitPrice: it.unitPrice !== '' && it.unitPrice != null && Number.isFinite(upNum) ? upNum : null,
      promoSaved: round2(promoSaved),
      isPromo: promoSaved > 0,
      paidUnitPrice: 0
    };
    records.push(rec);

    lastRecordByReceipt.set(`${it.source}|${it.receiptId}`, rec);
    if (name) {
      lastMatchingRecord.set(`${it.source}|${it.receiptId}|${name}`, rec);
    }
  }

  for (const r of records) {
    const denom = r.qty && r.qty > 0 ? r.qty : (r.units > 0 ? r.units : 1);
    r.paidUnitPrice = round2(r.netTotal / denom);
  }

  return { records, longestNames };
}

function normalizeQueryOpts(opts) {
  if (typeof opts === 'string' || opts instanceof RegExp || Array.isArray(opts)) {
    return { query: opts };
  }
  return opts && typeof opts === 'object' ? opts : {};
}

function matchVatOption(vatValue, vatFilter) {
  if (vatFilter == null || vatFilter === '') return true;
  if (Array.isArray(vatFilter)) {
    if (!vatFilter.length) return true;
    return vatFilter.some((v) => String(v).toLowerCase() === String(vatValue || '').toLowerCase());
  }
  return String(vatValue || '').toLowerCase() === String(vatFilter).toLowerCase();
}

/**
 * Search parsed line items by name/artId pattern and return product, monthly, and receipt summaries.
 * @param {Array<Object>} [receipts]
 * @param {Array<Object>} [items]
 * @param {string|RegExp|Array|Object} [opts]
 * @returns {Object}
 */
export function searchItems(receipts = [], items = [], opts = {}) {
  const o = normalizeQueryOpts(opts);
  const query = o.query ?? o.pattern ?? o.search ?? '';
  const limit = clampInt(o.limit, 30, 1, 100);
  const receiptLimit = clampInt(o.receiptLimit, 10, 1, 50);

  const scoped = filterReceiptsAndItems(receipts, items, {
    from: o.from,
    to: o.to,
    store: o.store,
    formats: o.formats
  });
  const receiptMeta = new Map();
  for (const rc of scoped.receipts) {
    receiptMeta.set(`${rc.source}|${rc.receiptId}`, rc);
  }

  const { records, longestNames } = resolvePurchasedItems(scoped.items);
  const matched = records.filter((r) => {
    if (!matchVatOption(r.vat, o.vat)) return false;
    if (query === '' || query == null) return true;
    const fullName = longestNames.get(r.productKey) || r.name;
    return (
      matchesPattern(r.name, query) ||
      matchesPattern(fullName, query) ||
      (r.artId && matchesPattern(r.artId, query))
    );
  });

  const productMap = new Map();
  const monthMap = new Map();
  const receiptMatchMap = new Map();
  const totalReceiptSet = new Set();
  let totalSpend = 0;
  let totalUnits = 0;
  let totalPromoSaved = 0;
  let totalQtyForAvg = 0;
  let totalSpendForAvg = 0;

  for (const r of matched) {
    totalSpend += r.netTotal;
    totalUnits += r.units;
    totalPromoSaved += r.promoSaved;
    if (r.receiptId != null && r.receiptId !== '') {
      totalReceiptSet.add(`${r.source}|${r.receiptId}`);
    }

    const qtyWeight = r.qty && r.qty > 0 ? r.qty : (r.units > 0 ? r.units : 0);
    if (r.netTotal > 0 && qtyWeight > 0) {
      totalQtyForAvg += qtyWeight;
      totalSpendForAvg += r.netTotal;
    }

    let p = productMap.get(r.productKey);
    if (!p) {
      p = {
        source: r.source,
        name: longestNames.get(r.productKey) || r.name,
        artId: r.artId,
        spend: 0,
        units: 0,
        receiptSet: new Set(),
        occCount: 0,
        promoCount: 0,
        minUnitPrice: Infinity,
        maxUnitPrice: -Infinity,
        qtyForAvg: 0,
        spendForAvg: 0,
        firstDate: r.date,
        lastDate: r.date,
        lastUnitPrice: null
      };
      productMap.set(r.productKey, p);
    }

    p.spend += r.netTotal;
    p.units += r.units;
    if (r.receiptId != null && r.receiptId !== '') {
      p.receiptSet.add(String(r.receiptId));
    }
    if (r.netTotal > 0) {
      p.occCount += 1;
      if (r.isPromo) p.promoCount += 1;
      if (r.paidUnitPrice > 0) {
        if (r.paidUnitPrice < p.minUnitPrice) p.minUnitPrice = r.paidUnitPrice;
        if (r.paidUnitPrice > p.maxUnitPrice) p.maxUnitPrice = r.paidUnitPrice;
        if (r.date >= p.lastDate || p.lastUnitPrice === null) {
          p.lastUnitPrice = r.paidUnitPrice;
        }
      }
      if (qtyWeight > 0) {
        p.qtyForAvg += qtyWeight;
        p.spendForAvg += r.netTotal;
      }
    }
    if (r.date && (!p.firstDate || r.date < p.firstDate)) p.firstDate = r.date;
    if (r.date && (!p.lastDate || r.date >= p.lastDate)) p.lastDate = r.date;

    const month = (r.date || '').slice(0, 7) || 'unknown';
    let mEntry = monthMap.get(month);
    if (!mEntry) {
      mEntry = { month, spend: 0, units: 0, receiptSet: new Set() };
      monthMap.set(month, mEntry);
    }
    mEntry.spend += r.netTotal;
    mEntry.units += r.units;
    if (r.receiptId != null && r.receiptId !== '') {
      mEntry.receiptSet.add(`${r.source}|${r.receiptId}`);
    }

    const rKey = `${r.source}|${r.receiptId}`;
    let rEntry = receiptMatchMap.get(rKey);
    if (!rEntry) {
      const meta = receiptMeta.get(rKey);
      rEntry = {
        date: meta?.date || r.date,
        store: meta?.store || r.store,
        format: meta?.format || r.format,
        receiptId: r.receiptId,
        receiptTotal: meta ? Number(meta.total) || 0 : null,
        matchedSpend: 0,
        matchedItems: []
      };
      receiptMatchMap.set(rKey, rEntry);
    }
    rEntry.matchedSpend = round2(rEntry.matchedSpend + r.netTotal);
    rEntry.matchedItems.push({
      name: longestNames.get(r.productKey) || r.name,
      qty: r.qty ?? r.units,
      netTotal: r.netTotal
    });
  }

  const products = [...productMap.values()]
    .map((p) => ({
      source: p.source,
      name: p.name,
      artId: p.artId,
      spend: round2(p.spend),
      units: p.units,
      receipts: p.receiptSet.size,
      minUnitPrice: p.minUnitPrice === Infinity ? null : p.minUnitPrice,
      maxUnitPrice: p.maxUnitPrice === -Infinity ? null : p.maxUnitPrice,
      avgUnitPrice: p.qtyForAvg > 0 ? round2(p.spendForAvg / p.qtyForAvg) : null,
      lastUnitPrice: p.lastUnitPrice,
      firstDate: p.firstDate,
      lastDate: p.lastDate,
      promoRate: p.occCount > 0 ? round2(p.promoCount / p.occCount) : 0
    }))
    .sort((a, b) => b.spend - a.spend || b.receipts - a.receipts)
    .slice(0, limit);

  const byMonth = [...monthMap.values()]
    .map((m) => ({
      month: m.month,
      spend: round2(m.spend),
      units: m.units,
      receipts: m.receiptSet.size
    }))
    .sort((a, b) => a.month.localeCompare(b.month));

  const matchingReceipts = [...receiptMatchMap.values()]
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    .slice(0, receiptLimit);

  return {
    products,
    totals: {
      spend: round2(totalSpend),
      units: totalUnits,
      receipts: totalReceiptSet.size,
      avgUnitPrice: totalQtyForAvg > 0 ? round2(totalSpendForAvg / totalQtyForAvg) : null,
      promoSaved: round2(totalPromoSaved)
    },
    byMonth,
    matchingReceipts
  };
}

function prevIsoDay(dateStr) {
  const ms = Date.parse(dateStr + 'T00:00:00Z');
  if (!Number.isFinite(ms)) return dateStr;
  return new Date(ms - 864e5).toISOString().slice(0, 10);
}

function summarizePeriodProducts(items) {
  const { records, longestNames } = resolvePurchasedItems(items);
  const map = new Map();
  for (const r of records) {
    let p = map.get(r.productKey);
    if (!p) {
      p = {
        source: r.source,
        name: longestNames.get(r.productKey) || r.name,
        artId: r.artId,
        spend: 0,
        units: 0,
        receiptSet: new Set(),
        qtyForAvg: 0,
        spendForAvg: 0
      };
      map.set(r.productKey, p);
    }
    p.spend += r.netTotal;
    p.units += r.units;
    if (r.receiptId != null && r.receiptId !== '') {
      p.receiptSet.add(String(r.receiptId));
    }
    const qtyWeight = r.qty && r.qty > 0 ? r.qty : (r.units > 0 ? r.units : 0);
    if (r.netTotal > 0 && qtyWeight > 0) {
      p.qtyForAvg += qtyWeight;
      p.spendForAvg += r.netTotal;
    }
  }
  return map;
}

/**
 * Compare two date windows for spend deltas, top risers/fallers, new/dropped items, and personal basket inflation.
 * @param {Array<Object>} [receipts]
 * @param {Array<Object>} [items]
 * @param {Object} [opts]
 * @returns {Object}
 */
export function comparePeriods(receipts = [], items = [], opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const topN = clampInt(o.topN, 15, 1, 50);
  const minSpend = Number(o.minSpend) || 0;
  const scoped = filterReceiptsAndItems(receipts, items, {
    from: o.from,
    to: o.to,
    store: o.store,
    formats: o.formats
  });

  let fromA;
  let toA;
  let fromB;
  let toB;

  if (Array.isArray(o.periodA) && o.periodA.length === 2 && Array.isArray(o.periodB) && o.periodB.length === 2) {
    [fromA, toA] = o.periodA;
    [fromB, toB] = o.periodB;
  } else {
    const dates = [...scoped.receipts, ...scoped.items]
      .map((x) => String(x.date || '').slice(0, 10))
      .filter((d) => ISO_DATE_RE.test(d))
      .sort();
    const minDate = dates[0] || '';
    const maxDate = dates[dates.length - 1] || '';

    if (!minDate || !maxDate) {
      return {
        periodA: { from: '', to: '', receipts: 0, spend: 0, avgBasket: 0, promoSavings: 0 },
        periodB: { from: '', to: '', receipts: 0, spend: 0, avgBasket: 0, promoSavings: 0 },
        delta: { spend: 0, spendPct: null, receipts: 0, avgBasket: 0, avgBasketPct: null },
        topRisers: [],
        topFallers: [],
        newItems: [],
        droppedItems: [],
        inflation: {
          basketCostAtPriceA: 0,
          basketCostAtPriceB: 0,
          priceIndexPct: null,
          matchedProducts: 0,
          topPriceIncreases: [],
          topPriceDrops: []
        }
      };
    }

    let splitAt = ISO_DATE_RE.test(String(o.splitAt || '')) ? o.splitAt : '';
    if (!splitAt) {
      const startMs = Date.parse(minDate + 'T00:00:00Z');
      const endMs = Date.parse(maxDate + 'T00:00:00Z');
      const midDays = Math.max(1, Math.ceil((endMs - startMs) / 864e5 / 2));
      splitAt = minDate === maxDate
        ? maxDate
        : new Date(startMs + midDays * 864e5).toISOString().slice(0, 10);
    }

    fromA = minDate;
    toA = prevIsoDay(splitAt);
    fromB = splitAt;
    toB = maxDate;
  }

  const sliceA = filterReceiptsAndItems(scoped.receipts, scoped.items, { from: fromA, to: toA });
  const sliceB = filterReceiptsAndItems(scoped.receipts, scoped.items, { from: fromB, to: toB });
  const aggA = aggregate(sliceA.receipts, sliceA.items);
  const aggB = aggregate(sliceB.receipts, sliceB.items);

  const pctDelta = (a, b) => (a > 0 ? round2(((b - a) / a) * 100) : null);

  const mapA = summarizePeriodProducts(sliceA.items);
  const mapB = summarizePeriodProducts(sliceB.items);
  const allKeys = new Set([...mapA.keys(), ...mapB.keys()]);

  const risers = [];
  const fallers = [];
  const newItems = [];
  const droppedItems = [];
  const priceChanges = [];
  let basketCostAtPriceA = 0;
  let basketCostAtPriceB = 0;
  let matchedProducts = 0;

  for (const key of allKeys) {
    const a = mapA.get(key);
    const b = mapB.get(key);
    const name = (b?.name || '').length >= (a?.name || '').length ? (b?.name || a?.name) : a.name;
    const artId = b?.artId || a?.artId || '';
    const source = b?.source || a?.source || '';

    if (a && b) {
      const spendA = round2(a.spend);
      const spendB = round2(b.spend);
      const spendDelta = round2(spendB - spendA);
      const row = {
        source,
        name,
        artId,
        spendA,
        spendB,
        spendDelta,
        spendPct: pctDelta(spendA, spendB),
        unitsA: a.units,
        unitsB: b.units
      };
      if (spendDelta > 0) risers.push(row);
      else if (spendDelta < 0) fallers.push(row);

      if (a.qtyForAvg > 0 && b.qtyForAvg > 0) {
        const avgPriceA = a.spendForAvg / a.qtyForAvg;
        const avgPriceB = b.spendForAvg / b.qtyForAvg;
        if (avgPriceA > 0 && avgPriceB > 0) {
          basketCostAtPriceA += b.qtyForAvg * avgPriceA;
          basketCostAtPriceB += b.qtyForAvg * avgPriceB;
          matchedProducts += 1;
          const pricePct = round2(((avgPriceB - avgPriceA) / avgPriceA) * 100);
          if (pricePct !== 0) {
            priceChanges.push({
              name,
              artId,
              avgPriceA: round2(avgPriceA),
              avgPriceB: round2(avgPriceB),
              pricePct,
              spendB
            });
          }
        }
      }
    } else if (b && !a) {
      const spendB = round2(b.spend);
      if (spendB >= minSpend) {
        newItems.push({ source, name, artId, spendB, unitsB: b.units, receiptsB: b.receiptSet.size });
      }
    } else if (a && !b) {
      const spendA = round2(a.spend);
      if (spendA >= minSpend) {
        droppedItems.push({ source, name, artId, spendA, unitsA: a.units, receiptsA: a.receiptSet.size });
      }
    }
  }

  risers.sort((x, y) => y.spendDelta - x.spendDelta);
  fallers.sort((x, y) => x.spendDelta - y.spendDelta);
  newItems.sort((x, y) => y.spendB - x.spendB);
  droppedItems.sort((x, y) => y.spendA - x.spendA);

  const basketA = round2(basketCostAtPriceA);
  const basketB = round2(basketCostAtPriceB);

  return {
    periodA: {
      from: fromA,
      to: toA,
      receipts: aggA.totals.receipts,
      spend: aggA.totals.spend,
      avgBasket: aggA.totals.avgBasket,
      promoSavings: aggA.promoSavings
    },
    periodB: {
      from: fromB,
      to: toB,
      receipts: aggB.totals.receipts,
      spend: aggB.totals.spend,
      avgBasket: aggB.totals.avgBasket,
      promoSavings: aggB.promoSavings
    },
    delta: {
      spend: round2(aggB.totals.spend - aggA.totals.spend),
      spendPct: pctDelta(aggA.totals.spend, aggB.totals.spend),
      receipts: aggB.totals.receipts - aggA.totals.receipts,
      avgBasket: round2(aggB.totals.avgBasket - aggA.totals.avgBasket),
      avgBasketPct: pctDelta(aggA.totals.avgBasket, aggB.totals.avgBasket)
    },
    topRisers: risers.slice(0, topN),
    topFallers: fallers.slice(0, topN),
    newItems: newItems.slice(0, topN),
    droppedItems: droppedItems.slice(0, topN),
    inflation: {
      basketCostAtPriceA: basketA,
      basketCostAtPriceB: basketB,
      priceIndexPct: basketA > 0 ? round2(((basketB - basketA) / basketA) * 100) : null,
      matchedProducts,
      topPriceIncreases: priceChanges.filter((p) => p.pricePct > 0).sort((a, b) => b.pricePct - a.pricePct).slice(0, 10),
      topPriceDrops: priceChanges.filter((p) => p.pricePct < 0).sort((a, b) => a.pricePct - b.pricePct).slice(0, 10)
    }
  };
}

/**
 * Track unit price history and promo frequency over time for matching products or an artId.
 * @param {Array<Object>} [receipts]
 * @param {Array<Object>} [items]
 * @param {string|RegExp|Array|Object} [opts]
 * @returns {Object}
 */
export function priceHistory(receipts = [], items = [], opts = {}) {
  const o = normalizeQueryOpts(opts);
  const query = o.query ?? o.pattern ?? o.search ?? '';
  const artId = o.artId ? String(o.artId) : '';
  const limit = clampInt(o.limit, 10, 1, 30);
  const maxPoints = clampInt(o.maxPoints, 50, 1, 100);

  const scoped = filterReceiptsAndItems(receipts, items, {
    from: o.from,
    to: o.to,
    store: o.store,
    formats: o.formats
  });

  const { records, longestNames } = resolvePurchasedItems(scoped.items);
  const groups = new Map();

  for (const r of records) {
    if (r.netTotal <= 0) continue;
    if (artId && r.artId !== artId) continue;
    if (query !== '' && query != null) {
      const fullName = longestNames.get(r.productKey) || r.name;
      const matches =
        matchesPattern(r.name, query) ||
        matchesPattern(fullName, query) ||
        (r.artId && matchesPattern(r.artId, query));
      if (!matches) continue;
    }

    let g = groups.get(r.productKey);
    if (!g) {
      g = {
        source: r.source,
        name: longestNames.get(r.productKey) || r.name,
        artId: r.artId,
        receiptSet: new Set(),
        totalSpend: 0,
        promoPurchases: 0,
        points: []
      };
      groups.set(r.productKey, g);
    }

    if (r.receiptId != null && r.receiptId !== '') {
      g.receiptSet.add(String(r.receiptId));
    }
    g.totalSpend += r.netTotal;
    if (r.isPromo) g.promoPurchases += 1;
    g.points.push({
      date: r.date,
      store: r.store,
      qty: r.qty ?? r.units,
      unitPrice: r.paidUnitPrice,
      listUnitPrice: r.listUnitPrice,
      netTotal: r.netTotal,
      isPromo: r.isPromo
    });
  }

  const products = [...groups.values()]
    .map((g) => {
      g.points.sort((a, b) => String(a.date).localeCompare(String(b.date)));
      const prices = g.points.map((pt) => pt.unitPrice).filter((p) => Number.isFinite(p) && p > 0);
      const minPrice = prices.length ? Math.min(...prices) : null;
      const maxPrice = prices.length ? Math.max(...prices) : null;
      const avgPrice = prices.length ? round2(prices.reduce((s, p) => s + p, 0) / prices.length) : null;
      const firstPrice = prices.length ? prices[0] : null;
      const lastPrice = prices.length ? prices[prices.length - 1] : null;
      const changePct =
        firstPrice && lastPrice && firstPrice > 0 ? round2(((lastPrice - firstPrice) / firstPrice) * 100) : null;

      return {
        source: g.source,
        name: g.name,
        artId: g.artId,
        occurrences: g.points.length,
        receipts: g.receiptSet.size,
        totalSpend: round2(g.totalSpend),
        minPrice,
        maxPrice,
        avgPrice,
        firstPrice,
        lastPrice,
        changePct,
        promoPurchases: g.promoPurchases,
        promoRate: g.points.length > 0 ? round2(g.promoPurchases / g.points.length) : 0,
        points: g.points.slice(-maxPoints)
      };
    })
    .sort((a, b) => b.occurrences - a.occurrences || b.totalSpend - a.totalSpend)
    .slice(0, limit);

  return { products };
}

/**
 * Compute purchase cadence and overdue/upcoming restock candidates for recurring items.
 * @param {Array<Object>} [receipts]
 * @param {Array<Object>} [items]
 * @param {Object} [opts]
 * @returns {Object}
 */
export function cadence(receipts = [], items = [], opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const minReceipts = clampInt(o.minReceipts, 3, 2, 100);
  const limit = clampInt(o.limit, 30, 1, 100);
  const scoped = filterReceiptsAndItems(receipts, items, {
    from: o.from,
    to: o.to,
    store: o.store,
    formats: o.formats
  });

  const allDates = [...scoped.receipts, ...scoped.items]
    .map((x) => String(x.date || '').slice(0, 10))
    .filter((d) => ISO_DATE_RE.test(d))
    .sort();
  const asOf = ISO_DATE_RE.test(String(o.asOf || ''))
    ? o.asOf
    : (allDates[allDates.length - 1] || new Date().toISOString().slice(0, 10));
  const asOfMs = Date.parse(asOf + 'T00:00:00Z');

  const { records, longestNames } = resolvePurchasedItems(scoped.items);
  const groups = new Map();

  for (const r of records) {
    if (r.netTotal <= 0) continue;
    const fullName = longestNames.get(r.productKey) || r.name;
    if (PLASTIKSACK_RE.test(fullName)) continue;
    if (!ISO_DATE_RE.test(r.date)) continue;

    let g = groups.get(r.productKey);
    if (!g) {
      g = {
        source: r.source,
        name: fullName,
        artId: r.artId,
        spend: 0,
        dateSet: new Set()
      };
      groups.set(r.productKey, g);
    }
    g.spend += r.netTotal;
    g.dateSet.add(r.date);
  }

  const regular = [];
  for (const g of groups.values()) {
    if (g.dateSet.size < minReceipts) continue;
    const dates = [...g.dateSet].sort();
    const intervals = [];
    for (let i = 1; i < dates.length; i++) {
      const days = Math.round((Date.parse(dates[i] + 'T00:00:00Z') - Date.parse(dates[i - 1] + 'T00:00:00Z')) / 864e5);
      if (days >= 0) intervals.push(days);
    }
    if (!intervals.length) continue;

    const sortedIntervals = [...intervals].sort((a, b) => a - b);
    const mid = Math.floor(sortedIntervals.length / 2);
    const medianDays =
      sortedIntervals.length % 2 === 1
        ? sortedIntervals[mid]
        : round1((sortedIntervals[mid - 1] + sortedIntervals[mid]) / 2);
    const avgDays = round1(intervals.reduce((s, d) => s + d, 0) / intervals.length);
    const lastDate = dates[dates.length - 1];
    const daysSinceLast = Math.round((asOfMs - Date.parse(lastDate + 'T00:00:00Z')) / 864e5);
    const overdueRatio = medianDays > 0 ? round2(daysSinceLast / medianDays) : 0;

    regular.push({
      source: g.source,
      name: g.name,
      artId: g.artId,
      receipts: dates.length,
      spend: round2(g.spend),
      medianDays,
      avgDays,
      lastDate,
      daysSinceLast,
      overdueRatio
    });
  }

  return {
    asOf,
    regularCount: regular.length,
    overdue: regular
      .filter((r) => r.overdueRatio >= 1)
      .sort((a, b) => b.overdueRatio - a.overdueRatio || b.receipts - a.receipts)
      .slice(0, limit),
    upcoming: regular
      .filter((r) => r.overdueRatio >= 0.7 && r.overdueRatio < 1)
      .sort((a, b) => b.overdueRatio - a.overdueRatio || b.receipts - a.receipts)
      .slice(0, limit),
    allRegular: [...regular]
      .sort((a, b) => b.receipts - a.receipts || b.spend - a.spend)
      .slice(0, limit)
  };
}

/**
 * Filter and sort receipts with optional matched-item lookup and bounded line-item details.
 * @param {Array<Object>} [receipts]
 * @param {Array<Object>} [items]
 * @param {Object} [opts]
 * @returns {Object}
 */
export function queryReceipts(receipts = [], items = [], opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const includeItems = Boolean(o.includeItems);
  const limit = clampInt(o.limit, includeItems ? 10 : 15, 1, includeItems ? 10 : 50);
  const minTotal = o.minTotal != null && o.minTotal !== '' ? Number(o.minTotal) : null;
  const maxTotal = o.maxTotal != null && o.maxTotal !== '' ? Number(o.maxTotal) : null;
  const search = o.search ?? o.query ?? o.pattern ?? '';
  const sortBy = o.sortBy === 'total' ? 'total' : 'date';
  const orderDir = o.order === 'asc' ? 1 : -1;

  const scoped = filterReceiptsAndItems(receipts, items, {
    from: o.from,
    to: o.to,
    store: o.store,
    formats: o.formats
  });

  const itemsByReceipt = new Map();
  for (const it of scoped.items) {
    const key = `${it.source}|${it.receiptId}`;
    let list = itemsByReceipt.get(key);
    if (!list) {
      list = [];
      itemsByReceipt.set(key, list);
    }
    list.push(it);
  }

  const matched = [];
  for (const rc of scoped.receipts) {
    const total = Number(rc.total) || 0;
    if (minTotal !== null && Number.isFinite(minTotal) && total < minTotal) continue;
    if (maxTotal !== null && Number.isFinite(maxTotal) && total > maxTotal) continue;

    const rcItems = itemsByReceipt.get(`${rc.source}|${rc.receiptId}`) || [];
    if (search !== '' && search != null) {
      const hasMatch = rcItems.some(
        (it) => matchesPattern(it.name, search) || (it.artId && matchesPattern(it.artId, search))
      );
      if (!hasMatch) continue;
    }

    matched.push({ rc, rcItems, total });
  }

  const totalSpend = round2(matched.reduce((s, m) => s + m.total, 0));

  matched.sort((a, b) => {
    const cmp =
      sortBy === 'total'
        ? a.total - b.total
        : String(a.rc.date || '').localeCompare(String(b.rc.date || ''));
    return cmp * orderDir;
  });

  const outReceipts = matched.slice(0, limit).map(({ rc, rcItems, total }) => {
    const row = {
      source: rc.source,
      date: rc.date,
      store: rc.store,
      format: rc.format,
      receiptId: rc.receiptId,
      total,
      hasDetail: Boolean(rc.hasDetail),
      itemCount: rcItems.filter((it) => (it.lineType || LINE_TYPES.ITEM) === LINE_TYPES.ITEM).length
    };
    if (includeItems) {
      row.items = rcItems.map((it) => ({
        name: it.name,
        qty: it.qty,
        unitPrice: it.unitPrice,
        total: it.total,
        lineType: it.lineType || LINE_TYPES.ITEM
      }));
    }
    return row;
  });

  return {
    matchedCount: matched.length,
    totalSpend,
    receipts: outReceipts
  };
}
