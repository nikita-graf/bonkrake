/**
 * @typedef {Object} Receipt
 * @property {string} source
 * @property {string} date
 * @property {string} store
 * @property {string} format
 * @property {string} receiptId
 * @property {number} total
 * @property {boolean} hasDetail
 */

/**
 * @typedef {Object} LineItem
 * @property {string} source
 * @property {string} date
 * @property {string} store
 * @property {string} format
 * @property {string} receiptId
 * @property {string} lineType
 * @property {string} name
 * @property {string} artId
 * @property {number|string} qty
 * @property {number|string} unitPrice
 * @property {number|string} promoPrice
 * @property {number|string} saved
 * @property {number|string} total
 * @property {string} vat
 * @property {string} extra
 * @property {string} appliesTo
 */

/**
 * @typedef {Object} Adapter
 * @property {string} name
 * @property {string[]} [allowedHosts]
 * @property {number} [defaultConcurrency]
 * @property {number} [reconcileTolerance]
 * @property {() => void} [cleanup]
 * @property {(opts: Object, helpers: Object) => Promise<{needsLogin?: boolean, receipts?: Receipt[], meta?: Object}>} fetchList
 * @property {(receipt: Receipt, helpers: Object) => Promise<{noDetail?: boolean, reason?: string, items?: LineItem[], odd?: Array}>} fetchDetail
 */

/**
 * @typedef {Object} RuntimeOptions
 * @property {string} from
 * @property {string} to
 * @property {boolean} [totalsOnly]
 * @property {number} [concurrency]
 * @property {number} [timeoutMs]
 * @property {boolean} [aggregate]
 * @property {boolean} [cleanup]
 * @property {number} [topN]
 */

/**
 * @typedef {Object} AggregateSummary
 * @property {Object} totals
 * @property {number} promoSavings
 * @property {{bon: number, receipt_discount: number, rounding: number}} receiptDeductions
 * @property {Array<Object>} topBySpend
 * @property {Array<Object>} topByReceipts
 * @property {Array<Object>} topByUnits
 */

export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const LINE_TYPES = Object.freeze({
  ITEM: 'item',
  ITEM_DISCOUNT: 'item_discount',
  BON: 'bon',
  RECEIPT_DISCOUNT: 'receipt_discount',
  ROUNDING: 'rounding'
});

export const CSV_SCHEMA = [
  { column: 'source', field: 'source', numeric: false },
  { column: 'date', field: 'date', numeric: false },
  { column: 'store', field: 'store', numeric: false },
  { column: 'format', field: 'format', numeric: false },
  { column: 'receipt_id', field: 'receiptId', numeric: false },
  { column: 'line_type', field: 'lineType', numeric: false },
  { column: 'item', field: 'name', numeric: false },
  { column: 'art_id', field: 'artId', numeric: false },
  { column: 'qty', field: 'qty', numeric: true },
  { column: 'unit_price', field: 'unitPrice', numeric: true },
  { column: 'promo_price', field: 'promoPrice', numeric: true },
  { column: 'saved', field: 'saved', numeric: true },
  { column: 'total', field: 'total', numeric: true },
  { column: 'vat', field: 'vat', numeric: false },
  { column: 'extra', field: 'extra', numeric: false },
  { column: 'applies_to_item', field: 'appliesTo', numeric: false }
];

export const CSV_COLUMNS = CSV_SCHEMA.map((entry) => entry.column);
export const CSV_NUMERIC_COLS = new Set(
  CSV_SCHEMA.filter((entry) => entry.numeric).map((entry) => entry.column)
);

/**
 * Round a number to 2 decimal places.
 * @param {number} value
 * @returns {number}
 */
export function round2(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Parse a numeric string that may have a trailing minus (e.g. "7.95-").
 * Returns '' for empty or '*' markers.
 * @param {unknown} val
 * @returns {number|''}
 */
export function parseTrailingMinus(val) {
  if (val == null || val === '' || val === '*') return '';
  const text = String(val).trim();
  if (!text || text === '*') return '';
  const normalized = text.endsWith('-') ? '-' + text.slice(0, -1) : text;
  const num = Number(normalized);
  return Number.isFinite(num) ? num : '';
}

/**
 * Build a canonical receipt record.
 * @param {Partial<Receipt>} fields
 * @returns {Receipt}
 */
export function createReceipt({
  source,
  date,
  store = '',
  format = '',
  receiptId,
  total,
  hasDetail = false
}) {
  return {
    source,
    date,
    store,
    format,
    receiptId,
    total,
    hasDetail
  };
}

/**
 * Build a canonical line item inheriting receipt metadata with empty-string defaults.
 * @param {Partial<Receipt>} receipt
 * @param {Partial<LineItem>} [overrides]
 * @returns {LineItem}
 */
export function createLineItem(receipt, overrides = {}) {
  return {
    source: receipt.source || '',
    date: receipt.date || '',
    store: receipt.store || '',
    format: receipt.format || '',
    receiptId: receipt.receiptId ?? '',
    lineType: LINE_TYPES.ITEM,
    name: '',
    artId: '',
    qty: '',
    unitPrice: '',
    promoPrice: '',
    saved: '',
    total: '',
    vat: '',
    extra: '',
    appliesTo: '',
    ...overrides
  };
}
