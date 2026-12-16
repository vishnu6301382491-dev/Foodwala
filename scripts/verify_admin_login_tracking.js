// scripts/verify_admin_login_tracking.js
// Comprehensive verification of FoodWala login tracking, admin visibility, security hardening & mock parity.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const db = require('../server/db');

const ROOT = path.resolve(__dirname, '..');
const API = 'http://localhost:5000';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'adminfoodwala@gmail.com';
const ADMIN_PASS = process.env.ADMIN_PASSWORD || '';

const runTag = Date.now().toString().slice(-6);
const testEmail = `verify_reg_${runTag}@foodwala-test.local`;
const testPhone = '91' + String(10000000 + parseInt(runTag, 10)).slice(-8);
const googleEmail = `verify_google_${runTag}@foodwala-test.local`;
const fbEmail = `verify_fb_${runTag}@foodwala-test.local`;
const mobEmail = `verify_mob_${runTag}@foodwala-test.local`;
const mobPhone = '92' + String(20000000 + parseInt(runTag, 10)).slice(-8);
const unknownEmail = `verify_unknown_${runTag}@foodwala-test.local`;

let passed = 0;
let failed = 0;
const createdUserIds = [];
const createdActivityEmails = [unknownEmail];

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

function makeFakeGoogleJwt(email, name) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: 'https://accounts.google.com',
    sub: 'verify_sub_' + runTag,
    email,
    email_verified: true,
    name,
    exp: Math.floor(Date.now() / 1000) + 3600
  })}.sig`;
}

async function reqJson(endpoint, opts = {}) {
  const res = await fetch(`${API}${endpoint}`, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      ...(opts.headers || {})
    }
  });
  let body = null;
  try { body = await res.json(); } catch (e) {}
  return { status: res.status, ok: res.ok, body };
}

async function main() {
  console.log('==============================================================');
  console.log('  FOODWALA ADMIN LOGIN TRACKING & ERROR VERIFICATION SUITE    ');
  console.log('==============================================================\n');

  let adminToken = null;
  let adminLoginHistoryIdBefore = 0;

  try {
    const [[maxLh]] = await db.query('SELECT COALESCE(MAX(id), 0) AS maxId FROM login_history');
    adminLoginHistoryIdBefore = Number(maxLh.maxId || 0);

    // 1. Live Backend Health & Security
    console.log('--- SUITE 1: Live Backend Auth, Audit Logging & Security ---');

    await check('GET /api/health returns 200 OK and db: true', async () => {
      const r = await reqJson('/api/health');
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.status, 'ok');
      assert.strictEqual(r.body.db, true);
    });

    await check('Security: X-User-Id: 1 spoof header is rejected on /api/admin/users', async () => {
      const r = await reqJson('/api/admin/users', { headers: { 'X-User-Id': '1' } });
      assert.strictEqual(r.status, 403, `Expected 403, got ${r.status}`);
    });

    await check('POST /api/auth/register blocks role=admin escalation and writes SUCCESS_REGISTER', async () => {
      const r = await reqJson('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Verify Reg User',
          email: testEmail,
          phone: testPhone,
          password: 'TestPassword123',
          confirmPassword: 'TestPassword123',
          role: 'admin'
        })
      });
      assert.strictEqual(r.status, 201, JSON.stringify(r.body));
      assert.strictEqual(r.body.user.role, 'customer', 'Self-registered admin must be downgraded to customer');
      createdUserIds.push(r.body.user.userId);
    });

    await check('POST /api/auth/login (valid password) returns 200 and logs SUCCESS', async () => {
      const r = await reqJson('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: testEmail, password: 'TestPassword123' })
      });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.success, true);
    });

    await check('POST /api/auth/login (wrong password) returns 401 and logs FAILED', async () => {
      const r = await reqJson('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: testEmail, password: 'WrongPassword999' })
      });
      assert.strictEqual(r.status, 401);
    });

    await check('POST /api/auth/login (unknown email) returns 401 and logs LOGIN_UNKNOWN_USER', async () => {
      const r = await reqJson('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: unknownEmail, password: 'SomePassword1' })
      });
      assert.strictEqual(r.status, 401);
    });

    await check('POST /api/auth/google (new user) succeeds without created_at crash & logs SUCCESS_GOOGLE', async () => {
      const r = await reqJson('/api/auth/google', {
        method: 'POST',
        body: JSON.stringify({
          credential: makeFakeGoogleJwt(googleEmail, 'Verify Google User'),
          role: 'admin'
        })
      });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.user.role, 'customer', 'Google role escalation blocked');
      createdUserIds.push(r.body.user.userId);
    });

    await check('POST /api/auth/facebook (dev payload) succeeds & logs SUCCESS_FACEBOOK', async () => {
      const r = await reqJson('/api/auth/facebook', {
        method: 'POST',
        body: JSON.stringify({
          id: 'fb_verify_' + runTag,
          name: 'Verify FB User',
          email: fbEmail,
          role: 'customer'
        })
      });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      createdUserIds.push(r.body.user.userId);
    });

    await check('POST /api/auth/verify-otp (existing user, dev code 123456) logs SUCCESS_OTP', async () => {
      const r = await reqJson('/api/auth/verify-otp', {
        method: 'POST',
        body: JSON.stringify({ phone: testPhone, otp: '123456' })
      });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.isNewUser, false);
    });

    await check('POST /api/auth/register-mobile (new user) creates account & logs SUCCESS_OTP', async () => {
      const r = await reqJson('/api/auth/register-mobile', {
        method: 'POST',
        body: JSON.stringify({
          phone: mobPhone,
          name: 'Verify Mobile User',
          email: mobEmail,
          address: 'Indiranagar, Bengaluru'
        })
      });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      createdUserIds.push(r.body.user.userId);
    });

    await check('Admin login works with real bcrypt credentials', async () => {
      const r = await reqJson('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASS })
      });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.ok(r.body.token, 'Admin JWT token required');
      assert.strictEqual(r.body.user.role, 'admin');
      adminToken = r.body.token;
    });

    await check('GET /api/admin/login-history returns ALL login types including UNKNOWN_USER', async () => {
      const r = await reqJson('/api/admin/login-history?limit=200', {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      const h = r.body.history || [];

      const hasEvent = (email, status) => h.some(row =>
        String(row.email || row.identifier || '').toLowerCase() === email.toLowerCase() &&
        String(row.status || '').toUpperCase() === status
      );

      assert.ok(hasEvent(testEmail, 'SUCCESS_REGISTER'), 'Missing SUCCESS_REGISTER');
      assert.ok(hasEvent(testEmail, 'SUCCESS'), 'Missing SUCCESS');
      assert.ok(hasEvent(testEmail, 'FAILED'), 'Missing FAILED');
      assert.ok(hasEvent(testEmail, 'SUCCESS_OTP'), 'Missing SUCCESS_OTP (verify-otp)');
      assert.ok(hasEvent(unknownEmail, 'UNKNOWN_USER'), 'Missing UNKNOWN_USER');
      assert.ok(hasEvent(googleEmail, 'SUCCESS_GOOGLE'), 'Missing SUCCESS_GOOGLE');
      assert.ok(hasEvent(fbEmail, 'SUCCESS_FACEBOOK'), 'Missing SUCCESS_FACEBOOK');
      assert.ok(hasEvent(mobEmail, 'SUCCESS_OTP'), 'Missing SUCCESS_OTP (register-mobile)');

      const sample = h.find(row => String(row.email || '').toLowerCase() === googleEmail.toLowerCase());
      assert.ok(sample.role, 'Role must be present in login-history response');
      assert.ok(sample.username, 'Username must be present in login-history response');
      assert.ok(sample.ip_address, 'ip_address must be present in login-history response');
    });

    await check('GET /api/admin/delivery-partners returns 200 OK (no 404)', async () => {
      const r = await reqJson('/api/admin/delivery-partners', {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.ok(Array.isArray(r.body.partners));
    });

    await check('GET /api/admin/payments returns 200 OK', async () => {
      const r = await reqJson('/api/admin/payments', {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    });

    // 2. Unit checks for config.js, mockAdapter.js, app.js
    console.log('\n--- SUITE 2: Frontend Config, Adapters & Inline Scripts ---');

    await check('js/config.js defaults to live mode on github.io and deduplicates checkBackend()', async () => {
      let fetchCalls = 0;
      const sandbox = {
        window: {
          location: { hostname: 'vishnu6301382491-dev.github.io', search: '', pathname: '/Foodwala/admin.html' },
          dispatchEvent: () => {},
          CustomEvent: function (n, o) { this.type = n; this.detail = o && o.detail; }
        },
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        document: { readyState: 'loading', addEventListener: () => {}, getElementById: () => null },
        fetch: async () => {
          fetchCalls++;
          await new Promise(r => setTimeout(r, 40));
          return { ok: false, status: 404 };
        },
        AbortController,
        setTimeout,
        clearTimeout,
        URLSearchParams
      };
      vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'js/config.js'), 'utf8'), sandbox);
      assert.strictEqual(sandbox.window.FOODWALA_CONFIG.MODE, 'live');
      assert.strictEqual(sandbox.window.FoodWalaConfig, sandbox.window.FOODWALA_CONFIG);

      // Call checkBackend concurrently 4 times -> MUST only fire 1 network request!
      const results = await Promise.all([
        sandbox.window.FoodWalaHealth.checkBackend(),
        sandbox.window.FoodWalaHealth.checkBackend(),
        sandbox.window.FoodWalaHealth.checkBackend(),
        sandbox.window.FoodWalaHealth.checkBackend()
      ]);
      assert.strictEqual(fetchCalls, 1, `Expected 1 deduplicated fetch, got ${fetchCalls}`);
      assert.deepStrictEqual(results, [false, false, false, false]);
      // Subsequent call within backoff window must also not refetch
      await sandbox.window.FoodWalaHealth.checkBackend();
      assert.strictEqual(fetchCalls, 1, `Expected backoff cache hit, got ${fetchCalls}`);
    });

    await check('js/adapters/mockAdapter.js unified login schema, legacy normalization, lastLogin=null, unique IDs', async () => {
      const store = {
        foodwala_mock_login_history: JSON.stringify([
          { timestamp: '2026-10-01T10:00:00.000Z', identifier: 'customer@foodwala.com', status: 'SUCCESS', details: 'Legacy', ip: '127.0.0.1' }
        ])
      };
      const ls = {
        getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
        setItem: (k, v) => { store[k] = String(v); },
        removeItem: (k) => { delete store[k]; }
      };
      const sandbox = {
        window: { dispatchEvent: () => {}, CustomEvent: function () {}, FOODWALA_CONFIG: { MODE: 'mock' } },
        CustomEvent: function () {},
        localStorage: ls,
        sessionStorage: ls,
        navigator: { userAgent: 'Mozilla/5.0 Chrome/130 Windows' },
        console,
        Date, Math, JSON, Object, Array, String, Number, Set, Map, Promise, RegExp, parseInt, parseFloat, isNaN
      };
      sandbox.window.localStorage = ls;
      sandbox.window.sessionStorage = ls;
      vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'js/adapters/mockAdapter.js'), 'utf8'), sandbox);
      const mock = sandbox.window.FoodWalaAdapters.mock;

      // Legacy normalization
      const hist1 = await mock.getAdminLoginHistory();
      assert.strictEqual(hist1.history[0].login_time, '2026-10-01T10:00:00.000Z');
      assert.strictEqual(hist1.history[0].username, 'Rahul Sharma');
      assert.strictEqual(hist1.history[0].email, 'customer@foodwala.com');
      assert.strictEqual(hist1.history[0].ip_address, '127.0.0.1');

      // Users list: reconciled last_login from legacy SUCCESS history, genuinely un-logged user stays null, no duplicate userIds
      const usersRes = await mock.getAdminUsers();
      const ids = usersRes.users.map(u => u.userId);
      assert.strictEqual(new Set(ids).size, ids.length, 'Mock userIds must be unique (duplicate userId: 5 fixed)');
      const reconciledUser = usersRes.users.find(u => u.email === 'customer@foodwala.com');
      assert.strictEqual(reconciledUser.last_login, '2026-10-01T10:00:00.000Z', 'Seeded SUCCESS history must backfill last_login during reconciliation');
      const neverLogged = usersRes.users.find(u => u.email === 'delivery@foodwala.com');
      assert.strictEqual(neverLogged.last_login, null, 'Un-logged mock user must have last_login: null');

      // Google login token stored without JSON quotes & logs SUCCESS_GOOGLE
      const gRes = await mock.loginWithGoogle({ email: 'mockgoogle@test.com', name: 'Mock Google', role: 'admin' });
      assert.strictEqual(gRes.success, true);
      assert.strictEqual(gRes.user.role, 'customer');
      assert.ok(!store.foodwala_auth_token.startsWith('"'), 'Token must NOT be JSON-quoted');

      // Facebook login logs SUCCESS_FACEBOOK
      const fbRes = await mock.loginWithFacebook({ id: '9988', name: 'Mock FB', email: 'mockfb@test.com', role: 'customer' });
      assert.strictEqual(fbRes.success, true);

      const hist2 = await mock.getAdminLoginHistory();
      assert.ok(hist2.history.some(h => h.email === 'mockgoogle@test.com' && h.status === 'SUCCESS_GOOGLE'));
      assert.ok(hist2.history.some(h => h.email === 'mockfb@test.com' && h.status === 'SUCCESS_FACEBOOK'));
    });

    await check('js/app.js registerWithMobile has no cleanIdentifier ReferenceError', async () => {
      const appCode = fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8');
      const fnStart = appCode.indexOf('registerWithMobile:');
      const fnBlock = appCode.slice(fnStart, fnStart + 2500);
      assert.ok(!fnBlock.includes('cleanIdentifier'), 'cleanIdentifier must be removed from registerWithMobile');
      assert.ok(fnBlock.includes('FoodWalaApi.registerMobile'), 'Must invoke FoodWalaApi.registerMobile');
    });

    await check('admin.html fixes all Payments bugs, clears hardcoded password & handles all auth statuses', async () => {
      const html = fs.readFileSync(path.join(ROOT, 'admin.html'), 'utf8');
      assert.ok(!html.includes('window.FoodWalaConfig'), 'Must use window.FOODWALA_CONFIG');
      assert.ok(!html.includes('FoodWalaApp.Auth.getUser()'), 'Must not call nonexistent getUser()');
      assert.ok(!/id="gate-password"[^>]*value="/.test(html), 'Hardcoded password must be removed from admin.html');
      assert.ok(html.includes('SUCCESS_GOOGLE') && html.includes('SUCCESS_FACEBOOK') && html.includes('SUCCESS_OTP') && html.includes('SUCCESS_REGISTER'));
      assert.ok(html.includes('UNKNOWN_USER') && html.includes('LOCKED'));
      assert.ok(html.includes('foodwala_mock_login_history'));
      assert.ok(html.includes('foodwala_auth_channel'));
      assert.ok(html.includes('tab-security-badge'));
    });

    for (const page of ['admin.html', 'login.html', 'register.html']) {
      await check(`Inline <script> syntax valid in ${page}`, async () => {
        const html = fs.readFileSync(path.join(ROOT, page), 'utf8');
        const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
        let m;
        let count = 0;
        while ((m = re.exec(html)) !== null) {
          const code = m[1].trim();
          if (code) {
            new vm.Script(code, { filename: `${page}#inline${count}` });
            count++;
          }
        }
        assert.ok(count > 0, 'Expected at least 1 inline script');
      });
    }

    await check('src/main/webapp/ mirrors match root files byte-for-byte', async () => {
      const rels = [
        'admin.html', 'login.html', 'register.html',
        'js/config.js', 'js/api.js', 'js/app.js', 'js/app.min.js',
        'js/google-auth.js', 'js/facebook-auth.js',
        'js/adapters/liveAdapter.js', 'js/adapters/mockAdapter.js'
      ];
      for (const rel of rels) {
        const a = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        const b = fs.readFileSync(path.join(ROOT, 'src/main/webapp', rel), 'utf8');
        assert.strictEqual(a, b, `Mirror mismatch: ${rel}`);
      }
    });

  } finally {
    // Cleanup synthetic rows from TiDB Cloud
    console.log('\n--- Cleaning up synthetic test records from TiDB ---');
    try {
      for (const uid of createdUserIds) {
        await db.execute('DELETE FROM login_history WHERE user_id = ?', [uid]);
        await db.execute('DELETE FROM activity_log WHERE user_id = ?', [uid]);
        await db.execute('DELETE FROM address WHERE user_id = ?', [uid]);
        await db.execute('DELETE FROM user WHERE user_id = ?', [uid]);
      }
      for (const em of createdActivityEmails) {
        await db.execute('DELETE FROM activity_log WHERE action = ? AND details LIKE ?', ['LOGIN_UNKNOWN_USER', `%${em}%`]);
      }
      if (adminLoginHistoryIdBefore >= 0) {
        await db.execute('DELETE FROM login_history WHERE id > ? AND user_id = 1', [adminLoginHistoryIdBefore]);
      }
      console.log(`[CLEANUP] Removed ${createdUserIds.length} test user(s) and synthetic audit logs.`);
    } catch (cleanErr) {
      console.warn('[CLEANUP WARNING]:', cleanErr.message);
    }
  }

  console.log('\n==============================================================');
  console.log(`TOTAL: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
  console.log('==============================================================');
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(err => {
  console.error('FATAL:', err);
  process.exit(1);
});
