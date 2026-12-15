/**
 * server/routes/payment.js
 * 
 * FoodWala Secure Payment Routes & Webhook Controller
 * Handles:
 * - Razorpay order creation & payment link generation
 * - Cryptographic client signature verification
 * - Server-to-server webhook verification with strict HMAC-SHA256
 * - Real-time payment status polling with Razorpay API fallback
 * - Manual UPI UTR claim collection without automatic confirmation
 */

const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const db = require('../db');
const razorpayService = require('../services/razorpayService');
const sender = require('../whatsapp/sender');

/**
 * 1. POST /api/payment/create-order
 * Creates Razorpay order for website checkout
 */
router.post('/create-order', async (req, res) => {
  try {
    const { amount, orderId, notes } = req.body;
    const numAmount = parseFloat(amount);

    if (isNaN(numAmount) || numAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid payment amount' });
    }

    const receipt = orderId ? `fw_ord_${orderId}` : `fw_${Date.now()}`;
    const rzpOrder = await razorpayService.createOrder({
      amount: numAmount,
      receipt: receipt,
      notes: { order_id: String(orderId || ''), ...notes }
    });

    // If orderId is provided, associate in MySQL
    if (orderId) {
      try {
        await db.query(
          `UPDATE orders SET razorpay_order_id = ? WHERE order_id = ?`,
          [rzpOrder.orderId, orderId]
        );
        await db.query(
          `UPDATE payment SET razorpay_order_id = ?, gateway_order_id = ? WHERE order_id = ?`,
          [rzpOrder.orderId, rzpOrder.orderId, orderId]
        );
      } catch (dbErr) {
        console.warn('[Payment Route] DB association warning:', dbErr.message);
      }
    }

    res.json({
      success: true,
      order: rzpOrder,
      keyId: razorpayService.keyId
    });
  } catch (error) {
    console.error('[Payment Route] create-order error:', error.message);
    res.status(500).json({ success: false, message: error.message || 'Unable to create payment order' });
  }
});

/**
 * 2. POST /api/payment/create-link
 * Generates dynamic payment link (UPI / cards / netbanking) for WhatsApp or mobile
 */
router.post('/create-link', async (req, res) => {
  try {
    const { orderId, amount, customerName, customerPhone, customerEmail, description } = req.body;
    if (!orderId) {
      return res.status(400).json({ success: false, message: 'orderId is required' });
    }

    // Verify order in database
    const [orders] = await db.query(
      'SELECT order_id, total_amount, customer_name, customer_phone, customer_email FROM orders WHERE order_id = ? LIMIT 1',
      [orderId]
    );

    if (!orders || orders.length === 0) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const ord = orders[0];
    const orderTotal = parseFloat(amount) || parseFloat(ord.total_amount) || 0;

    const linkRes = await razorpayService.createPaymentLink({
      amount: orderTotal,
      orderId: ord.order_id,
      customerName: customerName || ord.customer_name,
      customerPhone: customerPhone || ord.customer_phone,
      customerEmail: customerEmail || ord.customer_email,
      description: description || `FoodWala Order #FW${ord.order_id}`
    });

    // Save payment link into database
    await db.query(
      `UPDATE payment SET 
        payment_link_id = ?, 
        payment_link_url = ?, 
        transaction_reference = ?,
        payment_status = 'PENDING'
       WHERE order_id = ?`,
      [linkRes.paymentLinkId, linkRes.shortUrl, linkRes.paymentLinkId, ord.order_id]
    );

    res.json({
      success: true,
      paymentLinkId: linkRes.paymentLinkId,
      shortUrl: linkRes.shortUrl,
      amount: linkRes.amount,
      orderId: ord.order_id
    });
  } catch (error) {
    console.error('[Payment Route] create-link error:', error.message);
    res.status(500).json({ success: false, message: error.message || 'Unable to create payment link' });
  }
});

/**
 * 3. POST /api/payment/verify
 * Cryptographically verifies frontend payment completion (Checkout modal callback)
 */
router.post('/verify', async (req, res) => {
  try {
    const { orderId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Missing required payment verification parameters' });
    }

    // A. Cryptographic Signature Validation
    const isSignatureValid = razorpayService.verifyPaymentSignature({
      razorpayOrderId: razorpay_order_id,
      razorpayPaymentId: razorpay_payment_id,
      razorpaySignature: razorpay_signature
    });

    if (!isSignatureValid) {
      console.warn(`🚨 [Payment Security] Signature mismatch for Order ${orderId}, Payment ${razorpay_payment_id}`);
      return res.status(400).json({ success: false, message: 'Invalid payment signature' });
    }

    // B. Verify live payment capture with Razorpay REST API
    const payment = await razorpayService.fetchPayment(razorpay_payment_id);
    if (!payment) {
      return res.status(400).json({ success: false, message: 'Unable to retrieve payment record from gateway' });
    }

    if (payment.status !== 'captured') {
      return res.status(400).json({ success: false, message: `Payment is not captured. Current gateway status: ${payment.status}` });
    }

    // C. Lookup internal FoodWala Order
    let query = 'SELECT order_id, total_amount, payment_status, status, customer_phone FROM orders WHERE ';
    const params = [];
    if (orderId) {
      query += 'order_id = ?';
      params.push(orderId);
    } else {
      query += 'razorpay_order_id = ?';
      params.push(razorpay_order_id);
    }

    const [orders] = await db.query(query, params);
    if (!orders || orders.length === 0) {
      return res.status(404).json({ success: false, message: 'Associated FoodWala order not found' });
    }

    const ord = orders[0];

    // D. Validate amount match (paise vs rupees)
    const expectedPaise = Math.round(parseFloat(ord.total_amount) * 100);
    if (payment.amount !== expectedPaise) {
      console.error(`🚨 [Payment Security] Amount mismatch! Gateway: ${payment.amount} paise, Order: ${expectedPaise} paise`);
      return res.status(400).json({ success: false, message: 'Payment amount mismatch' });
    }

    // E. Idempotent Database Update (ACID Transaction)
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      await conn.execute(
        `UPDATE orders SET 
          status = 'CONFIRMED',
          payment_status = 'PAID',
          razorpay_order_id = ?,
          razorpay_payment_id = ?,
          updated_at = CURRENT_TIMESTAMP
         WHERE order_id = ?`,
        [razorpay_order_id, razorpay_payment_id, ord.order_id]
      );

      await conn.execute(
        `UPDATE payment SET 
          payment_status = 'PAID',
          gateway_payment_id = ?,
          razorpay_payment_id = ?,
          razorpay_order_id = ?,
          razorpay_signature = ?,
          gateway_reference = 'Razorpay Verified',
          masked_account = ?,
          verified_at = CURRENT_TIMESTAMP
         WHERE order_id = ?`,
        [
          razorpay_payment_id,
          razorpay_payment_id,
          razorpay_order_id,
          razorpay_signature,
          payment.method ? `Razorpay: ${payment.method}` : 'Razorpay Verified',
          ord.order_id
        ]
      );

      await conn.execute(
        `INSERT INTO order_status_history (order_id, status, changed_by, remarks)
         VALUES (?, 'CONFIRMED', 'RAZORPAY_API', ?)`,
        [ord.order_id, `Payment verified & captured (TXN: ${razorpay_payment_id})`]
      );

      await conn.commit();
      conn.release();
    } catch (txnErr) {
      await conn.rollback();
      conn.release();
      throw txnErr;
    }

    res.json({
      success: true,
      message: 'Payment verified and order confirmed successfully',
      orderId: ord.order_id,
      paymentId: razorpay_payment_id
    });
  } catch (error) {
    console.error('[Payment Route] verify error:', error);
    res.status(500).json({ success: false, message: 'Payment verification failed' });
  }
});

/**
 * 4. POST /api/payment/webhook
 * High-Security Server-to-Server Webhook from Razorpay
 * Verifies X-Razorpay-Signature HMAC-SHA256, ensures idempotency, confirms orders,
 * and notifies customers on WhatsApp in real time.
 */
router.post('/webhook', async (req, res) => {
  const signature = req.headers['x-razorpay-signature'];
  const rawBody = req.rawBody || (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));

  // A. Cryptographic Signature Validation
  if (!signature || !razorpayService.verifyWebhookSignature({ rawBody, signature })) {
    console.warn('🚨 [Payment Webhook Security] Invalid Razorpay webhook signature. Request rejected with 401.');
    return res.status(401).json({ error: 'Invalid webhook signature' });
  }

  // Acknowledge receipt to Razorpay immediately
  res.status(200).json({ status: 'ok' });

  // B. Event Processing
  try {
    const event = req.body;
    const eventType = event.event;
    console.log(`🔔 [Razorpay Webhook Event]: ${eventType}`);

    if (eventType === 'payment.captured' || eventType === 'order.paid' || eventType === 'payment_link.paid') {
      const paymentEntity = event.payload?.payment?.entity || event.payload?.payment_link?.entity;
      if (!paymentEntity) return;

      const rzpPaymentId = event.payload?.payment?.entity?.id || paymentEntity.id || 'RZP-CAPTURED';
      const rzpOrderId = event.payload?.payment?.entity?.order_id || paymentEntity.order_id;
      const amountPaise = event.payload?.payment?.entity?.amount || paymentEntity.amount_paid || paymentEntity.amount;
      const currency = event.payload?.payment?.entity?.currency || paymentEntity.currency || 'INR';
      const notes = event.payload?.payment?.entity?.notes || event.payload?.payment_link?.entity?.notes || {};
      const refId = event.payload?.payment?.entity?.reference_id || event.payload?.payment_link?.entity?.reference_id || '';

      // Locate associated internal Order ID
      let orderId = notes.order_id ? parseInt(String(notes.order_id).replace(/\D/g, ''), 10) : null;
      if (!orderId && refId) {
        orderId = parseInt(String(refId).replace(/\D/g, ''), 10);
      }

      let internalOrder = null;
      if (orderId) {
        const [rows] = await db.query('SELECT * FROM orders WHERE order_id = ? LIMIT 1', [orderId]);
        if (rows && rows.length > 0) internalOrder = rows[0];
      }

      if (!internalOrder && rzpOrderId) {
        const [rows] = await db.query('SELECT * FROM orders WHERE razorpay_order_id = ? LIMIT 1', [rzpOrderId]);
        if (rows && rows.length > 0) internalOrder = rows[0];
      }

      if (!internalOrder && event.payload?.payment_link?.entity?.id) {
        const plinkId = event.payload.payment_link.entity.id;
        const [payRows] = await db.query('SELECT order_id FROM payment WHERE payment_link_id = ? LIMIT 1', [plinkId]);
        if (payRows && payRows.length > 0) {
          const [rows] = await db.query('SELECT * FROM orders WHERE order_id = ? LIMIT 1', [payRows[0].order_id]);
          if (rows && rows.length > 0) internalOrder = rows[0];
        }
      }

      if (!internalOrder) {
        console.warn(`⚠️ [Razorpay Webhook] Could not resolve FoodWala order for payment ${rzpPaymentId}`);
        return;
      }

      // Check Idempotency: If already confirmed as PAID, do nothing
      if (internalOrder.payment_status === 'PAID' && internalOrder.status === 'CONFIRMED') {
        console.log(`🛡️ [Razorpay Webhook Idempotency] Order FW${internalOrder.order_id} already marked PAID. Duplicate event skipped.`);
        return;
      }

      // Validate Currency & Amount
      if (currency && currency.toUpperCase() !== 'INR') {
        console.error(`🚨 [Razorpay Webhook Security] Invalid currency: ${currency}`);
        return;
      }

      const expectedPaise = Math.round(parseFloat(internalOrder.total_amount) * 100);
      if (amountPaise && amountPaise !== expectedPaise) {
        console.error(`🚨 [Razorpay Webhook Security] Amount mismatch! Received: ${amountPaise}, Expected: ${expectedPaise}`);
        return;
      }

      // Update Order & Payment status in Database
      const conn = await db.getConnection();
      try {
        await conn.beginTransaction();

        await conn.execute(
          `UPDATE orders SET 
            status = 'CONFIRMED',
            payment_status = 'PAID',
            razorpay_payment_id = ?,
            updated_at = CURRENT_TIMESTAMP
           WHERE order_id = ?`,
          [rzpPaymentId, internalOrder.order_id]
        );

        await conn.execute(
          `UPDATE payment SET 
            payment_status = 'PAID',
            gateway_payment_id = ?,
            razorpay_payment_id = ?,
            gateway_reference = 'Razorpay Webhook',
            verified_at = CURRENT_TIMESTAMP
           WHERE order_id = ?`,
          [rzpPaymentId, rzpPaymentId, internalOrder.order_id]
        );

        await conn.execute(
          `INSERT INTO order_status_history (order_id, status, changed_by, remarks)
           VALUES (?, 'CONFIRMED', 'RAZORPAY_WEBHOOK', ?)`,
          [internalOrder.order_id, `Payment captured and verified via webhook (${rzpPaymentId})`]
        );

        await conn.commit();
        conn.release();
        console.log(`✅ [Razorpay Webhook] Order FW${internalOrder.order_id} successfully confirmed as PAID!`);
      } catch (err) {
        await conn.rollback();
        conn.release();
        throw err;
      }

      // Send Real-Time Confirmation on WhatsApp if customer phone exists
      if (internalOrder.customer_phone) {
        const phone10 = String(internalOrder.customer_phone).replace(/\D/g, '').slice(-10);
        const waId = `91${phone10}`;
        const totalFormatted = Math.round(internalOrder.total_amount);
        const customerName = internalOrder.customer_name || 'Customer';

        let itemsFormatted = '';
        try {
          const [items] = await db.query(
            'SELECT item_name, quantity FROM order_item WHERE order_id = ?',
            [internalOrder.order_id]
          );
          if (items && items.length > 0) {
            itemsFormatted = items.map(it => `• ${it.item_name} × ${it.quantity}`).join('\n');
          }
        } catch (e) {}
        if (!itemsFormatted) itemsFormatted = '• Delicious Combo × 1';

        const fullAddr = internalOrder.delivery_address || 'Bengaluru';
        const deliveryEstimate = internalOrder.estimated_delivery_time || '30–35 minutes';

        const successMsg = `🎉 *FOODWALA PAYMENT SUCCESSFUL!*\n\n` +
          `Your payment has been verified.\n\n` +
          `*Customer Name:* ${customerName}\n` +
          `*Mobile:* +91 ${phone10}\n\n` +
          `*Order ID:* FW${internalOrder.order_id}\n` +
          `*Payment ID:* ${rzpPaymentId}\n\n` +
          `*Amount Paid:* ₹${totalFormatted}\n` +
          `*Payment Method:* Razorpay\n` +
          `*Payment Status:* Successful\n\n` +
          `📍 *Delivery Address:*\n${fullAddr}\n\n` +
          `🍔 *Ordered Items:*\n${itemsFormatted}\n\n` +
          `*Estimated Delivery:* ${deliveryEstimate}\n\n` +
          `Your order is confirmed!\n\n` +
          `Thank you for choosing FoodWala ❤️`;

        const buttons = [
          { id: `TRACK_ORDER:${internalOrder.order_id}`, title: '🛵 Track Order' },
          { id: 'SUPPORT_AGENT', title: '📞 Contact Support' },
          { id: 'CMD_ORDER', title: '🍽️ Order More' }
        ];

        sender.sendInteractiveButtons(waId, successMsg, buttons).catch(e => {
          console.warn('[Razorpay Webhook] WhatsApp notification error:', e.message);
        });
      }
    } else if (eventType === 'payment.failed') {
      const paymentEntity = event.payload?.payment?.entity;
      if (!paymentEntity) return;

      const rzpPaymentId = paymentEntity.id;
      const refId = paymentEntity.reference_id || '';
      let orderId = paymentEntity.notes?.order_id ? parseInt(paymentEntity.notes.order_id, 10) : null;
      if (!orderId && refId.startsWith('FW')) {
        orderId = parseInt(refId.replace('FW', ''), 10);
      }

      if (orderId) {
        await db.query(
          `UPDATE payment SET payment_status = 'FAILED', gateway_payment_id = ? WHERE order_id = ? AND payment_status != 'PAID'`,
          [rzpPaymentId, orderId]
        );
        await db.query(
          `UPDATE orders SET payment_status = 'FAILED' WHERE order_id = ? AND payment_status != 'PAID'`,
          [orderId]
        );
        console.log(`⚠️ [Razorpay Webhook] Marked payment for Order FW${orderId} as FAILED.`);
      }
    }
  } catch (err) {
    console.error('❌ [Razorpay Webhook Processing Error]:', err);
  }
});

/**
 * 5. GET /api/payment/status/:orderId
 * Fetches verified payment status from MySQL & live Razorpay API
 */
router.get('/status/:orderId', async (req, res) => {
  try {
    const orderId = parseInt(req.params.orderId, 10);
    if (!orderId) {
      return res.status(400).json({ success: false, message: 'Invalid order ID' });
    }

    const [orders] = await db.query(
      `SELECT o.order_id, o.status, o.payment_status as order_payment_status, o.payment_mode, o.total_amount,
              p.payment_id, p.payment_status, p.gateway_payment_id, p.payment_link_url, p.payment_link_id,
              p.transaction_reference, p.verified_at, p.created_at
       FROM orders o
       LEFT JOIN payment p ON o.order_id = p.order_id
       WHERE o.order_id = ? LIMIT 1`,
      [orderId]
    );

    if (!orders || orders.length === 0) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const record = orders[0];

    // If still pending in DB, check live Razorpay status via API
    if (record.payment_status !== 'PAID' && record.payment_link_id) {
      try {
        const liveLink = await razorpayService.fetchPaymentLink(record.payment_link_id);
        if (liveLink && liveLink.status === 'paid') {
          // Update DB immediately
          await db.query(
            `UPDATE orders SET status = 'CONFIRMED', payment_status = 'PAID', updated_at = CURRENT_TIMESTAMP WHERE order_id = ?`,
            [orderId]
          );
          await db.query(
            `UPDATE payment SET payment_status = 'PAID', verified_at = CURRENT_TIMESTAMP WHERE order_id = ?`,
            [orderId]
          );
          record.payment_status = 'PAID';
          record.status = 'CONFIRMED';
          record.verified_at = new Date();
        }
      } catch (e) {}
    }

    res.json({
      success: true,
      orderId: record.order_id,
      orderStatus: record.status,
      paymentStatus: record.payment_status || record.order_payment_status || 'PENDING',
      paymentMode: record.payment_mode,
      amount: record.total_amount,
      paymentLinkUrl: record.payment_link_url,
      transactionReference: record.transaction_reference,
      verifiedAt: record.verified_at
    });
  } catch (error) {
    console.error('[Payment Route] status error:', error.message);
    res.status(500).json({ success: false, message: 'Failed to retrieve payment status' });
  }
});

/**
 * 6. POST /api/payment/record-utr
 * Stores manual UPI UTR reference as a PENDING audit claim (Never auto-confirms order)
 */
router.post('/record-utr', async (req, res) => {
  try {
    const { orderId, customerPhone } = req.body;
    const utrNumber = req.body.utrNumber || req.body.utr;
    if (!orderId || !utrNumber) {
      return res.status(400).json({ success: false, message: 'orderId and utrNumber are required' });
    }

    const cleanUtr = String(utrNumber).trim();
    if (cleanUtr.length < 6 || cleanUtr.length > 25) {
      return res.status(400).json({ success: false, message: 'Invalid UTR reference format' });
    }

    // Lookup order
    const [orders] = await db.query('SELECT order_id, status, payment_status FROM orders WHERE order_id = ? LIMIT 1', [orderId]);
    if (!orders || orders.length === 0) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const ord = orders[0];
    if (ord.payment_status === 'PAID') {
      return res.json({ success: true, message: 'Order is already paid and confirmed', orderId });
    }

    // Record UTR claim in payment table without auto-confirming
    await db.query(
      `UPDATE payment SET 
        transaction_reference = ?,
        gateway_reference = 'Manual UPI Claim',
        payment_status = 'PENDING'
       WHERE order_id = ?`,
      [cleanUtr, orderId]
    );

    await db.query(
      `INSERT INTO order_status_history (order_id, status, changed_by, remarks)
       VALUES (?, 'PAYMENT_PENDING', 'CUSTOMER', ?)`,
      [orderId, `Customer claimed manual UPI payment with UTR: ${cleanUtr} (Pending Admin Audit)`]
    );

    res.json({
      success: true,
      message: 'UTR claim recorded successfully. Verification is pending admin review.',
      orderId,
      utr: cleanUtr,
      status: 'PENDING'
    });
  } catch (error) {
    console.error('[Payment Route] record-utr error:', error.message);
    res.status(500).json({ success: false, message: 'Failed to record UTR claim' });
  }
});

module.exports = router;
