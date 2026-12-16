/**
 * FoodWala Unified Application Configuration & Health Monitor (config.js)
 * 
 * - NO backend calls on page load (prevents red console errors during browsing).
 * - Shared checkBackend() with in-flight promise deduplication and smart caching
 *   (60s cache when healthy, 5m backoff on 404/offline to prevent console spam).
 * - Default to LIVE mode so real customer logins sync across all devices via backend + TiDB.
 * - Explicit offline demo mode via ?mode=mock, ?demo=true, or localStorage.foodwala_force_mock='true'.
 */
(function (window) {
  'use strict';

  const HEALTH_TIMEOUT_MS = 3500;
  const CACHE_TTL_MS = 60000; // 60 seconds when healthy
  const ERROR_BACKOFF_TTL_MS = 300000; // 5 minutes backoff when 404/offline
  const BANNER_ID = 'foodwala-offline-demo-banner';
  const BANNER_TEXT = 'Demo mode: backend offline. Data is stored only in this browser.';

  const isLocalHost = typeof window !== 'undefined' && window.location && 
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
  const isGitHubPages = typeof window !== 'undefined' && window.location && 
    (window.location.hostname.endsWith('github.io') || window.location.hostname.includes('github.io'));

  // Explicit demo/mock mode check:
  // Default to LIVE mode on both localhost and GitHub Pages so customer logins are visible to Admin across devices.
  // Mock mode is ONLY forced when explicitly requested (?mode=mock, ?demo=true, or localStorage flag).
  const urlParams = (typeof window !== 'undefined' && window.location && window.location.search) ? 
    new URLSearchParams(window.location.search) : null;
  const isExplicitDemo = urlParams ? (urlParams.get('mode') === 'mock' || urlParams.get('demo') === 'true') : false;
  const isForcedMock = (typeof localStorage !== 'undefined') && localStorage.getItem('foodwala_force_mock') === 'true';
  const shouldRunMock = isExplicitDemo || isForcedMock;

  window.FOODWALA_CONFIG = {
    MODE: shouldRunMock ? 'mock' : 'live',
    API_BASE_URL: isLocalHost ? 'http://localhost:5000' : 'https://foodwala-backend.onrender.com',
    DEMO_MODE: shouldRunMock,
    IS_GITHUB_PAGES: Boolean(isGitHubPages),
    WHATSAPP_SUPPORT_NUMBER: '918500457005'
  };

  // Backwards-compatible alias for any legacy callers referencing window.FoodWalaConfig
  window.FoodWalaConfig = window.FOODWALA_CONFIG;

  // Explicit demo mode indicator
  window.FOODWALA_IS_DEMO_MODE = shouldRunMock;

  let isDemoMode = shouldRunMock;
  let memoryHealthCache = null; // { isUp: boolean, statusCode: number, timestamp: number, ttlMs: number }
  let inFlightHealthPromise = null; // Deduplicates concurrent /api/health calls
  const statusListeners = [];

  function getHealthUrl() {
    const base = (window.FOODWALA_CONFIG && window.FOODWALA_CONFIG.API_BASE_URL) || 'https://foodwala-backend.onrender.com';
    return base.replace(/\/+$/, '') + '/api/health';
  }

  // Restore cached health status from sessionStorage on startup
  function initFromCache() {
    if (!shouldRunMock) {
      isDemoMode = false;
      window.FOODWALA_IS_DEMO_MODE = false;
      if (window.FOODWALA_CONFIG) {
        window.FOODWALA_CONFIG.MODE = 'live';
        window.FOODWALA_CONFIG.DEMO_MODE = false;
      }
      if (typeof sessionStorage !== 'undefined') {
        try {
          const stored = sessionStorage.getItem('foodwala_backend_health');
          if (stored) {
            const parsed = JSON.parse(stored);
            const now = Date.now();
            const ttl = parsed.ttlMs || (parsed.isUp ? CACHE_TTL_MS : ERROR_BACKOFF_TTL_MS);
            if (parsed && typeof parsed.isUp === 'boolean' && (now - parsed.timestamp < ttl)) {
              memoryHealthCache = parsed;
            }
          }
        } catch (e) {}
      }
      return;
    }

    if (typeof sessionStorage !== 'undefined') {
      try {
        const stored = sessionStorage.getItem('foodwala_backend_health');
        if (stored) {
          const parsed = JSON.parse(stored);
          const now = Date.now();
          const ttl = parsed.ttlMs || (parsed.isUp ? CACHE_TTL_MS : ERROR_BACKOFF_TTL_MS);
          if (parsed && typeof parsed.isUp === 'boolean' && (now - parsed.timestamp < ttl)) {
            memoryHealthCache = parsed;
            return;
          }
        }
      } catch (e) {}
    }
    isDemoMode = true;
    window.FOODWALA_IS_DEMO_MODE = true;
    if (window.FOODWALA_CONFIG) {
      window.FOODWALA_CONFIG.MODE = 'mock';
      window.FOODWALA_CONFIG.DEMO_MODE = true;
    }
  }

  /**
   * One shared checkBackend() function:
   * - Deduplicates concurrent in-flight calls (prevents duplicate 404 console errors)
   * - Checks memory cache and sessionStorage cache (60s OK, 5m backoff on 404/offline)
   * - Does NOT silently switch explicit production mode to mock mode
   */
  async function checkBackend(forceRefresh = false) {
    // Respect explicit mock/demo mode (?mode=mock, ?demo=true, foodwala_force_mock='true')
    if (shouldRunMock) {
      return false;
    }
    const now = Date.now();

    // 1. Check in-memory cache
    if (!forceRefresh && memoryHealthCache) {
      const ttl = memoryHealthCache.ttlMs || (memoryHealthCache.isUp ? CACHE_TTL_MS : ERROR_BACKOFF_TTL_MS);
      if (now - memoryHealthCache.timestamp < ttl) {
        return memoryHealthCache.isUp;
      }
    }

    // 2. Check sessionStorage
    if (!forceRefresh && typeof sessionStorage !== 'undefined') {
      try {
        const stored = sessionStorage.getItem('foodwala_backend_health');
        if (stored) {
          const parsed = JSON.parse(stored);
          if (parsed && typeof parsed.isUp === 'boolean') {
            const ttl = parsed.ttlMs || (parsed.isUp ? CACHE_TTL_MS : ERROR_BACKOFF_TTL_MS);
            if (now - parsed.timestamp < ttl) {
              memoryHealthCache = parsed;
              return parsed.isUp;
            }
          }
        }
      } catch (e) {}
    }

    // 3. Deduplicate concurrent calls
    if (!forceRefresh && inFlightHealthPromise) {
      return await inFlightHealthPromise;
    }

    inFlightHealthPromise = (async () => {
      let isUp = false;
      let statusCode = 0;
      if (typeof fetch !== 'undefined') {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);

        try {
          const res = await fetch(getHealthUrl(), {
            method: 'GET',
            mode: 'cors',
            signal: controller.signal,
            cache: 'no-cache'
          });
          clearTimeout(timeoutId);
          statusCode = res.status;
          isUp = res.ok;
        } catch (err) {
          clearTimeout(timeoutId);
          isUp = false;
        }
      }

      // 4. Save to memory and sessionStorage with longer backoff on 404/offline
      const ttlMs = isUp ? CACHE_TTL_MS : ERROR_BACKOFF_TTL_MS;
      memoryHealthCache = { isUp, statusCode, timestamp: Date.now(), ttlMs };
      if (typeof sessionStorage !== 'undefined') {
        try {
          sessionStorage.setItem('foodwala_backend_health', JSON.stringify(memoryHealthCache));
        } catch (e) {}
      }

      return isUp;
    })();

    try {
      return await inFlightHealthPromise;
    } finally {
      inFlightHealthPromise = null;
    }
  }

  function setMode(demoActive) {
    const active = Boolean(demoActive);
    const changed = (isDemoMode !== active);
    isDemoMode = active;
    window.FOODWALA_IS_DEMO_MODE = active;

    if (window.FOODWALA_CONFIG) {
      window.FOODWALA_CONFIG.MODE = active ? 'mock' : 'live';
      window.FOODWALA_CONFIG.DEMO_MODE = active;
    }

    removeBanner();

    if (active) {
      updateDemoLoginButtons(true);
    } else {
      updateDemoLoginButtons(false);
      cleanUpDemoSessionIfLive();
    }

    if (changed) {
      window.dispatchEvent(new CustomEvent('foodwala:demoModeChanged', { detail: { isDemoMode: active } }));
      statusListeners.forEach(fn => {
        try { fn(active); } catch (e) {}
      });
    }
  }

  function cleanUpDemoSessionIfLive() {
    try {
      const userStr = localStorage.getItem('foodwala_current_user');
      if (userStr) {
        const u = JSON.parse(userStr);
        if (u && (u.isDemo || String(u.userId).startsWith('10'))) {
          localStorage.removeItem('foodwala_current_user');
          window.dispatchEvent(new CustomEvent('foodwala:authChanged', { detail: null }));
          if (window.FoodWalaApp && FoodWalaApp.showToast) {
            FoodWalaApp.showToast('Backend online: demo session closed.', 'info');
          }
        }
      }
    } catch (e) {}
  }

  function renderBanner() {
    removeBanner();
  }

  function removeBanner() {
    if (typeof document === 'undefined') return;
    const banner = document.getElementById(BANNER_ID);
    if (banner) {
      banner.remove();
    }
  }

  function updateDemoLoginButtons(show) {
    if (typeof document === 'undefined') return;
    const demoBox = document.getElementById('demo-logins-container');
    if (demoBox) {
      demoBox.style.display = show ? 'block' : 'none';
    }
  }

  window.FoodWalaHealth = {
    checkBackend: checkBackend,
    checkHealth: checkBackend,
    isDemoMode: function () { return isDemoMode; },
    isExplicitMock: function () { return shouldRunMock; },
    setMode: setMode,
    onStatusChange: function (fn) { statusListeners.push(fn); },
    renderBanner: renderBanner,
    removeBanner: removeBanner
  };

  // Initialize from cache or default (NO network requests on page load)
  initFromCache();

  // Attach DOMContentLoaded handler
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        removeBanner();
        if (isDemoMode) {
          updateDemoLoginButtons(true);
        }
      });
    } else {
      removeBanner();
      if (isDemoMode) {
        updateDemoLoginButtons(true);
      }
    }
  }

})(typeof window !== 'undefined' ? window : this);
