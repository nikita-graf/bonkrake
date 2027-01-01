import { LINE_TYPES, parseTrailingMinus, createReceipt, createLineItem } from '../lib/schema.js';
import { extractPdfRuns } from '../pdf.js';

const COOP_MS_PER_DAY = 864e5;
const COOP_DAYS_PER_PAGE = 25;
const COOP_MAX_START_PAGE = 50;
const COOP_MAX_PAGE = 200;
const COOP_MAX_LIST_ITERS = 30;
const COOP_PAGE_GROWTH_FACTOR = 1.7;
const COOP_PAGE_ROW_STRIDE = 10000;
const COOP_TOTAL_LABEL_MAX_X = 70;
const COOP_TOTAL_AMOUNT_RE = /^-?\d+\.\d\d-?$/;
// A full-year fetch lost about a third of its receipts at 6 parallel requests and few retries;
// 3 parallel requests with these waits missed only 2, both online orders without a receipt. Rate limiting is suspected, not confirmed.
const COOP_CONCURRENCY = 3;
const COOP_RECEIPT_RETRY = {
  maxRetries: 3,
  maxRetries429: 3,
  retryMs: [1500, 3000, 4500],
  retryMs429: [4000, 8000, 12000]
};
// Coop sometimes answers 200 with a blank PDF. Download it again after these waits, but stop doing so
// for the rest of the run once this many receipts in a row stayed unreadable.
const COOP_UNREADABLE_RETRY_MS = [1500, 3000];
const COOP_UNREADABLE_LIMIT = 5;
const COOP_COLUMN_BOUNDS = [
  { maxX: 240, column: 'name' },
  { maxX: 290, column: 'qty' },
  { maxX: 350, column: 'price' },
  { maxX: 410, column: 'promo' },
  { maxX: 470, column: 'total' }
];

const coopEncBarcodes = new Map();

// Each run gets its own object, so a cancelled or replaced run cannot change the current run's count.
let coopOutage = createCoopOutage();

function createCoopOutage() {
  return { unreadableInRow: 0, skipRetries: false };
}

function coopColumnForX(x) {
  for (const bound of COOP_COLUMN_BOUNDS) {
    if (x < bound.maxX) return bound.column;
  }
  return 'extra';
}

/**
 * Group extracted PDF text runs by y-coordinate and parse Coop receipt item rows.
 * @param {Array<[number, number, number, string]>} runs
 * @returns {{ok: boolean, items: Array<Object>, total: string|null}}
 */
export function parseCoopPdfRuns(runs) {
  const rowsByKey = {};
  for (const [page, y, x, text] of runs) {
    const key = page * COOP_PAGE_ROW_STRIDE - y;
    (rowsByKey[key] = rowsByKey[key] || []).push([x, text]);
  }
  const rows = Object.keys(rowsByKey)
    .map(Number)
    .sort((a, b) => a - b)
    .map((key) => rowsByKey[key].sort((a, b) => a[0] - b[0]));

  const headerIdx = rows.findIndex((row) => row[0][1] === 'Artikel');
  const items = [];
  let total = null;

  for (let i = headerIdx + 1; headerIdx >= 0 && i < rows.length; i++) {
    const row = rows[i];
    if (row[0][1] === 'Total' && row[0][0] < COOP_TOTAL_LABEL_MAX_X) {
      total =
        row.find((cell) => COOP_TOTAL_AMOUNT_RE.test(cell[1]))?.[1] ??
        rows[i + 1]?.find((cell) => COOP_TOTAL_AMOUNT_RE.test(cell[1]))?.[1] ??
        null;
      break;
    }
    const rowObj = {};
    for (const [x, text] of row) {
      const col = coopColumnForX(x);
      rowObj[col] = rowObj[col] ? rowObj[col] + ' ' + text : text;
    }
    if (rowObj.total != null) items.push(rowObj);
  }

  return { ok: headerIdx >= 0, items, total };
}

/**
 * Estimate initial Coop Supercard `currentPage` from `from` (YYYY-MM-DD) to avoid repeated small steps.
 * @param {string} from
 * @param {number} [nowMs]
 * @returns {number}
 */
export function estimateCoopStartPage(from, nowMs = Date.now()) {
  const days = Math.max(1, Math.ceil((nowMs - Date.parse(from)) / COOP_MS_PER_DAY));
  return Math.min(COOP_MAX_START_PAGE, Math.max(0, Math.ceil(days / COOP_DAYS_PER_PAGE) - 1));
}

/**
 * Map parsed Coop PDF rows into canonical line items.
 * @param {{items?: Array<Object>}} parsed
 * @param {import('../lib/schema.js').Receipt} receipt
 */
export function mapCoopParsedItems(parsed, receipt) {
  const items = [];
  let lastItemName = '';

  for (const row of parsed.items || []) {
    const name = (row.name || '').trim();
    const lineType = /^Rabatt\b/.test(name)
      ? LINE_TYPES.ITEM_DISCOUNT
      : /^Bon\b/.test(name)
        ? LINE_TYPES.BON
        : LINE_TYPES.ITEM;
    items.push(
      createLineItem(receipt, {
        lineType,
        name,
        qty: parseTrailingMinus(row.qty),
        unitPrice: parseTrailingMinus(row.price),
        promoPrice: parseTrailingMinus(row.promo),
        total: parseTrailingMinus(row.total),
        extra: (row.extra || '').trim(),
        appliesTo: lineType === LINE_TYPES.ITEM ? '' : lastItemName
      })
    );
    if (lineType === LINE_TYPES.ITEM) lastItemName = name;
  }

  return items;
}

async function fetchCoopPurchaseList(from, fetchSameOrigin) {
  let purchases = [];
  let page = estimateCoopStartPage(from);
  let prevCount = -1;

  for (let iter = 0; iter < COOP_MAX_LIST_ITERS; iter++) {
    const res = await fetchSameOrigin(
      '/bin/coop/supercard/digitalReceipt/getPurchases.json?currentPage=' + page,
      { allowNeedsLogin: true, maxRetries: 0 }
    );
    if (res.needsLogin) return { needsLogin: true, purchases: [], pagesFetchedTo: page };

    purchases = res.data?.purchases || [];
    const oldestDate = purchases.at(-1)?.date?.slice(0, 10);
    if (!purchases.length || purchases.length === prevCount || oldestDate < from || page >= COOP_MAX_PAGE) {
      break;
    }
    prevCount = purchases.length;
    page = page ? Math.min(COOP_MAX_PAGE, Math.ceil(page * COOP_PAGE_GROWTH_FACTOR) + 1) : 1;
  }

  return { needsLogin: false, purchases, pagesFetchedTo: page };
}

export const coopAdapter = {
  name: 'coop',
  allowedHosts: ['www.supercard.ch', 'www.coop.ch'],
  defaultConcurrency: COOP_CONCURRENCY,
  reconcileTolerance: 0.06,
  cleanup() {
    coopEncBarcodes.clear();
    coopOutage = createCoopOutage();
  },

  async fetchList(opts, { fetchSameOrigin }) {
    coopEncBarcodes.clear();
    coopOutage = createCoopOutage();
    const formats = Array.isArray(opts.formats) && opts.formats.length ? opts.formats : null;
    const { needsLogin, purchases, pagesFetchedTo } = await fetchCoopPurchaseList(opts.from, fetchSameOrigin);
    if (needsLogin) return { needsLogin: true };

    const seen = new Set();
    const receipts = [];
    for (const purchase of purchases) {
      const dedupKey = purchase.barcode || purchase.date + purchase.total?.amount;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const date = String(purchase.date || '').slice(0, 10);
      if (date < opts.from || date > opts.to) continue;
      const format = purchase.location?.formatId || '';
      if (formats && !formats.includes(format)) continue;

      const receiptId = purchase.barcode || dedupKey;
      const hasDetail = Boolean(purchase.encBarcode);
      if (hasDetail && !opts.totalsOnly) {
        coopEncBarcodes.set(receiptId, purchase.encBarcode);
      }

      receipts.push(
        createReceipt({
          source: 'coop',
          date,
          store: purchase.location?.name || '',
          format,
          receiptId,
          total: (Number(purchase.total?.amount) || 0) / 100,
          hasDetail
        })
      );
    }

    return { receipts, meta: { pagesFetchedTo } };
  },

  async fetchDetail(receipt, { fetchSameOrigin }) {
    const encBarcode = coopEncBarcodes.get(receipt.receiptId);
    coopEncBarcodes.delete(receipt.receiptId);
    if (!encBarcode) return { noDetail: true, reason: 'no receipt' };

    const url = '/bin/coop/kbk/kassenzettelpoc?bc=' + encodeURIComponent(encBarcode) + '&pdfType=receipt';
    const outage = coopOutage;

    for (let attempt = 0; ; attempt++) {
      const { data } = await fetchSameOrigin(url, {
        responseType: 'arrayBuffer',
        ...COOP_RECEIPT_RETRY,
        // The browser caches receipts, so a repeat must bypass the cache to replace a blank one.
        ...(attempt > 0 && { cache: 'reload' })
      });
      const parsed = parseCoopPdfRuns(await extractPdfRuns(data));
      if (parsed.ok) {
        outage.unreadableInRow = 0;
        return { items: mapCoopParsedItems(parsed, receipt), odd: [] };
      }

      // Checked again after the wait: the limit may be reached, or the run replaced, in the meantime.
      const mayRetry = () =>
        attempt < COOP_UNREADABLE_RETRY_MS.length && !outage.skipRetries && outage === coopOutage;
      if (mayRetry()) {
        await new Promise((resolve) => setTimeout(resolve, COOP_UNREADABLE_RETRY_MS[attempt]));
      }
      if (!mayRetry()) break;
    }

    outage.unreadableInRow += 1;
    if (outage.unreadableInRow >= COOP_UNREADABLE_LIMIT) outage.skipRetries = true;
    throw new Error('unreadable receipt (no header)');
  }
};
