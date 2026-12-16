/**
 * FoodWala Unified API Client (api.js)
 * 
 * Routes operations to the active adapter configured in js/config.js:
 * - window.FOODWALA_CONFIG.MODE === 'mock' -> js/adapters/mockAdapter.js (browser-only)
 * - window.FOODWALA_CONFIG.MODE === 'live' -> js/adapters/liveAdapter.js (Render backend + MySQL)
 */

(function (window) {
  'use strict';

  function getAdapter() {
    const config = window.FOODWALA_CONFIG || { MODE: 'live' };
    const adapters = window.FoodWalaAdapters || {};
    if (config.MODE === 'mock' && adapters.mock) {
      return adapters.mock;
    }
    if (adapters.live) {
      return adapters.live;
    }
    console.error('[FoodWala API] liveAdapter is not available. Please verify scripts loading order.');
    return adapters.live || adapters.mock;
  }

  function normalizePhone(rawPhone) {
    if (!rawPhone || typeof rawPhone !== 'string') return null;
    const digits = rawPhone.replace(/\D/g, '');
    if (digits.startsWith('91') && digits.length === 12 && /^[6-9]/.test(digits.substring(2))) {
      return digits.substring(2);
    }
    if (digits.startsWith('0') && digits.length === 11 && /^[6-9]/.test(digits.substring(1))) {
      return digits.substring(1);
    }
    if (digits.length === 10 && /^[6-9]/.test(digits)) {
      return digits;
    }
    return null;
  }

  const FoodWalaApi = {
    get config() {
      return window.FOODWALA_CONFIG || { MODE: 'live' };
    },

    get adapter() {
      return getAdapter();
    },

    get API_BASE_URL() {
      return (window.FOODWALA_CONFIG && window.FOODWALA_CONFIG.API_BASE_URL) || 'https://foodwala-backend.onrender.com';
    },

    normalizePhone: normalizePhone,

    getCurrentUser: function () {
      try {
        let item = localStorage.getItem('foodwala_current_user');
        let parsed = null;
        if (item && item !== 'null' && item !== 'undefined') {
          try {
            parsed = JSON.parse(item);
          } catch (e) {
            parsed = null;
          }
        }
        if (!parsed || typeof parsed !== 'object' || !parsed.name) {
          const fallbackCandidates = [
            sessionStorage.getItem('foodwala_current_user'),
            localStorage.getItem('currentUser'),
            localStorage.getItem('foodwala_user'),
            sessionStorage.getItem('currentUser'),
            sessionStorage.getItem('foodwala_user')
          ];
          for (const raw of fallbackCandidates) {
            if (raw && raw !== 'null' && raw !== 'undefined') {
              try {
                const candidate = JSON.parse(raw);
                if (candidate && typeof candidate === 'object' && candidate.name) {
                  parsed = candidate;
                  try {
                    localStorage.setItem('foodwala_current_user', JSON.stringify(candidate));
                  } catch (e) {}
                  break;
                }
              } catch (e) {}
            }
          }
        }
        return (parsed && typeof parsed === 'object') ? parsed : null;
      } catch (e) {
        return null;
      }
    },

    getAuthToken: function () {
      return localStorage.getItem('foodwala_auth_token') || '';
    },

    // Health
    checkHealth: async function () {
      return await getAdapter().checkHealth();
    },

    // Catalog
    getRestaurants: async function () {
      return await getAdapter().getRestaurants();
    },

    getCategories: async function () {
      return await getAdapter().getCategories();
    },

    getRestaurantMenu: async function (restaurantId) {
      return await getAdapter().getRestaurantMenu(restaurantId);
    },

    // Auth & OTP
    checkPhone: async function (phone) {
      return await getAdapter().checkPhone(phone);
    },

    sendOtp: async function (phone) {
      return await getAdapter().sendOtp(phone);
    },

    verifyOtp: async function (phone, code) {
      return await getAdapter().verifyOtp(phone, code);
    },

    registerMobile: async function (data) {
      return await getAdapter().registerMobile(data);
    },

    signup: async function (data) {
      return await getAdapter().signup(data);
    },

    login: async function (identifier, password) {
      return await getAdapter().login(identifier, password);
    },

    loginEmail: async function (identifier, password) {
      return await getAdapter().login(identifier, password);
    },

    loginWithGoogle: async function (googleProfile) {
      return await getAdapter().loginWithGoogle(googleProfile);
    },

    loginWithFacebook: async function (fbProfile) {
      const adapter = getAdapter();
      if (adapter && typeof adapter.loginWithFacebook === 'function') {
        return await adapter.loginWithFacebook(fbProfile);
      }
      if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock && typeof window.FoodWalaAdapters.mock.loginWithFacebook === 'function') {
        return await window.FoodWalaAdapters.mock.loginWithFacebook(fbProfile);
      }
      return { success: false, message: 'Facebook authentication adapter unavailable.' };
    },

    changePassword: async function (currentPassword, newPassword, confirmPassword) {
      return await getAdapter().changePassword(currentPassword, newPassword, confirmPassword);
    },

    forgotPassword: async function (identifier) {
      return await getAdapter().forgotPassword(identifier);
    },

    resetPassword: async function (tokenOrCode, newPassword) {
      return await getAdapter().resetPassword(tokenOrCode, newPassword);
    },

    logout: async function () {
      return await getAdapter().logout();
    },

    // User Addresses
    getAddresses: async function () {
      return await getAdapter().getAddresses();
    },

    saveAddress: async function (addressData) {
      return await getAdapter().saveAddress(addressData);
    },

    deleteAddress: async function (addressId) {
      return await getAdapter().deleteAddress(addressId);
    },

    setDefaultAddress: async function (addressId) {
      return await getAdapter().setDefaultAddress(addressId);
    },

    // Cart
    getCart: async function () {
      return await getAdapter().getCart();
    },

    syncCart: async function (cartData) {
      return await getAdapter().syncCart(cartData);
    },

    // Coupons
    validateCoupon: async function (code, total, userId) {
      return await getAdapter().validateCoupon(code, total, userId);
    },

    // Orders
    placeOrder: async function (orderPayload) {
      return await getAdapter().placeOrder(orderPayload);
    },

    getOrders: async function (userId, phone) {
      return await getAdapter().getOrders(userId, phone);
    },

    getOrderById: async function (orderId) {
      return await getAdapter().getOrderById(orderId);
    },

    // Admin
    getAdminUsers: async function () {
      return await getAdapter().getAdminUsers();
    },

    getAdminOrders: async function () {
      return await getAdapter().getAdminOrders();
    },

    getAdminRestaurants: async function () {
      const adapter = getAdapter();
      if (adapter && typeof adapter.getAdminRestaurants === 'function') {
        const res = await adapter.getAdminRestaurants();
        if (res && res.success && Array.isArray(res.restaurants) && res.restaurants.length > 0) {
          return res;
        }
      }
      try {
        const list = await this.getRestaurants();
        if (Array.isArray(list) && list.length > 0) {
          return { success: true, restaurants: list };
        } else if (list && Array.isArray(list.restaurants) && list.restaurants.length > 0) {
          return { success: true, restaurants: list.restaurants };
        } else if (list && Array.isArray(list.data) && list.data.length > 0) {
          return { success: true, restaurants: list.data };
        }
      } catch (e) {}

      if (typeof window !== 'undefined' && Array.isArray(window.FOODWALA_RESTAURANTS) && window.FOODWALA_RESTAURANTS.length > 0) {
        return { success: true, restaurants: window.FOODWALA_RESTAURANTS };
      }
      return { success: true, restaurants: [] };
    },

    
    getAdminDeliveryPartners: async function () {
      return await getAdapter().getAdminDeliveryPartners();
    },

    updateDeliveryPartnerStatus: async function (partnerId, status) {
      return await getAdapter().updateDeliveryPartnerStatus(partnerId, status);
    },

    getAdminLoginHistory: async function () {
      return await getAdapter().getAdminLoginHistory();
    },

    getAdminPayments: async function (params) {
      const adapter = getAdapter();
      if (adapter && typeof adapter.getAdminPayments === 'function') {
        return await adapter.getAdminPayments(params);
      }
      if (window.FoodWalaAdapters && window.FoodWalaAdapters.mock && typeof window.FoodWalaAdapters.mock.getAdminPayments === 'function') {
        return await window.FoodWalaAdapters.mock.getAdminPayments(params);
      }
      return { success: false, payments: [], message: 'Payments adapter unavailable.' };
    },

    verifyManualPayment: async function (paymentId, payload) {
      const adapter = getAdapter();
      if (adapter && typeof adapter.verifyManualPayment === 'function') {
        return await adapter.verifyManualPayment(paymentId, payload);
      }
      return { success: false, message: 'Payment verification unavailable.' };
    },

    refundPayment: async function (paymentId, payload) {
      const adapter = getAdapter();
      if (adapter && typeof adapter.refundPayment === 'function') {
        return await adapter.refundPayment(paymentId, payload);
      }
      return { success: false, message: 'Payment refund unavailable.' };
    },

    // Restaurant Partner Management
    getRestaurantDetails: async function (restaurantId) {
      return await getAdapter().getRestaurantDetails(restaurantId);
    },

    getRestaurantManageMenu: async function (restaurantId) {
      return await getAdapter().getRestaurantManageMenu(restaurantId);
    },

    addMenuItem: async function (itemData) {
      return await getAdapter().addMenuItem(itemData);
    },

    updateMenuItem: async function (menuId, itemData) {
      return await getAdapter().updateMenuItem(menuId, itemData);
    },

    toggleItemAvailability: async function (menuId, isAvailable) {
      return await getAdapter().toggleItemAvailability(menuId, isAvailable);
    },

    deleteMenuItem: async function (menuId) {
      return await getAdapter().deleteMenuItem(menuId);
    },

    toggleRestaurantStatus: async function (restaurantId, isOpen) {
      return await getAdapter().toggleRestaurantStatus(restaurantId, isOpen);
    },

    getRestaurantOrders: async function (restaurantId) {
      return await getAdapter().getRestaurantOrders(restaurantId);
    },

    updateRestaurantOrderStatus: async function (orderId, status) {
      return await getAdapter().updateRestaurantOrderStatus(orderId, status);
    },

    updateOrderStatus: async function (orderId, status) {
      const adapter = getAdapter();
      if (adapter && typeof adapter.updateOrderStatus === 'function') {
        return await adapter.updateOrderStatus(orderId, status);
      }
      return await adapter.updateRestaurantOrderStatus(orderId, status);
    }
  };

  window.FoodWalaApi = FoodWalaApi;

})(typeof window !== 'undefined' ? window : this);
