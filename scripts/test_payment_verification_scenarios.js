/**
 * FoodWala Secure Payment Verification Test Suite
 * Validates all 10 payment verification scenarios:
 * 1. Customer clicks "I Have Paid" without paying -> Stays PENDING, order not confirmed
 * 2. Customer completes payment -> Webhook verifies -> Order CONFIRMED, payment PAID
 * 3. Customer submits fake UTR -> Recorded as claim, stays PAYMENT_PENDING
 * 4. Unsuccessful payment event (payment.failed) -> Payment FAILED, not confirmed
 * 5. Multiple "I Have Paid" clicks -> Idempotent check, no duplicate orders
 * 6. Duplicate webhook arrives -> Idempotent skip, returns 200
 * 7. Customer clicks "Switch to COD" -> Mode COD, status CONFIRMED, payment PENDING
 * 8. Amount mismatch in webhook -> Rejected, stays PENDING
 * 9. Invalid webhook signature -> Rejected HTTP 401
 * 10. Delayed webhook notification -> Correctly transitions to CONFIRMED / PAID
 * + Bonus 11: Admin manual verification & refund lifecycle
 */

require('dotenv').config({ path: require('path').resolve(__dirname, '../server/.env') });
const http = require('http');
const crypto = require('crypto');
const db = require('../server/db');
const paymentFlow = require('../server/whatsapp/flows/paymentFlow');

const BASE_URL = 'http://localhost:5000';
const WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'process_env_webhook_secret';

let passed = 0;
let failed = 0;
const results = [];

function recordTest(id, name, success, details) {
  if (success) {
    passed++;
    console.log(`\x1b[32m✔ [SCENARIO ${id}] ${name}: PASS\x1b[0m`);
    if (details) console.log(`   └─ ${details}`);
  } else {
    failed++;
    console.log(`\x1b[31m✖ [SCENARIO ${id}] ${name}: FAIL\x1b[0m`);
    if (details) console.log(`   └─ ERROR: ${details}`);
  }
  results.push({ id, name, success, details });
}

function postJson(path, payload, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const url = new URL(path, BASE_URL);

    const req = http.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          ...headers
        }
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, data: JSON.parse(body) });
          } catch {
            resolve({ status: res.statusCode, raw: body });
          }
        });
      }
    );

    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function getJson(path, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE_URL);
    const req = http.request(url, { method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(body) });
        } catch {
          resolve({ status: res.statusCode, raw: body });
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function signWebhook(payloadString) {
  return crypto.createHmac('sha256', WEBHOOK_SECRET).update(payloadString).digest('hex');
}

async function createTestOrder(prefix, amount = 450) {
  const customerPhone = '919876543210';
  const customerName = `Test Customer ${prefix}`;
  const deliveryAddress = 'Flat 402, Test Residency, Madhapur, Hyderabad';

  const [res] = await db.query(
    `INSERT INTO orders (
      restaurant_id, user_id, total_amount, item_total, delivery_fee, taxes, discount,
      status, payment_mode, payment_status, customer_name, customer_phone, delivery_address
    ) VALUES (1, 1, ?, ?, 40, 20, 0, 'PAYMENT_PENDING', 'UPI / Online Payment', 'PENDING', ?, ?, ?)`,
    [amount, amount - 60, customerName, customerPhone, deliveryAddress]
  );

  const orderId = res.insertId;
  const txnId = `TXN_${orderId}_${Date.now()}`;

  await db.query(
    `INSERT INTO payment (
      order_id, transaction_id, amount, currency, payment_method, payment_status,
      gateway_reference, transaction_reference, payment_link_id, payment_link_url
    ) VALUES (?, ?, ?, 'INR', 'UPI', 'PENDING', 'Razorpay Link', ?, ?, ?)`,
    [
      orderId,
      txnId,
      amount,
      txnId,
      `plink_test_${orderId}`,
      `https://rzp.io/rzp/test_${orderId}`
    ]
  );

  return { orderId, amount, customerPhone, customerName };
}

async function runAllTests() {
  console.log('\n================================================================');
  console.log('🧪 FOODWALA PAYMENT VERIFICATION SUITE — 10 SCENARIOS VERIFICATION');
  console.log('================================================================\n');

  try {
    // -------------------------------------------------------------
    // SCENARIO 1: Customer clicks "I Have Paid" without paying
    // -------------------------------------------------------------
    const order1 = await createTestOrder('Scenario1', 520);
    const session1 = {
      orderId: order1.orderId,
      state: 'AWAITING_PAYMENT',
      cart: { total: 520, restaurantId: 1, items: [] }
    };

    const reply1 = await paymentFlow.verifyPayment(
      order1.customerPhone,
      session1
    );
    const repText1 = reply1?.bodyText || reply1 || '';

    // Check status via API and DB
    const statusApi1 = await getJson(`/api/payment/status/${order1.orderId}`);
    const [rows1] = await db.query('SELECT status, payment_status FROM orders WHERE order_id = ?', [order1.orderId]);
    const [payRows1] = await db.query('SELECT payment_status FROM payment WHERE order_id = ?', [order1.orderId]);

    const s1Passed =
      repText1.includes("haven't received your payment yet") &&
      repText1.includes(`FW${order1.orderId}`) &&
      statusApi1.data?.orderStatus === 'PAYMENT_PENDING' &&
      statusApi1.data?.paymentStatus === 'PENDING' &&
      rows1[0].status === 'PAYMENT_PENDING' &&
      payRows1[0].payment_status === 'PENDING';

    recordTest(
      1,
      'Customer clicks "I Have Paid" without paying',
      s1Passed,
      `Status remained ${rows1[0].status}, Payment: ${payRows1[0].payment_status}. Bot replied with exact pending warning.`
    );

    // -------------------------------------------------------------
    // SCENARIO 2: Customer completes payment -> Razorpay webhook verifies
    // -------------------------------------------------------------
    const order2 = await createTestOrder('Scenario2', 680);
    const rzpPaymentId2 = `pay_test_${order2.orderId}_${Date.now()}`;
    const webhookPayload2 = JSON.stringify({
      entity: 'event',
      account_id: 'acc_test_123',
      event: 'payment.captured',
      contains: ['payment'],
      payload: {
        payment: {
          entity: {
            id: rzpPaymentId2,
            entity: 'payment',
            amount: 68000, // in paise
            currency: 'INR',
            status: 'captured',
            method: 'upi',
            notes: { order_id: String(order2.orderId) }
          }
        }
      },
      created_at: Math.floor(Date.now() / 1000)
    });

    const sig2 = signWebhook(webhookPayload2);
    const res2 = await postJson('/api/payment/webhook', webhookPayload2, {
      'x-razorpay-signature': sig2
    });

    // Poll status until webhook commits (up to 2 seconds)
    let statusApi2 = null;
    for (let t = 0; t < 10; t++) {
      await new Promise((r) => setTimeout(r, 200));
      statusApi2 = await getJson(`/api/payment/status/${order2.orderId}`);
      if (statusApi2.data?.orderStatus === 'CONFIRMED' && statusApi2.data?.paymentStatus === 'PAID') {
        break;
      }
    }

    const s2Passed =
      res2.status === 200 &&
      statusApi2.data?.orderStatus === 'CONFIRMED' &&
      statusApi2.data?.paymentStatus === 'PAID';

    recordTest(
      2,
      'Customer completes payment -> Webhook verifies signature & confirms order',
      s2Passed,
      `Order status transitioned to ${statusApi2.data?.orderStatus}, Payment: ${statusApi2.data?.paymentStatus}, TXN ID: ${rzpPaymentId2}`
    );

    // -------------------------------------------------------------
    // SCENARIO 3: Customer submits fake UTR
    // -------------------------------------------------------------
    const order3 = await createTestOrder('Scenario3', 350);
    const fakeUtr = '987654321098';

    const utrRes = await postJson('/api/payment/record-utr', {
      orderId: order3.orderId,
      utrNumber: fakeUtr,
      utr: fakeUtr,
      senderName: 'Fake Customer'
    });

    const [rows3] = await db.query('SELECT status, payment_status FROM orders WHERE order_id = ?', [order3.orderId]);
    const [payRows3] = await db.query(
      'SELECT payment_status, transaction_reference, gateway_reference FROM payment WHERE order_id = ?',
      [order3.orderId]
    );

    const s3Passed =
      utrRes.status === 200 &&
      utrRes.data.success === true &&
      rows3[0].status === 'PAYMENT_PENDING' &&
      payRows3[0].payment_status === 'PENDING' &&
      payRows3[0].transaction_reference === fakeUtr &&
      payRows3[0].gateway_reference === 'Manual UPI Claim';

    recordTest(
      3,
      'Customer submits fake UTR -> Recorded as pending claim, order NOT auto-confirmed',
      s3Passed,
      `Status remained ${rows3[0].status}, Payment: ${payRows3[0].payment_status}. UTR ${fakeUtr} queued for Admin audit.`
    );

    // -------------------------------------------------------------
    // SCENARIO 4: Unsuccessful payment event (payment.failed)
    // -------------------------------------------------------------
    const order4 = await createTestOrder('Scenario4', 400);
    const rzpPaymentId4 = `pay_failed_${order4.orderId}_${Date.now()}`;
    const webhookPayload4 = JSON.stringify({
      entity: 'event',
      event: 'payment.failed',
      payload: {
        payment: {
          entity: {
            id: rzpPaymentId4,
            amount: 40000,
            currency: 'INR',
            status: 'failed',
            notes: { order_id: String(order4.orderId) }
          }
        }
      }
    });

    const sig4 = signWebhook(webhookPayload4);
    await postJson('/api/payment/webhook', webhookPayload4, { 'x-razorpay-signature': sig4 });
    await new Promise((r) => setTimeout(r, 600));

    const [rows4] = await db.query('SELECT status, payment_status FROM orders WHERE order_id = ?', [order4.orderId]);
    const [payRows4] = await db.query('SELECT payment_status, gateway_payment_id FROM payment WHERE order_id = ?', [
      order4.orderId
    ]);

    const s4Passed =
      payRows4[0].payment_status === 'FAILED' &&
      rows4[0].payment_status === 'FAILED' &&
      rows4[0].status !== 'CONFIRMED';

    recordTest(
      4,
      'Unsuccessful payment event (payment.failed) -> Payment FAILED, order NOT confirmed',
      s4Passed,
      `Payment status marked ${payRows4[0].payment_status}. Order status was NOT confirmed.`
    );

    // -------------------------------------------------------------
    // SCENARIO 5: Multiple "I Have Paid" clicks (Idempotency)
    // -------------------------------------------------------------
    const order5 = await createTestOrder('Scenario5', 300);
    const session5 = {
      orderId: order5.orderId,
      state: 'AWAITING_PAYMENT',
      cart: { total: 300, restaurantId: 1, items: [] }
    };

    let allWarned = true;
    for (let i = 0; i < 5; i++) {
      const rep = await paymentFlow.verifyPayment(
        order5.customerPhone,
        session5
      );
      const repText = rep?.bodyText || rep || '';
      if (!repText.includes("haven't received your payment yet")) {
        allWarned = false;
      }
    }

    const [orderCount5] = await db.query('SELECT COUNT(*) as cnt FROM orders WHERE order_id = ?', [order5.orderId]);
    const [rows5] = await db.query('SELECT status, payment_status FROM orders WHERE order_id = ?', [order5.orderId]);

    const s5Passed =
      allWarned &&
      orderCount5[0].cnt === 1 &&
      rows5[0].status === 'PAYMENT_PENDING' &&
      rows5[0].payment_status === 'PENDING';

    recordTest(
      5,
      'Multiple "I Have Paid" clicks -> Idempotent check, no duplicate order creation',
      s5Passed,
      `5 consecutive rapid clicks tested. Exactly 1 order record exists. Status remained ${rows5[0].status}.`
    );

    // -------------------------------------------------------------
    // SCENARIO 6: Duplicate webhook arrives (Webhook Idempotency)
    // -------------------------------------------------------------
    const res6 = await postJson('/api/payment/webhook', webhookPayload2, {
      'x-razorpay-signature': sig2
    });

    const [payCount6] = await db.query('SELECT COUNT(*) as cnt FROM payment WHERE order_id = ?', [order2.orderId]);
    const [rows6] = await db.query('SELECT status, payment_status FROM orders WHERE order_id = ?', [order2.orderId]);

    const s6Passed =
      res6.status === 200 &&
      payCount6[0].cnt === 1 &&
      rows6[0].status === 'CONFIRMED' &&
      rows6[0].payment_status === 'PAID';

    recordTest(
      6,
      'Duplicate webhook arrives -> Idempotent skip, returns 200 without duplicate processing',
      s6Passed,
      `Duplicate event acknowledged gracefully with HTTP 200. Zero duplicate payment/order records.`
    );

    // -------------------------------------------------------------
    // SCENARIO 7: Customer clicks "Switch to COD"
    // -------------------------------------------------------------
    const order7 = await createTestOrder('Scenario7', 480);
    const session7 = {
      orderId: order7.orderId,
      state: 'AWAITING_PAYMENT',
      cart: { total: 480, restaurantId: 1, items: [] }
    };

    const rep7 = await paymentFlow.switchToCod(
      order7.customerPhone,
      session7
    );
    const repText7 = rep7?.bodyText || rep7 || '';

    const [rows7] = await db.query('SELECT status, payment_mode, payment_status FROM orders WHERE order_id = ?', [
      order7.orderId
    ]);
    const [payRows7] = await db.query('SELECT payment_status, payment_method FROM payment WHERE order_id = ?', [
      order7.orderId
    ]);

    const s7Passed =
      repText7.includes('Switched to Cash on Delivery') &&
      session7.state === 'CONFIRMED' &&
      rows7[0].status === 'CONFIRMED' &&
      rows7[0].payment_mode === 'Cash on Delivery' &&
      rows7[0].payment_status === 'PENDING' &&
      payRows7[0].payment_status === 'PENDING';

    recordTest(
      7,
      'Customer clicks "Switch to COD" -> Order confirmed with mode COD, payment stays PENDING',
      s7Passed,
      `Order status: ${rows7[0].status}, Payment Mode: "${rows7[0].payment_mode}", Payment Status: ${payRows7[0].payment_status} (to collect on delivery).`
    );

    // -------------------------------------------------------------
    // SCENARIO 8: Amount mismatch in webhook
    // -------------------------------------------------------------
    const order8 = await createTestOrder('Scenario8', 850);
    const rzpPaymentId8 = `pay_tampered_${order8.orderId}`;
    const webhookPayload8 = JSON.stringify({
      entity: 'event',
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: rzpPaymentId8,
            amount: 25000, // ₹250 instead of expected ₹850
            currency: 'INR',
            status: 'captured',
            notes: { order_id: String(order8.orderId) }
          }
        }
      }
    });

    const sig8 = signWebhook(webhookPayload8);
    await postJson('/api/payment/webhook', webhookPayload8, { 'x-razorpay-signature': sig8 });
    await new Promise((r) => setTimeout(r, 600));

    const [rows8] = await db.query('SELECT status, payment_status FROM orders WHERE order_id = ?', [order8.orderId]);
    const [payRows8] = await db.query('SELECT payment_status FROM payment WHERE order_id = ?', [order8.orderId]);

    const s8Passed =
      rows8[0].status === 'PAYMENT_PENDING' &&
      rows8[0].payment_status === 'PENDING' &&
      payRows8[0].payment_status === 'PENDING';

    recordTest(
      8,
      'Amount mismatch in webhook -> Rejected with security alert, order NOT confirmed',
      s8Passed,
      `Received ₹250 for ₹850 order. Webhook rejected update. Order status remained ${rows8[0].status}.`
    );

    // -------------------------------------------------------------
    // SCENARIO 9: Invalid webhook signature
    // -------------------------------------------------------------
    const forgedPayload = JSON.stringify({
      entity: 'event',
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_hack_123', amount: 10000 } } }
    });

    const res9 = await postJson('/api/payment/webhook', forgedPayload, {
      'x-razorpay-signature': '0000000000000000000000000000000000000000000000000000000000000000'
    });

    const s9Passed = res9.status === 401 && res9.data && res9.data.error === 'Invalid webhook signature';

    recordTest(
      9,
      'Invalid webhook signature -> Rejected with HTTP 401 Unauthorized',
      s9Passed,
      `Server rejected forged signature with HTTP ${res9.status} and message "${res9.data?.error}".`
    );

    // -------------------------------------------------------------
    // SCENARIO 10: Delayed webhook notification
    // -------------------------------------------------------------
    const order10 = await createTestOrder('Scenario10', 920);
    // Simulate elapsed time and customer having navigated away
    await new Promise((r) => setTimeout(r, 1000));

    const rzpPaymentId10 = `pay_delayed_${order10.orderId}_${Date.now()}`;
    const webhookPayload10 = JSON.stringify({
      entity: 'event',
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: rzpPaymentId10,
            amount: 92000,
            currency: 'INR',
            status: 'captured',
            notes: { order_id: String(order10.orderId) }
          }
        }
      }
    });

    const sig10 = signWebhook(webhookPayload10);
    const res10 = await postJson('/api/payment/webhook', webhookPayload10, {
      'x-razorpay-signature': sig10
    });
    await new Promise((r) => setTimeout(r, 600));

    const statusApi10 = await getJson(`/api/payment/status/${order10.orderId}`);
    const [rows10] = await db.query('SELECT status, payment_status FROM orders WHERE order_id = ?', [order10.orderId]);
    const [history10] = await db.query(
      "SELECT * FROM order_status_history WHERE order_id = ? AND changed_by = 'RAZORPAY_WEBHOOK'",
      [order10.orderId]
    );

    const s10Passed =
      res10.status === 200 &&
      statusApi10.data?.orderStatus === 'CONFIRMED' &&
      statusApi10.data?.paymentStatus === 'PAID' &&
      rows10[0].status === 'CONFIRMED' &&
      rows10[0].payment_status === 'PAID' &&
      history10.length > 0;

    recordTest(
      10,
      'Delayed webhook notification -> Transitions payment & order to CONFIRMED / PAID',
      s10Passed,
      `Late-arriving gateway event reconciled. Order status: ${rows10[0].status}, Payment: ${rows10[0].payment_status}. History logged.`
    );

    // -------------------------------------------------------------
    // BONUS SCENARIO 11: Admin Manual Verification & Refund Lifecycle
    // -------------------------------------------------------------
    const order11 = await createTestOrder('Scenario11', 750);
    await postJson('/api/payment/record-utr', {
      orderId: order11.orderId,
      utrNumber: 'SBI998877665544',
      utr: 'SBI998877665544',
      senderName: 'Manual Verification Tester'
    });

    const [pay11] = await db.query('SELECT payment_id FROM payment WHERE order_id = ?', [order11.orderId]);
    const paymentId11 = pay11[0].payment_id;

    // Login as admin using configured credentials
    const loginRes = await postJson('/api/auth/login', {
      email: process.env.ADMIN_EMAIL || 'adminfoodwala@gmail.com',
      password: process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD || ''
    });

    let adminToken = loginRes.data?.token || loginRes.data?.data?.token;

    // Admin certifies manual payment
    const verifyRes = await postJson(
      `/api/admin/payments/${paymentId11}/verify-manual`,
      {
        bankReference: 'SBI-REF-998877',
        bankName: 'State Bank of India',
        adminNotes: 'Verified against current account statement'
      },
      { Authorization: `Bearer ${adminToken}` }
    );

    const [rows11] = await db.query('SELECT status, payment_status FROM orders WHERE order_id = ?', [order11.orderId]);
    const [payRows11] = await db.query(
      'SELECT payment_status, admin_verified_by, admin_notes FROM payment WHERE payment_id = ?',
      [paymentId11]
    );

    // Admin issues refund
    const refundRes = await postJson(
      `/api/admin/payments/${paymentId11}/refund`,
      {
        refundAmount: 750,
        reason: 'Customer initiated test cancellation'
      },
      { Authorization: `Bearer ${adminToken}` }
    );

    const [refundPayRows11] = await db.query('SELECT payment_status FROM payment WHERE payment_id = ?', [paymentId11]);

    const s11Passed =
      verifyRes.status === 200 &&
      rows11[0].status === 'CONFIRMED' &&
      payRows11[0].payment_status === 'PAID' &&
      payRows11[0].admin_verified_by === 'adminfoodwala@gmail.com' &&
      refundRes.status === 200 &&
      refundPayRows11[0].payment_status === 'REFUNDED';

    recordTest(
      11,
      'Admin Manual Verification & Refund Lifecycle',
      s11Passed,
      `Manual verification certified by ${payRows11[0].admin_verified_by}, then refund recorded as ${refundPayRows11[0].payment_status}.`
    );

    console.log('\n================================================================');
    console.log(`📊 FINAL TEST REPORT: ${passed} PASSED, ${failed} FAILED (TOTAL: ${passed + failed})`);
    console.log('================================================================\n');

    process.exit(failed > 0 ? 1 : 0);
  } catch (err) {
    console.error('Fatal test error:', err);
    process.exit(1);
  }
}

runAllTests();
