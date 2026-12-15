/**
 * scripts/tunnel.js
 * 
 * FoodWala WhatsApp Cloud API Live Tunnel & Auto-Webhook Synchronizer
 * 
 * Features:
 * - Primary provider: Cloudflare Quick Tunnel (cloudflared)
 * - Automatic Fallback: localtunnel with zero-downtime switchover
 * - Exponential backoff on Cloudflare HTTP 429 rate limits (5m -> 10m -> 20m)
 *   to avoid continuous IP blacklisting
 * - Public URL Active Health Watchdog (every 20s probes /api/whatsapp/health)
 *   Detects zombie sockets or 503/Bad Gateway and auto-recycles the tunnel
 * - Atomic Status Reporting via logs/tunnel_status.json (single source of truth)
 * - Programmatic Meta Graph API Subscriptions Auto-Sync with exponential retry
 * - Clean Graceful Shutdown handling on SIGINT/SIGTERM
 */

const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const querystring = require('querystring');

const projectRoot = path.resolve(__dirname, '..');
const logsDir = path.join(projectRoot, 'logs');
const tunnelStatusFile = path.join(logsDir, 'tunnel_status.json');

if (!fs.existsSync(logsDir)) {
  fs.mkdirSync(logsDir, { recursive: true });
}

if (fs.existsSync(path.join(projectRoot, 'server', '.env'))) {
  try {
    require('dotenv').config({ path: path.join(projectRoot, 'server', '.env') });
  } catch (e) {}
}

const PORT = parseInt(process.env.PORT || '5000', 10);
const APP_ID = '4702946809933364';
const APP_SECRET = process.env.WHATSAPP_APP_SECRET || '';
const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || '';

// Locate cloudflared binary
const cloudflaredPaths = [
  'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
  'C:\\Program Files\\cloudflared\\cloudflared.exe',
  'cloudflared'
];

let cloudflaredBin = 'cloudflared';
for (const p of cloudflaredPaths) {
  if (fs.existsSync(p)) {
    cloudflaredBin = p;
    break;
  }
}

// ---------------------------------------------------------------------------
// State Tracking
// ---------------------------------------------------------------------------
let currentProc = null;
let activeLtTunnel = null;
let currentTunnelUrl = null;
let activeProvider = null; // 'cloudflare' | 'localtunnel'
let isMetaSynced = false;
let isShuttingDown = false;

// Cloudflare backoff state
let cloudflareRateLimited = false;
let cloudflareCooldownUntil = 0;
let cloudflareCooldownMs = 5 * 60 * 1000; // Start at 5 minutes
let retryTimer = null;
let healthWatchdogTimer = null;
let consecutiveHealthFailures = 0;

function writeTunnelStatus(healthy = false) {
  const data = {
    url: currentTunnelUrl,
    provider: activeProvider,
    healthy: healthy,
    pid: process.pid,
    metaSynced: isMetaSynced,
    cloudflareRateLimited: cloudflareRateLimited,
    cloudflareCooldownUntil: cloudflareCooldownUntil ? new Date(cloudflareCooldownUntil).toISOString() : null,
    updatedAt: new Date().toISOString()
  };
  try {
    fs.writeFileSync(tunnelStatusFile, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {}
}

// ---------------------------------------------------------------------------
// Meta Graph API Webhook Registration
// ---------------------------------------------------------------------------
async function updateMetaWebhook(tunnelUrl) {
  const webhookUrl = `${tunnelUrl}/api/whatsapp/webhook`;
  const appToken = `${APP_ID}|${APP_SECRET}`;

  console.log(`📡 [Meta Webhook Sync] Registering active tunnel with Meta Cloud API...`);
  console.log(`   Callback URL: ${webhookUrl}`);

  const postData = querystring.stringify({
    object: 'whatsapp_business_account',
    callback_url: webhookUrl,
    verify_token: VERIFY_TOKEN,
    fields: 'messages,message_template_status_update',
    access_token: appToken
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
          if (parsed.success) {
            console.log(`✅ [Meta Webhook Sync] Webhook successfully activated on Meta Cloud API!`);
            isMetaSynced = true;
            writeTunnelStatus(true);
            resolve(true);
          } else {
            console.warn(`⚠️ [Meta Webhook Sync] Response:`, data);
            resolve(false);
          }
        } catch (e) {
          console.warn(`⚠️ [Meta Webhook Sync] Response parse error:`, data);
          resolve(false);
        }
      });
    });

    req.on('error', err => {
      console.error(`❌ [Meta Webhook Sync Error]:`, err.message);
      resolve(false);
    });

    req.write(postData);
    req.end();
  });
}

async function syncMetaWebhookWithRetry(tunnelUrl, maxRetries = 5) {
  // Give DNS initial propagation buffer
  await new Promise(r => setTimeout(r, 2000));
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (isShuttingDown) return false;
    console.log(`📡 [Meta Webhook Sync] Attempt ${attempt}/${maxRetries} to sync webhook...`);
    const success = await updateMetaWebhook(tunnelUrl);
    if (success) {
      return true;
    }
    if (attempt < maxRetries) {
      console.log(`⏳ Waiting 3s before retry...`);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Health Probe on Public URL
// ---------------------------------------------------------------------------
async function probePublicUrl(url) {
  if (!url) return false;
  return new Promise((resolve) => {
    try {
      const u = new URL(url + '/api/whatsapp/health');
      const client = u.protocol === 'https:' ? https : http;
      const req = client.get(u.href, {
        headers: {
          'bypass-tunnel-reminder': '1',
          'User-Agent': 'FoodWala-HealthWatchdog/1.0'
        },
        timeout: 6000
      }, (res) => {
        let raw = '';
        res.on('data', chunk => raw += chunk);
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              const parsed = JSON.parse(raw);
              resolve(parsed && parsed.success === true);
            } catch (e) {
              resolve(true); // Non-JSON 200 is still considered reachable
            }
          } else {
            resolve(false);
          }
        });
      });

      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
    } catch (e) {
      resolve(false);
    }
  });
}

// ---------------------------------------------------------------------------
// Active Tunnel Watchdog (Recycles Zombie / Dead Tunnels)
// ---------------------------------------------------------------------------
function startHealthWatchdog() {
  if (healthWatchdogTimer) clearInterval(healthWatchdogTimer);

  healthWatchdogTimer = setInterval(async () => {
    if (isShuttingDown || !currentTunnelUrl) return;

    const isAlive = await probePublicUrl(currentTunnelUrl);
    if (isAlive) {
      consecutiveHealthFailures = 0;
      writeTunnelStatus(true);
    } else {
      consecutiveHealthFailures++;
      console.warn(`⚠️ [Tunnel Watchdog] Public health probe failed (${consecutiveHealthFailures}/2) for ${currentTunnelUrl}`);
      writeTunnelStatus(false);

      if (consecutiveHealthFailures >= 2) {
        console.error(`🚨 [Tunnel Watchdog] Active tunnel is UNRESPONSIVE (503/timeout). Recycling tunnel...`);
        consecutiveHealthFailures = 0;
        recycleActiveTunnel();
      }
    }
  }, 20000);
}

function recycleActiveTunnel() {
  if (activeLtTunnel) {
    try { activeLtTunnel.close(); } catch (e) {}
    activeLtTunnel = null;
  }
  if (currentProc && currentProc.pid) {
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /F /T /PID ${currentProc.pid} >nul 2>nul`);
      } else {
        currentProc.kill('SIGTERM');
      }
    } catch (e) {}
    currentProc = null;
  }
  currentTunnelUrl = null;
  activeProvider = null;
  writeTunnelStatus(false);

  // Trigger immediate dispatch
  dispatchTunnel();
}

// ---------------------------------------------------------------------------
// Tunnel Dispatcher: Cloudflare vs Localtunnel Fallback
// ---------------------------------------------------------------------------
async function startLocaltunnelFallback() {
  if (isShuttingDown) return;
  if (activeLtTunnel && currentTunnelUrl) {
    const alive = await probePublicUrl(currentTunnelUrl);
    if (alive) {
      console.log(`[Tunnel Fallback] Existing localtunnel is healthy: ${currentTunnelUrl}`);
      return;
    }
    try { activeLtTunnel.close(); } catch (e) {}
    activeLtTunnel = null;
  }

  console.log(`\n🔄 [Tunnel Fallback] Activating localtunnel fallback...`);
  try {
    const localtunnel = require('localtunnel');
    const lt = await localtunnel({ port: PORT });

    if (lt && lt.url) {
      activeLtTunnel = lt;
      currentTunnelUrl = lt.url;
      activeProvider = 'localtunnel';
      consecutiveHealthFailures = 0;

      console.log(`\n================================================================`);
      console.log(`🌐 LIVE PUBLIC TUNNEL CREATED (via localtunnel):`);
      console.log(`   ${currentTunnelUrl}`);
      console.log(`   Local Port: ${PORT}`);
      console.log(`================================================================\n`);

      writeTunnelStatus(true);
      syncMetaWebhookWithRetry(currentTunnelUrl).catch(console.error);

      lt.on('close', () => {
        console.log('[localtunnel] Tunnel socket closed.');
        activeLtTunnel = null;
        if (activeProvider === 'localtunnel' && !isShuttingDown) {
          clearTimeout(retryTimer);
          retryTimer = setTimeout(dispatchTunnel, 3000);
        }
      });

      lt.on('error', (err) => {
        console.warn('[localtunnel] Error:', err.message);
        activeLtTunnel = null;
        if (activeProvider === 'localtunnel' && !isShuttingDown) {
          clearTimeout(retryTimer);
          retryTimer = setTimeout(dispatchTunnel, 3000);
        }
      });
    } else {
      throw new Error('localtunnel did not return a valid URL.');
    }
  } catch (err) {
    console.warn(`[-] [localtunnel fallback error]:`, err.message);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(dispatchTunnel, 10000);
  }
}

function startCloudflareTunnel() {
  if (isShuttingDown || currentProc) return;

  if (process.platform === 'win32') {
    try {
      execSync('taskkill /F /IM cloudflared.exe >nul 2>nul');
    } catch (e) {}
  }

  console.log(`🚀 Starting Cloudflare Tunnel for localhost:${PORT}...`);
  console.log(`   Binary: ${cloudflaredBin}`);

  let isRateLimitedThisRun = false;

  currentProc = spawn(cloudflaredBin, ['tunnel', '--url', `http://localhost:${PORT}`], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const proc = currentProc;

  function handleOutput(data) {
    const str = data.toString();
    const match = str.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (match && match[0] !== currentTunnelUrl) {
      currentTunnelUrl = match[0];
      activeProvider = 'cloudflare';
      cloudflareRateLimited = false;
      cloudflareCooldownUntil = 0;
      cloudflareCooldownMs = 5 * 60 * 1000; // Reset backoff on success
      consecutiveHealthFailures = 0;

      // Close localtunnel if active
      if (activeLtTunnel) {
        try { activeLtTunnel.close(); } catch (e) {}
        activeLtTunnel = null;
      }

      console.log(`\n================================================================`);
      console.log(`🌐 LIVE PUBLIC TUNNEL CREATED (via Cloudflare):`);
      console.log(`   ${currentTunnelUrl}`);
      console.log(`   Local Port: ${PORT}`);
      console.log(`================================================================\n`);

      writeTunnelStatus(true);
      syncMetaWebhookWithRetry(currentTunnelUrl).catch(console.error);
    } else if (str.includes('429') || str.includes('status 429')) {
      isRateLimitedThisRun = true;
      cloudflareRateLimited = true;
      cloudflareCooldownUntil = Date.now() + cloudflareCooldownMs;
      console.warn(`⚠️ [Cloudflare Tunnel] Status 429 Rate Limit on trycloudflare.com.`);
      console.warn(`   Cooling down for ${Math.round(cloudflareCooldownMs / 60000)} minutes to allow IP quota reset.`);
      // Exponential backoff up to 30 mins
      cloudflareCooldownMs = Math.min(cloudflareCooldownMs * 2, 30 * 60 * 1000);
      writeTunnelStatus(false);
    } else if (str.includes('ERR') || str.includes('failed') || str.includes('INF')) {
      const clean = str.trim().split('\n').map(l => `   [cloudflared] ${l}`).join('\n');
      console.log(clean);
    }
  }

  proc.stdout.on('data', handleOutput);
  proc.stderr.on('data', handleOutput);

  proc.on('close', code => {
    currentProc = null;

    if (isShuttingDown) return;

    if (isRateLimitedThisRun || cloudflareRateLimited) {
      console.log(`[Cloudflare Tunnel] Rate limited. Engaging localtunnel fallback immediately...`);
      startLocaltunnelFallback();

      // Schedule next Cloudflare check only after cooldown completes
      const waitMs = Math.max(cloudflareCooldownUntil - Date.now(), 60000);
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        if (!isShuttingDown) {
          console.log(`[Cloudflare Cooldown] Cooldown finished. Attempting Cloudflare Tunnel reconnect...`);
          startCloudflareTunnel();
        }
      }, waitMs);
    } else {
      console.log(`[Cloudflare Tunnel] Process exited with code ${code}. Reconnecting in 5s...`);
      clearTimeout(retryTimer);
      retryTimer = setTimeout(dispatchTunnel, 5000);
    }
  });

  proc.on('error', err => {
    console.error(`[Cloudflare Tunnel Error]:`, err.message);
    currentProc = null;
    if (!isShuttingDown) {
      startLocaltunnelFallback();
    }
  });
}

function dispatchTunnel() {
  if (isShuttingDown) return;

  const now = Date.now();
  if (cloudflareRateLimited && now < cloudflareCooldownUntil) {
    // Cloudflare is in cooldown; run localtunnel
    if (!activeLtTunnel) {
      startLocaltunnelFallback();
    }
  } else {
    // Try Cloudflare
    startCloudflareTunnel();
  }
}

// ---------------------------------------------------------------------------
// Cleanup & Shutdown
// ---------------------------------------------------------------------------
function cleanup() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  clearTimeout(retryTimer);
  if (healthWatchdogTimer) clearInterval(healthWatchdogTimer);

  if (currentProc && currentProc.pid) {
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /F /T /PID ${currentProc.pid} >nul 2>nul`);
      } else {
        currentProc.kill('SIGTERM');
      }
    } catch (e) {}
    currentProc = null;
  }

  if (activeLtTunnel) {
    try { activeLtTunnel.close(); } catch (e) {}
    activeLtTunnel = null;
  }

  try {
    if (fs.existsSync(tunnelStatusFile)) {
      const data = {
        url: null,
        provider: null,
        healthy: false,
        pid: null,
        updatedAt: new Date().toISOString()
      };
      fs.writeFileSync(tunnelStatusFile, JSON.stringify(data, null, 2), 'utf8');
    }
  } catch (e) {}
}

process.on('SIGINT', () => { cleanup(); process.exit(0); });
process.on('SIGTERM', () => { cleanup(); process.exit(0); });
process.on('exit', () => { cleanup(); });

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
dispatchTunnel();
startHealthWatchdog();
