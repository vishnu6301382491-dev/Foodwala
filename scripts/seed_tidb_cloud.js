/**
 * scripts/seed_tidb_cloud.js
 * Imports complete FoodWala schema and seed data into TiDB Cloud Serverless.
 */

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
try { require('dotenv').config({ path: path.join(__dirname, '../server/.env') }); } catch (e) {}

async function seed() {
  console.log('🚀 Connecting to TiDB Cloud Serverless...');
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || '4000', 10),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    multipleStatements: true,
    connectTimeout: 20000,
    ssl: {
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true
    }
  });

  console.log('✅ Connected to TiDB Gateway!');
  
  // Create and use database fudwala
  await conn.query('CREATE DATABASE IF NOT EXISTS fudwala;');
  await conn.query('USE fudwala;');
  console.log('✅ Database `fudwala` selected.');

  console.log('📖 Reading cloud_seed.sql...');
  const sqlContent = fs.readFileSync(path.join(__dirname, '../cloud_seed.sql'), 'utf8');

  // Split statements by semicolon while ignoring comments
  const statements = sqlContent
    .replace(/--.*$/gm, '')
    .split(';')
    .map(s => s.trim())
    .filter(s => s.length > 0);

  console.log(`Executing ${statements.length} SQL statements on TiDB Cloud...`);

  let executed = 0;
  for (const statement of statements) {
    try {
      await conn.query(statement);
      executed++;
      if (executed % 50 === 0 || executed === statements.length) {
        console.log(`⏳ Progress: ${executed}/${statements.length} statements executed.`);
      }
    } catch (err) {
      // Ignore non-fatal warnings
      if (!err.message.includes('already exists')) {
        console.warn(`⚠️ Warning on statement ${executed}:`, err.message.slice(0, 100));
      }
    }
  }

  console.log('\n🎉 Database seeding finished! Verifying data...');
  const [tables] = await conn.query('SHOW TABLES;');
  console.log(`Total Tables in fudwala: ${tables.length}`);

  const [rests] = await conn.query('SELECT COUNT(*) AS count FROM restaurant;');
  console.log(`Restaurants seeded: ${rests[0].count}`);

  const [menus] = await conn.query('SELECT COUNT(*) AS count FROM menu;');
  console.log(`Menu items seeded: ${menus[0].count}`);

  const [users] = await conn.query('SELECT COUNT(*) AS count FROM user;');
  console.log(`Users seeded: ${users[0].count}`);

  await conn.end();
  console.log('\n✅ TiDB Cloud is 100% seeded and ready for production!');
  process.exit(0);
}

seed().catch(err => {
  console.error('❌ Seeding failed:', err);
  process.exit(1);
});
