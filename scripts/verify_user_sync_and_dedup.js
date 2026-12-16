// scripts/verify_user_sync_and_dedup.js
// Verifies unified user sync, auto-creation across auth providers, deduplication,
// zero-write idempotency, legacy reconciliation, admin.html cross-tab wiring, and live backend endpoints.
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
let passed = 0;
let failed = 0;
const createdUserIds = [];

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

function createSandbox(initialStore = {}) {
  const store = { ...initialStore };
  const writes = [];
  const broadcastMessages = [];
  const ls = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
    setItem: (k, v) => {
      writes.push(k);
      store[k] = String(v);
    },
    removeItem: (k) => { delete store[k]; }
  };
  function FakeBroadcastChannel(name) {
    this.name = name;
    this.postMessage = (msg) => broadcastMessages.push({ channel: name, msg });
    this.close = () => {};
  }
  const sandbox = {
    window: {
      dispatchEvent: () => {},
      CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
      FOODWALA_CONFIG: { MODE: 'mock', DEMO_MODE: false }
    },
    CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
    BroadcastChannel: FakeBroadcastChannel,
    localStorage: ls,
    sessionStorage: ls,
    navigator: { userAgent: 'Mozilla/5.0 Chrome/130 Windows' },
    console,
    Date, Math, JSON, Object, Array, String, Number, Set, Map, Promise, RegExp, parseInt, parseFloat, isNaN
  };
  sandbox.window.localStorage = ls;
  sandbox.window.sessionStorage = ls;
  sandbox.window.BroadcastChannel = FakeBroadcastChannel;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'js/adapters/mockAdapter.js'), 'utf8'), sandbox);
  return { sandbox, store, writes, broadcastMessages, mock: sandbox.window.FoodWalaAdapters.mock };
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
  console.log('   FOODWALA USER SYNC, AUTO-CREATE & DEDUPLICATION SUITE      ');
  console.log('==============================================================\n');

  let baselineUsers = 0;
  let baselineLh = 0;
  let baselineAl = 0;
  let adminLhMaxBefore = 0;

  try {
    // 1. MockAdapter unit checks
    console.log('--- SUITE 1: mockAdapter Sync, Idempotency & Deduplication ---');

    await check('Zero-write idempotency on repeated getAdminUsers() and reconcileUsers()', async () => {
      const ctx = createSandbox();
      const first = await ctx.mock.getAdminUsers();
      assert.ok(first.users.length >= 113, `Expected >= 113 seeded users, got ${first.users.length}`);
      assert.strictEqual(first.totalUsers, first.users.length, 'totalUsers must equal users.length');

      ctx.writes.length = 0;
      const second = await ctx.mock.getAdminUsers();
      assert.strictEqual(ctx.writes.length, 0, `Expected 0 writes on 2nd getAdminUsers(), got: ${ctx.writes.join(', ')}`);
      assert.strictEqual(second.users.length, first.users.length);

      ctx.writes.length = 0;
      ctx.mock.reconcileUsers();
      assert.strictEqual(ctx.writes.length, 0, `Expected 0 writes on idempotent reconcileUsers(), got: ${ctx.writes.join(', ')}`);
    });

    await check('All auth providers auto-create canonical user rows and increment totalUsers by +1 each', async () => {
      const ctx = createSandbox();
      const baseRes = await ctx.mock.getAdminUsers();
      const baseCount = baseRes.users.length;

      // Email signup
      const eRes = await ctx.mock.signup({
        name: 'Sync Email User',
        email: `sync_email_${runTag}@test.local`,
        phone: '9811100001',
        password: 'Password123',
        confirmPassword: 'Password123',
        role: 'admin' // must downgrade
      });
      assert.strictEqual(eRes.success, true, JSON.stringify(eRes));
      assert.strictEqual(eRes.user.role, 'customer');

      // Mobile OTP register
      const mRes = await ctx.mock.registerMobile({
        phone: '9811100002',
        name: 'Sync Mobile User',
        email: `sync_mob_${runTag}@test.local`
      });
      assert.strictEqual(mRes.success, true, JSON.stringify(mRes));

      // Google Sign-In
      const gRes = await ctx.mock.loginWithGoogle({
        sub: `gsub_${runTag}`,
        email: `sync_google_${runTag}@test.local`,
        name: 'Sync Google User',
        role: 'admin' // must downgrade
      });
      assert.strictEqual(gRes.success, true, JSON.stringify(gRes));
      assert.strictEqual(gRes.user.role, 'customer');

      // Facebook Sign-In
      const fRes = await ctx.mock.loginWithFacebook({
        id: `fb_${runTag}`,
        email: `sync_fb_${runTag}@test.local`,
        name: 'Sync FB User',
        role: 'customer'
      });
      assert.strictEqual(fRes.success, true, JSON.stringify(fRes));

      const afterRes = await ctx.mock.getAdminUsers();
      assert.strictEqual(afterRes.users.length, baseCount + 4, `Expected ${baseCount + 4} users, got ${afterRes.users.length}`);
      assert.strictEqual(afterRes.totalUsers, baseCount + 4);

      for (const em of [
        `sync_email_${runTag}@test.local`,
        `sync_mob_${runTag}@test.local`,
        `sync_google_${runTag}@test.local`,
        `sync_fb_${runTag}@test.local`
      ]) {
        const u = afterRes.users.find(x => x.email === em);
        assert.ok(u, `Missing user ${em}`);
        assert.ok(u.id !== undefined && u.id !== null, `Missing id on ${em}`);
        assert.strictEqual(u.status, 'Active', `Expected Active status on ${em}`);
        assert.ok(u.created_at, `Missing created_at on ${em}`);
        assert.ok(u.last_login, `Missing last_login on ${em}`);
        assert.strictEqual(u.total_orders, 0, `New user ${em} must have 0 orders (no fake stats)`);
        assert.strictEqual(u.total_spent, 0, `New user ${em} must have 0 spent (no fake stats)`);
      }

      const ids = afterRes.users.map(u => u.id);
      assert.strictEqual(new Set(ids).size, ids.length, 'All user IDs must remain strictly unique');
    });

    await check('Returning logins update last_login without duplicating rows', async () => {
      const ctx = createSandbox();
      const email = `ret_user_${runTag}@test.local`;
      await ctx.mock.loginWithGoogle({ sub: 'ret_sub', email, name: 'Returning Google', role: 'customer' });
      const snap1 = await ctx.mock.getAdminUsers();
      const count1 = snap1.users.length;
      const u1 = snap1.users.find(u => u.email === email);
      const firstCreated = u1.created_at;

      await new Promise(r => setTimeout(r, 15));
      await ctx.mock.loginWithGoogle({ sub: 'ret_sub', email, name: 'Returning Google Updated', role: 'customer' });
      await ctx.mock.registerMobile({ phone: '9822200001', name: 'Returning Google', email });

      const snap2 = await ctx.mock.getAdminUsers();
      assert.strictEqual(snap2.users.length, count1, 'Returning logins must NOT create duplicate rows');
      const u2 = snap2.users.find(u => u.email === email);
      assert.strictEqual(u2.created_at, firstCreated, 'created_at must remain stable on returning login');
      assert.ok(new Date(u2.last_login).getTime() >= new Date(u1.last_login).getTime(), 'last_login must update');
      assert.strictEqual(u2.phone, '9822200001', 'Returning mobile login should attach phone to existing email record');
    });

    await check('UNKNOWN_USER and FAILED login attempts never create user rows', async () => {
      const ctx = createSandbox();
      const before = (await ctx.mock.getAdminUsers()).users.length;
      await ctx.mock.login(`ghost_${runTag}@test.local`, 'WrongPass123');
      await ctx.mock.login('customer@foodwala.com', 'DefinitelyWrong999');
      const after = (await ctx.mock.getAdminUsers()).users.length;
      assert.strictEqual(after, before, 'Failed/unknown attempts must not increment users count');
    });

    await check('Reconciles legacy foodwala_registered_users, foodwala_current_user, and SUCCESS* login history', async () => {
      const ctx = createSandbox({
        foodwala_registered_users: JSON.stringify([
          { name: 'Legacy Reg', email: `legacy_reg_${runTag}@test.local`, phone: '9833300001', role: 'customer' }
        ]),
        foodwala_current_user: JSON.stringify({
          name: 'Legacy Social', email: `legacy_cur_${runTag}@test.local`, role: 'customer', authProvider: 'facebook'
        }),
        foodwala_mock_login_history: JSON.stringify([
          { login_time: '2026-12-01T10:00:00.000Z', identifier: `hist_ok_${runTag}@test.local`, email: `hist_ok_${runTag}@test.local`, username: 'History Ok User', status: 'SUCCESS_GOOGLE' },
          { login_time: '2026-12-01T10:01:00.000Z', identifier: `hist_bad_${runTag}@test.local`, email: `hist_bad_${runTag}@test.local`, status: 'UNKNOWN_USER' },
          { login_time: '2026-12-01T10:02:00.000Z', identifier: `hist_fail_${runTag}@test.local`, email: `hist_fail_${runTag}@test.local`, status: 'FAILED' }
        ])
      });
      const res = await ctx.mock.getAdminUsers();
      assert.ok(res.users.some(u => u.email === `legacy_reg_${runTag}@test.local`), 'Legacy registered user missing');
      assert.ok(res.users.some(u => u.email === `legacy_cur_${runTag}@test.local`), 'Legacy current user missing');
      assert.ok(res.users.some(u => u.email === `hist_ok_${runTag}@test.local`), 'SUCCESS_GOOGLE history user missing');
      assert.ok(!res.users.some(u => u.email === `hist_bad_${runTag}@test.local`), 'UNKNOWN_USER must NOT be reconciled into users');
      assert.ok(!res.users.some(u => u.email === `hist_fail_${runTag}@test.local`), 'FAILED must NOT be reconciled into users');
    });

    await check('BroadcastChannel + login ping emitted on new user creation', async () => {
      const ctx = createSandbox();
      await ctx.mock.loginWithFacebook({ id: `bc_${runTag}`, email: `bc_${runTag}@test.local`, name: 'BC User' });
      assert.ok(ctx.writes.includes('foodwala_login_event_ping'), 'Expected foodwala_login_event_ping write');
      assert.ok(ctx.broadcastMessages.some(m => m.channel === 'foodwala_auth_channel'), 'Expected BroadcastChannel message');
    });

    // 2. Live Backend checks
    console.log('\n--- SUITE 2: Live Backend (TiDB fudwala.user) Sync & Deduplication ---');
    const [[uCnt]] = await db.query('SELECT COUNT(*) AS c FROM user');
    const [[lhCnt]] = await db.query('SELECT COUNT(*) AS c FROM login_history');
    const [[alCnt]] = await db.query('SELECT COUNT(*) AS c FROM activity_log');
    const [[maxLh]] = await db.query('SELECT COALESCE(MAX(id), 0) AS maxId FROM login_history');
    baselineUsers = Number(uCnt.c);
    baselineLh = Number(lhCnt.c);
    baselineAl = Number(alCnt.c);
    adminLhMaxBefore = Number(maxLh.maxId || 0);

    const adminLogin = await reqJson('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASS })
    });
    assert.strictEqual(adminLogin.status, 200, 'Admin login failed');
    const adminToken = adminLogin.body.token;

    await check('GET /api/admin/users returns id, status, created_at, totalUsers', async () => {
      const r = await reqJson('/api/admin/users', { headers: { Authorization: `Bearer ${adminToken}` } });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.totalUsers, r.body.users.length);
      assert.ok(r.body.users.length > 0);
      const u = r.body.users[0];
      assert.ok(u.id !== undefined, 'Missing id');
      assert.ok(u.status === 'Active' || u.status === 'Locked', `Unexpected status: ${u.status}`);
      assert.ok('created_at' in u, 'Missing created_at');
    });

    await check('POST /api/auth/register-mobile deduplicates by email without creating a duplicate row', async () => {
      const dedupEmail = `dedup_live_${runTag}@foodwala-test.local`;
      const dedupPhone = '93' + String(30000000 + parseInt(runTag, 10)).slice(-8);

      const gRes = await reqJson('/api/auth/google', {
        method: 'POST',
        body: JSON.stringify({
          credential: `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({
            iss: 'https://accounts.google.com', sub: 'dedup_sub_' + runTag, email: dedupEmail, email_verified: true, name: 'Dedup Live User', exp: Math.floor(Date.now() / 1000) + 3600
          })).toString('base64url')}.sig`,
          role: 'customer'
        })
      });
      assert.strictEqual(gRes.status, 200, JSON.stringify(gRes.body));
      createdUserIds.push(gRes.body.user.userId);

      const mRes = await reqJson('/api/auth/register-mobile', {
        method: 'POST',
        body: JSON.stringify({ phone: dedupPhone, name: 'Dedup Live User', email: dedupEmail })
      });
      assert.strictEqual(mRes.status, 200, JSON.stringify(mRes.body));
      assert.strictEqual(mRes.body.user.userId, gRes.body.user.userId, 'Must reuse existing userId instead of creating duplicate');
      assert.ok(mRes.body.user.phone, 'Existing user phone must remain populated (preserved over random placeholder)');

      const [rows] = await db.execute('SELECT user_id FROM user WHERE LOWER(email) = ?', [dedupEmail]);
      assert.strictEqual(rows.length, 1, `Expected 1 row in fudwala.user, found ${rows.length}`);

      // Also verify phone IS attached when the existing account has empty phone
      const emptyPhoneEmail = `empty_ph_${runTag}@foodwala-test.local`;
      const emptyPhoneTarget = '94' + String(40000000 + parseInt(runTag, 10)).slice(-8);
      const [ins] = await db.execute(
        'INSERT INTO user (username, email, phone, role, address, password_hash, last_login) VALUES (?, ?, ?, ?, ?, ?, NOW())',
        ['Empty Phone User', emptyPhoneEmail, '', 'customer', '', 'unused_hash']
      );
      createdUserIds.push(ins.insertId);
      const attachRes = await reqJson('/api/auth/register-mobile', {
        method: 'POST',
        body: JSON.stringify({ phone: emptyPhoneTarget, name: 'Empty Phone User', email: emptyPhoneEmail })
      });
      assert.strictEqual(attachRes.status, 200, JSON.stringify(attachRes.body));
      assert.strictEqual(attachRes.body.user.userId, ins.insertId, 'Must reuse existing userId');
      assert.strictEqual(attachRes.body.user.phone, emptyPhoneTarget, 'Must attach phone when existing user phone is empty');
    });

    // 3. Static HTML / Mirror checks
    console.log('\n--- SUITE 3: Admin HTML Cross-Tab Wiring & Mirror Parity ---');

    await check('admin.html has pendingAdminDataReload, extended storage keys, resetUnavailableEndpoints, Joined col', async () => {
      const html = fs.readFileSync(path.join(ROOT, 'admin.html'), 'utf8');
      assert.ok(html.includes('pendingAdminDataReload'), 'Missing pendingAdminDataReload queue');
      assert.ok(html.includes('dedupeAdminUsers'), 'Missing dedupeAdminUsers helper');
      assert.ok(html.includes("e.key === 'foodwala_users'"), 'Missing foodwala_users listener');
      assert.ok(html.includes("e.key === 'foodwala_registered_users'"), 'Missing foodwala_registered_users listener');
      assert.ok(html.includes('e.key === null'), 'Missing e.key === null clear handler');
      assert.ok(html.includes('resetUnavailableEndpoints'), 'Refresh Data must reset unavailable endpoints');
      assert.ok(html.includes('checkBackend(true)'), 'Refresh Data must force re-probe backend');
      assert.ok(html.includes('<th>Joined</th>'), 'Missing Joined column header');
      assert.ok(html.includes('colspan="11"'), 'Expected colspan="11" for Joined column');
      assert.ok(html.includes('v=20261216_01'), 'Expected bumped version v=20261216_01');
    });

    await check('liveAdapter.js exposes resetUnavailableEndpoints()', async () => {
      const src = fs.readFileSync(path.join(ROOT, 'js/adapters/liveAdapter.js'), 'utf8');
      assert.ok(src.includes('resetUnavailableEndpoints: function ()'), 'Missing resetUnavailableEndpoints');
    });

    await check('facebook-auth.js explicitly falls back to mockAdapter.loginWithFacebook & upserts', async () => {
      const src = fs.readFileSync(path.join(ROOT, 'js/facebook-auth.js'), 'utf8');
      assert.ok(src.includes('mock.loginWithFacebook(fbPayload)'), 'Missing explicit mock fallback');
      assert.ok(src.includes('mock.upsertUser(customer'), 'Missing fallback upsertUser safety net');
    });

    await check('src/main/webapp/ matches all updated files byte-for-byte', async () => {
      const rels = [
        'admin.html', 'login.html', 'register.html',
        'js/app.js', 'js/app.min.js', 'js/facebook-auth.js',
        'js/adapters/liveAdapter.js', 'js/adapters/mockAdapter.js'
      ];
      for (const rel of rels) {
        const a = fs.readFileSync(path.join(ROOT, rel));
        const b = fs.readFileSync(path.join(ROOT, 'src/main/webapp', rel));
        assert.ok(a.equals(b), `Mirror mismatch on ${rel}`);
      }
    });

  } finally {
    console.log('\n--- Cleaning up synthetic DB records ---');
    try {
      for (const uid of createdUserIds) {
        await db.execute('DELETE FROM login_history WHERE user_id = ?', [uid]);
        await db.execute('DELETE FROM activity_log WHERE user_id = ?', [uid]);
        await db.execute('DELETE FROM address WHERE user_id = ?', [uid]);
        await db.execute('DELETE FROM user WHERE user_id = ?', [uid]);
      }
      await db.execute('DELETE FROM login_history WHERE id > ? AND user_id = 1', [adminLhMaxBefore]);
      const [[uEnd]] = await db.query('SELECT COUNT(*) AS c FROM user');
      const [[lhEnd]] = await db.query('SELECT COUNT(*) AS c FROM login_history');
      const [[alEnd]] = await db.query('SELECT COUNT(*) AS c FROM activity_log');
      console.log(`[DB BASELINE] users=${uEnd.c} (was ${baselineUsers}), login_history=${lhEnd.c} (was ${baselineLh}), activity_log=${alEnd.c} (was ${baselineAl})`);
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
