/**
 * server/whatsapp/flows/paymentFlow.js
 * 
 * FoodWala Secure WhatsApp Payment Engine
 * Features:
 * - Real-time Razorpay Payment Link generation
 * - Cryptographic and Gateway-verified payment confirmation
 * - Strict verification on "I Have Paid ✅" (Never confirms on button click alone)
 * - Safe Switch to COD (records NOT_PAID/PENDING, confirms delivery order)
 * - Manual UPI UTR claim collection with Admin Audit queue
 */

const db = require('../../db');
const messages = require('../messages');
const razorpayService = require('../../services/razorpayService');

class PaymentFlow {
  /**
   * Prompts user with dynamic Razorpay payment link & UPI instructions
   * Pre-creates order in database with status 'PAYMENT_PENDING' and payment 'PENDING'
   */
  async promptUpiPayment(user, session, existingOrderId = null) {
    const cart = session.cart;
    let orderId = existingOrderId || session.pendingOrderId;
    const phone10 = user.phone_e164.length >= 10 ? user.phone_e164.slice(-10) : user.phone_e164;
    const effectiveUserId = user.user_id || 1;
    let totalAmount = Math.round(cart?.total || session.pendingPaymentAmount || 0);

    if (orderId) {
      const [ordRows] = await db.query('SELECT order_id, total_amount FROM orders WHERE order_id = ? LIMIT 1', [orderId]);
      if (ordRows && ordRows.length > 0) {
        totalAmount = Math.round(ordRows[0].total_amount);
      } else {
        orderId = null;
      }
    }

    if (!orderId) {
      if (!cart || !cart.items || cart.items.length === 0) {
        const orderFlow = require('./orderFlow');
        return orderFlow.showCart(user, session);
      }
      totalAmount = Math.round(cart.total);

      // 1. Create Order in MySQL with status PAYMENT_PENDING
      const conn = await db.getConnection();
      try {
        await conn.beginTransaction();

        const addr = cart.addressDetails || {};
        const houseNo = addr.houseNumber || null;
        const street = addr.street || null;
        const area = addr.area || 'Bengaluru';
        const landmark = addr.landmark || null;
        const city = addr.city || 'Bengaluru';
        const state = addr.state || 'Karnataka';
        const pincode = addr.pincode || null;
        const altPhone = addr.alternatePhone || null;
        const instructions = addr.instructions || null;
        const custEmail = addr.email || null;
        const custName = cart.customerName || user.name || 'Valued Customer';
        const fullAddr = cart.deliveryAddress || addr.fullAddress || 'Bengaluru Central';

        const [orderRes] = await conn.execute(
          `INSERT INTO orders (
            restaurant_id, user_id, total_amount, status, payment_mode,
            customer_name, customer_phone, customer_email, customer_alternate_phone,
            house_number, street, area, landmark, city, state, pincode,
            delivery_instructions, delivery_address, delivery_fee, taxes, discount,
            item_total, payment_status, estimated_delivery_time
          ) VALUES (?, ?, ?, 'PAYMENT_PENDING', 'UPI / Online Payment', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', '30-35 mins')`,
          [
            cart.restaurantId || 1,
            effectiveUserId,
            cart.total,
            custName,
            phone10,
            custEmail,
            altPhone,
            houseNo,
            street,
            area,
            landmark,
            city,
            state,
            pincode,
            instructions,
            fullAddr,
            cart.deliveryFee || 30,
            cart.taxes || 0,
            cart.discount || 0,
            cart.itemTotal || cart.total
          ]
        );

        orderId = orderRes.insertId;

        // Insert Order Items
        for (const it of cart.items) {
          const itemTotal = (it.price || 0) * (it.qty || 1);
          await conn.execute(
            `INSERT INTO order_item (order_id, menu_id, quantity, item_total, total_price, item_name, price_at_order)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [orderId, it.menuId || 1, it.qty || 1, itemTotal, itemTotal, it.name || 'Food Item', it.price || 0]
          );
        }

        // Initial Payment Record
        const txnId = `FW-WA-PENDING-${orderId}-${Date.now()}`;
        await conn.execute(
          `INSERT INTO payment (
            order_id, transaction_id, amount, currency, payment_method, payment_status,
            gateway_reference, masked_account
          ) VALUES (?, ?, ?, 'INR', 'UPI / Online Payment', 'PENDING', 'Awaiting Gateway Payment', 'UPI')`,
          [orderId, txnId, cart.total]
        );

        // Audit Log
        await conn.execute(
          `INSERT INTO order_status_history (order_id, status, changed_by, remarks)
           VALUES (?, 'PAYMENT_PENDING', 'WHATSAPP_BOT', 'Order created awaiting online payment verification')`,
          [orderId]
        );

        await conn.commit();
        conn.release();
      } catch (dbErr) {
        await conn.rollback();
        conn.release();
        console.error('[PaymentFlow] Error creating pending order:', dbErr);
        return { replyType: 'text', bodyText: 'Unable to initiate payment. Please try again or choose Cash on Delivery.' };
      }
    }

    // 2. Generate Real Razorpay Payment Link
    let paymentLinkUrl = null;
    let paymentLinkId = null;

    try {
      const linkRes = await razorpayService.createPaymentLink({
        amount: totalAmount,
        orderId: orderId,
        customerName: user.name || 'Customer',
        customerPhone: phone10,
        description: `FoodWala Order #FW${orderId} (${cart?.restaurantName || 'FoodWala'})`
      });

      if (linkRes && linkRes.shortUrl) {
        paymentLinkUrl = linkRes.shortUrl;
        paymentLinkId = linkRes.paymentLinkId;

        // Update payment table with payment link details
        await db.query(
          `UPDATE payment SET 
            payment_link_id = ?, 
            payment_link_url = ?, 
            transaction_reference = ?
           WHERE order_id = ?`,
          [paymentLinkId, paymentLinkUrl, paymentLinkId, orderId]
        );
      }
    } catch (linkErr) {
      console.warn('[PaymentFlow] Razorpay link generation warning:', linkErr.message);
    }

    // Fallback direct UPI link
    const upiRef = `FW${orderId}`;
    const directUpiLink = `upi://pay?pa=foodwala@upi&pn=FoodWala&am=${totalAmount}&cu=INR&tn=${upiRef}`;
    const activePayLink = paymentLinkUrl || directUpiLink;

    // Update Session
    session.state = 'AWAITING_PAYMENT';
    session.pendingOrderId = orderId;
    session.pendingPaymentAmount = cart.total;
    session.pendingPaymentLink = activePayLink;
    session.pendingRestaurantName = cart.restaurantName;

    // Reset Cart so items are locked into order
    session.cart = {
      restaurantId: null,
      restaurantName: null,
      items: [],
      itemTotal: 0,
      deliveryFee: 30,
      taxes: 0,
      discount: 0,
      couponCode: null,
      total: 0,
      deliveryAddress: null
    };

    const promptText = `⚡ *FoodWala Secure Online Payment*\n\n` +
      `Order ID: *FW${orderId}*\n` +
      `Amount to Pay: *₹${totalAmount}*\n` +
      `Payment Status: *Pending*\n\n` +
      `📲 *Click to Pay via UPI / Cards / NetBanking:*\n${activePayLink}\n\n` +
      `📱 *Direct UPI Payment Option:*\n` +
      `• UPI ID: *foodwala@upi*\n` +
      `• Amount: *₹${totalAmount}*\n` +
      `• Reference Note: *FW${orderId}*\n\n` +
      `Please complete your payment using the link above. Once completed, tap *[I Have Paid ✅]* or wait for automatic confirmation.`;

    return {
      replyType: 'buttons',
      bodyText: promptText,
      buttons: [
        { id: 'UPI_VERIFY', title: 'I Have Paid ✅' },
        { id: 'PAY_COD', title: 'Switch to COD 💵' }
      ]
    };
  }

  /**
   * Verifies payment upon customer tapping "I Have Paid ✅"
   * CRITICAL SECURITY: Never confirms order without verified database or Gateway status!
   */
  async verifyPayment(user, session, orderId = null) {
    const rawPhone = typeof user === 'string' ? user : (user?.phone_e164 || user?.phone || '');
    const phone10 = rawPhone.length >= 10 ? rawPhone.slice(-10) : rawPhone;
    const explicitOrderId = (typeof orderId === 'number' || (typeof orderId === 'string' && /^\d+$/.test(orderId))) ? parseInt(orderId, 10) : null;
    const targetOrderId = explicitOrderId || session?.pendingOrderId || session?.orderId || (await this._findLatestPendingOrder(phone10));

    if (!targetOrderId) {
      // Check if user has an already confirmed recent order
      const latestConfirmed = await this._findLatestConfirmedOrder(phone10);
      if (latestConfirmed) {
        return {
          replyType: 'buttons',
          bodyText: `🎉 *Your Order FW${latestConfirmed.order_id} is already confirmed!*\nStatus: *${latestConfirmed.status}*\nOur kitchen is preparing your delicious meal fresh. 🛵`,
          buttons: [
            { id: `TRACK_ORDER:${latestConfirmed.order_id}`, title: '🛵 Track Order' },
            { id: 'CMD_ORDER', title: '🍽️ Order More' }
          ]
        };
      }
      // No pending or confirmed order: prompt to log priority support ticket
      const ticketNo = 'TKT' + Date.now().toString().slice(-6) + Math.floor(100 + Math.random() * 900);
      try {
        await db.query(
          `INSERT INTO support_tickets (ticket_number, user_id, customer_phone, category, priority, status, subject, issue_description)
           VALUES (?, ?, ?, 'PAYMENT', 'HIGH', 'OPEN', 'Payment Deducted Without Order', 'Customer reported money deducted without confirmed order')`,
          [ticketNo, user?.user_id || 1, phone10]
        );
      } catch (tktErr) {
        console.warn('[PaymentFlow] Error logging support ticket:', tktErr.message);
      }

      return {
        replyType: 'buttons',
        bodyText: `🎫 We've created priority support ticket *#${ticketNo}* for your payment inquiry.\nOur payment desk is auditing the gateway logs and will resolve this within 15 minutes!`,
        buttons: [
          { id: 'SUPPORT_AGENT', title: 'Talk to Agent 📞' },
          { id: 'CMD_ORDER', title: 'Main Menu 🍕' }
        ]
      };
    }

    // Lookup order and payment in database
    const [rows] = await db.query(
      `SELECT o.order_id, o.total_amount, o.status, o.payment_status, o.customer_phone,
              p.payment_id, p.payment_status as pay_status, p.payment_link_id, p.payment_link_url,
              p.gateway_payment_id, p.transaction_reference
       FROM orders o
       LEFT JOIN payment p ON o.order_id = p.order_id
       WHERE o.order_id = ? LIMIT 1`,
      [targetOrderId]
    );

    if (!rows || rows.length === 0) {
      return { replyType: 'text', bodyText: 'Unable to locate order details. Please contact customer support.' };
    }

    const ord = rows[0];
    const totalFormatted = Math.round(ord.total_amount);

    // 1. Check if Database already marks it as PAID (e.g. from Razorpay Webhook)
    if (ord.payment_status === 'PAID' || ord.pay_status === 'PAID') {
      const payId = ord.gateway_payment_id || ord.transaction_reference || 'RZP-VERIFIED';
      return await this._sendPaymentConfirmedResponse(ord.order_id, totalFormatted, session, payId);
    }

    // 2. Query Live Razorpay Gateway API to verify if payment was captured
    if (ord.payment_link_id) {
      try {
        const liveLink = await razorpayService.fetchPaymentLink(ord.payment_link_id);
        if (liveLink && (liveLink.status === 'paid' || liveLink.amount_paid >= liveLink.amount)) {
          const capturedPayId = (liveLink.payments && liveLink.payments.length > 0)
            ? liveLink.payments[0].payment_id
            : (liveLink.id || 'RZP-CAPTURED');

          // Update DB with verified status
          await db.query(
            `UPDATE orders SET status = 'CONFIRMED', payment_status = 'PAID', razorpay_payment_id = ?, updated_at = CURRENT_TIMESTAMP WHERE order_id = ?`,
            [capturedPayId, ord.order_id]
          );
          await db.query(
            `UPDATE payment SET payment_status = 'PAID', gateway_payment_id = ?, razorpay_payment_id = ?, verified_at = CURRENT_TIMESTAMP WHERE order_id = ?`,
            [capturedPayId, capturedPayId, ord.order_id]
          );
          await db.query(
            `INSERT INTO order_status_history (order_id, status, changed_by, remarks) VALUES (?, 'CONFIRMED', 'RAZORPAY_API', ?)`,
            [ord.order_id, `Payment verified via live Gateway status poll (${capturedPayId})`]
          );
          return await this._sendPaymentConfirmedResponse(ord.order_id, totalFormatted, session, capturedPayId);
        }
      } catch (pollErr) {
        console.warn('[PaymentFlow] Live status poll warning:', pollErr.message);
      }
    }

    // 3. Payment is NOT verified / still pending -> DO NOT CONFIRM!
    const activeLink = ord.payment_link_url || session.pendingPaymentLink || `https://rzp.io/rzp/t55O3cKW`;

    const pendingText = `⏳ We haven't received your payment yet.\n\n` +
      `Order ID: *FW${ord.order_id}*\n` +
      `Amount: *₹${totalFormatted}*\n` +
      `Payment Status: *Pending*\n\n` +
      `Please complete your payment using the payment link. Your order will be confirmed automatically after successful verification.\n\n` +
      `🔗 *Payment Link:*\n${activeLink}`;

    return {
      replyType: 'buttons',
      bodyText: pendingText,
      buttons: [
        { id: 'UPI_VERIFY', title: 'I Have Paid ✅' },
        { id: 'PAY_COD', title: 'Switch to COD 💵' }
      ]
    };
  }

  /**
   * Switches pending online order to Cash on Delivery
   */
  async switchToCod(user, session, orderId = null) {
    const rawPhone = typeof user === 'string' ? user : (user?.phone_e164 || user?.phone || '');
    const phone10 = rawPhone.length >= 10 ? rawPhone.slice(-10) : rawPhone;
    const explicitOrderId = (typeof orderId === 'number' || (typeof orderId === 'string' && /^\d+$/.test(orderId))) ? parseInt(orderId, 10) : null;
    const targetOrderId = explicitOrderId || session?.pendingOrderId || session?.orderId || (await this._findLatestPendingOrder(phone10));

    if (!targetOrderId) {
      // If user has active cart, execute placement directly as COD
      if (session.cart && session.cart.items && session.cart.items.length > 0) {
        const orderFlow = require('./orderFlow');
        return await orderFlow.executeOrderPlacement(user, session, 'Cash on Delivery', 'PENDING');
      }
      return { replyType: 'text', bodyText: 'No pending order found to switch to COD. Would you like to place a new order?' };
    }

    const [rows] = await db.query(
      `SELECT order_id, total_amount, status, payment_status FROM orders WHERE order_id = ? LIMIT 1`,
      [targetOrderId]
    );

    if (!rows || rows.length === 0) {
      return { replyType: 'text', bodyText: 'Unable to locate order details.' };
    }

    const ord = rows[0];
    const totalFormatted = Math.round(ord.total_amount);

    // Update order and payment to Cash on Delivery with status CONFIRMED and payment PENDING
    await db.query(
      `UPDATE orders SET 
        payment_mode = 'Cash on Delivery',
        payment_status = 'PENDING',
        status = 'CONFIRMED',
        updated_at = CURRENT_TIMESTAMP
       WHERE order_id = ?`,
      [ord.order_id]
    );

    await db.query(
      `UPDATE payment SET 
        payment_method = 'Cash on Delivery',
        payment_status = 'PENDING',
        masked_account = 'Cash',
        gateway_reference = 'Switched to COD'
       WHERE order_id = ?`,
      [ord.order_id]
    );

    await db.query(
      `INSERT INTO order_status_history (order_id, status, changed_by, remarks)
       VALUES (?, 'CONFIRMED', 'CUSTOMER_WHATSAPP', 'Customer switched payment method to Cash on Delivery')`,
      [ord.order_id]
    );

    // Update session
    session.state = 'CONFIRMED';
    session.pendingOrderId = null;
    session.lastPlacedOrderId = ord.order_id;

    const codConfirmText = `💵 *Switched to Cash on Delivery!*\n\n` +
      `Order ID: *FW${ord.order_id}*\n` +
      `Amount to Pay on Delivery: *₹${totalFormatted}*\n\n` +
      `Your FoodWala order is confirmed! Please pay cash to our delivery partner upon arrival.\n\n` +
      `Estimated delivery: *30–35 minutes*.`;

    return {
      replyType: 'buttons',
      bodyText: codConfirmText,
      buttons: [
        { id: `TRACK_ORDER:${ord.order_id}`, title: '🛵 Track Order' },
        { id: 'CMD_ORDER', title: '🍽️ Order More' }
      ]
    };
  }

  /**
   * Stores customer-provided manual UPI UTR reference as a pending claim
   * Never confirms order without admin audit!
   */
  async recordManualUtr(user, session, utr, orderId = null) {
    const rawPhone = typeof user === 'string' ? user : (user?.phone_e164 || user?.phone || '');
    const phone10 = rawPhone.length >= 10 ? rawPhone.slice(-10) : rawPhone;
    const explicitOrderId = (typeof orderId === 'number' || (typeof orderId === 'string' && /^\d+$/.test(orderId))) ? parseInt(orderId, 10) : null;
    const targetOrderId = explicitOrderId || session?.pendingOrderId || session?.orderId || (await this._findLatestPendingOrder(phone10));

    if (!targetOrderId) {
      return { replyType: 'text', bodyText: 'No pending order found to attach UTR reference.' };
    }

    const [rows] = await db.query('SELECT total_amount FROM orders WHERE order_id = ? LIMIT 1', [targetOrderId]);
    const totalFormatted = rows && rows.length > 0 ? Math.round(rows[0].total_amount) : 0;

    await db.query(
      `UPDATE payment SET 
        transaction_reference = ?,
        gateway_reference = 'Manual UPI Claim',
        payment_status = 'PENDING'
       WHERE order_id = ?`,
      [utr, targetOrderId]
    );

    await db.query(
      `INSERT INTO order_status_history (order_id, status, changed_by, remarks)
       VALUES (?, 'PAYMENT_PENDING', 'CUSTOMER_WHATSAPP', ?)`,
      [targetOrderId, `Customer submitted manual UPI UTR reference: ${utr} (Pending Admin Audit)`]
    );

    const utrResponse = `📝 *UTR Reference Received:* *${utr}*\n\n` +
      `Order ID: *FW${targetOrderId}*\n` +
      `Amount: *₹${totalFormatted}*\n` +
      `Payment Status: *Pending Accounts Audit*\n\n` +
      `Our accounts team has received your reference and is verifying the bank credit. Your order will be confirmed once verified.\n\n` +
      `Need it faster? You can pay instantly using our payment link or Switch to COD!`;

    return {
      replyType: 'buttons',
      bodyText: utrResponse,
      buttons: [
        { id: 'PAY_COD', title: 'Switch to COD 💵' },
        { id: 'SUPPORT_AGENT', title: 'Talk to Agent 📞' }
      ]
    };
  }

  /**
   * Helper: Formats comprehensive successful payment confirmation message
   */
  async _sendPaymentConfirmedResponse(orderId, amount, session, paymentId = null) {
    session.state = 'CONFIRMED';
    session.pendingOrderId = null;
    session.lastPlacedOrderId = orderId;

    // 1. Fetch complete order details
    let ord = null;
    try {
      const [orders] = await db.query(
        `SELECT o.order_id, o.customer_name, o.customer_phone, o.delivery_address,
                o.house_number, o.street, o.area, o.city, o.state, o.pincode,
                o.total_amount, o.estimated_delivery_time, o.razorpay_payment_id,
                p.gateway_payment_id, p.razorpay_payment_id as pay_rzp_id
         FROM orders o
         LEFT JOIN payment p ON o.order_id = p.order_id
         WHERE o.order_id = ? LIMIT 1`,
        [orderId]
      );
      if (orders && orders.length > 0) ord = orders[0];
    } catch (e) {
      console.warn('[PaymentFlow] Error loading order for success message:', e.message);
    }

    const customerName = ord?.customer_name || session?.user?.name || 'Customer';
    const rawPhone = ord?.customer_phone || (session?.user?.phone_e164 ? session.user.phone_e164.slice(-10) : '6301382491');
    const customerPhone = String(rawPhone).slice(-10);
    const finalAmount = ord ? Math.round(ord.total_amount) : amount;
    const finalPayId = paymentId || ord?.razorpay_payment_id || ord?.gateway_payment_id || ord?.pay_rzp_id || 'RZP-VERIFIED';

    // Format delivery address
    let fullDeliveryAddress = ord?.delivery_address;
    if (!fullDeliveryAddress && ord) {
      const parts = [ord.house_number, ord.street, ord.area, ord.city, ord.state, ord.pincode ? `PIN: ${ord.pincode}` : null].filter(Boolean);
      fullDeliveryAddress = parts.join(', ');
    }
    if (!fullDeliveryAddress) fullDeliveryAddress = session?.cart?.deliveryAddress || 'Bengaluru';

    // 2. Fetch Ordered Items dynamically from DB
    let itemsFormatted = '';
    try {
      const [items] = await db.query(
        `SELECT item_name, quantity, total_price, price_at_order FROM order_item WHERE order_id = ?`,
        [orderId]
      );
      if (items && items.length > 0) {
        itemsFormatted = items.map(it => `• ${it.item_name} × ${it.quantity}`).join('\n');
      }
    } catch (e) {
      console.warn('[PaymentFlow] Error loading order items:', e.message);
    }

    if (!itemsFormatted && session?.cart?.items && session.cart.items.length > 0) {
      itemsFormatted = session.cart.items.map(it => `• ${it.name} × ${it.qty || 1}`).join('\n');
    }
    if (!itemsFormatted) {
      itemsFormatted = '• Delicious Combo × 1';
    }

    const deliveryEstimate = ord?.estimated_delivery_time || '30–35 minutes';

    const successText = `🎉 *FOODWALA PAYMENT SUCCESSFUL!*\n\n` +
      `Your payment has been verified.\n\n` +
      `*Customer Name:* ${customerName}\n` +
      `*Mobile:* +91 ${customerPhone}\n\n` +
      `*Order ID:* FW${orderId}\n` +
      `*Payment ID:* ${finalPayId}\n\n` +
      `*Amount Paid:* ₹${finalAmount}\n` +
      `*Payment Method:* Razorpay\n` +
      `*Payment Status:* Successful\n\n` +
      `📍 *Delivery Address:*\n${fullDeliveryAddress}\n\n` +
      `🍔 *Ordered Items:*\n${itemsFormatted}\n\n` +
      `*Estimated Delivery:* ${deliveryEstimate}\n\n` +
      `Your order is confirmed!\n\n` +
      `Thank you for choosing FoodWala ❤️`;

    return {
      replyType: 'buttons',
      bodyText: successText,
      buttons: [
        { id: `TRACK_ORDER:${orderId}`, title: '🛵 Track Order' },
        { id: 'SUPPORT_AGENT', title: '📞 Contact Support' },
        { id: 'CMD_ORDER', title: '🍽️ Order More' }
      ]
    };
  }

  async _findLatestPendingOrder(phone10) {
    const [rows] = await db.query(
      `SELECT order_id FROM orders 
       WHERE customer_phone = ? AND (status = 'PAYMENT_PENDING' OR payment_status = 'PENDING')
       ORDER BY order_id DESC LIMIT 1`,
      [phone10]
    );
    return rows && rows.length > 0 ? rows[0].order_id : null;
  }

  async _findLatestConfirmedOrder(phone10) {
    const [rows] = await db.query(
      `SELECT order_id, status FROM orders 
       WHERE customer_phone = ? AND status IN ('CONFIRMED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED')
       ORDER BY order_id DESC LIMIT 1`,
      [phone10]
    );
    return rows && rows.length > 0 ? rows[0] : null;
  }

  /**
   * Legacy handle entrypoint for general payment inquiry routing
   */
  async handle(user, session, orderId = null, actionId = '', text = '') {
    const lower = (text || '').toLowerCase().trim();

    // Check UTR submission pattern (e.g. "UTR 123456789012" or "123456789012" or "ref 123456789012")
    const utrMatch = text.match(/\b(?:utr|ref|txn|reference)?\s*([0-9]{10,22})\b/i);
    if (utrMatch && session.state === 'AWAITING_PAYMENT') {
      return await this.recordManualUtr(user, session, utrMatch[1]);
    }

    if (actionId === 'UPI_VERIFY' || actionId === 'PAY_CONFIRM_UPI' || /^(?:i\s*have\s*paid|paid|payment\s*done|i\s*paid)$/i.test(lower)) {
      return await this.verifyPayment(user, session, orderId);
    }

    if (actionId === 'PAY_COD' || /^(?:switch\s*to\s*cod|cod|pay\s*cod)$/i.test(lower)) {
      return await this.switchToCod(user, session, orderId);
    }

    if (actionId === 'PAY_UPI' || /\b(?:pay\s*on\s*upi|pay\s*upi|pay\s*with\s*upi|online)\b/i.test(lower)) {
      return await this.promptUpiPayment(user, session);
    }

    // Default status inquiry for past orders
    return await this.verifyPayment(user, session, orderId);
  }
}

module.exports = new PaymentFlow();
