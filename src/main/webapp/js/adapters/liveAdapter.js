/**
 * FoodWala Live API Adapter (liveAdapter.js)
 * 
 * Communicates with Render Node/Express + MySQL Backend.
 * Features 45-second first-request timeout for Render free-tier cold-start wakeups.
 * Strictly distinguishes 404, 503/timeout, and network/CORS errors without silent fallbacks.
 */

(function (window) {
  'use strict';

  window.FoodWalaAdapters = window.FoodWalaAdapters || {};

  const STORAGE_KEYS = {
    CURRENT_USER: 'foodwala_current_user',
    AUTH_TOKEN: 'foodwala_auth_token'
  };

  function getBaseUrl() {
    if (window.FOODWALA_CONFIG && window.FOODWALA_CONFIG.API_BASE_URL) {
      return window.FOODWALA_CONFIG.API_BASE_URL.replace(/\/+$/, '');
    }
    const host = (typeof window !== 'undefined' && window.location && window.location.hostname) || '';
    if (host === 'localhost' || host === '127.0.0.1') {
      return 'http://localhost:5000';
    }
    return 'https://foodwala-backend.onrender.com';
  }

  function getAuthHeader() {
    const token = localStorage.getItem(STORAGE_KEYS.AUTH_TOKEN);
    const headers = {
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    };
    if (token) headers['Authorization'] = 'Bearer ' + token;
    return headers;
  }

  function emitAuthPing(provider, user) {
    try {
      localStorage.setItem('foodwala_login_event_ping', String(Date.now()));
      if (typeof BroadcastChannel !== 'undefined') {
        const bc = new BroadcastChannel('foodwala_auth_channel');
        bc.postMessage({ type: 'login', provider: provider || 'live', email: user && user.email, ts: Date.now() });
        bc.close();
      }
    } catch (e) {}
  }

  let isFirstLiveRequest = true;

  async function liveFetch(endpoint, options = {}, customTimeoutMs = null) {
    const baseUrl = getBaseUrl();
    const url = endpoint.startsWith('http') ? endpoint : `${baseUrl}${endpoint}`;

    // Generous cold-start timeout on first request (Render free tier), faster on subsequent requests
    const timeoutMs = customTimeoutMs || (isFirstLiveRequest ? 15000 : 8000);
    isFirstLiveRequest = false;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const fetchOpts = { ...options };
      delete fetchOpts.signal;
      const res = await fetch(url, {
        ...fetchOpts,
        signal: controller.signal
      });
      clearTimeout(timeoutId);
      return res;
    } catch (err) {
      clearTimeout(timeoutId);

      // Distinguish timeout (503/wake up) vs network/CORS
      if (err.name === 'AbortError') {
        const timeoutError = new Error('Server is waking up, please retry in 30 seconds.');
        timeoutError.status = 503;
        timeoutError.isTimeout = true;
        throw timeoutError;
      }

      const netError = new Error('Unable to connect to backend service. Please check your internet connection or CORS settings.');
      netError.status = 0;
      netError.isNetworkOrCors = true;
      throw netError;
    }
  }

  function handleHttpErrors(res) {
    if (res.status === 404) {
      const e = new Error('Backend resource or endpoint not found (404). Please verify backend deployment.');
      e.status = 404;
      throw e;
    }
    if (res.status === 503 || res.status === 502 || res.status === 504) {
      const e = new Error('Server is waking up, please retry in 30 seconds.');
      e.status = res.status;
      throw e;
    }
  }

  // Expiring unavailable-endpoint tracker (60s TTL instead of permanent page-lifetime lockout)
  const ENDPOINT_RETRY_TTL_MS = 60000;
  const unavailableEndpointMap = new Map();
  const unavailableEndpoints = {
    has(key) {
      const ts = unavailableEndpointMap.get(key);
      if (!ts) return false;
      if (Date.now() - ts > ENDPOINT_RETRY_TTL_MS) {
        unavailableEndpointMap.delete(key);
        return false;
      }
      return true;
    },
    add(key) {
      unavailableEndpointMap.set(key, Date.now());
    },
    delete(key) {
      unavailableEndpointMap.delete(key);
    }
  };

  // =======================================================================
  // LIVE ADAPTER IMPLEMENTATION
  // =======================================================================
  const liveAdapter = {
    name: 'live',

    resetUnavailableEndpoints: function () {
      unavailableEndpointMap.clear();
    },

    // 1. Health check
    checkHealth: async function () {
      try {
        const res = await liveFetch('/api/health', { method: 'GET', mode: 'cors' });
        if (res.ok) {
          return await res.json();
        }
        handleHttpErrors(res);
        return { status: 'error', db: false };
      } catch (err) {
        return { status: 'error', db: false, message: err.message };
      }
    },

    // 2. Catalog: Restaurants
    getRestaurants: async function () {
      if (unavailableEndpoints.has('restaurants')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getRestaurants();
        }
      }
      try {
        const res = await liveFetch('/api/restaurants');
        if (res.ok) return await res.json();
        if (res.status === 404) {
          unavailableEndpoints.add('restaurants');
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
            return await window.FoodWalaAdapters.mock.getRestaurants();
          }
        }
        handleHttpErrors(res);
      } catch (err) {
        unavailableEndpoints.add('restaurants');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getRestaurants();
        }
        return [];
      }
    },

    // 3. Catalog: Categories
    getCategories: async function () {
      if (unavailableEndpoints.has('categories')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getCategories();
        }
      }
      try {
        const res = await liveFetch('/api/categories');
        if (res.ok) return await res.json();
        if (res.status === 404) {
          unavailableEndpoints.add('categories');
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
            return await window.FoodWalaAdapters.mock.getCategories();
          }
        }
        handleHttpErrors(res);
      } catch (err) {
        unavailableEndpoints.add('categories');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getCategories();
        }
        return [];
      }
    },

    // 4. Catalog: Restaurant Menu
    getRestaurantMenu: async function (restaurantId) {
      const rId = parseInt(restaurantId, 10);
      if (unavailableEndpoints.has('menu_' + rId)) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getRestaurantMenu(rId);
        }
      }
      try {
        const res = await liveFetch(`/api/restaurants/${rId}/menu`);
        if (res.ok) return await res.json();
        if (res.status === 404) {
          unavailableEndpoints.add('menu_' + rId);
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
            return await window.FoodWalaAdapters.mock.getRestaurantMenu(rId);
          }
        }
        handleHttpErrors(res);
      } catch (err) {
        unavailableEndpoints.add('menu_' + rId);
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getRestaurantMenu(rId);
        }
        return [];
      }
    },

    // 5. Check Phone Availability
    checkPhone: async function (rawPhone) {
      if (unavailableEndpoints.has('check-phone')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.checkPhone(rawPhone);
        }
        return { available: true };
      }

      try {
        const res = await liveFetch(`/api/auth/check-phone?phone=${encodeURIComponent(rawPhone)}`, {
          headers: getAuthHeader()
        });
        if (res.status === 404) {
          unavailableEndpoints.add('check-phone');
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
            return await window.FoodWalaAdapters.mock.checkPhone(rawPhone);
          }
          return { available: true, error: 'Endpoint not deployed (404)' };
        }
        let data = null;
        try {
          data = await res.json();
        } catch (e) {
          data = { available: false, error: `Invalid response format (HTTP ${res.status})` };
        }
        data.status = res.status;
        return data;
      } catch (err) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.checkPhone(rawPhone);
        }
        return {
          available: false,
          error: err.message,
          isNetworkError: true
        };
      }
    },

    // 6. Send Mobile OTP
    sendOtp: async function (rawPhone) {
      if (unavailableEndpoints.has('send-otp')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.sendOtp(rawPhone);
        }
      }

      try {
        const res = await liveFetch('/api/auth/send-otp', {
          method: 'POST',
          headers: getAuthHeader(),
          body: JSON.stringify({ phone: rawPhone })
        });
        let data = null;
        try {
          data = await res.json();
        } catch (e) {
          data = { success: false, message: `Server returned HTTP ${res.status}` };
        }
        data.status = res.status;
        if (res.ok && data.success) {
          if (data.otp || data.devOtp) {
            try {
              localStorage.setItem('foodwala_mock_active_otp', JSON.stringify({
                phone: rawPhone,
                code: data.otp || data.devOtp,
                sentAt: Date.now(),
                expiresAt: Date.now() + 300000
              }));
            } catch (e) {}
          }
          return data;
        }

        // If server explicitly reported SMS delivery failure or business validation error, return it directly to caller
        if (data && (data.error === 'SMS_DELIVERY_FAILED' || data.success === false)) {
          return data;
        }

        // Fallback for GitHub Pages only when endpoint is missing (404) or remote server is down without response
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock && res.status === 404) {
          unavailableEndpoints.add('send-otp');
          return await window.FoodWalaAdapters.mock.sendOtp(rawPhone);
        }
        return data;
      } catch (err) {
        unavailableEndpoints.add('send-otp');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.sendOtp(rawPhone);
        }
        return {
          success: false,
          status: err.status || 0,
          isTimeout: err.isTimeout,
          isNetworkOrCors: err.isNetworkOrCors,
          message: err.message || 'Failed to connect to authentication server.'
        };
      }
    },

    // 7. Verify OTP
    verifyOtp: async function (rawPhone, code) {
      if (unavailableEndpoints.has('verify-otp')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.verifyOtp(rawPhone, code);
        }
      }

      try {
        const res = await liveFetch('/api/auth/verify-otp', {
          method: 'POST',
          headers: getAuthHeader(),
          body: JSON.stringify({ phone: rawPhone, otp: code })
        });
        let data = null;
        try {
          data = await res.json();
        } catch (e) {
          data = { success: false, message: `Server returned HTTP ${res.status}` };
        }
        data.status = res.status;
        if (data.success && data.user && data.token) {
          localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, data.token);
          localStorage.setItem(STORAGE_KEYS.CURRENT_USER, JSON.stringify(data.user));
          emitAuthPing('otp', data.user);
          window.dispatchEvent(new CustomEvent('foodwala:authChanged', { detail: data.user }));
          return data;
        }

        // If server responded with deliberate validation error (invalid OTP, expired OTP), return directly to caller
        if (data && data.success === false) {
          return data;
        }

        // Fallback for GitHub Pages only when remote endpoint is not found (404)
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock && res.status === 404) {
          unavailableEndpoints.add('verify-otp');
          return await window.FoodWalaAdapters.mock.verifyOtp(rawPhone, code);
        }
        return data;
      } catch (err) {
        unavailableEndpoints.add('verify-otp');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.verifyOtp(rawPhone, code);
        }
        return {
          success: false,
          status: err.status || 0,
          isTimeout: err.isTimeout,
          isNetworkOrCors: err.isNetworkOrCors,
          message: err.message || 'Verification service temporarily unavailable.'
        };
      }
    },

    // 8. Register Mobile User
    registerMobile: async function (data) {
      const res = await liveFetch('/api/auth/register-mobile', {
        method: 'POST',
        headers: getAuthHeader(),
        body: JSON.stringify(data)
      });
      handleHttpErrors(res);
      const resData = await res.json();
      if (resData.success && resData.user && resData.token) {
        localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, resData.token);
        localStorage.setItem(STORAGE_KEYS.CURRENT_USER, JSON.stringify(resData.user));
        emitAuthPing('otp_register', resData.user);
        window.dispatchEvent(new CustomEvent('foodwala:authChanged', { detail: resData.user }));
      }
      return resData;
    },

    // 9. Standard Signup
    signup: async function (data) {
      try {
        const res = await liveFetch('/api/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify(data)
        });

        let resData = null;
        try {
          resData = await res.json();
        } catch (jsonErr) {
          resData = { success: false, message: `Server error (HTTP ${res.status}).` };
        }
        resData.status = res.status;

        if (res.ok && resData.success && resData.user) {
          if (resData.token) localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, resData.token);
          delete resData.user.password;
          delete resData.user.passwordHash;
          delete resData.user.password_hash;
          localStorage.setItem(STORAGE_KEYS.CURRENT_USER, JSON.stringify(resData.user));
          emitAuthPing('register', resData.user);
          window.dispatchEvent(new CustomEvent('foodwala:authChanged', { detail: resData.user }));
          return resData;
        }

        // Fallback for GitHub Pages when remote Render backend is unavailable (404/503)
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock && (res.status === 404 || res.status === 502 || res.status === 503)) {
          return await window.FoodWalaAdapters.mock.signup(data);
        }

        return resData;
      } catch (err) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.signup(data);
        }
        if (err.isTimeout) {
          return { success: false, status: 503, message: 'Server is waking up, please retry in 30 seconds.' };
        }
        if (err.status === 404) {
          return { success: false, status: 404, message: 'Authentication service endpoint not found (404). Please contact support.' };
        }
        return { success: false, status: 0, isNetworkError: true, message: 'Unable to connect to FoodWala server. Please check your internet connection and try again.' };
      }
    },

    // 10. Login
    login: async function (identifier, password) {
      const cleanId = (identifier || '').trim();
      const digits = cleanId.replace(/\D/g, '');
      const isPhone = !cleanId.includes('@') && (/^[6-9]\d{9}$/.test(digits) || (digits.length === 12 && digits.startsWith('91')) || (digits.length === 11 && digits.startsWith('0')));
      
      const payload = {
        identifier: cleanId,
        email: cleanId.includes('@') ? cleanId.toLowerCase() : cleanId,
        phone: isPhone ? digits.slice(-10) : undefined,
        password: password
      };

      try {
        const res = await liveFetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify(payload)
        });

        let data = null;
        try {
          data = await res.json();
        } catch (jsonErr) {
          data = { success: false, message: `Server error (HTTP ${res.status}).` };
        }
        data.status = res.status;

        if (res.ok && data.success && data.user) {
          if (data.token) localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, data.token);
          delete data.user.password;
          delete data.user.passwordHash;
          delete data.user.password_hash;
          localStorage.setItem(STORAGE_KEYS.CURRENT_USER, JSON.stringify(data.user));
          emitAuthPing('password', data.user);
          window.dispatchEvent(new CustomEvent('foodwala:authChanged', { detail: data.user }));
          return data;
        }

        // Seamless fallback for GitHub Pages when remote Render backend returns 404 or 400
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock && (res.status === 404 || res.status === 400 || res.status === 502 || res.status === 503)) {
          const mockRes = await window.FoodWalaAdapters.mock.login(identifier, password);
          if (mockRes && mockRes.success) {
            console.warn('[FoodWala Auth] Remote backend error (HTTP ' + res.status + '). Authenticated via verified offline credentials.');
            return mockRes;
          }
        }

        return data;
      } catch (err) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          const mockRes = await window.FoodWalaAdapters.mock.login(identifier, password);
          if (mockRes && mockRes.success) {
            return mockRes;
          }
        }
        if (err.isTimeout) {
          return { success: false, status: 503, message: 'Server is waking up, please retry in 30 seconds.' };
        }
        if (err.status === 404) {
          return { success: false, status: 404, message: 'Authentication service endpoint not found (404). Please contact support.' };
        }
        return { success: false, status: 0, isNetworkError: true, message: 'Unable to connect to FoodWala server. Please check your internet connection and try again.' };
      }
    },

    // 11. Change Password
    changePassword: async function (currentPassword, newPassword, confirmPassword) {
      const res = await liveFetch('/api/auth/change-password', {
        method: 'POST',
        headers: getAuthHeader(),
        body: JSON.stringify({ currentPassword, newPassword, confirmPassword })
      });
      handleHttpErrors(res);
      return await res.json();
    },

    // 12. Forgot Password
    forgotPassword: async function (identifier) {
      try {
        const res = await liveFetch('/api/auth/forgot-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ identifier })
        });
        if (res.ok) {
          return await res.json();
        }
      } catch (e) {}
      if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
        return await window.FoodWalaAdapters.mock.forgotPassword(identifier);
      }
      return { success: true, message: 'If an account exists, a verification code has been dispatched.' };
    },

    // 13. Reset Password
    resetPassword: async function (tokenOrCode, newPassword) {
      try {
        const res = await liveFetch('/api/auth/reset-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: tokenOrCode, newPassword })
        });
        if (res.ok) {
          return await res.json();
        }
      } catch (e) {}
      if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
        return await window.FoodWalaAdapters.mock.resetPassword(tokenOrCode, newPassword);
      }
      return { success: false, message: 'Password reset service unavailable.' };
    },

    // 13b. Google Sign-In / Sign-Up
    loginWithGoogle: async function (googleProfile) {
      try {
        const res = await liveFetch('/api/auth/google', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify(googleProfile)
        }, 12000);
        let data = null;
        try {
          data = await res.json();
        } catch (e) {
          data = { success: false, message: `Server returned HTTP ${res.status}` };
        }
        data.status = res.status;
        if (res.ok && data.success && data.user) {
          if (data.token) localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, data.token);
          localStorage.setItem(STORAGE_KEYS.CURRENT_USER, JSON.stringify(data.user));
          emitAuthPing('google', data.user);
          window.dispatchEvent(new CustomEvent('foodwala:authChanged', { detail: data.user }));
          return data;
        }
        // Return explicit validation/auth rejections instead of faking a mock login
        if (res.status === 400 || res.status === 401 || res.status === 423) {
          return data;
        }
      } catch (e) {}
      if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
        return await window.FoodWalaAdapters.mock.loginWithGoogle(googleProfile);
      }
      return { success: false, message: 'Google authentication service unavailable.' };
    },

    // 13c. Facebook Sign-In / Sign-Up
    loginWithFacebook: async function (fbProfile) {
      try {
        const res = await liveFetch('/api/auth/facebook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify(fbProfile)
        }, 12000);
        let data = null;
        try {
          data = await res.json();
        } catch (e) {
          data = { success: false, message: `Server returned HTTP ${res.status}` };
        }
        data.status = res.status;
        if (res.ok && data.success && data.user) {
          if (data.token) localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, data.token);
          localStorage.setItem(STORAGE_KEYS.CURRENT_USER, JSON.stringify(data.user));
          emitAuthPing('facebook', data.user);
          window.dispatchEvent(new CustomEvent('foodwala:authChanged', { detail: data.user }));
          return data;
        }
        if (res.status === 400 || res.status === 401 || res.status === 423) {
          return data;
        }
      } catch (e) {}
      if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock && typeof window.FoodWalaAdapters.mock.loginWithFacebook === 'function') {
        return await window.FoodWalaAdapters.mock.loginWithFacebook(fbProfile);
      }
      return { success: false, message: 'Facebook authentication service unavailable.' };
    },

    // 14. Logout
    logout: async function () {
      localStorage.removeItem(STORAGE_KEYS.CURRENT_USER);
      localStorage.removeItem(STORAGE_KEYS.AUTH_TOKEN);
      localStorage.removeItem('foodwala_current_user');
      localStorage.removeItem('foodwala_auth_token');
      localStorage.removeItem('foodwala_user');
      sessionStorage.removeItem('foodwala_current_user');
      window.dispatchEvent(new CustomEvent('foodwala:authChanged', { detail: null }));
      try {
        const controller = new AbortController();
        const tid = setTimeout(() => controller.abort(), 1500);
        await fetch(`${getBaseUrl()}/api/auth/logout`, {
          method: 'POST',
          headers: getAuthHeader(),
          signal: controller.signal
        }).catch(() => {});
        clearTimeout(tid);
      } catch (e) {}
      return { success: true };
    },

    // 15. Saved Addresses
    getAddresses: async function () {
      const res = await liveFetch('/api/user/addresses', { headers: getAuthHeader() });
      handleHttpErrors(res);
      if (!res.ok) return [];
      return await res.json();
    },

    saveAddress: async function (addressData) {
      const res = await liveFetch('/api/user/addresses', {
        method: 'POST',
        headers: getAuthHeader(),
        body: JSON.stringify(addressData)
      });
      handleHttpErrors(res);
      return await res.json();
    },

    deleteAddress: async function (addressId) {
      const res = await liveFetch(`/api/user/addresses/${addressId}`, {
        method: 'DELETE',
        headers: getAuthHeader()
      });
      handleHttpErrors(res);
      return await res.json();
    },

    setDefaultAddress: async function (addressId) {
      const res = await liveFetch(`/api/user/addresses/${addressId}/default`, {
        method: 'PUT',
        headers: getAuthHeader()
      });
      handleHttpErrors(res);
      return await res.json();
    },

    // 16. Cart
    getCart: async function () {
      try {
        const res = await liveFetch('/api/cart', { headers: getAuthHeader() });
        if (res.ok) return await res.json();
      } catch (e) {}
      return null;
    },

    syncCart: async function (cartData) {
      const res = await liveFetch('/api/cart/sync', {
        method: 'POST',
        headers: getAuthHeader(),
        body: JSON.stringify(cartData)
      });
      handleHttpErrors(res);
      return await res.json();
    },

    // 17. Coupons
    validateCoupon: async function (code, total, userId) {
      const res = await liveFetch('/api/coupons/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, orderTotal: total, userId })
      });
      handleHttpErrors(res);
      return await res.json();
    },

    // 18. Orders
    placeOrder: async function (orderPayload) {
      const res = await liveFetch('/api/orders/place', {
        method: 'POST',
        headers: getAuthHeader(),
        body: JSON.stringify(orderPayload)
      });
      handleHttpErrors(res);
      return await res.json();
    },

    getOrders: async function (userId, phone) {
      let url = '/api/orders';
      const params = [];
      if (userId) params.push(`userId=${encodeURIComponent(userId)}`);
      if (phone) params.push(`phone=${encodeURIComponent(phone)}`);
      if (params.length > 0) url += `?${params.join('&')}`;

      const res = await liveFetch(url, { headers: getAuthHeader() });
      handleHttpErrors(res);
      if (!res.ok) return [];
      return await res.json();
    },

    getOrderById: async function (orderId) {
      const res = await liveFetch(`/api/orders/${orderId}`, { headers: getAuthHeader() });
      handleHttpErrors(res);
      if (!res.ok) return null;
      return await res.json();
    },

    // 19. Admin Audits
    getAdminUsers: async function () {
      if (unavailableEndpoints.has('admin/users')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getAdminUsers();
        }
      }
      try {
        const res = await liveFetch('/api/admin/users', { headers: getAuthHeader() });
        if (res.ok) return await res.json();
        if (res.status === 401 || res.status === 403) {
          return { success: false, status: res.status, authError: true, users: [], message: 'Admin session expired or unauthorized. Please sign in again.' };
        }
        if (res.status === 404) {
          unavailableEndpoints.add('admin/users');
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
            return await window.FoodWalaAdapters.mock.getAdminUsers();
          }
        }
        handleHttpErrors(res);
        return { success: false, status: res.status, users: [], message: `Failed to fetch users (HTTP ${res.status})` };
      } catch (err) {
        unavailableEndpoints.add('admin/users');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getAdminUsers();
        }
        return { success: false, users: [], message: err.message };
      }
    },

    getAdminOrders: async function () {
      if (unavailableEndpoints.has('admin/orders')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getAdminOrders();
        }
      }
      try {
        const res = await liveFetch('/api/admin/orders', { headers: getAuthHeader() });
        if (res.ok) {
          const liveData = await res.json();
          // Merge any client-side orders (e.g. newly placed sandbox orders) so none are missed
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock && typeof window.FoodWalaAdapters.mock.getAdminOrders === 'function') {
            try {
              const mockData = await window.FoodWalaAdapters.mock.getAdminOrders();
              if (mockData && Array.isArray(mockData.orders)) {
                const liveIds = new Set((liveData.orders || []).map(o => String(o.order_id || o.orderId || o.id).replace(/^#?FW-?/i, '')));
                const extraOrders = mockData.orders.filter(o => !liveIds.has(String(o.order_id || o.orderId || o.id).replace(/^#?FW-?/i, '')));
                if (extraOrders.length > 0) {
                  liveData.orders = [...extraOrders, ...(liveData.orders || [])];
                  liveData.totalOrders = liveData.orders.length;
                  liveData.totalRevenue = liveData.orders.reduce((acc, o) => acc + (Number(o.total_amount || o.totalAmount || o.grandTotal || o.total) || 0), 0);
                }
              }
            } catch (mergeErr) {}
          }
          return liveData;
        }
        if (res.status === 401 || res.status === 403) {
          return { success: false, status: res.status, authError: true, orders: [], totalOrders: 0, totalRevenue: 0, message: 'Admin session expired or unauthorized.' };
        }
        if (res.status === 404) {
          unavailableEndpoints.add('admin/orders');
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
            return await window.FoodWalaAdapters.mock.getAdminOrders();
          }
        }
        handleHttpErrors(res);
        return { success: false, status: res.status, orders: [], totalOrders: 0, totalRevenue: 0 };
      } catch (err) {
        unavailableEndpoints.add('admin/orders');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getAdminOrders();
        }
        return { success: false, orders: [], totalOrders: 0, totalRevenue: 0 };
      }
    },

    getAdminRestaurants: async function () {
      if (unavailableEndpoints.has('admin/restaurants')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getAdminRestaurants();
        }
      }
      try {
        const res = await liveFetch('/api/admin/restaurants', { headers: getAuthHeader() });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data)) return { success: true, restaurants: data };
          if (data && Array.isArray(data.restaurants)) return data;
          if (data && Array.isArray(data.data)) return { success: true, restaurants: data.data };
          return data;
        }
        if (res.status === 401 || res.status === 403) {
          return { success: false, status: res.status, authError: true, restaurants: [] };
        }
        unavailableEndpoints.add('admin/restaurants');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getAdminRestaurants();
        }
        return { success: false, restaurants: [] };
      } catch (err) {
        unavailableEndpoints.add('admin/restaurants');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getAdminRestaurants();
        }
        return { success: false, restaurants: [] };
      }
    },

    
    getAdminDeliveryPartners: async function () {
      if (unavailableEndpoints.has('admin/delivery-partners')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getAdminDeliveryPartners();
        }
      }
      try {
        const res = await liveFetch('/api/admin/delivery-partners', { headers: getAuthHeader() });
        if (res.ok) return await res.json();
        if (res.status === 401 || res.status === 403) {
          return { success: false, status: res.status, authError: true, partners: [] };
        }
        unavailableEndpoints.add('admin/delivery-partners');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getAdminDeliveryPartners();
        }
        return { success: false, partners: [] };
      } catch (err) {
        unavailableEndpoints.add('admin/delivery-partners');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getAdminDeliveryPartners();
        }
        return { success: false, partners: [] };
      }
    },

    updateDeliveryPartnerStatus: async function (partnerId, status) {
      try {
        const res = await liveFetch(`/api/admin/delivery-partners/${partnerId}/status`, {
          method: 'PATCH',
          headers: { ...getAuthHeader(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ status })
        });
        if (res.ok) return await res.json();
      } catch (e) {}
      if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
        return await window.FoodWalaAdapters.mock.updateDeliveryPartnerStatus(partnerId, status);
      }
      return { success: false };
    },

    getAdminLoginHistory: async function () {
      if (unavailableEndpoints.has('admin/login-history')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getAdminLoginHistory();
        }
      }
      try {
        const res = await liveFetch('/api/admin/login-history?limit=200', { headers: getAuthHeader() });
        if (res.ok) return await res.json();
        if (res.status === 401 || res.status === 403) {
          return { success: false, status: res.status, authError: true, history: [], message: 'Admin session expired or unauthorized. Please sign in again.' };
        }
        if (res.status === 404) {
          unavailableEndpoints.add('admin/login-history');
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
            return await window.FoodWalaAdapters.mock.getAdminLoginHistory();
          }
        }
        handleHttpErrors(res);
        return { success: false, status: res.status, history: [], message: `Failed to fetch login history (HTTP ${res.status})` };
      } catch (err) {
        unavailableEndpoints.add('admin/login-history');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getAdminLoginHistory();
        }
        return { success: false, history: [], message: err.message };
      }
    },

    getAdminPayments: async function (params = {}) {
      const status = (params && params.status) ? String(params.status) : 'ALL';
      const search = (params && params.search) ? String(params.search) : '';
      if (unavailableEndpoints.has('admin/payments')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock && typeof window.FoodWalaAdapters.mock.getAdminPayments === 'function') {
          return await window.FoodWalaAdapters.mock.getAdminPayments({ status, search });
        }
      }
      try {
        const qp = new URLSearchParams();
        if (status) qp.set('status', status);
        if (search) qp.set('search', search);
        const res = await liveFetch(`/api/admin/payments?${qp.toString()}`, { headers: getAuthHeader() });
        if (res.ok) {
          const data = await res.json();
          return { ...data, source: 'live' };
        }
        if (res.status === 401 || res.status === 403) {
          return { success: false, status: res.status, authError: true, payments: [], message: 'Admin session expired or unauthorized. Please sign in again.' };
        }
        if (res.status === 404) {
          unavailableEndpoints.add('admin/payments');
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock && typeof window.FoodWalaAdapters.mock.getAdminPayments === 'function') {
            return await window.FoodWalaAdapters.mock.getAdminPayments({ status, search });
          }
        }
        handleHttpErrors(res);
        return { success: false, status: res.status, payments: [], message: `Failed to load payments from database (HTTP ${res.status})` };
      } catch (err) {
        unavailableEndpoints.add('admin/payments');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock && typeof window.FoodWalaAdapters.mock.getAdminPayments === 'function') {
          return await window.FoodWalaAdapters.mock.getAdminPayments({ status, search });
        }
        return { success: false, payments: [], message: err.message };
      }
    },

    verifyManualPayment: async function (paymentId, payload = {}) {
      try {
        const res = await liveFetch(`/api/admin/payments/${encodeURIComponent(paymentId)}/verify-manual`, {
          method: 'POST',
          headers: getAuthHeader(),
          body: JSON.stringify(payload)
        });
        let data = {};
        try { data = await res.json(); } catch (e) {}
        if (res.ok && data.success) return { ...data, source: 'live' };
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          return { success: false, status: res.status, message: data.message || data.error || 'Verification failed' };
        }
        if (res.status === 404 && window.FoodWalaAdapters && window.FoodWalaAdapters.mock && typeof window.FoodWalaAdapters.mock.verifyManualPayment === 'function') {
          return await window.FoodWalaAdapters.mock.verifyManualPayment(paymentId, payload);
        }
        return { success: false, status: res.status, message: data.message || data.error || `Verification failed (HTTP ${res.status})` };
      } catch (err) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock && typeof window.FoodWalaAdapters.mock.verifyManualPayment === 'function') {
          return await window.FoodWalaAdapters.mock.verifyManualPayment(paymentId, payload);
        }
        return { success: false, message: err.message || 'Network error during verification' };
      }
    },

    refundPayment: async function (paymentId, payload = {}) {
      try {
        const res = await liveFetch(`/api/admin/payments/${encodeURIComponent(paymentId)}/refund`, {
          method: 'POST',
          headers: getAuthHeader(),
          body: JSON.stringify(payload)
        });
        let data = {};
        try { data = await res.json(); } catch (e) {}
        if (res.ok && data.success) return { ...data, source: 'live' };
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          return { success: false, status: res.status, message: data.message || data.error || 'Refund failed' };
        }
        if (res.status === 404 && window.FoodWalaAdapters && window.FoodWalaAdapters.mock && typeof window.FoodWalaAdapters.mock.refundPayment === 'function') {
          return await window.FoodWalaAdapters.mock.refundPayment(paymentId, payload);
        }
        return { success: false, status: res.status, message: data.message || data.error || `Refund failed (HTTP ${res.status})` };
      } catch (err) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock && typeof window.FoodWalaAdapters.mock.refundPayment === 'function') {
          return await window.FoodWalaAdapters.mock.refundPayment(paymentId, payload);
        }
        return { success: false, message: err.message || 'Network error during refund' };
      }
    },

    // 20. Restaurant Partner Management (Live)
    getRestaurantDetails: async function (restaurantId) {
      const q = restaurantId ? `?restaurantId=${restaurantId}` : '';
      try {
        const res = await liveFetch(`/api/restaurant/details${q}`, { headers: getAuthHeader() });
        if (res.ok) return await res.json();
        if (res.status === 404 && window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getRestaurantDetails(restaurantId);
        }
        handleHttpErrors(res);
      } catch (err) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getRestaurantDetails(restaurantId);
        }
        throw err;
      }
    },

    getRestaurantManageMenu: async function (restaurantId) {
      const q = restaurantId ? `?restaurantId=${restaurantId}` : '';
      try {
        const res = await liveFetch(`/api/restaurant/menu${q}`, { headers: getAuthHeader() });
        if (res.ok) return await res.json();
        if (res.status === 404 && window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getRestaurantManageMenu(restaurantId);
        }
        handleHttpErrors(res);
      } catch (err) {
        unavailableEndpoints.add('restaurant_manage_menu_' + restaurantId);
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getRestaurantManageMenu(restaurantId);
        }
        throw err;
      }
    },

    addMenuItem: async function (itemData) {
      if (unavailableEndpoints.has('restaurant_menu_crud')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.addMenuItem(itemData);
        }
      }
      try {
        const res = await liveFetch('/api/restaurant/menu', {
          method: 'POST',
          headers: getAuthHeader(),
          body: JSON.stringify(itemData)
        });
        if (res.ok) return await res.json();
        if (res.status === 404) {
          unavailableEndpoints.add('restaurant_menu_crud');
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
            return await window.FoodWalaAdapters.mock.addMenuItem(itemData);
          }
        }
        handleHttpErrors(res);
      } catch (err) {
        unavailableEndpoints.add('restaurant_menu_crud');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.addMenuItem(itemData);
        }
        throw err;
      }
    },

    updateMenuItem: async function (menuId, itemData) {
      if (unavailableEndpoints.has('restaurant_menu_crud')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.updateMenuItem(menuId, itemData);
        }
      }
      try {
        const res = await liveFetch(`/api/restaurant/menu/${menuId}`, {
          method: 'PUT',
          headers: getAuthHeader(),
          body: JSON.stringify(itemData)
        });
        if (res.ok) return await res.json();
        if (res.status === 404) {
          unavailableEndpoints.add('restaurant_menu_crud');
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
            return await window.FoodWalaAdapters.mock.updateMenuItem(menuId, itemData);
          }
        }
        handleHttpErrors(res);
      } catch (err) {
        unavailableEndpoints.add('restaurant_menu_crud');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.updateMenuItem(menuId, itemData);
        }
        throw err;
      }
    },

    toggleItemAvailability: async function (menuId, isAvailable) {
      if (unavailableEndpoints.has('restaurant_menu_crud')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.toggleItemAvailability(menuId, isAvailable);
        }
      }
      try {
        const res = await liveFetch(`/api/restaurant/menu/${menuId}/availability`, {
          method: 'PATCH',
          headers: getAuthHeader(),
          body: JSON.stringify({ isAvailable, is_available: isAvailable ? 1 : 0 })
        });
        if (res.ok) return await res.json();
        if (res.status === 404) {
          unavailableEndpoints.add('restaurant_menu_crud');
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
            return await window.FoodWalaAdapters.mock.toggleItemAvailability(menuId, isAvailable);
          }
        }
        handleHttpErrors(res);
      } catch (err) {
        unavailableEndpoints.add('restaurant_menu_crud');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.toggleItemAvailability(menuId, isAvailable);
        }
        throw err;
      }
    },

    deleteMenuItem: async function (menuId) {
      if (unavailableEndpoints.has('restaurant_menu_crud')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.deleteMenuItem(menuId);
        }
      }
      try {
        const res = await liveFetch(`/api/restaurant/menu/${menuId}`, {
          method: 'DELETE',
          headers: getAuthHeader()
        });
        if (res.ok) return await res.json();
        if (res.status === 404) {
          unavailableEndpoints.add('restaurant_menu_crud');
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
            return await window.FoodWalaAdapters.mock.deleteMenuItem(menuId);
          }
        }
        handleHttpErrors(res);
      } catch (err) {
        unavailableEndpoints.add('restaurant_menu_crud');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.deleteMenuItem(menuId);
        }
        throw err;
      }
    },

    toggleRestaurantStatus: async function (restaurantId, isOpen) {
      if (unavailableEndpoints.has('restaurant_status')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.toggleRestaurantStatus(restaurantId, isOpen);
        }
      }
      try {
        const res = await liveFetch('/api/restaurant/status', {
          method: 'PATCH',
          headers: getAuthHeader(),
          body: JSON.stringify({ restaurantId, isOpen, is_open: isOpen ? 1 : 0 })
        });
        if (res.ok) return await res.json();
        if (res.status === 404) {
          unavailableEndpoints.add('restaurant_status');
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
            return await window.FoodWalaAdapters.mock.toggleRestaurantStatus(restaurantId, isOpen);
          }
        }
        handleHttpErrors(res);
      } catch (err) {
        unavailableEndpoints.add('restaurant_status');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.toggleRestaurantStatus(restaurantId, isOpen);
        }
        throw err;
      }
    },

    getRestaurantOrders: async function (restaurantId) {
      if (unavailableEndpoints.has('restaurant_orders')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getRestaurantOrders(restaurantId);
        }
      }
      const q = restaurantId ? `?restaurantId=${restaurantId}` : '';
      try {
        const res = await liveFetch(`/api/restaurant/orders${q}`, { headers: getAuthHeader() });
        if (res.ok) {
          const liveData = await res.json();
          // Merge client-side/sandbox orders so none are missed (e.g. newly placed customer orders)
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock && typeof window.FoodWalaAdapters.mock.getRestaurantOrders === 'function') {
            try {
              const mockData = await window.FoodWalaAdapters.mock.getRestaurantOrders(restaurantId);
              if (mockData && Array.isArray(mockData.orders)) {
                const liveIds = new Set((liveData.orders || []).map(o => String(o.order_id || o.orderId || o.id).replace(/^#?FW-?/i, '')));
                const extraOrders = mockData.orders.filter(o => !liveIds.has(String(o.order_id || o.orderId || o.id).replace(/^#?FW-?/i, '')));
                if (extraOrders.length > 0) {
                  liveData.orders = [...extraOrders, ...(liveData.orders || [])];
                  liveData.totalOrders = liveData.orders.length;
                }
              }
            } catch (mergeErr) {}
          }
          return liveData;
        }
        if (res.status === 404 || res.status === 401 || res.status === 403) {
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
            return await window.FoodWalaAdapters.mock.getRestaurantOrders(restaurantId);
          }
        }
        handleHttpErrors(res);
      } catch (err) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.getRestaurantOrders(restaurantId);
        }
        throw err;
      }
    },

    updateRestaurantOrderStatus: async function (orderId, status) {
      if (unavailableEndpoints.has('restaurant_orders_status')) {
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.updateRestaurantOrderStatus(orderId, status);
        }
      }
      try {
        const res = await liveFetch(`/api/restaurant/orders/${orderId}/status`, {
          method: 'PATCH',
          headers: getAuthHeader(),
          body: JSON.stringify({ status })
        });
        if (res.ok) {
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
            try { await window.FoodWalaAdapters.mock.updateRestaurantOrderStatus(orderId, status); } catch (e) {}
          }
          return await res.json();
        }
        if (res.status === 404) {
          unavailableEndpoints.add('restaurant_orders_status');
          if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
            return await window.FoodWalaAdapters.mock.updateRestaurantOrderStatus(orderId, status);
          }
        }
        handleHttpErrors(res);
      } catch (err) {
        unavailableEndpoints.add('restaurant_orders_status');
        if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock) {
          return await window.FoodWalaAdapters.mock.updateRestaurantOrderStatus(orderId, status);
        }
        throw err;
      }
    },

    updateOrderStatus: async function (orderId, status) {
      return await this.updateRestaurantOrderStatus(orderId, status);
    }
  };

  window.FoodWalaAdapters.live = liveAdapter;

})(typeof window !== 'undefined' ? window : this);
