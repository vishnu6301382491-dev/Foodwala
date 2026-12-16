// scripts/verify_admin_payments_and_ui.js
// Verifies unified payment audit adapters (mock + live + api.js), dark-mode pill CSS,
// single-row adminTabs, no direct fetch bypass, package.json axios declaration, mediaService token fallback,
// live /api/admin/payments endpoint, and src/main/webapp mirror parity.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const API = 'http://localhost:5000';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'adminfoodwala@gmail.com';
const ADMIN_PASS = process.env.ADMIN_PASSWORD || '';
if (!ADMIN_PASS) {
  require('dotenv').config({ path: path.join(ROOT, 'server/.env') });
}

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    console.log(`[PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`[FAIL] ${name}: ${err.message}`);
    failed++;
  }
}

function createSandbox({ fetchImpl, mode = 'mock', initialStore = {} } = {}) {
  const store = { ...initialStore };
  const ls = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; }
  };
  const sandbox = {
    window: {
      location: { hostname: 'localhost', pathname: '/admin.html', search: '' },
      dispatchEvent: () => {},
      CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
      FOODWALA_CONFIG: { MODE: mode, API_BASE_URL: API, DEMO_MODE: mode === 'mock' },
      FoodWalaAdapters: {}
    },
    CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
    localStorage: ls,
    sessionStorage: ls,
    navigator: { userAgent: 'Mozilla/5.0 Chrome/130' },
    fetch: fetchImpl || (async () => { throw new Error('Network disabled'); }),
    AbortController,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    console,
    Date, Math, JSON, Object, Array, String, Number, Set, Map, Promise, RegExp, parseInt, parseFloat, isNaN
  };
  sandbox.window.localStorage = ls;
  sandbox.window.sessionStorage = ls;
  sandbox.window.fetch = sandbox.fetch;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'js/adapters/mockAdapter.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'js/adapters/liveAdapter.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'js/api.js'), 'utf8'), sandbox);
  return { sandbox, store };
}

async function main() {
  console.log('==============================================================');
  console.log('  FOODWALA ADMIN PAYMENTS, UI PILLS & RENDER HARDENING SUITE  ');
  console.log('==============================================================\n');

  await check('Syntax check: mockAdapter, liveAdapter, api.js, mediaService.js', async () => {
    for (const rel of [
      'js/adapters/mockAdapter.js',
      'js/adapters/liveAdapter.js',
      'js/api.js',
      'server/whatsapp/services/mediaService.js'
    ]) {
      new vm.Script(fs.readFileSync(path.join(ROOT, rel), 'utf8'), { filename: rel });
    }
  });

  await check('mockAdapter.getAdminPayments derives records, filters, searches, and calculates KPIs', async () => {
    const seedOrders = [
      { order_id: '9001', customer_name: 'Alice', customer_phone: '9800000001', total_amount: 500, payment_mode: 'Razorpay', payment_status: 'PAID', status: 'DELIVERED', order_date: '2026-12-15T10:00:00Z' },
      { order_id: '9002', customer_name: 'Bob', customer_phone: '9800000002', total_amount: 350, payment_mode: 'Manual UPI', payment_status: 'PENDING', status: 'PAYMENT_PENDING', order_date: '2026-12-15T11:00:00Z' },
      { order_id: '9003', customer_name: 'Carol', customer_phone: '9800000003', total_amount: 200, payment_mode: 'Cash on Delivery', payment_status: 'PENDING', status: 'CONFIRMED', order_date: '2026-12-15T12:00:00Z' },
      { order_id: '9004', customer_name: 'Dave', customer_phone: '9800000004', total_amount: 150, payment_mode: 'UPI', payment_status: 'FAILED', status: 'CANCELLED', order_date: '2026-12-15T13:00:00Z' }
    ];
    const { sandbox } = createSandbox({
      initialStore: { foodwala_mock_orders: JSON.stringify(seedOrders) }
    });
    const mock = sandbox.window.FoodWalaAdapters.mock;

    const all = await mock.getAdminPayments({ status: 'ALL' });
    assert.strictEqual(all.success, true);
    assert.strictEqual(all.source, 'mock');
    assert.ok(all.payments.length >= 4);
    assert.ok(all.metrics.totalPayments >= 4);
    assert.ok(all.metrics.totalCollected >= 500);
    assert.ok(all.metrics.manualClaimsCount >= 1);
    assert.ok(all.metrics.failedCount >= 1);

    const manual = await mock.getAdminPayments({ status: 'MANUAL_CLAIMS' });
    assert.ok(manual.payments.some(p => p.order_id === '9002'), 'Manual claim 9002 missing');

    const cod = await mock.getAdminPayments({ status: 'COD' });
    assert.ok(cod.payments.some(p => p.order_id === '9003'), 'COD order 9003 missing');

    const delivered = await mock.getAdminPayments({ status: 'DELIVERED' });
    assert.ok(delivered.payments.some(p => p.order_id === '9001'), 'Delivered order 9001 missing');

    const search = await mock.getAdminPayments({ status: 'ALL', search: 'carol' });
    assert.ok(search.payments.some(p => p.order_id === '9003'));
    assert.ok(!search.payments.some(p => p.order_id === '9001'));
  });

  await check('mockAdapter verifyManualPayment & refundPayment persist overrides and update metrics', async () => {
    const seedOrders = [
      { order_id: '9101', customer_name: 'Eve', customer_phone: '9800000010', total_amount: 400, payment_mode: 'Manual UPI', payment_status: 'PENDING', status: 'PAYMENT_PENDING', order_date: '2026-12-15T14:00:00Z' }
    ];
    const { sandbox } = createSandbox({
      initialStore: { foodwala_mock_orders: JSON.stringify(seedOrders) }
    });
    const mock = sandbox.window.FoodWalaAdapters.mock;

    const vRes = await mock.verifyManualPayment('9101', { bankReference: 'UTR123456 (HDFC)', remarks: 'Confirmed' });
    assert.strictEqual(vRes.success, true);
    const afterVerify = await mock.getAdminPayments({ status: 'ALL', search: '9101' });
    assert.strictEqual(afterVerify.payments[0].payment_status, 'PAID');
    assert.strictEqual(afterVerify.payments[0].order_status, 'CONFIRMED');
    assert.strictEqual(afterVerify.payments[0].transaction_reference, 'UTR123456 (HDFC)');

    const rRes = await mock.refundPayment('9101', { reason: 'Duplicate payment', amount: 400 });
    assert.strictEqual(rRes.success, true);
    const afterRefund = await mock.getAdminPayments({ status: 'REFUNDED', search: '9101' });
    assert.strictEqual(afterRefund.payments.length, 1);
    assert.strictEqual(afterRefund.payments[0].payment_status, 'REFUNDED');
    assert.ok(afterRefund.metrics.refundedCount >= 1);
  });

  await check('liveAdapter.getAdminPayments blocks mock fallback on 401/403 and falls back on 404', async () => {
    // 401 must return authError and NOT mock data
    const unauthCtx = createSandbox({
      mode: 'live',
      fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) })
    });
    const unauthRes = await unauthCtx.sandbox.window.FoodWalaApi.getAdminPayments({ status: 'ALL' });
    assert.strictEqual(unauthRes.authError, true, '401 must set authError: true');
    assert.strictEqual(unauthRes.payments.length, 0, '401 must never leak mock payments');

    // 404 must fall back cleanly to order-derived mock with source: 'mock'
    const notFoundCtx = createSandbox({
      mode: 'live',
      fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) })
    });
    const nfRes = await notFoundCtx.sandbox.window.FoodWalaApi.getAdminPayments({ status: 'ALL' });
    assert.strictEqual(nfRes.success, true);
    assert.strictEqual(nfRes.source, 'mock', '404 fallback must label source: mock');
    assert.ok(Array.isArray(nfRes.payments) && nfRes.payments.length > 0);
  });

  await check('Live localhost:5000 /api/admin/payments returns 200 OK with source: live via adapter', async () => {
    const db = require('../server/db');
    const [[maxBefore]] = await db.query('SELECT COALESCE(MAX(id), 0) AS maxId FROM login_history');
    const adminPass = process.env.ADMIN_PASSWORD || ADMIN_PASS;
    const adminEmail = process.env.ADMIN_EMAIL || ADMIN_EMAIL;
    const loginRes = await fetch(`${API}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: adminPass })
    });
    const loginData = await loginRes.json();
    assert.strictEqual(loginRes.status, 200, JSON.stringify(loginData));

    try {
      const liveCtx = createSandbox({
        mode: 'live',
        fetchImpl: fetch,
        initialStore: { foodwala_auth_token: loginData.token }
      });
      const payRes = await liveCtx.sandbox.window.FoodWalaApi.getAdminPayments({ status: 'ALL' });
      assert.strictEqual(payRes.success, true, JSON.stringify(payRes));
      assert.strictEqual(payRes.source, 'live');
      assert.ok(payRes.metrics && typeof payRes.metrics.totalPayments === 'number');
    } finally {
      await db.execute('DELETE FROM login_history WHERE id > ? AND user_id = 1', [Number(maxBefore.maxId || 0)]);
    }
  });

  await check('admin.html UI & CSS: no direct payment fetch bypass, pill overrides, single-row tabs, sandbox banner, valid inline JS', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'admin.html'), 'utf8');
    assert.ok(!/fetch\([^)]*\/api\/admin\/payments/.test(html), 'admin.html must use FoodWalaApi instead of raw fetch to /api/admin/payments');
    assert.ok(html.includes('payments-sandbox-banner'), 'Missing sandbox notice banner');
    assert.ok(html.includes('#payment-status-pills .btn'), 'Missing #payment-status-pills .btn override');
    assert.ok(html.includes('[data-bs-theme="dark"] #payment-status-pills'), 'Missing dark-mode pill styles');
    assert.ok(html.includes('flex-wrap: nowrap'), 'Missing single-row #adminTabs flex-wrap: nowrap');
    assert.ok(html.includes('refreshPaymentsSnapshot'), 'Missing initial payment badge sync hook');
    assert.ok(html.includes('v=20261216_02'), 'Missing bumped cache-bust version v=20261216_02');
    assert.ok(html.includes('en-IN'), 'Expected en-IN currency formatting');

    // Verify inline scripts parse cleanly
    const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    let count = 0;
    while ((m = re.exec(html)) !== null) {
      if (m[1].trim()) {
        new vm.Script(m[1], { filename: `admin.html#inline${count}` });
        count++;
      }
    }
    assert.ok(count > 0);
  });

  await check('css/style.css duplicate outline override removed & login.html portal switcher fixed', async () => {
    const css = fs.readFileSync(path.join(ROOT, 'css/style.css'), 'utf8');
    const occurrences = (css.match(/Prevents Red-on-Red/g) || []).length;
    assert.strictEqual(occurrences, 1, `Expected 1 duplicate-free 'Prevents Red-on-Red' block, found ${occurrences}`);

    const loginHtml = fs.readFileSync(path.join(ROOT, 'login.html'), 'utf8');
    assert.ok(loginHtml.includes('.js-portal-link {'), 'Missing .js-portal-link bare .btn override in login.html');
  });

  await check('server/package.json & package.json declare axios; mediaService reads WHATSAPP_ACCESS_TOKEN fallback', async () => {
    const spkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/package.json'), 'utf8'));
    const rpkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.ok(spkg.dependencies.axios, 'server/package.json missing axios');
    assert.ok(rpkg.dependencies.axios, 'root package.json missing axios');

    const mediaSrc = fs.readFileSync(path.join(ROOT, 'server/whatsapp/services/mediaService.js'), 'utf8');
    assert.ok(mediaSrc.includes('WHATSAPP_ACCESS_TOKEN'), 'mediaService.js must check WHATSAPP_ACCESS_TOKEN');
  });

  await check('src/main/webapp/ mirrors match root files byte-for-byte', async () => {
    const rels = [
      'admin.html',
      'login.html',
      'css/style.css',
      'js/api.js',
      'js/adapters/liveAdapter.js',
      'js/adapters/mockAdapter.js'
    ];
    for (const rel of rels) {
      const a = fs.readFileSync(path.join(ROOT, rel));
      const b = fs.readFileSync(path.join(ROOT, 'src/main/webapp', rel));
      assert.ok(a.equals(b), `Mirror mismatch on ${rel}`);
    }
  });

  console.log('\n==============================================================');
  console.log(`TOTAL: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
  console.log('==============================================================');
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(err => {
  console.error('FATAL:', err);
  process.exit(1);
});
