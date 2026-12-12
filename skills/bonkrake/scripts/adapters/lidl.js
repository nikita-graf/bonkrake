import { LINE_TYPES, createReceipt, createLineItem } from '../lib/schema.js';

const LIDL_PAGE_BATCH_SIZE = 6;
const LIDL_MAX_PAGES = 200;
const LIDL_DEFAULT_PAGE_SIZE = 10;
const LIDL_ARTICLE_TOTAL_RE = /(-?\d+\.\d\d)(-?)\s+[A-Z]\d?$/;
const LIDL_WEIGHED_RE = /([\d.]+)\s*kg x ([\d.]+)/;
const LIDL_DISCOUNT_TOTAL_RE = /(-?\d+\.\d\d)-?$/;
const LIDL_ROUNDING_RE = /^(.*?gerundet|Rundung.*?)\s+(-?\d+\.\d\d)$/i;

/**
 * Parse grouped `.purchase_list` and `.purchase_summary` elements into canonical Lidl line items.
 * @param {Array<{classes: Set<string>, text: string, dataset: Object}>} purchaseGroups
 * @param {Array<{classes: Set<string>, text: string, dataset: Object}>} summaryGroups
 * @param {import('../lib/schema.js').Receipt} receipt
 */
export function parseLidlLineGroups(purchaseGroups, summaryGroups, receipt) {
  const items = [];
  let lastItem = null;

  for (const group of purchaseGroups) {
    const text = String(group.text || '').replace(/\s+/g, ' ').trim();
    const ds = group.dataset || {};

    if (group.classes.has('article')) {
      const match = text.match(LIDL_ARTICLE_TOTAL_RE);
      if (match) {
        lastItem = createLineItem(receipt, {
          lineType: LINE_TYPES.ITEM,
          name: ds.artDescription || '',
          artId: ds.artId || '',
          qty: ds.artQuantity ? Number(ds.artQuantity) : 1,
          unitPrice: Number(ds.unitPrice),
          total: Number(match[1]) * (match[2] ? -1 : 1),
          vat: ds.taxType || ''
        });
        items.push(lastItem);
      } else {
        const weighedMatch = text.match(LIDL_WEIGHED_RE);
        if (weighedMatch && lastItem) {
          lastItem.qty = Number(weighedMatch[1]);
          lastItem.unitPrice = Number(weighedMatch[2]);
        }
      }
    } else if (group.classes.has('discount')) {
      const match = text.match(LIDL_DISCOUNT_TOTAL_RE);
      if (match) {
        items.push(
          createLineItem(receipt, {
            lineType: LINE_TYPES.ITEM_DISCOUNT,
            name: text.replace(/\s*-?\d+\.\d\d-?$/, ''),
            total: Number(match[1]),
            appliesTo: lastItem?.name || ''
          })
        );
      }
    }
  }

  for (const group of summaryGroups) {
    const text = String(group.text || '').replace(/\s+/g, ' ').trim();
    const match = text.match(LIDL_ROUNDING_RE);
    if (match) {
      items.push(
        createLineItem(receipt, {
          lineType: LINE_TYPES.ROUNDING,
          name: match[1],
          total: Number(match[2])
        })
      );
    }
  }

  return items;
}

function collectLidlGroups(doc, selector) {
  const grouped = new Map();
  for (const span of doc.querySelectorAll(selector)) {
    if (!grouped.has(span.id)) {
      grouped.set(span.id, { classes: new Set(), text: '', dataset: span.dataset || {} });
    }
    const entry = grouped.get(span.id);
    for (const cls of String(span.className || '').split(/\s+/)) {
      if (cls) entry.classes.add(cls);
    }
    entry.text += span.textContent || '';
  }
  return [...grouped.values()];
}

/**
 * Parse a Lidl `htmlPrintedReceipt` string into canonical line items.
 * @param {string} html
 * @param {import('../lib/schema.js').Receipt} receipt
 * @param {typeof DOMParser} [DOMParserImpl]
 */
export function parseLidlHtml(html, receipt, DOMParserImpl = globalThis.DOMParser) {
  const doc = new DOMParserImpl().parseFromString(html || '', 'text/html');
  const purchaseGroups = collectLidlGroups(doc, '.purchase_list [id^=purchase_list_line_]');
  const summaryGroups = collectLidlGroups(doc, '.purchase_summary [id^=purchase_summary_]');
  return parseLidlLineGroups(purchaseGroups, summaryGroups, receipt);
}

async function fetchLidlTicketPages(from, fetchSameOrigin) {
  const firstRes = await fetchSameOrigin('/mre/api/v1/tickets?country=CH&page=1', {
    allowNeedsLogin: true,
    maxRetries: 0
  });
  if (firstRes.needsLogin) return { needsLogin: true, tickets: [] };

  const firstPage = firstRes.data || {};
  const tickets = [...(firstPage.items || [])];
  const totalCount = firstPage.totalCount || Infinity;
  const maxPage = Math.min(
    LIDL_MAX_PAGES,
    Math.ceil((firstPage.totalCount || 0) / (firstPage.size || LIDL_DEFAULT_PAGE_SIZE)) || LIDL_MAX_PAGES
  );

  for (
    let startPage = 2;
    startPage <= maxPage && tickets.length < totalCount && tickets.at(-1)?.date?.slice(0, 10) >= from;
    startPage += LIDL_PAGE_BATCH_SIZE
  ) {
    const pageNums = Array.from(
      { length: Math.min(LIDL_PAGE_BATCH_SIZE, maxPage - startPage + 1) },
      (_, offset) => startPage + offset
    );
    const pages = await Promise.all(
      pageNums.map((page) => fetchSameOrigin('/mre/api/v1/tickets?country=CH&page=' + page).then((r) => r.data))
    );
    let stop = false;
    for (const pageData of pages) {
      if (!pageData?.items?.length) {
        stop = true;
        break;
      }
      tickets.push(...pageData.items);
      if (pageData.items.at(-1).date.slice(0, 10) < from) {
        stop = true;
        break;
      }
    }
    if (stop) break;
  }

  return { needsLogin: false, tickets };
}

export const lidlAdapter = {
  name: 'lidl',
  allowedHosts: ['www.lidl.ch'],
  defaultConcurrency: 8,
  reconcileTolerance: 0.005,

  async fetchList(opts, { fetchSameOrigin }) {
    const { needsLogin, tickets } = await fetchLidlTicketPages(opts.from, fetchSameOrigin);
    if (needsLogin) return { needsLogin: true };

    const receipts = tickets
      .filter((ticket) => {
        const date = String(ticket.date || '').slice(0, 10);
        return date >= opts.from && date <= opts.to;
      })
      .map((ticket) =>
        createReceipt({
          source: 'lidl',
          date: String(ticket.date || '').slice(0, 10),
          store: ticket.store,
          receiptId: ticket.id,
          total: ticket.totalAmount,
          hasDetail: Boolean(ticket.isHtml)
        })
      );

    return { receipts };
  },

  async fetchDetail(receipt, { fetchSameOrigin }) {
    const url = `/mre/api/v1/tickets/${encodeURIComponent(String(receipt.receiptId))}?country=CH&languageCode=de-CH`;
    const { data } = await fetchSameOrigin(url);
    const items = parseLidlHtml(data?.ticket?.htmlPrintedReceipt, receipt);
    if (!items.length) throw new Error('no lines');
    return { items, odd: [] };
  }
};
