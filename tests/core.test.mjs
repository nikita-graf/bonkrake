import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  CSV_SCHEMA,
  CSV_COLUMNS,
  CSV_NUMERIC_COLS,
  createReceipt,
  createLineItem,
  fetchSameOrigin,
  runWorkerPool,
  sanitizeCsvCell,
  sanitizeCsvFilename,
  toCsv,
  aggregate,
  searchItems,
  comparePeriods,
  priceHistory,
  cadence,
  queryReceipts,
  createRuntime
} from '../skills/bonkrake/scripts/core.js';
import { jsonRes, createBrowserContext } from './helpers.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'skills', 'bonkrake', 'scripts', 'dist');

test('CSV_SCHEMA, createReceipt, createLineItem, and sanitizeCsvFilename remain consistent', () => {
  assert.equal(CSV_SCHEMA.length, 16);
  assert.deepEqual(CSV_COLUMNS, CSV_SCHEMA.map((c) => c.column));
  assert.deepEqual(
    [...CSV_NUMERIC_COLS],
    ['qty', 'unit_price', 'promo_price', 'saved', 'total']
  );

  const rc = createReceipt({
    source: 'migros',
    date: '2026-12-01',
    store: 'M Bern',
    receiptId: 'r1',
    total: 5.5
  });
  assert.deepEqual(rc, {
    source: 'migros',
    date: '2026-12-01',
    store: 'M Bern',
    format: '',
    receiptId: 'r1',
    total: 5.5,
    hasDetail: false
  });

  const item = createLineItem(rc, { name: 'Milch', qty: 1, total: 5.5 });
  assert.equal(item.source, 'migros');
  assert.equal(item.lineType, 'item');
  assert.equal(item.appliesTo, '');
  assert.equal(item.vat, '');

  assert.equal(sanitizeCsvFilename('evil..html'), 'evil.html.csv');
  assert.equal(sanitizeCsvFilename('..'), 'bonkrake-receipts.csv');
  assert.equal(sanitizeCsvFilename('my-export.CSV'), 'my-export.CSV');
});

test('fetchSameOrigin blocks cross-origin URLs, enforces manual redirects & same-origin credentials, and retries 429', async () => {
  await assert.rejects(() => fetchSameOrigin('https://evil.example/api'), /Blocked non-relative URL/);
  await assert.rejects(() => fetchSameOrigin('//evil.example/api'), /Blocked non-relative URL/);

  let seenOpts;
  const htmlRedirect = await fetchSameOrigin('/ma/api/test', {
    allowNeedsLogin: true,
    fetchImpl: async (_url, opts) => {
      seenOpts = opts;
      return new Response('<html>Login</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }
  });
  assert.equal(seenOpts.credentials, 'same-origin');
  assert.equal(seenOpts.redirect, 'manual');
  assert.deepEqual(htmlRedirect, { needsLogin: true });

  const opaqueRedirect = await fetchSameOrigin('/ma/api/test', {
    allowNeedsLogin: true,
    fetchImpl: async () => ({ type: 'opaqueredirect', status: 0 })
  });
  assert.deepEqual(opaqueRedirect, { needsLogin: true });

  await assert.rejects(
    () =>
      fetchSameOrigin('/ma/api/test', {
        maxRetries: 0,
        fetchImpl: async () => ({ type: 'opaqueredirect', status: 0 })
      }),
    /Unexpected redirect/
  );

  let calls = 0;
  const retried = await fetchSameOrigin('/ma/api/test', {
    retryMs429: 1,
    maxRetries429: 2,
    fetchImpl: async () => {
      calls += 1;
      return calls < 3 ? new Response('', { status: 429 }) : jsonRes({ ok: true });
    }
  });
  assert.equal(calls, 3);
  assert.deepEqual(retried, { data: { ok: true } });
});

test('runWorkerPool respects concurrency cap and runs all tasks', async () => {
  let active = 0;
  let peak = 0;
  const done = [];
  await runWorkerPool(
    [1, 2, 3, 4, 5, 6, 7],
    3,
    async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      done.push(item);
      active -= 1;
    }
  );
  assert.ok(peak <= 3);
  assert.equal(done.length, 7);
});

test('sanitizeCsvCell and toCsv guard all formula payloads on every text column', () => {
  assert.equal(sanitizeCsvCell('=1+1', false), "'=1+1");
  assert.equal(sanitizeCsvCell(' =1+1', false), "' =1+1");
  assert.equal(sanitizeCsvCell('\n@SUM(A1)', false), "\"'\n@SUM(A1)\"");
  assert.equal(sanitizeCsvCell('\t+cmd', false), "'\t+cmd");
  assert.equal(sanitizeCsvCell('-10% Rabatt', false), "'-10% Rabatt");
  assert.equal(sanitizeCsvCell(NaN, true), '');
  assert.equal(sanitizeCsvCell(12.34, true), '12.34');

  const csv = toCsv([
    {
      source: 'migros',
      date: '2026-12-01',
      store: '=HYPERLINK("x")',
      format: '+fmt',
      receiptId: '@id',
      lineType: 'item',
      name: '-10% Apfel, Bio',
      artId: '\t123',
      qty: 2,
      unitPrice: 1.5,
      promoPrice: '',
      saved: 0.4,
      total: 2.6,
      vat: '=V1',
      extra: ' +extra',
      appliesTo: '-prev'
    }
  ]);

  const lines = csv.split('\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[1].includes('"\'=HYPERLINK(""x"")"'));
  assert.ok(lines[1].includes("'+fmt"));
  assert.ok(lines[1].includes("'@id"));
  assert.ok(lines[1].includes('"\'-10% Apfel, Bio"'));
  assert.ok(lines[1].includes("'\t123"));
  assert.ok(lines[1].includes("'=V1"));
  assert.ok(lines[1].includes("' +extra"));
  assert.ok(lines[1].includes("'-prev"));
});

test('aggregate computes totals, folds item_discount, groups Lidl by artId, counts weighed as 1, ignores Plastiksack', () => {
  const receipts = [
    { source: 'coop', date: '2026-12-01', store: 'Bern', format: 'retail', receiptId: 'c1', total: 4.5, hasDetail: true },
    { source: 'lidl', date: '2026-12-02', store: 'Zürich', format: '', receiptId: 'l1', total: 5.0, hasDetail: true },
    { source: 'lidl', date: '2026-12-03', store: 'Zürich', format: '', receiptId: 'l2', total: 2.0, hasDetail: true },
    { source: 'migros', date: '2026-12-04', store: 'Shell', format: '', receiptId: 'm1', total: 50.0, hasDetail: false }
  ];
  const items = [
    { source: 'coop', date: '2026-12-01', store: 'Bern', format: 'retail', receiptId: 'c1', lineType: 'item', name: 'Käse', artId: '', qty: 0.25, unitPrice: 5.0, promoPrice: 4.5, saved: '', total: 4.5, vat: '', extra: '', appliesTo: '' },
    { source: 'coop', date: '2026-12-01', store: 'Bern', format: 'retail', receiptId: 'c1', lineType: 'item_discount', name: 'Rabatt Käse', artId: '', qty: '', unitPrice: '', promoPrice: '', saved: '', total: -0.5, vat: '', extra: '', appliesTo: 'Käse' },
    { source: 'coop', date: '2026-12-01', store: 'Bern', format: 'retail', receiptId: 'c1', lineType: 'item', name: 'Oecoplan Plastiksack', artId: '', qty: 1, unitPrice: 0.1, promoPrice: '', saved: '', total: 0.1, vat: '', extra: '', appliesTo: '' },
    { source: 'lidl', date: '2026-12-02', store: 'Zürich', format: '', receiptId: 'l1', lineType: 'item', name: 'Haferdrink Baris', artId: 'A1', qty: 2, unitPrice: 2.5, promoPrice: '', saved: '', total: 5.0, vat: 'B', extra: '', appliesTo: '' },
    { source: 'lidl', date: '2026-12-03', store: 'Zürich', format: '', receiptId: 'l2', lineType: 'item', name: 'Haferdrink Barista 1L', artId: 'A1', qty: 1, unitPrice: 2.0, promoPrice: '', saved: '', total: 2.0, vat: 'B', extra: '', appliesTo: '' }
  ];

  const out = aggregate(receipts, items);
  assert.equal(out.totals.receipts, 4);
  assert.equal(out.totals.spend, 61.5);
  assert.equal(out.totals.noDetailCount, 1);
  assert.equal(out.promoSavings, 1.0); // 0.50 Coop promo + 0.50 Rabatt

  const lidlGrouped = out.topBySpend.find((p) => p.artId === 'A1');
  assert.equal(lidlGrouped.name, 'Haferdrink Barista 1L');
  assert.equal(lidlGrouped.spend, 7.0);
  assert.equal(lidlGrouped.units, 3);
  assert.equal(lidlGrouped.receipts, 2);

  const cheese = out.topBySpend.find((p) => p.name === 'Käse');
  assert.equal(cheese.spend, 4.0);
  assert.equal(cheese.units, 1); // weighed fractional qty counts as 1

  assert.ok(!out.topByReceipts.some((p) => /Plastiksack/i.test(p.name)));
});

test('dist bundles execute cleanly in isolated window context, enforce host allowlist, hide private state, sanitize csv names, and cancel on cleanup', async () => {
  // Origin allowlist blocks wrong host or insecure http:
  const { ctx: badHostCtx, windowObj: badHostWin } = createBrowserContext('evil.example', async () => jsonRes({}));
  vm.runInContext(fs.readFileSync(path.join(distDir, 'coop.js'), 'utf8'), badHostCtx);
  await assert.rejects(() => badHostWin.__bonkrake.run({ from: '2026-12-01', to: '2026-12-31' }), /Blocked origin/);

  const { ctx: httpCtx, windowObj: httpWin } = createBrowserContext('www.supercard.ch', async () => jsonRes({}), 'http:');
  vm.runInContext(fs.readFileSync(path.join(distDir, 'coop.js'), 'utf8'), httpCtx);
  await assert.rejects(() => httpWin.__bonkrake.run({ from: '2026-12-01', to: '2026-12-31' }), /Blocked origin/);

  // Coop bundle end-to-end: state/toCsv are private, encBarcode is never exposed, filename enforces .csv
  const { ctx: coopCtx, windowObj: coopWin, revoked, removed } = createBrowserContext('www.supercard.ch', async (url) => {
    if (url.includes('getPurchases.json')) {
      return jsonRes({
        purchases: [
          {
            date: '2026-12-01T10:00:00+0000',
            total: { amount: 250 },
            location: { name: 'Bern', formatId: 'retail' },
            barcode: 'bc-1',
            encBarcode: 'SECRET_ENC_BARCODE'
          }
        ]
      });
    }
    return new Response(new Uint8Array(0), { status: 200 });
  });

  vm.runInContext(fs.readFileSync(path.join(distDir, 'coop.js'), 'utf8'), coopCtx);
  assert.equal(coopWin.__bonkrake.state, undefined);
  assert.equal(coopWin.__bonkrake.toCsv, undefined);
  assert.equal(typeof coopWin.__bonkrake.hasData, 'function');
  assert.equal(typeof coopWin.__bonkrake.searchItems, 'function');
  assert.equal(typeof coopWin.__bonkrake.comparePeriods, 'function');
  assert.equal(typeof coopWin.__bonkrake.priceHistory, 'function');
  assert.equal(typeof coopWin.__bonkrake.cadence, 'function');
  assert.equal(typeof coopWin.__bonkrake.receipts, 'function');

  const coopTotals = await coopWin.__bonkrake.run({ from: '2026-12-01', to: '2026-12-31', totalsOnly: true, aggregate: true });
  assert.equal(coopTotals.state, 'done');
  assert.equal(coopTotals.totalsOnly, true);
  assert.equal(coopTotals.summary.totals.spend, 2.5);
  assert.ok(!JSON.stringify(coopWin.__bonkrake.getStatus()).includes('SECRET_ENC_BARCODE'));

  const dl = coopWin.__bonkrake.downloadCsv('evil..html');
  assert.equal(dl.filename, 'evil.html.csv');
  assert.deepEqual(revoked, ['blob:mock-1']);
  assert.deepEqual(removed, [true]);

  coopWin.__bonkrake.cleanup();
  assert.equal(coopWin.__bonkrake, undefined);

  // Migros & Lidl bundle syntax + TOTALS_ONLY smoke test
  const { ctx: migrosCtx, windowObj: migrosWin } = createBrowserContext('account.migros.ch', async () =>
    jsonRes([{ transactionId: 'm1', transactionDate: '2026-12-01', storeName: 'M Bern', total: 10.5, hasDetail: false }])
  );
  vm.runInContext(fs.readFileSync(path.join(distDir, 'migros.js'), 'utf8'), migrosCtx);
  const migRes = await migrosWin.__bonkrake.run({ from: '2026-12-01', to: '2026-12-31', totalsOnly: true, aggregate: true, cleanup: true });
  assert.equal(migRes.summary.totals.spend, 10.5);
  assert.equal(migrosWin.__bonkrake, undefined);

  const { ctx: lidlCtx, windowObj: lidlWin } = createBrowserContext('www.lidl.ch', async () =>
    jsonRes({ totalCount: 1, size: 10, items: [{ id: 'l1', date: '2026-12-01T10:00:00+00:00', totalAmount: 4.2, store: 'Bern (Fil.Nr. 1)', isHtml: true }] })
  );
  vm.runInContext(fs.readFileSync(path.join(distDir, 'lidl.js'), 'utf8'), lidlCtx);
  const lidlRes = await lidlWin.__bonkrake.run({ from: '2026-12-01', to: '2026-12-31', totalsOnly: true, aggregate: true, cleanup: true });
  assert.equal(lidlRes.summary.totals.spend, 4.2);
  assert.equal(lidlWin.__bonkrake, undefined);
});

test('cleanup() cancels in-flight worker pool and invokes adapter.cleanup()', async () => {
  let adapterCleaned = 0;
  let detailCalls = 0;
  const rt = createRuntime({
    name: 'test',
    defaultConcurrency: 1,
    cleanup() { adapterCleaned += 1; },
    async fetchList() {
      return {
        receipts: [
          { source: 'test', date: '2026-12-01', store: 'S', format: '', receiptId: '1', total: 1, hasDetail: true },
          { source: 'test', date: '2026-12-01', store: 'S', format: '', receiptId: '2', total: 1, hasDetail: true }
        ]
      };
    },
    async fetchDetail() {
      detailCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
      return { items: [], odd: [] };
    }
  });

  const first = await rt.run({ from: '2026-12-01', to: '2026-12-31', timeoutMs: 5 });
  assert.equal(first.state, 'running');
  rt.cleanup();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(detailCalls, 1);
  assert.ok(adapterCleaned >= 1);
  assert.equal(rt.getStatus().receiptCount, 0);
});

const QUERY_FIXTURE = {
  receipts: [
    { source: 'coop', date: '2026-10-01', store: 'Bern', format: 'retail', receiptId: 'r1', total: 14.0, hasDetail: true },
    { source: 'coop', date: '2026-10-10', store: 'Bern', format: 'retail', receiptId: 'r2', total: 8.5, hasDetail: true },
    { source: 'coop', date: '2026-10-20', store: 'Zürich', format: 'city', receiptId: 'r3', total: 22.0, hasDetail: true },
    { source: 'lidl', date: '2026-11-05', store: 'Zürich (Fil.Nr. 1)', format: '', receiptId: 'r4', total: 18.0, hasDetail: true },
    { source: 'coop', date: '2026-11-15', store: 'Bern', format: 'retail', receiptId: 'r5', total: 15.0, hasDetail: true },
    { source: 'coop', date: '2026-11-25', store: 'Bern', format: 'retail', receiptId: 'r6', total: 110.0, hasDetail: true }
  ],
  items: [
    { source: 'coop', date: '2026-10-01', store: 'Bern', format: 'retail', receiptId: 'r1', lineType: 'item', name: 'Bio Kaffee 500g', artId: '', qty: 1, unitPrice: 10.0, promoPrice: '', saved: '', total: 10.0, vat: '1', extra: '', appliesTo: '' },
    { source: 'coop', date: '2026-10-01', store: 'Bern', format: 'retail', receiptId: 'r1', lineType: 'item_discount', name: 'Rabatt Kaffee', artId: '', qty: '', unitPrice: '', promoPrice: '', saved: '', total: -2.0, vat: '', extra: '', appliesTo: 'Bio Kaffee 500g' },
    { source: 'coop', date: '2026-10-01', store: 'Bern', format: 'retail', receiptId: 'r1', lineType: 'item', name: 'Vollmilch 1L', artId: '', qty: 2, unitPrice: 2.0, promoPrice: '', saved: '', total: 4.0, vat: '1', extra: '', appliesTo: '' },
    { source: 'coop', date: '2026-10-01', store: 'Bern', format: 'retail', receiptId: 'r1', lineType: 'item', name: 'Plastiksack', artId: '', qty: 1, unitPrice: 0.1, promoPrice: '', saved: '', total: 0.1, vat: '2', extra: '', appliesTo: '' },
    { source: 'coop', date: '2026-10-10', store: 'Bern', format: 'retail', receiptId: 'r2', lineType: 'item', name: 'Vollmilch 1L', artId: '', qty: 2, unitPrice: 2.0, promoPrice: '', saved: '', total: 4.0, vat: '1', extra: '', appliesTo: '' },
    { source: 'coop', date: '2026-10-10', store: 'Bern', format: 'retail', receiptId: 'r2', lineType: 'item', name: 'Butter', artId: '', qty: 1, unitPrice: 4.5, promoPrice: '', saved: '', total: 4.5, vat: '1', extra: '', appliesTo: '' },
    { source: 'coop', date: '2026-10-20', store: 'Zürich', format: 'city', receiptId: 'r3', lineType: 'item', name: 'Vollmilch 1L', artId: '', qty: 1, unitPrice: 2.0, promoPrice: '', saved: '', total: 2.0, vat: '1', extra: '', appliesTo: '' },
    { source: 'coop', date: '2026-10-20', store: 'Zürich', format: 'city', receiptId: 'r3', lineType: 'item', name: 'Wein Merlot', artId: '', qty: 1, unitPrice: 20.0, promoPrice: '', saved: '', total: 20.0, vat: '2', extra: '', appliesTo: '' },
    { source: 'lidl', date: '2026-11-05', store: 'Zürich (Fil.Nr. 1)', format: '', receiptId: 'r4', lineType: 'item', name: 'Haferdrink Baris', artId: 'A99', qty: 4, unitPrice: 2.5, promoPrice: '', saved: '', total: 10.0, vat: 'B', extra: '', appliesTo: '' },
    { source: 'lidl', date: '2026-11-05', store: 'Zürich (Fil.Nr. 1)', format: '', receiptId: 'r4', lineType: 'item', name: 'Käse Block', artId: 'A10', qty: 1, unitPrice: 8.0, promoPrice: '', saved: '', total: 8.0, vat: 'B', extra: '', appliesTo: '' },
    { source: 'coop', date: '2026-11-15', store: 'Bern', format: 'retail', receiptId: 'r5', lineType: 'item', name: 'Bio Kaffee 500g', artId: '', qty: 1, unitPrice: 12.0, promoPrice: '', saved: '', total: 12.0, vat: '1', extra: '', appliesTo: '' },
    { source: 'coop', date: '2026-11-15', store: 'Bern', format: 'retail', receiptId: 'r5', lineType: 'item', name: 'Vollmilch 1L', artId: '', qty: 1, unitPrice: 3.0, promoPrice: '', saved: '', total: 3.0, vat: '1', extra: '', appliesTo: '' },
    { source: 'coop', date: '2026-11-25', store: 'Bern', format: 'retail', receiptId: 'r6', lineType: 'item', name: 'Mixer Deluxe', artId: '', qty: 1, unitPrice: 95.0, promoPrice: '', saved: '', total: 95.0, vat: '2', extra: '', appliesTo: '' },
    { source: 'coop', date: '2026-11-25', store: 'Bern', format: 'retail', receiptId: 'r6', lineType: 'item', name: 'Haferdrink Barista 1L', artId: '', qty: 6, unitPrice: 2.5, promoPrice: '', saved: '', total: 15.0, vat: '1', extra: '', appliesTo: '' }
  ]
};

test('searchItems supports string, RegExp, array patterns, VAT/store/date filters, discount folding, and matchingReceipts', () => {
  const coffee = searchItems(QUERY_FIXTURE.receipts, QUERY_FIXTURE.items, 'kaffee');
  assert.equal(coffee.totals.spend, 20.0);
  assert.equal(coffee.totals.units, 2);
  assert.equal(coffee.totals.receipts, 2);
  assert.equal(coffee.totals.promoSaved, 2.0);
  assert.equal(coffee.products[0].minUnitPrice, 8.0);
  assert.equal(coffee.products[0].maxUnitPrice, 12.0);
  assert.equal(coffee.products[0].promoRate, 0.5);
  assert.equal(coffee.byMonth.length, 2);
  assert.equal(coffee.matchingReceipts.length, 2);
  assert.equal(coffee.matchingReceipts[0].receiptId, 'r5');

  const multi = searchItems(QUERY_FIXTURE.receipts, QUERY_FIXTURE.items, {
    query: [/mixer/i, 'merlot'],
    vat: '2'
  });
  assert.equal(multi.products.length, 2);
  assert.equal(multi.totals.spend, 115.0);

  const scoped = searchItems(QUERY_FIXTURE.receipts, QUERY_FIXTURE.items, {
    query: 'vollmilch',
    from: '2026-10-01',
    to: '2026-10-15',
    store: 'Bern'
  });
  assert.equal(scoped.totals.spend, 8.0);
  assert.equal(scoped.totals.units, 4);
});

test('comparePeriods computes spend deltas, risers/fallers, new/dropped items, and personal basket inflation', () => {
  const cmp = comparePeriods(QUERY_FIXTURE.receipts, QUERY_FIXTURE.items, { splitAt: '2026-11-01' });
  assert.equal(cmp.periodA.from, '2026-10-01');
  assert.equal(cmp.periodA.to, '2026-10-31');
  assert.equal(cmp.periodA.spend, 44.5);
  assert.equal(cmp.periodB.from, '2026-11-01');
  assert.equal(cmp.periodB.to, '2026-11-25');
  assert.equal(cmp.periodB.spend, 143.0);
  assert.equal(cmp.delta.spend, 98.5);

  assert.equal(cmp.topRisers[0].name, 'Bio Kaffee 500g');
  assert.equal(cmp.topRisers[0].spendDelta, 4.0);
  assert.equal(cmp.topFallers[0].name, 'Vollmilch 1L');
  assert.equal(cmp.topFallers[0].spendDelta, -7.0);

  assert.ok(cmp.newItems.some((i) => i.name === 'Mixer Deluxe'));
  assert.ok(cmp.droppedItems.some((i) => i.name === 'Wein Merlot'));

  assert.equal(cmp.inflation.matchedProducts, 2);
  assert.equal(cmp.inflation.basketCostAtPriceA, 10.0);
  assert.equal(cmp.inflation.basketCostAtPriceB, 15.0);
  assert.equal(cmp.inflation.priceIndexPct, 50.0);
  assert.equal(cmp.inflation.topPriceIncreases.length, 2);

  const explicit = comparePeriods(QUERY_FIXTURE.receipts, QUERY_FIXTURE.items, {
    periodA: ['2026-10-01', '2026-10-15'],
    periodB: ['2026-11-01', '2026-11-30']
  });
  assert.equal(explicit.periodA.receipts, 2);
  assert.equal(explicit.periodB.receipts, 3);
});

test('priceHistory tracks chronological prices, changePct, promoRate, and artId lookups', () => {
  const ph = priceHistory(QUERY_FIXTURE.receipts, QUERY_FIXTURE.items, 'kaffee');
  assert.equal(ph.products.length, 1);
  const k = ph.products[0];
  assert.equal(k.occurrences, 2);
  assert.equal(k.firstPrice, 8.0);
  assert.equal(k.lastPrice, 12.0);
  assert.equal(k.changePct, 50.0);
  assert.equal(k.promoRate, 0.5);
  assert.deepEqual(
    k.points.map((p) => p.unitPrice),
    [8.0, 12.0]
  );

  const byArt = priceHistory(QUERY_FIXTURE.receipts, QUERY_FIXTURE.items, { artId: 'A99' });
  assert.equal(byArt.products.length, 1);
  assert.equal(byArt.products[0].points[0].unitPrice, 2.5);
});

test('cadence detects overdue/upcoming staples and excludes Plastiksack', () => {
  const cad = cadence(QUERY_FIXTURE.receipts, QUERY_FIXTURE.items, {
    minReceipts: 3,
    asOf: '2026-11-30'
  });
  assert.equal(cad.asOf, '2026-11-30');
  assert.equal(cad.regularCount, 1);
  assert.ok(!cad.allRegular.some((p) => /Plastiksack/i.test(p.name)));
  const milk = cad.allRegular[0];
  assert.equal(milk.name, 'Vollmilch 1L');
  assert.equal(milk.medianDays, 10);
  assert.equal(milk.daysSinceLast, 15);
  assert.equal(milk.overdueRatio, 1.5);
  assert.equal(cad.overdue.length, 1);
  assert.equal(cad.upcoming.length, 0);

  const upcoming = cadence(QUERY_FIXTURE.receipts, QUERY_FIXTURE.items, {
    minReceipts: 3,
    asOf: '2026-11-23'
  });
  assert.equal(upcoming.overdue.length, 0);
  assert.equal(upcoming.upcoming.length, 1);
});

test('queryReceipts filters by amount/item search, sorts, and bounds includeItems', () => {
  const big = queryReceipts(QUERY_FIXTURE.receipts, QUERY_FIXTURE.items, {
    minTotal: 20,
    sortBy: 'total',
    order: 'desc',
    includeItems: true
  });
  assert.equal(big.matchedCount, 2);
  assert.equal(big.totalSpend, 132.0);
  assert.equal(big.receipts[0].receiptId, 'r6');
  assert.equal(big.receipts[0].items.length, 2);

  const mixerRc = queryReceipts(QUERY_FIXTURE.receipts, QUERY_FIXTURE.items, {
    search: 'mixer'
  });
  assert.equal(mixerRc.matchedCount, 1);
  assert.equal(mixerRc.receipts[0].receiptId, 'r6');
  assert.equal(mixerRc.receipts[0].items, undefined);

  const capped = queryReceipts(QUERY_FIXTURE.receipts, QUERY_FIXTURE.items, {
    includeItems: true,
    limit: 99
  });
  assert.ok(capped.receipts.length <= 10);
});

test('createRuntime supports one-round-trip queries, hasData/reuse caching, and rolling idle TTL cleanup', async () => {
  let listCalls = 0;
  let detailCalls = 0;
  const rt = createRuntime({
    name: 'coop',
    defaultConcurrency: 2,
    async fetchList() {
      listCalls += 1;
      return { receipts: QUERY_FIXTURE.receipts.filter((r) => r.source === 'coop') };
    },
    async fetchDetail(rc) {
      detailCalls += 1;
      return {
        items: QUERY_FIXTURE.items.filter((i) => i.source === 'coop' && i.receiptId === rc.receiptId),
        odd: []
      };
    }
  });

  const first = await rt.run({
    from: '2026-10-01',
    to: '2026-11-30',
    idleTtlMs: 60,
    aggregate: true,
    search: { query: 'kaffee' },
    compare: { splitAt: '2026-11-01' },
    priceHistory: 'kaffee',
    cadence: { minReceipts: 3, asOf: '2026-11-30' },
    receipts: { minTotal: 50 }
  });

  assert.equal(first.state, 'done');
  assert.equal(listCalls, 1);
  assert.equal(detailCalls, 5);
  assert.equal(first.summary.totals.receipts, 5);
  assert.equal(first.search.totals.spend, 20.0);
  assert.equal(first.comparison.inflation.priceIndexPct, 50.0);
  assert.equal(first.priceHistory.products[0].changePct, 50.0);
  assert.equal(first.cadence.overdue.length, 1);
  assert.equal(first.receipts.matchedCount, 1);

  assert.equal(rt.hasData({ from: '2026-10-05', to: '2026-11-20' }), true);
  assert.equal(rt.hasData({ from: '2026-09-01', to: '2026-11-30' }), false);
  assert.equal(rt.hasData({ from: '2026-10-01', to: '2026-11-30', store: 'Bern' }), true);

  const cached = await rt.run({
    from: '2026-10-01',
    to: '2026-10-31',
    reuse: true,
    search: { query: 'kaffee' }
  });
  assert.equal(cached.cached, true);
  assert.equal(cached.inPeriod, 3);
  assert.equal(cached.search.totals.spend, 8.0);
  assert.equal(listCalls, 1);
  assert.equal(detailCalls, 5);

  await new Promise((r) => setTimeout(r, 35));
  assert.equal(rt.hasData({ from: '2026-10-01', to: '2026-11-30' }), true);
  rt.searchItems('vollmilch');
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(rt.hasData({ from: '2026-10-01', to: '2026-11-30' }), true);

  await new Promise((r) => setTimeout(r, 85));
  assert.equal(rt.hasData({ from: '2026-10-01', to: '2026-11-30' }), false);
  assert.equal(rt.getStatus().receiptCount, 0);

  await rt.run({ from: '2026-10-01', to: '2026-11-30', totalsOnly: true, idleTtlMs: 0 });
  assert.equal(rt.hasData({ from: '2026-10-01', to: '2026-11-30', totalsOnly: true }), true);
  assert.equal(rt.hasData({ from: '2026-10-01', to: '2026-11-30', totalsOnly: false }), false);
  rt.cleanup();
});
