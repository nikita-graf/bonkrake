import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { createRuntime, fetchSameOrigin } from '../skills/bonkrake/scripts/core.js';
import { coopAdapter } from '../skills/bonkrake/scripts/adapters/coop.js';
import { lidlAdapter } from '../skills/bonkrake/scripts/adapters/lidl.js';
import { migrosAdapter } from '../skills/bonkrake/scripts/adapters/migros.js';
import { buildTestPdf, createBrowserContext, jsonRes } from './helpers.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'skills', 'bonkrake', 'scripts', 'dist');
const RANGE = { from: '2026-12-01', to: '2026-12-31' };

// The real DecompressionStream inflates on a background thread, so on a slow machine the fake clock
// could run past the 35s timeout before a PDF is unpacked. Inflating synchronously avoids that race.
globalThis.DecompressionStream = class extends TransformStream {
  constructor() {
    super({
      transform(chunk, controller) {
        controller.enqueue(new Uint8Array(zlib.inflateSync(chunk)));
      }
    });
  }
};

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Advance fake time in small steps until `promise` settles. */
async function drive(t, promise, stepMs = 500) {
  let settled = false;
  const mark = () => { settled = true; };
  promise.then(mark, mark);
  for (let i = 0; !settled; i++) {
    assert.ok(i < 5000, 'promise did not settle');
    await flush();
    await flush();
    if (!settled) t.mock.timers.tick(stepMs);
  }
  return promise;
}

/** Record the wait before each retry of a request that always fails with `status`. */
async function recordWaits(t, request, status) {
  const waits = [];
  let now = 0;
  let last = null;
  const fetchImpl = async () => {
    if (last !== null) waits.push(now - last);
    last = now;
    return new Response('', { status });
  };
  let error = null;
  request(fetchImpl).catch((err) => { error = err; });
  while (!error) {
    assert.ok(now < 120000, 'request never gave up');
    await flush();
    if (error) break;
    t.mock.timers.tick(100);
    now += 100;
  }
  assert.equal(error.message, 'HTTP ' + status);
  return waits;
}

function purchase(n, extra = {}) {
  return {
    barcode: 'bc' + n,
    encBarcode: 'SECRET/' + n,
    date: '2026-12-02T10:00:00+0000',
    total: { amount: 200 },
    location: { name: 'Zürich', formatId: 'retail' },
    ...extra
  };
}

const receiptPdf = () =>
  buildTestPdf('BT\n1 0 0 1 50 740 Tm (Artikel) Tj\n0 -20 Td (Milch) Tj 370 0 Td (2.00) Tj\nET');

/** What Coop serves during an outage: a valid PDF without any receipt text. */
const blankPdf = () => buildTestPdf('BT\nET');

/** Serve the Coop list, and answer receipt requests with `onReceipt(encBarcode, attempt)`. */
function coopFetch(purchases, onReceipt) {
  const attempts = new Map();
  const stats = { active: 0, peak: 0, attempts, inits: [] };
  const fetchMock = async (url, init) => {
    if (url.includes('getPurchases.json')) return jsonRes({ purchases });
    const bc = new URLSearchParams(url.split('?')[1]).get('bc');
    attempts.set(bc, (attempts.get(bc) || 0) + 1);
    stats.inits.push(init);
    stats.active += 1;
    stats.peak = Math.max(stats.peak, stats.active);
    await flush();
    stats.active -= 1;
    return onReceipt(bc, attempts.get(bc), url);
  };
  return { fetchMock, stats };
}

function loadBundle(name, hostname, fetchMock) {
  const { ctx, windowObj } = createBrowserContext(hostname, fetchMock);
  vm.runInContext(fs.readFileSync(path.join(distDir, `${name}.js`), 'utf8'), ctx);
  return windowObj;
}

test('Coop receipt requests retry 3 times with increasing waits', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const request = async (fetchImpl) => {
    const receipts = (
      await coopAdapter.fetchList(RANGE, { fetchSameOrigin: async () => ({ data: { purchases: [purchase(1)] } }) })
    ).receipts;
    return coopAdapter.fetchDetail(receipts[0], {
      fetchSameOrigin: (url, opts) => fetchSameOrigin(url, { ...opts, fetchImpl })
    });
  };
  assert.deepEqual(await recordWaits(t, request, 429), [4000, 8000, 12000]);
  assert.deepEqual(await recordWaits(t, request, 503), [1500, 3000, 4500]);
});

test('Migros and Lidl receipt requests keep their fixed waits and concurrency', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const adapter of [migrosAdapter, lidlAdapter]) {
    assert.equal(adapter.defaultConcurrency, 8);
    const request = (fetchImpl) =>
      adapter.fetchDetail({ receiptId: 'r1' }, {
        fetchSameOrigin: (url, opts) => fetchSameOrigin(url, { ...opts, fetchImpl })
      });
    assert.deepEqual(await recordWaits(t, request, 429), [3000, 3000]);
    assert.deepEqual(await recordWaits(t, request, 503), [1500]);
  }
});

test('Coop bundle fetches 3 receipts at a time; run() returns running after 35s and poll() finishes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pdf = await receiptPdf();
  const purchases = Array.from({ length: 12 }, (_, i) => purchase(i));
  // Two 429s per receipt: 4 rounds of 4s + 8s, so the job outlasts the 35s timeout.
  const { fetchMock, stats } = coopFetch(purchases, (_bc, attempt) =>
    attempt < 3 ? new Response('', { status: 429 }) : new Response(pdf)
  );
  const { __bonkrake: api } = loadBundle('coop', 'www.supercard.ch', fetchMock);

  const first = await drive(t, api.run(RANGE));
  assert.equal(first.state, 'running');
  assert.equal(first.total, 12);
  assert.ok(first.done < 12);

  let res = first;
  for (let i = 0; res.state === 'running' && i < 5; i++) {
    res = await drive(t, api.poll({ aggregate: true }));
  }
  assert.equal(res.state, 'done');
  assert.equal(res.done, 12);
  assert.equal(res.failed.length, 0);
  assert.equal(res.noDetail.length, 0);
  assert.equal(res.mismatches.length, 0);
  assert.equal(res.summary.totals.spend, 24);
  assert.equal(api.getStatus().itemCount, 12);
  assert.equal(stats.peak, 3);
  api.cleanup();
});

test('failed fetches are reported in `failed` with the reason, apart from noDetail, without encBarcode', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pdf = await receiptPdf();
  const purchases = [
    purchase('ok'),
    purchase('limited', { location: { name: 'Bern', formatId: 'retail' } }),
    purchase('leaky', { location: { name: 'Basel', formatId: 'retail' } }),
    purchase('online', { encBarcode: undefined, location: { name: 'E-Shop Jumbo', formatId: 'bh' } })
  ];
  const { fetchMock } = coopFetch(purchases, (bc, _attempt, url) => {
    if (bc.endsWith('limited')) return new Response('', { status: 429 });
    if (bc.endsWith('leaky')) throw new TypeError('Failed to parse URL from ' + url);
    return new Response(pdf);
  });
  const { __bonkrake: api } = loadBundle('coop', 'www.supercard.ch', fetchMock);

  const res = await drive(t, api.run(RANGE));
  assert.equal(res.state, 'done');
  const plain = JSON.parse(JSON.stringify(res));
  assert.deepEqual(plain.noDetail, [['2026-12-02', 'E-Shop Jumbo', 2]]);
  assert.deepEqual(plain.failed.sort(), [
    ['2026-12-02', 'Basel', 2, 'TypeError: Failed to parse URL from [url]'],
    ['2026-12-02', 'Bern', 2, 'Error: HTTP 429']
  ]);
  assert.ok(!JSON.stringify([res, api.getStatus()]).includes('SECRET'));
  api.cleanup();
});

test('a receipt the adapter reports as having no detail stays in noDetail', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rt = createRuntime({
    name: 'test',
    fetchList: async () => ({
      receipts: [{ date: '2026-12-01', store: 'S', receiptId: '1', total: 1, hasDetail: true }]
    }),
    fetchDetail: async () => ({ noDetail: true, reason: 'no .article' })
  });
  const res = await drive(t, rt.run(RANGE));
  assert.deepEqual(res.noDetail, [['2026-12-01', 'S', 1, 'no .article']]);
  assert.deepEqual(res.failed, []);
  rt.cleanup();
});

test('a superseded Coop run does not wipe the barcodes of the run that replaced it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pdf = await receiptPdf();
  const { fetchMock } = coopFetch(Array.from({ length: 9 }, (_, i) => purchase(i)), (_bc, attempt) =>
    attempt === 1 ? new Response('', { status: 429 }) : new Response(pdf)
  );
  const original = globalThis.fetch;
  globalThis.fetch = fetchMock;
  t.after(() => { globalThis.fetch = original; });

  const rt = createRuntime({ ...coopAdapter, allowedHosts: [] });
  assert.equal((await drive(t, rt.run({ ...RANGE, timeoutMs: 1000 }))).state, 'running');
  const res = await drive(t, rt.run(RANGE));
  assert.equal(res.state, 'done');
  assert.deepEqual(res.noDetail, []);
  assert.deepEqual(res.failed, []);
  assert.equal(rt.getStatus().itemCount, 9);
  rt.cleanup();
});

/** Run to the end, polling as often as the 35s timeout requires. */
async function runToEnd(t, api, opts = {}) {
  let res = await drive(t, api.run({ ...RANGE, ...opts }));
  for (let i = 0; res.state === 'running' && i < 10; i++) res = await drive(t, api.poll());
  assert.equal(res.state, 'done');
  return JSON.parse(JSON.stringify(res));
}

const UNREADABLE = 'Error: unreadable receipt (no header)';

test('fetchSameOrigin passes `cache` to fetch only when it is given', async () => {
  const inits = [];
  const fetchImpl = async (_url, init) => {
    inits.push(init);
    return jsonRes({});
  };
  await fetchSameOrigin('/x', { fetchImpl });
  await fetchSameOrigin('/x', { fetchImpl, cache: 'reload' });
  assert.ok(!('cache' in inits[0]));
  assert.equal(inits[1].cache, 'reload');
  assert.equal(inits[1].method, 'GET');
  assert.equal(inits[1].credentials, 'same-origin');
  assert.equal(inits[1].redirect, 'manual');
});

test('a blank Coop receipt is downloaded again past the browser cache', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const [good, blank] = [await receiptPdf(), await blankPdf()];
  const { fetchMock, stats } = coopFetch([purchase(1)], (_bc, attempt) =>
    new Response(attempt === 1 ? blank : good)
  );
  const { __bonkrake: api } = loadBundle('coop', 'www.supercard.ch', fetchMock);

  const res = await runToEnd(t, api);
  assert.deepEqual(res.failed, []);
  assert.deepEqual(res.noDetail, []);
  assert.equal(api.getStatus().itemCount, 1);
  assert.equal(stats.inits.length, 2);
  assert.ok(!('cache' in stats.inits[0]));
  assert.equal(stats.inits[1].cache, 'reload');
  api.cleanup();
});

test('a Coop receipt that stays blank is downloaded 3 times, after 1.5s and 3s, then listed in `failed`', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const blank = await blankPdf();
  const { fetchMock, stats } = coopFetch([purchase(1)], () => new Response(blank));
  const { __bonkrake: api } = loadBundle('coop', 'www.supercard.ch', fetchMock);

  const settle = async () => { for (let i = 0; i < 20; i++) await flush(); };
  const running = api.run(RANGE);
  await settle();
  const downloads = [stats.inits.length];
  for (const ms of [1499, 1, 2999, 1]) {
    t.mock.timers.tick(ms);
    await settle();
    downloads.push(stats.inits.length);
  }
  assert.deepEqual(downloads, [1, 1, 2, 2, 3]);

  const res = JSON.parse(JSON.stringify(await drive(t, running)));
  assert.equal(res.state, 'done');
  assert.deepEqual(stats.inits.map((init) => init.cache), [undefined, 'reload', 'reload']);
  assert.ok(!('cache' in stats.inits[0]));
  assert.deepEqual(res.failed, [['2026-12-02', 'Zürich', 2, UNREADABLE]]);
  assert.deepEqual(res.noDetail, []);
  assert.ok(!JSON.stringify(res).includes('SECRET'));
  api.cleanup();
});

test('a Coop receipt over the PDF size limit fails without another download', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const huge = await buildTestPdf('BT ' + ' '.repeat(2 * 1024 * 1024) + 'ET');
  const { fetchMock, stats } = coopFetch([purchase(1)], () => new Response(huge));
  const { __bonkrake: api } = loadBundle('coop', 'www.supercard.ch', fetchMock);

  const res = await runToEnd(t, api);
  assert.equal(stats.inits.length, 1);
  assert.deepEqual(res.failed, [['2026-12-02', 'Zürich', 2, 'Error: PDF stream too large']]);
  api.cleanup();
});

test('5 unreadable Coop receipts in a row stop the extra downloads until the next run', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const [good, blank] = [await receiptPdf(), await blankPdf()];
  // The readable receipt 6 must not switch the extra downloads back on for 7 and 8.
  const purchases = Array.from({ length: 9 }, (_, i) => purchase(i));
  const { fetchMock, stats } = coopFetch(purchases, (bc) => new Response(bc.endsWith('/6') ? good : blank));
  const { __bonkrake: api } = loadBundle('coop', 'www.supercard.ch', fetchMock);

  for (let run = 0; run < 2; run++) {
    stats.attempts.clear();
    const res = await runToEnd(t, api, { concurrency: 1 });
    assert.deepEqual([...stats.attempts.values()], [3, 3, 3, 3, 3, 1, 1, 1, 1]);
    assert.equal(res.failed.length, 8);
    assert.ok(res.failed.every((row) => row[3] === UNREADABLE));
    assert.deepEqual(res.noDetail, []);
  }
  api.cleanup();
});

test('a readable Coop receipt resets the count of unreadable ones', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const [good, blank] = [await receiptPdf(), await blankPdf()];
  const purchases = Array.from({ length: 9 }, (_, i) => purchase(i));
  const { fetchMock, stats } = coopFetch(purchases, (bc) => new Response(bc.endsWith('/4') ? good : blank));
  const { __bonkrake: api } = loadBundle('coop', 'www.supercard.ch', fetchMock);

  const res = await runToEnd(t, api, { concurrency: 1 });
  assert.deepEqual([...stats.attempts.values()], [3, 3, 3, 3, 1, 3, 3, 3, 3]);
  assert.equal(res.failed.length, 8);
  api.cleanup();
});

test('a replaced or cancelled Coop run stops downloading and leaves the new run and its count alone', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const blank = await blankPdf();
  const purchases = Array.from({ length: 7 }, (_, i) => purchase(i));
  const { fetchMock, stats } = coopFetch(purchases, () => new Response(blank));
  const { __bonkrake: api } = loadBundle('coop', 'www.supercard.ch', fetchMock);

  // Stop the first run while its 3 workers wait to download their blank receipts again.
  const first = await drive(t, api.run({ ...RANGE, timeoutMs: 1000 }));
  assert.equal(first.state, 'running');
  assert.equal(stats.inits.length, 3);

  stats.attempts.clear();
  const res = await runToEnd(t, api, { concurrency: 1 });
  assert.deepEqual([...stats.attempts.values()], [3, 3, 3, 3, 3, 1, 1]);
  assert.equal(res.failed.length, 7);

  const again = await drive(t, api.run({ ...RANGE, timeoutMs: 1000 }));
  assert.equal(again.state, 'running');
  const before = stats.inits.length;
  api.cleanup();
  for (let i = 0; i < 20; i++) {
    t.mock.timers.tick(500);
    await flush();
  }
  assert.equal(stats.inits.length, before);
});

test('minified bundles load, expose the full API, and stay compact', () => {
  const hosts = { migros: 'account.migros.ch', coop: 'www.supercard.ch', lidl: 'www.lidl.ch' };
  const expected = Object.keys(createRuntime({ name: 'test' })).sort();
  for (const [name, hostname] of Object.entries(hosts)) {
    const win = loadBundle(name, hostname, async () => jsonRes({}));
    assert.deepEqual(Object.keys(win.__bonkrake).sort(), expected);
    assert.equal(win.__bonkrake.getStatus().source, name);

    const code = fs.readFileSync(path.join(distDir, `${name}.js`), 'utf8');
    assert.ok(Buffer.byteLength(code) < 36000, `${name} bundle should be minified`);
    assert.ok(!/\\u00[a-f][0-9a-f]/i.test(code), `${name} bundle should not escape non-ASCII characters`);
  }
});
