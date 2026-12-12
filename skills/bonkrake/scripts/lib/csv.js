import { CSV_SCHEMA } from './schema.js';

export const FORMULA_TRIGGER_RE = /^[\s\t\r\n]*[=+\-@]|^[\t\r]/;
export const DEFAULT_CSV_FILENAME = 'bonkrake-receipts.csv';

/**
 * Format a CSV cell with strict spreadsheet formula-injection protection on all text columns.
 * @param {unknown} value
 * @param {boolean} [isNumeric]
 * @returns {string}
 */
export function sanitizeCsvCell(value, isNumeric = false) {
  if (isNumeric) {
    if (value == null || value === '') return '';
    const num = Number(value);
    return Number.isFinite(num) ? String(num) : '';
  }
  let text = value == null ? '' : String(value);
  if (FORMULA_TRIGGER_RE.test(text)) {
    text = "'" + text;
  }
  if (/[",\n\r]/.test(text)) {
    return '"' + text.replace(/"/g, '""') + '"';
  }
  return text;
}

/**
 * Sanitize a user-supplied filename and ensure a `.csv` extension.
 * @param {string} [filename]
 * @returns {string}
 */
export function sanitizeCsvFilename(filename = DEFAULT_CSV_FILENAME) {
  let safeName = String(filename || DEFAULT_CSV_FILENAME)
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '');
  if (!safeName) safeName = DEFAULT_CSV_FILENAME;
  if (!safeName.toLowerCase().endsWith('.csv')) safeName += '.csv';
  return safeName;
}

/**
 * Serialize canonical line items into a formula-safe CSV string.
 * @param {Array<Object>} [items]
 * @returns {string}
 */
export function toCsv(items = []) {
  const header = CSV_SCHEMA.map((col) => col.column).join(',');
  const lines = [header];
  for (const item of items) {
    const row = CSV_SCHEMA.map((col) => sanitizeCsvCell(item[col.field], col.numeric));
    lines.push(row.join(','));
  }
  return lines.join('\n');
}

/**
 * Trigger a browser download of canonical line items as CSV and immediately revoke the Blob URL.
 * @param {Array<Object>} [items]
 * @param {string} [filename]
 * @returns {{filename: string, bytes: number, rows: number}}
 */
export function downloadCsv(items = [], filename = DEFAULT_CSV_FILENAME) {
  const safeName = sanitizeCsvFilename(filename);
  const csv = toCsv(items);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = safeName;
  anchor.style.display = 'none';
  try {
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    URL.revokeObjectURL(url);
  }
  return { filename: safeName, bytes: blob.size, rows: items.length };
}
