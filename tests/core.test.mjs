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
