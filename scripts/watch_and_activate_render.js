/**
 * scripts/watch_and_activate_render.js
 * 
 * Automatically monitors Render deployment and switches Meta Webhook
 * as soon as foodwala-backend is healthy.
 */

const https = require('https');
const path = require('path');
const querystring = require('querystring');
try { require('dotenv').config({ path: path.join(__dirname, '../server/.env') }); } catch (e) {}

const RENDER_HEALTH_URL = 'https://foodwala-backend.onrender.com/api/health';
const RENDER_WEBHOOK_URL = 'https://foodwala-backend.onrender.com/api/whatsapp/webhook';
const APP_ID = process.env.WHATSAPP_APP_ID || '4702946809933364';
const APP_SECRET = process.env.WHATSAPP_APP_SECRET || '';
const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || '';

function checkRenderHealth() {
  return new Promise((resolve) => {
    https.get(RENDER_HEALTH_URL, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          if (res.statusCode === 200) {
            const json = JSON.parse(data);
            if (json.status === 'ok') {
              return resolve({ healthy: true, db: json.db, version: json.version, commit: json.commit });
            }
          }
        } catch (e) {}
        resolve({ healthy: false, statusCode: res.statusCode });
      });
    }).on('error', () => {
      resolve({ healthy: false });
    });
  });
}

function updateMetaWebhook() {
  const postData = querystring.stringify({
    object: 'whatsapp_business_account',
    callback_url: RENDER_WEBHOOK_URL,
    verify_token: VERIFY_TOKEN,
    fields: 'messages,message_template_status_update',
    access_token: `${APP_ID}|${APP_SECRET}`
  });

  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'graph.facebook.com',
      path: `/v21.0/${APP_ID}/subscriptions`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(postData)
      }
    }, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          resolve(parsed.success === true);
        } catch (e) {
          resolve(false);
        }
      });
    });

    req.on('error', () => resolve(false));
    req.write(postData);
    req.end();
  });
}

async function main() {
  console.log('👀 [Watcher] Monitoring Render (foodwala-backend.onrender.com)...');
  console.log('   Target endpoint: ' + RENDER_HEALTH_URL);

  let attempts = 0;
  const maxAttempts = 120; // 10 minutes

  while (attempts < maxAttempts) {
    attempts++;
    const health = await checkRenderHealth();

    if (health.healthy) {
      console.log(`\n🎉 [Watcher] Render deployment is LIVE!`);
      console.log(`   Status: 200 OK | DB Connected: ${health.db} | Commit: ${health.commit}`);
      console.log('📡 [Watcher] Automatically switching Meta Webhook to Render Cloud URL...');

      const switched = await updateMetaWebhook();
      if (switched) {
        console.log('\n================================================================');
        console.log('✅ SUCCESS! Meta WhatsApp Webhook permanently switched to Render:');
        console.log(`   ${RENDER_WEBHOOK_URL}`);
        console.log('💤 Zero laptop dependency achieved! You can safely shut down your laptop.');
        console.log('================================================================\n');
        process.exit(0);
      } else {
        console.log('⚠️ [Watcher] Render is up, but Meta subscription update pending. Retrying in 5s...');
      }
    } else {
      process.stdout.write(`⏳ [Watcher] Waiting for Render deploy (attempt ${attempts}/${maxAttempts})...\r`);
    }

    await new Promise(r => setTimeout(r, 5000));
  }

  console.log('\n⌛ [Watcher] Polling timeout reached. Please check Render dashboard.');
  process.exit(1);
}

main();
