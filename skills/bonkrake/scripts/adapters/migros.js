import { LINE_TYPES, parseTrailingMinus, createReceipt, createLineItem } from '../lib/schema.js';

const MIGROS_SKIP_RE = /^(Zwischentotal|Sous-total|Total intermedio|Subtotal)/i;
const MIGROS_ARTICLE_LINE_RE = /^(.*?)\s+(-?[\d.]+-?)\s+(-?[\d.]+-?)(?:\s+(-?[\d.]+-?|\*))?\s+(-?[\d.]+-?)\s+([A-Z]?\d)\s*$/;
const MIGROS_DISCOUNT_LINE_RE = /^\s*(.*?)\s{2,}([\d.]+)-\s*\d?\s*$/;

export const MIGROS_IGNORED_SECTIONS =
  '.article,.total,.payment,.discounttotal,.bonuspoints,.eftpayments,.cumukus,.vat,.footer,.store,.wrapper-logo,.thanks,.barcode,.disclaimer';

function matchesMigrosStoreFilter(storeName, storeFilter) {
  if (storeFilter instanceof RegExp) return storeFilter.test(storeName);
  if (typeof storeFilter === 'string' && storeFilter) {
    return storeName.toLowerCase().includes(storeFilter.toLowerCase());
  }
  return true;
}

/**
 * Parse fixed-width `.article` text lines from a Migros HTML receipt.
 * @param {string} articleText
 * @param {import('../lib/schema.js').Receipt} receipt
 */
export function parseMigrosArticleLines(articleText, receipt) {
  const items = [];
  const odd = [];
  let pendingName = '';

  for (const line of String(articleText || '').split('\n').slice(1)) {
    const trimmed = line.trim();
    if (!trimmed || MIGROS_SKIP_RE.test(trimmed)) continue;

    const match = line.match(MIGROS_ARTICLE_LINE_RE);
    if (!match) {
      pendingName = pendingName ? pendingName + ' ' + trimmed : trimmed;
      continue;
    }

    const inlineName = match[1].trim();
    const name = pendingName ? (inlineName ? pendingName + ' ' + inlineName : pendingName) : inlineName;
    pendingName = '';

    items.push(
      createLineItem(receipt, {
        lineType: LINE_TYPES.ITEM,
        name,
        qty: parseTrailingMinus(match[2]),
        unitPrice: parseTrailingMinus(match[3]),
        saved: parseTrailingMinus(match[4]),
        total: parseTrailingMinus(match[5]),
        vat: match[6]
      })
    );
  }

  if (pendingName) odd.push([receipt.receiptId, pendingName]);
  return { items, odd };
}

/**
 * Parse receipt-level discount lines (Cumulus Bons, range promos, rounding) from a non-ignored section.
 * @param {string} sectionText
 * @param {import('../lib/schema.js').Receipt} receipt
 */
export function parseMigrosDiscountLines(sectionText, receipt) {
  const items = [];
  for (const line of String(sectionText || '').split('\n')) {
    const match = line.match(MIGROS_DISCOUNT_LINE_RE);
    if (!match) continue;
    items.push(
      createLineItem(receipt, {
        lineType: LINE_TYPES.RECEIPT_DISCOUNT,
        name: match[1].trim(),
        total: -Number(match[2])
      })
    );
  }
  return items;
}

/**
 * Parse a complete Migros HTML receipt document into canonical line items.
 * @param {string} html
 * @param {import('../lib/schema.js').Receipt} receipt
 * @param {typeof DOMParser} [DOMParserImpl]
 */
export function parseMigrosHtml(html, receipt, DOMParserImpl = globalThis.DOMParser) {
  const doc = new DOMParserImpl().parseFromString(html || '', 'text/html');
  const articleEl = doc.querySelector('.article');
  if (!articleEl) return { noDetail: true, reason: 'no .article' };

  const { items, odd } = parseMigrosArticleLines(articleEl.textContent, receipt);
  for (const section of doc.querySelectorAll('.wrapper > div')) {
    if (section.matches(MIGROS_IGNORED_SECTIONS)) continue;
    items.push(...parseMigrosDiscountLines(section.textContent, receipt));
  }
  return { items, odd };
}

export const migrosAdapter = {
  name: 'migros',
  allowedHosts: ['account.migros.ch'],
  defaultConcurrency: 8,
  reconcileTolerance: 0.06,

  async fetchList(opts, { fetchSameOrigin }) {
    const url = `/ma/api/user/receipt?dateFrom=${encodeURIComponent(opts.from)}&dateTo=${encodeURIComponent(opts.to)}`;
    const res = await fetchSameOrigin(url, { allowNeedsLogin: true, maxRetries: 0 });
    if (res.needsLogin) return { needsLogin: true };

    const receipts = (res.data || [])
      .filter((rc) => matchesMigrosStoreFilter(String(rc.storeName || ''), opts.store))
      .map((rc) =>
        createReceipt({
          source: 'migros',
          date: rc.transactionDate,
          store: rc.storeName,
          receiptId: rc.transactionId,
          total: rc.total,
          hasDetail: Boolean(rc.hasDetail)
        })
      );
    return { receipts };
  },

  async fetchDetail(receipt, { fetchSameOrigin }) {
    const url = `/ma/api/user/receipt/${encodeURIComponent(String(receipt.receiptId))}?type=HTML`;
    const { data } = await fetchSameOrigin(url, { responseType: 'text' });
    return parseMigrosHtml(data, receipt);
  }
};
