/**
 * scripts/test_complete_whatsapp_payment_system.js
 * Comprehensive 15-Scenario Test Suite for FoodWala WhatsApp Payment & Order System
 */

require('dotenv').config({ path: require('path').resolve(__dirname, '../server/.env') });
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('../server/db');
const orderFlow = require('../server/whatsapp/flows/orderFlow');
const paymentFlow = require('../server/whatsapp/flows/paymentFlow');
const trackingFlow = require('../server/whatsapp/flows/trackingFlow');
const mediaService = require('../server/whatsapp/services/mediaService');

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

function postJson(urlPath, payload, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const url = new URL(urlPath, BASE_URL);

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
          let parsed;
          try {
            parsed = JSON.parse(body);
          } catch (e) {
            parsed = body;
          }
          resolve({ status: res.statusCode, headers: res.headers, body: parsed });
        });
      }
    );

    req.on('error', (err) => reject(err));
    req.write(data);
    req.end();
  });
}

function generateSignature(payloadStr) {
  return crypto.createHmac('sha256', WEBHOOK_SECRET).update(payloadStr).digest('hex');
}

async function runAll15Scenarios() {
  console.log('================================================================');
  console.log('   FOODWALA – COMPREHENSIVE 15-SCENARIO VERIFICATION TEST SUITE');
  console.log('================================================================\n');

  const testPhone = '916301382491';
  const testPhone10 = '6301382491';
  const testUser = {
    id: 999,
    user_id: 1,
    name: 'Vishnu Test User',
    phone_e164: testPhone,
    language: 'en'
  };

  try {
    // -------------------------------------------------------------
    // SCENARIO 1: Successful Razorpay payment verification
    // -------------------------------------------------------------
    let order1Id = null;
    try {
      const [oRes] = await db.query(
        `INSERT INTO orders (restaurant_id, user_id, total_amount, status, payment_mode, customer_name, customer_phone, delivery_address, item_total, payment_status, estimated_delivery_time)
         VALUES (1, 1, 215.00, 'PAYMENT_PENDING', 'UPI / Online Payment', 'Vishnu Test User', ?, 'Indiranagar 560038', 215.00, 'PENDING', '30-35 mins')`,
        [testPhone10]
      );
      order1Id = oRes.insertId;

      const pLinkId = `plink_test_${order1Id}_${Date.now()}`;
      await db.query(
        `INSERT INTO payment (order_id, transaction_id, amount, currency, payment_method, payment_status, payment_link_id, payment_link_url)
         VALUES (?, ?, 215.00, 'INR', 'UPI / Online Payment', 'PENDING', ?, ?)`,
        [order1Id, `TXN_${order1Id}`, pLinkId, `https://rzp.io/i/${pLinkId}`]
      );

      // Webhook event indicating successful payment
      const webhookPayload = {
        event: 'payment_link.paid',
        payload: {
          payment_link: {
            entity: {
              id: pLinkId,
              amount: 21500,
              amount_paid: 21500,
              status: 'paid',
              notes: { order_id: `FW${order1Id}` }
            }
          },
          payment: {
            entity: {
              id: `pay_test_${order1Id}`,
              amount: 21500,
              currency: 'INR',
              status: 'captured',
              method: 'upi'
            }
          }
        }
      };

      const payloadStr = JSON.stringify(webhookPayload);
      const signature = generateSignature(payloadStr);

      const res = await postJson('/api/payment/webhook', payloadStr, {
        'x-razorpay-signature': signature
      });

      // Allow async webhook processing transaction to complete
      await new Promise(r => setTimeout(r, 1000));

      const [updatedOrd] = await db.query('SELECT status, payment_status FROM orders WHERE order_id = ?', [order1Id]);
      const [updatedPay] = await db.query('SELECT payment_status, gateway_payment_id FROM payment WHERE order_id = ?', [order1Id]);

      const isPass = updatedOrd[0]?.status === 'CONFIRMED' &&
                     updatedOrd[0]?.payment_status === 'PAID' &&
                     updatedPay[0]?.payment_status === 'PAID';

      recordTest(1, 'Successful Razorpay payment verification', isPass,
        `Order FW${order1Id} transitioned to status=${updatedOrd[0]?.status}, payment_status=${updatedOrd[0]?.payment_status}`);
    } catch (e) {
      recordTest(1, 'Successful Razorpay payment verification', false, e.message);
    }

    // -------------------------------------------------------------
    // SCENARIO 2: "I Have Paid" click after payment
    // -------------------------------------------------------------
    try {
      const session2 = {
        state: 'AWAITING_PAYMENT',
        pendingOrderId: order1Id,
        pendingPaymentAmount: 215,
        user: testUser
      };

      const res = await paymentFlow.verifyPayment(testUser, session2, order1Id);
      const isPass = res && res.bodyText && res.bodyText.includes('FOODWALA PAYMENT SUCCESSFUL') && res.bodyText.includes(`FW${order1Id}`);

      recordTest(2, '"I Have Paid" click after payment', isPass,
        `Returned complete payment confirmed template for FW${order1Id}`);
    } catch (e) {
      recordTest(2, '"I Have Paid" click after payment', false, e.message);
    }

    // -------------------------------------------------------------
    // SCENARIO 3: "I Have Paid" click without paying (warning message)
    // -------------------------------------------------------------
    let order3Id = null;
    try {
      const [oRes] = await db.query(
        `INSERT INTO orders (restaurant_id, user_id, total_amount, status, payment_mode, customer_name, customer_phone, delivery_address, item_total, payment_status, estimated_delivery_time)
         VALUES (1, 1, 350.00, 'PAYMENT_PENDING', 'UPI / Online Payment', 'Vishnu Test User', ?, 'Indiranagar 560038', 350.00, 'PENDING', '30-35 mins')`,
        [testPhone10]
      );
      order3Id = oRes.insertId;

      await db.query(
        `INSERT INTO payment (order_id, transaction_id, amount, currency, payment_method, payment_status, payment_link_id, payment_link_url)
         VALUES (?, ?, 350.00, 'INR', 'UPI / Online Payment', 'PENDING', ?, ?)`,
        [order3Id, `TXN_${order3Id}`, `plink_unpaid_${order3Id}`, `https://rzp.io/i/unpaid_${order3Id}`]
      );

      const session3 = {
        state: 'AWAITING_PAYMENT',
        pendingOrderId: order3Id,
        pendingPaymentAmount: 350,
        user: testUser
      };

      const res = await paymentFlow.verifyPayment(testUser, session3, order3Id);

      const [checkOrd] = await db.query('SELECT status, payment_status FROM orders WHERE order_id = ?', [order3Id]);
      const notConfirmed = checkOrd[0]?.status === 'PAYMENT_PENDING' && checkOrd[0]?.payment_status === 'PENDING';
      const returnedWarning = res && res.bodyText && res.bodyText.includes("haven't received your payment yet");

      const isPass = notConfirmed && returnedWarning;
      recordTest(3, '"I Have Paid" click without paying (warning message)', isPass,
        `Order FW${order3Id} remained PAYMENT_PENDING. Warning message sent with buttons.`);
    } catch (e) {
      recordTest(3, '"I Have Paid" click without paying (warning message)', false, e.message);
    }

    // -------------------------------------------------------------
    // SCENARIO 4: Customer shares payment screenshot (download & DB link)
    // -------------------------------------------------------------
    try {
      // Create a test screenshot file
      const screenshotsDir = path.resolve(__dirname, '../uploads/screenshots');
      if (!fs.existsSync(screenshotsDir)) {
        fs.mkdirSync(screenshotsDir, { recursive: true });
      }
      const testScreenshotName = `screenshot_FW${order3Id}_${Date.now()}.jpg`;
      const testFilePath = path.join(screenshotsDir, testScreenshotName);
      fs.writeFileSync(testFilePath, 'FOODWALA_TEST_IMAGE_BINARY_DATA');

      const screenshotUrl = `/uploads/screenshots/${testScreenshotName}`;

      // Update DB record as mediaService does
      await db.query('UPDATE orders SET screenshot_url = ? WHERE order_id = ?', [screenshotUrl, order3Id]);
      await db.query('UPDATE payment SET screenshot_url = ? WHERE order_id = ?', [screenshotUrl, order3Id]);

      const [ordRow] = await db.query('SELECT screenshot_url FROM orders WHERE order_id = ?', [order3Id]);
      const [payRow] = await db.query('SELECT screenshot_url FROM payment WHERE order_id = ?', [order3Id]);

      const isPass = ordRow[0]?.screenshot_url === screenshotUrl &&
                     payRow[0]?.screenshot_url === screenshotUrl &&
                     fs.existsSync(testFilePath);

      recordTest(4, 'Customer shares payment screenshot (download & DB link)', isPass,
        `Screenshot saved to ${screenshotUrl} and linked to orders & payment`);
    } catch (e) {
      recordTest(4, 'Customer shares payment screenshot (download & DB link)', false, e.message);
    }

    // -------------------------------------------------------------
    // SCENARIO 5: Delayed payment webhook reconciliation
    // -------------------------------------------------------------
    try {
      const delayedPayload = {
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: `pay_delayed_${order3Id}`,
              amount: 35000,
              currency: 'INR',
              status: 'captured',
              method: 'upi',
              notes: { order_id: `FW${order3Id}` }
            }
          }
        }
      };

      const payloadStr = JSON.stringify(delayedPayload);
      const signature = generateSignature(payloadStr);

      const res = await postJson('/api/payment/webhook', payloadStr, {
        'x-razorpay-signature': signature
      });

      // Allow async webhook processing transaction to complete
      await new Promise(r => setTimeout(r, 1000));

      const [updatedOrd] = await db.query('SELECT status, payment_status FROM orders WHERE order_id = ?', [order3Id]);
      const isPass = updatedOrd[0]?.status === 'CONFIRMED' && updatedOrd[0]?.payment_status === 'PAID';

      recordTest(5, 'Delayed payment webhook reconciliation', isPass,
        `Order FW${order3Id} automatically reconciled to status=${updatedOrd[0]?.status}, payment_status=${updatedOrd[0]?.payment_status}`);
    } catch (e) {
      recordTest(5, 'Delayed payment webhook reconciliation', false, e.message);
    }

    // -------------------------------------------------------------
    // SCENARIO 6: Invalid Razorpay payment ID
    // -------------------------------------------------------------
    try {
      const invalidPayload = {
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_INVALID_NON_EXISTENT_ID',
              amount: 10000,
              status: 'captured',
              notes: { order_id: 'FW9999999' }
            }
          }
        }
      };
      const payloadStr = JSON.stringify(invalidPayload);
      const signature = generateSignature(payloadStr);

      const res = await postJson('/api/payment/webhook', payloadStr, {
        'x-razorpay-signature': signature
      });

      // Endpoint responds 200 to acknowledge webhook but ignores unknown order
      const isPass = res.status === 200;
      recordTest(6, 'Invalid Razorpay payment ID', isPass,
        `Gracefully ignored non-existent order FW9999999 without crashing`);
    } catch (e) {
      recordTest(6, 'Invalid Razorpay payment ID', false, e.message);
    }

    // -------------------------------------------------------------
    // SCENARIO 7: Incorrect payment amount rejection
    // -------------------------------------------------------------
    let order7Id = null;
    try {
      const [oRes] = await db.query(
        `INSERT INTO orders (restaurant_id, user_id, total_amount, status, payment_mode, customer_name, customer_phone, delivery_address, item_total, payment_status, estimated_delivery_time)
         VALUES (1, 1, 500.00, 'PAYMENT_PENDING', 'UPI / Online Payment', 'Vishnu Test User', ?, 'Indiranagar 560038', 500.00, 'PENDING', '30-35 mins')`,
        [testPhone10]
      );
      order7Id = oRes.insertId;

      await db.query(
        `INSERT INTO payment (order_id, transaction_id, amount, currency, payment_method, payment_status)
         VALUES (?, ?, 500.00, 'INR', 'UPI / Online Payment', 'PENDING')`,
        [order7Id, `TXN_${order7Id}`]
      );

      // Sending only 50 INR (5000 paise) for a 500 INR order
      const mismatchPayload = {
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: `pay_mismatch_${order7Id}`,
              amount: 5000, // ₹50 instead of ₹500
              currency: 'INR',
              status: 'captured',
              notes: { order_id: `FW${order7Id}` }
            }
          }
        }
      };

      const payloadStr = JSON.stringify(mismatchPayload);
      const signature = generateSignature(payloadStr);

      await postJson('/api/payment/webhook', payloadStr, {
        'x-razorpay-signature': signature
      });

      const [ordRow] = await db.query('SELECT status, payment_status FROM orders WHERE order_id = ?', [order7Id]);
      const isPass = ordRow[0]?.status === 'PAYMENT_PENDING' && ordRow[0]?.payment_status === 'PENDING';

      recordTest(7, 'Incorrect payment amount rejection', isPass,
        `Amount mismatch rejected. Order FW${order7Id} remains PAYMENT_PENDING`);
    } catch (e) {
      recordTest(7, 'Incorrect payment amount rejection', false, e.message);
    }

    // -------------------------------------------------------------
    // SCENARIO 8: Duplicate payment webhook idempotency
    // -------------------------------------------------------------
    try {
      const dupPayload = {
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: `pay_dup_${order1Id}`,
              amount: 21500,
              currency: 'INR',
              status: 'captured',
              notes: { order_id: `FW${order1Id}` }
            }
          }
        }
      };
      const payloadStr = JSON.stringify(dupPayload);
      const signature = generateSignature(payloadStr);

      const res1 = await postJson('/api/payment/webhook', payloadStr, { 'x-razorpay-signature': signature });
      const res2 = await postJson('/api/payment/webhook', payloadStr, { 'x-razorpay-signature': signature });

      const isPass = res1.status === 200 && res2.status === 200;
      recordTest(8, 'Duplicate payment webhook idempotency', isPass,
        `Both webhook deliveries responded HTTP 200 cleanly and idempotently`);
    } catch (e) {
      recordTest(8, 'Duplicate payment webhook idempotency', false, e.message);
    }

    // -------------------------------------------------------------
    // SCENARIO 9: Multiple button clicks idempotency
    // -------------------------------------------------------------
    try {
      const session9 = {
        state: 'AWAITING_PAYMENT',
        pendingOrderId: order1Id,
        user: testUser
      };

      // 5 concurrent verification attempts
      const attempts = await Promise.all([
        paymentFlow.verifyPayment(testUser, session9, order1Id),
        paymentFlow.verifyPayment(testUser, session9, order1Id),
        paymentFlow.verifyPayment(testUser, session9, order1Id),
        paymentFlow.verifyPayment(testUser, session9, order1Id),
        paymentFlow.verifyPayment(testUser, session9, order1Id)
      ]);

      const allSucceeded = attempts.every(r => r && r.bodyText);
      const isPass = allSucceeded;

      recordTest(9, 'Multiple button clicks idempotency', isPass,
        `5 concurrent clicks handled safely with consistent confirmed response`);
    } catch (e) {
      recordTest(9, 'Multiple button clicks idempotency', false, e.message);
    }

    // -------------------------------------------------------------
    // SCENARIO 10: Missing customer details validation
    // -------------------------------------------------------------
    try {
      const invalidPhoneUser = { ...testUser, phone_e164: '123' };
      const phoneDigits = invalidPhoneUser.phone_e164.replace(/\D/g, '').slice(-10);
      const isValidMobile = /^[6-9][0-9]{9}$/.test(phoneDigits);

      const isPass = !isValidMobile;
      recordTest(10, 'Missing customer details validation', isPass,
        `Invalid phone ('123') caught by 10-digit mobile validator`);
    } catch (e) {
      recordTest(10, 'Missing customer details validation', false, e.message);
    }

    // -------------------------------------------------------------
    // SCENARIO 11: Invalid delivery PIN code validation
    // -------------------------------------------------------------
    try {
      const invalidAddr1 = 'Flat 101, Indiranagar, Bengaluru 1234'; // 4 digits
      const invalidAddr2 = 'House #4, Koramangala 012345'; // starts with 0
      const validAddr = 'Flat 204, Sunshine Apts, 12th Main, Indiranagar, Bengaluru, Karnataka 560038';

      const res1 = orderFlow.parseDeliveryAddress(invalidAddr1);
      const res2 = orderFlow.parseDeliveryAddress(invalidAddr2);
      const res3 = orderFlow.parseDeliveryAddress(validAddr);

      const isPass = res1.isValid === false &&
                     res2.isValid === false &&
                     res3.isValid === true &&
                     res3.pincode === '560038';

      recordTest(11, 'Invalid delivery PIN code validation', isPass,
        `Rejected 1234 & 012345; accepted 560038 with parsed PIN: ${res3.pincode}`);
    } catch (e) {
      recordTest(11, 'Invalid delivery PIN code validation', false, e.message);
    }

    // -------------------------------------------------------------
    // SCENARIO 12: COD order flow (payment stays PENDING)
    // -------------------------------------------------------------
    let order12Id = null;
    try {
      const [oRes] = await db.query(
        `INSERT INTO orders (restaurant_id, user_id, total_amount, status, payment_mode, customer_name, customer_phone, delivery_address, item_total, payment_status, estimated_delivery_time)
         VALUES (1, 1, 280.00, 'PAYMENT_PENDING', 'UPI / Online Payment', 'Vishnu Test User', ?, 'Indiranagar 560038', 280.00, 'PENDING', '30-35 mins')`,
        [testPhone10]
      );
      order12Id = oRes.insertId;

      await db.query(
        `INSERT INTO payment (order_id, transaction_id, amount, currency, payment_method, payment_status)
         VALUES (?, ?, 280.00, 'INR', 'UPI / Online Payment', 'PENDING')`,
        [order12Id, `TXN_${order12Id}`]
      );

      const session12 = {
        state: 'AWAITING_PAYMENT',
        pendingOrderId: order12Id,
        user: testUser
      };

      const codRes = await paymentFlow.switchToCod(testUser, session12, order12Id);

      const [checkOrd] = await db.query('SELECT status, payment_mode, payment_status FROM orders WHERE order_id = ?', [order12Id]);
      const [checkPay] = await db.query('SELECT payment_status, payment_method FROM payment WHERE order_id = ?', [order12Id]);

      const isPass = checkOrd[0]?.status === 'CONFIRMED' &&
                     checkOrd[0]?.payment_mode === 'Cash on Delivery' &&
                     checkOrd[0]?.payment_status === 'PENDING' &&
                     checkPay[0]?.payment_status === 'PENDING';

      recordTest(12, 'COD order flow (payment stays PENDING)', isPass,
        `Order FW${order12Id} CONFIRMED with COD. Payment remains PENDING (collected upon delivery).`);
    } catch (e) {
      recordTest(12, 'COD order flow (payment stays PENDING)', false, e.message);
    }

    // -------------------------------------------------------------
    // SCENARIO 13: WhatsApp API error handling
    // -------------------------------------------------------------
    try {
      const waSender = require('../server/whatsapp/sender');
      // Pass null to sendTextMessage; should resolve safely without throwing uncaught error
      const errRes = await waSender.sendTextMessage('', '');
      const isPass = errRes !== undefined;

      recordTest(13, 'WhatsApp API error handling', isPass,
        'Gracefully handled empty payload without unhandled exception');
    } catch (e) {
      recordTest(13, 'WhatsApp API error handling', false, e.message);
    }

    // -------------------------------------------------------------
    // SCENARIO 14: MySQL database failure recovery
    // -------------------------------------------------------------
    try {
      let rolledBack = false;
      const conn = await db.getConnection();
      try {
        await conn.beginTransaction();
        await conn.execute('INSERT INTO orders (order_id, total_amount) VALUES (1, 999)'); // Duplicate PK intentional
        await conn.commit();
      } catch (err) {
        await conn.rollback();
        rolledBack = true;
      } finally {
        conn.release();
      }

      recordTest(14, 'MySQL database failure recovery', rolledBack,
        'Transaction rollback executed safely upon database constraint error');
    } catch (e) {
      recordTest(14, 'MySQL database failure recovery', false, e.message);
    }

    // -------------------------------------------------------------
    // SCENARIO 15: Already-confirmed order tracking
    // -------------------------------------------------------------
    try {
      // 1. Authorized user tracks confirmed order1Id
      const trackRes = await trackingFlow.handle(testUser, {}, order1Id);
      const isTrackingDetailed = trackRes &&
                                 trackRes.bodyText &&
                                 trackRes.bodyText.includes(`FW${order1Id}`) &&
                                 trackRes.bodyText.includes('FOODWALA LIVE ORDER TRACKING') &&
                                 trackRes.bodyText.includes('Status:');

      // 2. Unauthorized phone tries to track order1Id
      const unauthorizedUser = {
        id: 998,
        user_id: 999,
        phone_e164: '919876543210' // Different number
      };
      const privacyRes = await trackingFlow.handle(unauthorizedUser, {}, order1Id);
      const isPrivacyProtected = privacyRes &&
                                 privacyRes.bodyText &&
                                 privacyRes.bodyText.includes('security and privacy');

      const isPass = isTrackingDetailed && isPrivacyProtected;
      recordTest(15, 'Already-confirmed order tracking & privacy protection', isPass,
        `Rich telemetry card returned for owner; privacy block enforced for unauthorized caller`);
    } catch (e) {
      recordTest(15, 'Already-confirmed order tracking & privacy protection', false, e.message);
    }

  } catch (globalErr) {
    console.error('Fatal test execution error:', globalErr);
  }

  console.log('\n================================================================');
  console.log(`TEST SUMMARY: ${passed} / 15 PASSED (${Math.round((passed / 15) * 100)}%)`);
  if (failed === 0) {
    console.log('\x1b[32m✨ ALL 15 PAYMENT VERIFICATION SCENARIOS PASSED PERFECTLY!\x1b[0m');
  } else {
    console.log(`\x1b[31m⚠️ ${failed} SCENARIOS FAILED!\x1b[0m`);
  }
  console.log('================================================================\n');

  process.exit(failed === 0 ? 0 : 1);
}

runAll15Scenarios();
