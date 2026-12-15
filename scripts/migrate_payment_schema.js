/**
 * scripts/migrate_payment_schema.js
 * Safe idempotency migration for FoodWala Payment & Audit Schema
 */

const db = require('../server/db');

async function migrate() {
  console.log('🔄 [Migration] Starting FoodWala Payment Schema Migration...');
  try {
    const queries = [
      "ALTER TABLE payment ADD COLUMN IF NOT EXISTS currency VARCHAR(10) DEFAULT 'INR' AFTER amount",
      "ALTER TABLE payment ADD COLUMN IF NOT EXISTS gateway_order_id VARCHAR(100) NULL AFTER razorpay_order_id",
      "ALTER TABLE payment ADD COLUMN IF NOT EXISTS gateway_payment_id VARCHAR(100) NULL AFTER razorpay_payment_id",
      "ALTER TABLE payment ADD COLUMN IF NOT EXISTS transaction_reference VARCHAR(150) NULL AFTER masked_account",
      "ALTER TABLE payment ADD COLUMN IF NOT EXISTS payment_link_id VARCHAR(100) NULL AFTER transaction_reference",
      "ALTER TABLE payment ADD COLUMN IF NOT EXISTS payment_link_url TEXT NULL AFTER payment_link_id",
      "ALTER TABLE payment ADD COLUMN IF NOT EXISTS verified_at TIMESTAMP NULL AFTER payment_link_url",
      "ALTER TABLE payment ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP AFTER created_at",
      "ALTER TABLE payment ADD COLUMN IF NOT EXISTS admin_verified_by VARCHAR(100) NULL AFTER updated_at",
      "ALTER TABLE payment ADD COLUMN IF NOT EXISTS admin_notes TEXT NULL AFTER admin_verified_by"
    ];

    for (const q of queries) {
      await db.query(q);
      console.log('   ✅ Executed:', q.slice(0, 60) + '...');
    }

    // Add indexes if not already existing
    const indexQueries = [
      "CREATE INDEX IF NOT EXISTS idx_payment_order_id ON payment (order_id)",
      "CREATE INDEX IF NOT EXISTS idx_payment_status ON payment (payment_status)",
      "CREATE INDEX IF NOT EXISTS idx_payment_link_id ON payment (payment_link_id)",
      "CREATE INDEX IF NOT EXISTS idx_payment_gateway_pay ON payment (gateway_payment_id)"
    ];

    for (const iq of indexQueries) {
      try {
        await db.query(iq);
        console.log('   ✅ Index:', iq);
      } catch (idxErr) {
        console.warn('   ⚠️ Index notice:', idxErr.message);
      }
    }

    const [cols] = await db.query('DESCRIBE payment');
    console.log('\n📊 [Migration] Complete! Current payment table schema:');
    console.table(cols.map(c => ({ Field: c.Field, Type: c.Type, Default: c.Default })));
    process.exit(0);
  } catch (err) {
    console.error('❌ [Migration] Failed:', err);
    process.exit(1);
  }
}

migrate();
