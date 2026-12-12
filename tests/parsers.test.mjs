import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseMigrosHtml, migrosAdapter } from '../skills/bonkrake/scripts/adapters/migros.js';
import { extractPdfRuns } from '../skills/bonkrake/scripts/pdf.js';
import {
  parseCoopPdfRuns,
  mapCoopParsedItems,
  estimateCoopStartPage
} from '../skills/bonkrake/scripts/adapters/coop.js';
import { parseLidlHtml } from '../skills/bonkrake/scripts/adapters/lidl.js';
import { MiniDOMParser, buildTestPdf } from './helpers.mjs';

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

test('parseMigrosHtml parses items, returns, Bons, and ignores PII sections', () => {
  const html = fs.readFileSync(path.join(fixturesDir, 'migros-receipt.html'), 'utf8');
  const receipt = {
    source: 'migros',
    date: '2026-12-01',
    store: 'M Musterstadt',
    format: '',
    receiptId: 'tx-1',
    total: 8.75,
    hasDetail: true
  };

  const res = parseMigrosHtml(html, receipt, MiniDOMParser);
  assert.deepEqual(res.odd, []);
  assert.equal(res.items.length, 6);

  const [milk, butter, oil, ret, bon, promo] = res.items;
  assert.equal(milk.name, 'Bio Vollmilch 1L');
  assert.equal(milk.qty, 2);
  assert.equal(milk.saved, 0.5);
  assert.equal(milk.total, 3.4);

  assert.equal(butter.saved, '');
  assert.equal(oil.total, 12.9);

  assert.equal(ret.name, 'Warenrücknahme Kaffeebohnen 500g');
  assert.equal(ret.qty, -1);
  assert.equal(ret.total, -4.95);

  assert.equal(bon.lineType, 'receipt_discount');
  assert.equal(bon.total, -5);
  assert.equal(promo.name, 'Total weitere Rabatte');
  assert.equal(promo.total, -1.2);

  // Verify ignored sections (.eftpayments, .cumukus, .barcode) were not added
  assert.ok(!res.items.some((i) => /TWINT|Cumulus Nr|9999/i.test(i.name)));

  const sum = res.items.reduce((s, i) => s + Number(i.total), 0);
  assert.ok(Math.abs(sum - receipt.total) < 0.001);
});

test('extractPdfRuns + parseCoopPdfRuns + mapCoopParsedItems parses Flate PDF and skips header PII', async () => {
  const stream = [
    'BT',
    '1 0 0 1 50 780 Tm (Supercard Nr. 2501999999999) Tj',
    '1 0 0 1 50 740 Tm (Artikel) Tj',
    '0 -20 Td (Bio Banane) Tj 200 0 Td (1) Tj 50 0 Td (3.20) Tj 60 0 Td (2.50) Tj 60 0 Td (2.50) Tj 50 0 Td (#) Tj',
    '1 0 0 1 50 700 Tm (Rabatt 20%) Tj 370 0 Td (0.50-) Tj',
    '1 0 0 1 50 680 Tm (Bon Supercard) Tj 370 0 Td (1.00-) Tj',
    '1 0 0 1 50 650 Tm (Total) Tj 370 0 Td (1.00) Tj',
    'ET'
  ].join('\n');

  const pdfBytes = await buildTestPdf(stream);
  const runs = await extractPdfRuns(pdfBytes);
  const parsed = parseCoopPdfRuns(runs);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.total, '1.00');

  const receipt = {
    source: 'coop',
    date: '2026-12-02',
    store: 'Bern Bahnhof',
    format: 'retail',
    receiptId: 'coop-1',
    total: 1.0,
    hasDetail: true
  };
  const items = mapCoopParsedItems(parsed, receipt);
  assert.equal(items.length, 3);
  assert.equal(items[0].name, 'Bio Banane');
  assert.equal(items[0].promoPrice, 2.5);
  assert.equal(items[0].extra, '#');
  assert.equal(items[1].lineType, 'item_discount');
  assert.equal(items[1].total, -0.5);
  assert.equal(items[1].appliesTo, 'Bio Banane');
  assert.equal(items[2].lineType, 'bon');
  assert.equal(items[2].total, -1.0);
  assert.ok(!items.some((i) => /2501999/.test(i.name)));
});

test('extractPdfRuns enforces maxStreamBytes, maxTotalBytes, and guards missing endstream', async () => {
  const bigStream = 'BT\n1 0 0 1 50 700 Tm (' + 'A'.repeat(4096) + ') Tj\nET';
  const pdfBytes = await buildTestPdf(bigStream);
  await assert.rejects(() => extractPdfRuns(pdfBytes, { maxStreamBytes: 1024 }), /too large/);
  await assert.rejects(() => extractPdfRuns(pdfBytes, { maxTotalBytes: 2048 }), /total content too large/);

  const truncated = Uint8Array.from(
    '%PDF-1.4\n1 0 obj\n<< >>\nstream\nBT (no endstream) Tj ET',
    (c) => c.charCodeAt(0)
  );
  const runs = await extractPdfRuns(truncated);
  assert.deepEqual(runs, []);
});

test('extractPdfRuns handles 6 concurrent PDF parses without regex lastIndex races', async () => {
  const pdfs = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      buildTestPdf(`BT\n1 0 0 1 50 740 Tm (Artikel) Tj\n0 -20 Td (Item-${i}) Tj 370 0 Td (${i + 1}.00) Tj\nET`)
    )
  );
  const results = await Promise.all(pdfs.map((bytes) => extractPdfRuns(bytes)));
  results.forEach((runs, i) => {
    const parsed = parseCoopPdfRuns(runs);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.items[0].name, `Item-${i}`);
    assert.equal(parsed.items[0].total, `${i + 1}.00`);
  });
});

test('migrosAdapter store string filter treats regex metacharacters as literal substrings', async () => {
  const res = await migrosAdapter.fetchList(
    { from: '2026-12-01', to: '2026-12-31', store: 'M (City)+' },
    {
      fetchSameOrigin: async () => ({
        data: [
          { transactionId: '1', transactionDate: '2026-12-01', storeName: 'M (City)+ Bern', total: 5, hasDetail: true },
          { transactionId: '2', transactionDate: '2026-12-01', storeName: 'M City Zurich', total: 6, hasDetail: true }
        ]
      })
    }
  );
  assert.equal(res.receipts.length, 1);
  assert.equal(res.receipts[0].receiptId, '1');
});

test('estimateCoopStartPage scales smoothly with date range', () => {
  const now = Date.parse('2026-12-12T12:00:00Z');
  assert.equal(estimateCoopStartPage('2026-12-01', now), 0);
  assert.equal(estimateCoopStartPage('2026-01-01', now), 13);
  assert.equal(estimateCoopStartPage('2020-01-01', now), 50);
});

test('parseLidlHtml parses multi-qty, weighed items, discounts, and rounding', () => {
  const html = fs.readFileSync(path.join(fixturesDir, 'lidl-receipt.html'), 'utf8');
  const receipt = {
    source: 'lidl',
    date: '2026-12-03',
    store: 'Zürich (Fil.Nr. 0123)',
    format: '',
    receiptId: 'lidl-1',
    total: 7.7,
    hasDetail: true
  };

  const items = parseLidlHtml(html, receipt, MiniDOMParser);
  assert.equal(items.length, 4);

  assert.equal(items[0].name, 'Bio Haferdrink Baris');
  assert.equal(items[0].qty, 2);
  assert.equal(items[0].total, 3.58);

  assert.equal(items[1].name, 'Schweizer Emmentaler');
  assert.equal(items[1].qty, 0.258);
  assert.equal(items[1].unitPrice, 20);
  assert.equal(items[1].total, 5.16);

  assert.equal(items[2].lineType, 'item_discount');
  assert.equal(items[2].total, -1);
  assert.equal(items[2].appliesTo, 'Schweizer Emmentaler');

  assert.equal(items[3].lineType, 'rounding');
  assert.equal(items[3].total, -0.04);

  const sum = items.reduce((s, i) => s + Number(i.total), 0);
  assert.ok(Math.abs(sum - receipt.total) < 0.001);
});
