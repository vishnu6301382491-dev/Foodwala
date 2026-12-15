/**
 * server/services/razorpayService.js
 * 
 * FoodWala Enterprise Razorpay Payment Gateway Service
 * Handles cryptographic signatures, order creation, dynamic payment links,
 * server-to-server webhook verification, payment status audits and refunds.
 */

const Razorpay = require('razorpay');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

if (fs.existsSync(path.join(__dirname, '../.env'))) {
  try {
    require('dotenv').config({ path: path.join(__dirname, '../.env') });
  } catch (e) {}
}

class RazorpayService {
  constructor() {
    this.keyId = process.env.RAZORPAY_KEY_ID || '';
    this.keySecret = process.env.RAZORPAY_KEY_SECRET || '';
    this.webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET || '';

    this.client = null;
    if (this.keyId && this.keySecret) {
      try {
        this.client = new Razorpay({
          key_id: this.keyId,
          key_secret: this.keySecret
        });
      } catch (err) {
        console.error('⚠️ [RazorpayService] Initialization error:', err.message);
      }
    }
  }

  isConfigured() {
    return Boolean(this.keyId && this.keySecret && this.client);
  }

  /**
   * 1. Creates a standard Razorpay Order for Web / App Checkout
   */
  async createOrder({ amount, currency = 'INR', receipt, notes = {} }) {
    if (!this.isConfigured()) {
      throw new Error('Razorpay credentials not configured');
    }

    const amountInPaise = Math.round(parseFloat(amount) * 100);
    if (!Number.isInteger(amountInPaise) || amountInPaise <= 0) {
      throw new Error('Invalid order amount');
    }

    const options = {
      amount: amountInPaise,
      currency: currency.toUpperCase(),
      receipt: receipt || `foodwala_${Date.now()}`,
      notes: notes
    };

    const order = await this.client.orders.create(options);
    return {
      success: true,
      orderId: order.id,
      amount: order.amount / 100,
      currency: order.currency,
      receipt: order.receipt
    };
  }

  /**
   * 2. Creates a Razorpay Standard Payment Link for WhatsApp & Mobile UPI Checkout
   * Supports GPay, PhonePe, Paytm, BHIM, UPI QR, Cards & NetBanking
   */
  async createPaymentLink({ amount, currency = 'INR', orderId, customerName, customerPhone, customerEmail, description }) {
    if (!this.isConfigured()) {
      throw new Error('Razorpay credentials not configured');
    }

    const amountInPaise = Math.round(parseFloat(amount) * 100);
    if (!Number.isInteger(amountInPaise) || amountInPaise <= 0) {
      throw new Error('Invalid payment link amount');
    }

    // Clean phone number for Razorpay contact field (e.g. +919876543210)
    let contact = undefined;
    if (customerPhone) {
      const digits = String(customerPhone).replace(/\D/g, '');
      const phone10 = digits.slice(-10);
      contact = `+91${phone10}`;
    }

    const refId = `FW${orderId}`;
    const options = {
      amount: amountInPaise,
      currency: currency.toUpperCase(),
      accept_partial: false,
      reference_id: refId,
      description: description || `FoodWala Order #${refId}`,
      customer: {
        name: customerName || 'Valued Customer',
        contact: contact,
        email: customerEmail || undefined
      },
      notify: {
        sms: false,
        email: false
      },
      reminder_enable: false,
      notes: {
        order_id: String(orderId),
        source: 'FoodWala WhatsApp Assistant'
      }
    };

    const link = await this.client.paymentLink.create(options);
    return {
      success: true,
      paymentLinkId: link.id,
      shortUrl: link.short_url,
      status: link.status,
      amount: link.amount / 100,
      currency: link.currency
    };
  }

  /**
   * 3. Verifies Checkout Modal Payment Signature (Frontend Callback)
   * Formula: HMAC_SHA256(order_id + "|" + payment_id, secret) == signature
   */
  verifyPaymentSignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      return false;
    }

    try {
      const generated = crypto
        .createHmac('sha256', this.keySecret)
        .update(`${razorpayOrderId}|${razorpayPaymentId}`)
        .digest('hex');

      const sigBuf = Buffer.from(razorpaySignature, 'utf8');
      const genBuf = Buffer.from(generated, 'utf8');

      if (sigBuf.length !== genBuf.length) return false;
      return crypto.timingSafeEqual(sigBuf, genBuf);
    } catch (e) {
      return false;
    }
  }

  /**
   * 4. Verifies Server-to-Server Webhook Signature
   * Header: X-Razorpay-Signature
   */
  verifyWebhookSignature({ rawBody, signature, secret }) {
    const webhookSecret = secret || this.webhookSecret;
    if (!webhookSecret || !signature || !rawBody) {
      return false;
    }

    try {
      const generated = crypto
        .createHmac('sha256', webhookSecret)
        .update(rawBody)
        .digest('hex');

      const sigBuf = Buffer.from(signature, 'utf8');
      const genBuf = Buffer.from(generated, 'utf8');

      if (sigBuf.length !== genBuf.length) return false;
      return crypto.timingSafeEqual(sigBuf, genBuf);
    } catch (e) {
      return false;
    }
  }

  /**
   * 5. Fetches Live Payment Details from Razorpay API
   */
  async fetchPayment(paymentId) {
    if (!this.isConfigured() || !paymentId) return null;
    try {
      return await this.client.payments.fetch(paymentId);
    } catch (e) {
      console.warn(`[RazorpayService] fetchPayment error (${paymentId}):`, e.message);
      return null;
    }
  }

  /**
   * 6. Fetches Live Payment Link Details from Razorpay API
   */
  async fetchPaymentLink(linkId) {
    if (!this.isConfigured() || !linkId) return null;
    try {
      return await this.client.paymentLink.fetch(linkId);
    } catch (e) {
      console.warn(`[RazorpayService] fetchPaymentLink error (${linkId}):`, e.message);
      return null;
    }
  }

  /**
   * 7. Fetches Payments Associated with a Razorpay Order
   */
  async fetchOrderPayments(orderId) {
    if (!this.isConfigured() || !orderId) return [];
    try {
      const res = await this.client.orders.fetchPayments(orderId);
      return res.items || [];
    } catch (e) {
      console.warn(`[RazorpayService] fetchOrderPayments error (${orderId}):`, e.message);
      return [];
    }
  }

  /**
   * 8. Refunds a captured payment
   */
  async refundPayment(paymentId, amount = null) {
    if (!this.isConfigured()) throw new Error('Razorpay not configured');
    const options = {};
    if (amount) {
      options.amount = Math.round(parseFloat(amount) * 100);
    }
    return await this.client.payments.refund(paymentId, options);
  }
}

module.exports = new RazorpayService();
