# FoodWala — Complete Features & Technical Implementation Document

**Platform:** Bengaluru Hyperlocal Food Discovery, Ordering, Multi-Portal Operations & 24/7 WhatsApp AI Assistant  
**Database Schema (`fudwala`):** 25 Tables on MySQL 8.0 / TiDB Cloud Serverless (`SSL: true`, port `4000`, `105` seeded restaurants, `756` menu items)  
**Primary Runtime Architecture:** Static HTML5/Bootstrap/JS Frontend + Node.js (`20.x`) / Express (`server/server.js`) REST API + WhatsApp Cloud API Engine (`server/whatsapp/`) + Legacy/Reference Java EE Servlet & DAO Layer (`src/main/java/com/tap/`)

---

## Architecture Overview

```mermaid
flowchart LR
    U["Customer / Partner / Admin Browser"] -->|HTTPS REST / JSON + JWT| API["Node.js Express Server (server/server.js :5000)"]
    WA["WhatsApp User (+91 85004 57005)"] -->|Meta Cloud API Webhook POST| CF["Cloudflare Tunnel / Cloud Host"]
    CF -->|"/api/whatsapp/webhook"| WH["WhatsApp Webhook & Queue (server/whatsapp/)"]
    WH --> API
    API -->|Prepared Statements + ACID Tx (mysql2 + SSL)| DB[("TiDB Cloud / MySQL 'fudwala' (25 tables)")]
    U -->|Client SDKs| EXT["Razorpay Sandbox • Google GIS • Facebook SDK • EmailJS • jsPDF • Leaflet"]
```

---

## 1. Security, Authentication & Access Control

### 1.1 Multi-Hash Password Engine & Automatic Upgrade
* **Files:** `server/utils/password.js`, `server/server.js`, `src/main/java/com/tap/util/PasswordUtil.java`
* **Implementation:** Uses `bcryptjs` with `BCRYPT_SALT_ROUNDS = 12` (`hashPassword`) for newly registered and upgraded passwords. `verifyPassword()` validates stored `bcrypt` (`$2a$`, `$2b$`, `$2y$`), `Argon2id` (`@node-rs/argon2`), `PBKDF2`, `SHA-256`, and legacy plaintext hashes, and upgrades verified legacy hashes automatically on login.

### 1.2 Indian Phone Normalization & Duplicate Enforcement
* **Files:** `server/server.js` (`normalizeIndianPhone`, `GET /api/auth/check-phone`, `POST /api/auth/register`), `register.html`
* **Implementation:** Strips non-digits and normalizes `+91`, `0`-prefixed, and 10-digit mobile numbers matching `^[6-9]\d{9}$`. Pre-check and registration reject duplicates with HTTP `409 Conflict` to prevent duplicate accounts.

### 1.3 Account Lockout, Rate Limiting & Login Audit History
* **Files:** `server/server.js`, DB tables `user`, `login_history`
* **Implementation:**
  * `express-rate-limit` (`authLimiter`: 15-minute window, max `50` requests per IP) guards sensitive auth routes (`/api/auth/register`, `/api/auth/login`, `/api/auth/google`, `/api/auth/forgot-password`, `/api/auth/reset-password`).
  * Consecutive failed login attempts increment `failed_attempts` and enforce temporary lockout via `locked_until`.
  * Every login attempt logs `user_id`, `login_time`, `ip_address`, and `status` in `fudwala.login_history`.

### 1.4 JWT & Header Session Middleware + RBAC Guards
* **Files:** `server/server.js` (`authenticateUser`, `requireAuth`, `requireAdmin`, `requireRestaurant`, `requireDeliveryPartner`)
* **Implementation:** Extracts `Bearer <token>` from `Authorization` (checked against `activeSessions` Map or verified via `jsonwebtoken` + `JWT_SECRET`), with `X-User-Id` fallback for local sessions. Enforces role-based gates for:
  * **Customer (`requireAuth`)**
  * **Super Admin (`requireAdmin`: `role === 'admin'`)**
  * **Restaurant Manager (`requireRestaurant`: `'restaurant' | 'restaurant_admin' | 'manager' | 'admin'`)**
  * **Delivery Partner (`requireDeliveryPartner`: `'partner' | 'delivery_partner' | 'admin'`)**

### 1.5 Mobile OTP Authentication & Recovery
* **Files:** `server/server.js` (`/api/auth/send-otp`, `/api/auth/verify-otp`, `/api/auth/register-mobile`, `/api/auth/forgot-password`, `/api/auth/reset-password`, `/api/auth/change-password`), `server/services/smsService.js`, `src/main/java/com/tap/controller/SendOTPServlet.java`, `src/main/java/com/tap/controller/VerifyOTPServlet.java`
* **Implementation:** Generates 6-digit OTPs using `crypto.randomInt(100000, 1000000)` and stores HMAC-SHA256 digests (`hashOtp` with `OTP_HASH_SECRET`) in `otpStore`. Modular `smsService.js` reads env/properties (`sms.properties`) and supports **Fast2SMS**, **Twilio**, **MSG91**, **2Factor**, and Dev Console mode (`OTP_DEV_MODE`).

### 1.6 Google OAuth 2.0 & Facebook SDK Login
* **Files:** `js/google-auth.js`, `js/facebook-auth.js`, `firebase-config.js`, `login.html`, `server/server.js` (`POST /api/auth/google`)
* **Implementation:**
  * Official Google Identity Services (GIS) popup / One Tap exchanges Google credentials via `/api/auth/google` while preserving role assignment and session state.
  * Official Facebook JavaScript SDK (`FB.init` with Meta App ID `4702946809933364`, `FB.getLoginStatus`, `FB.api('/me')`) authenticates users client-side and persists session state cleanly.

### 1.7 HTTP Security & CORS Protection
* **Files:** `server/server.js`, `src/main/java/com/tap/util/CORSFilter.java`
* **Implementation:** Configures `cors` preflight (`OPTIONS *`, credentials enabled for GitHub Pages and localhost origins), `helmet` (`crossOriginResourcePolicy: { policy: "cross-origin" }`), and preserves raw request buffers (`req.rawBody`) in `express.json({ verify })` for Meta HMAC webhook verification.

---

## 2. Restaurant Catalog, Geolocation & Typo-Tolerant Smart Search

### 2.1 Hyperlocal Restaurant Catalog & Dynamic Menus
* **Files:** `index.html`, `home.html`, `restaurants.html`, `restaurant-details.html`, `menu.html`, `data/restaurants.json`, `data/menu-items.json`, `data/categories.json`, `data/menus/1..105.json`, `server/server.js` (`GET /api/restaurants`, `GET /api/restaurants/:id`, `GET /api/restaurants/:id/menu`, `GET /api/categories`)
* **Database Tables:** `restaurant`, `menu`, `menu_category`, `favorites`, `reviews`
* **Implementation:** Serves 105 Bengaluru restaurants and 756 categorized dishes with rating, delivery time, Veg/Non-Veg indicators, category filtering, user favorites (`GET /api/favorites`, `POST /api/favorites/toggle`), and customer reviews (`GET /api/reviews`, `POST /api/reviews`).

### 2.2 Fuzzy Smart Search Engine
* **Files:** `search.html`, `js/smart-search.js`, `src/main/java/com/tap/util/FuzzySearchUtil.java`, `src/main/java/com/tap/util/FoodAliasDictionary.java`
* **Implementation:** Client-side search engine across `data/restaurants.json` and `data/menu-items.json` using **Jaro-Winkler similarity** + phonetic `ALIAS_DICTIONARY` (e.g., mapping `biriyani`/`briyani`/`biryaani` &rarr; `biryani`, `dhosa`/`dosai`/`dose` &rarr; `dosa`, `idly`/`iddly` &rarr; `idli`, `wada` &rarr; `vada`) and multi-attribute filtering.

### 2.3 Geolocation, Proximity & Bengaluru Area Selection
* **Files:** `addresses.html`, `js/areas.js`, `server/server.js` (`/api/user/addresses`, `/api/user/addresses/:id/default`, `DELETE /api/user/addresses/:id`), `src/main/java/com/tap/util/LocationUtil.java`, DB table `address`
* **Implementation:** Multi-address management (House/Street/Area/City/Pincode/Landmark + coordinates `delivery_lat`/`delivery_lng`), browser geolocation support, Bengaluru zone dictionary (`js/areas.js`), and Haversine distance sorting in `LocationUtil.java`.

---

## 3. Cart, Coupons, ACID Checkout, Payments & Receipts

### 3.1 Persistent Shopping Cart Synchronization
* **Files:** `cart.html`, `js/app.js`, `server/server.js` (`GET /api/cart`, `POST /api/cart/sync`), DB tables `cart`, `cart_item`
* **Implementation:** Synchronizes browser cart state with `fudwala.cart` and `fudwala.cart_item` for authenticated users and computes item totals, taxes, packaging/delivery fees, and coupon discounts.

### 3.2 Promotional Coupon Validation Engine
* **Files:** `server/server.js` (`POST /api/coupons/validate`), `checkout.html`, DB tables `coupons`, `coupon_usage`
* **Implementation:** Validates active promo codes (`is_active = 1`, non-expired `expires_at`), checks `min_order_amount`, prevents repeat per-user redemption (`coupon_usage`), and computes capped `PERCENTAGE` (`max_discount`) or flat discounts.

### 3.3 ACID Transactional Order Placement & Idempotency Protection
* **Files:** `server/server.js` (`POST /api/orders/place`, lines 1956–2230), DB tables `orders`, `order_item`, `payment`, `order_status_history`, `coupon_usage`, `cart`, `cart_item`
* **Implementation:**
  * Guards against double submissions with in-memory `orderLocks` (`Set`, 15-second auto-release) and `processedOrders`, returning HTTP `409 DUPLICATE_ORDER` on concurrent duplicate submits.
  * Runs a single MySQL/TiDB transaction (`connection.beginTransaction()` &rarr; commit / rollback):
    1. Inserts order header into `orders` (`CONFIRMED` if pre-paid, `PLACED` otherwise).
    2. Inserts each dish line into `order_item`.
    3. Records payment metadata (`transaction_id`, `razorpay_order_id`, `razorpay_payment_id`, `razorpay_signature`) in `payment`.
    4. Writes initial lifecycle event in `order_status_history`.
    5. Logs `coupon_usage` and clears active cart items on commit.

### 3.4 Razorpay Sandbox Payment Checkout & Server-Side Verification
* **Files:** `checkout.html`, `https://checkout.razorpay.com/v1/checkout.js`, `server/services/razorpayService.js`, `server/routes/payment.js`, `src/main/java/com/tap/service/RazorpayService.java`
* **Implementation:**
  * Supports online payment via Razorpay Test Sandbox (`rzp_test_TjiZvLxLbxKe38`) as well as Cash on Delivery (`COD`).
  * Real-time Razorpay Payment Link generation (`plink_...`) with customer name, mobile, and Order ID notes.
  * Server-to-server webhook verification (`POST /api/payment/webhook`) with timing-safe HMAC-SHA256 signature checking (`x-razorpay-signature`) using `RAZORPAY_WEBHOOK_SECRET`.
  * Automatic webhook reconciliation (`payment.captured`, `order.paid`, `payment_link.paid`), exact amount & INR currency validation, and idempotency deduplication.
  * Strict "I Have Paid" verification querying live gateway REST API (`fetchPaymentLink` / `fetchPayment`) without trusting customer claims or button clicks alone.
  * Customer screenshot media download via Meta WhatsApp Cloud API (`/v21.0/{mediaId}`) saved to `uploads/screenshots/` and linked to `orders` and `payment` tables.

### 3.5 Dual Automated Emails (EmailJS) & Downloadable PDF Invoices (jsPDF)
* **Files:** `js/emailService.js`, `receipt-email-template.html`, `js/receiptService.js`, `order-confirmation.html`, `orders.html`
* **Implementation:**
  * `emailService.js` uses `@emailjs/browser@4` to dispatch a customer order confirmation email strictly to the customer's checkout email, plus an admin copy to `foodwalapp@gmail.com` with `admin_note`.
  * `receiptService.js` loads `jspdf` (`2.5.1`) to generate downloadable tax invoices directly in the browser on order confirmation and order history cards.

### 3.6 Live Order History & Leaflet Interactive Tracking
* **Files:** `orders.html`, `order-tracking.html`, `order-track.html`, `server/server.js` (`GET /api/orders`, `GET /api/orders/:id`), `assets/vendor/leaflet/`
* **Implementation:** Lists customer order history with item joins and renders an interactive Leaflet map (`L.map('delivery-map')`) displaying restaurant, customer, and valet pins alongside the order status timeline.

---

## 4. Role-Based Operations Portals (Admin, Restaurant Partner & Delivery Valet)

### 4.1 Super Admin Operations Portal
* **Files:** `admin.html`, `server/server.js` (`GET /api/admin/users`, `GET /api/admin/orders`, `GET /api/admin/login-history`, `GET /api/admin/restaurants`)
* **Implementation:** Restricted via `requireAdmin`. Aggregates platform-wide user activity (order counts, total spend, lockout fields), gross revenue & last 100 orders, audit logs from `login_history`, and all 105 restaurant records with assigned managers.

### 4.2 Restaurant Partner Dashboard (Tenant-Isolated)
* **Files:** `restaurant-dashboard.html`, `server/server.js` (`resolveRestaurantForManager`, `GET /api/restaurant/details`, `/api/restaurant/menu` CRUD + `PATCH .../availability`, `PATCH /api/restaurant/status`, `GET /api/restaurant/orders`, `PATCH /api/restaurant/orders/:orderId/status`)
* **Implementation:** Scopes managers strictly to `WHERE admin_user_id = req.user.user_id` (while Super Admin can inspect any store by ID). Enables opening/closing the store, adding/editing/deleting menu items, toggling dish availability, and advancing kitchen order states.

### 4.3 Delivery Partner Radar & Wallet Portal
* **Files:** `delivery-dashboard.html`, `server/server.js` (`GET /api/delivery/profile`, `PATCH /api/delivery/status`, `GET /api/delivery/orders/radar`, `PATCH /api/delivery/orders/:orderId/{accept,pickup,complete}`, `GET /api/delivery/earnings`), DB table `delivery_partner`
* **Implementation:** Enables valets to toggle `AVAILABLE` / `OFFLINE` duty status, browse nearby orders on radar with estimated payout, transition orders through `CONFIRMED` &rarr; `OUT_FOR_DELIVERY` &rarr; `DELIVERED`, and inspect daily/weekly wallet breakdown.

---

## 5. 24/7 Meta WhatsApp Cloud API & Conversational AI Assistant

Implemented under `server/whatsapp/` and exposed at `+91 85004 57005`, mounted on `/webhook`, `/api/whatsapp`, `/api/webhook/whatsapp`, and `/api/support` in `server/server.js`. Also bridged to the floating web **WhatsApp AI / Care Desk** widget (`js/help-assistance.js`) via `POST /api/whatsapp/chat`.

### 5.1 Webhook Verification, Security & Asynchronous Queueing
* **Files:** `server/whatsapp/webhook.js`, `server/whatsapp/queue.js`, `server/whatsapp/sender.js`, `server/whatsapp/config.js`
* **Implementation:**
  * **Handshake (`GET`):** Validates `hub.mode === 'subscribe'` and `hub.verify_token`, returning `hub.challenge` as plain text.
  * **HMAC Signature (`POST`):** Timing-safe `X-Hub-Signature-256` validation against `WHATSAPP_APP_SECRET` using raw payload bytes (`crypto.timingSafeEqual`).
  * **Fast Ack & Concurrency:** Responds `HTTP 200` within `<200ms` target, processes status-only callbacks (`sent`, `delivered`, `read` updates to `whatsapp_messages`), deduplicates message IDs via 24h in-memory TTL cache + DB check (`dedupCache`), and dispatches to worker pool (`workerConcurrency: 12`).
  * **Meta Sender:** Uses HTTP Keep-Alive (`https.Agent`), interactive **Reply Buttons**, **Interactive Lists**, **Text**, and **Template** messages via Meta Graph API (`v21.0`), with Error `190` alerting and automatic retry on HTTP `429` / `5xx`.

### 5.2 Multi-Language Normalizer & Fuzzy Menu Search
* **Files:** `server/whatsapp/normalizer.js`, `server/whatsapp/data/spelling_variants.json`, `server/whatsapp/menuSearch.js`
* **Implementation:**
  * Extracts quantities (digits & word numbers), normalizes regional dish spellings (e.g., `biriyani`/`briyani` &rarr; `biryani`, `parotta` &rarr; `paratha`), detects language context (**English, Hindi, Telugu, Hinglish**), and parses `FW<id>` order references.
  * `MenuSearchEngine` maintains a 3-minute live SQL cache across TiDB/MySQL menu & restaurant tables with Levenshtein similarity matching and interactive WhatsApp list payload generation.

### 5.3 8-Step Intent Router & Full End-to-End Ordering State Machine
* **Files:** `server/whatsapp/router.js`, `server/whatsapp/sessionStore.js`, `server/whatsapp/flows/*.js`, `server/whatsapp/llmFallback.js`, `server/whatsapp/observability.js`
* **DB Tables:** `whatsapp_users`, `whatsapp_conversations`, `whatsapp_messages`, `whatsapp_sessions`, `support_tickets`, `faq`
* **Implemented Flows:**
  1. **Order Flow (`orderFlow.js`):** Full conversational state machine (`IDLE` &rarr; `BROWSING` &rarr; `ITEM_SELECTED` &rarr; `ASK_QTY` &rarr; `CART_REVIEW` &rarr; `ASK_ADDRESS` &rarr; `ASK_COUPON` &rarr; `ASK_PAYMENT` &rarr; `ORDER_SUMMARY` &rarr; `AWAITING_PAYMENT` &rarr; `CONFIRMED`) with Repeat Order feature flag, 6-digit Indian PIN code parsing (`/^[1-9][0-9]{5}$/`), automated address caching in `address` table, interactive pre-order summary card with `[Confirm Details ✅]` and `[Edit Details ✏️]`, live Razorpay link generation, receipt screenshot media ingestion, server idempotency lock, and COD confirmation creating real records in `orders`, `order_item`, `payment`, and `order_status_history`.
  2. **Tracking Flow (`trackingFlow.js`):** Looks up specific `FW<id>` or latest user order with phone ownership verification, joining `orders`, `order_item`, `restaurant`, and `delivery_partner`, rendering Swiggy/Zomato grade live tracking cards with emojis and ordered item breakdown.
  3. **Cancellation Flow (`cancelFlow.js`):** Enforces 60-second pre-kitchen cancellation policy with confirmation buttons (`CANCEL_CONFIRM_YES` / `CANCEL_CONFIRM_NO`) and refund timeline guidance.
  4. **Delivery Issues & Support Escalation (`deliveryIssueFlow.js`, `supportFlow.js`):** Interactive categorization (`ISSUE_LATE`, `ISSUE_WRONG`, `ISSUE_SPILL`) and escalation creating real rows in `support_tickets` (`#SUP...` / `#TKT...`).
  5. **Coupons & Live Address Change (`couponFlow.js`, `addressFlow.js`):** Queries active offers from `coupons` and supports live delivery address modifications.
  6. **Opt-In/Out & Inactivity Greeting:** Supports `STOP` / `START` opt-out flags in `whatsapp_users` and 6-hour greeting inactivity threshold (`greetingInactivityHours`).
  7. **Grounded LLM Fallback (`llmFallback.js`):** Supports Gemini (`gemini-2.0-flash`) / OpenAI with a `3000ms` timeout and automatic fallback to `_localSemanticFallback` so bot responses remain fast even if an external LLM fails.
  8. **Structured Telemetry (`observability.js`):** Logs structured latency/intent JSON metrics and exposes `GET /api/whatsapp/health`, `/metrics`, `/conversations`, and `POST /chat`.
  9. **Real-Time Transition Alerts (`notifyOrderStatusToWhatsApp`):** Automatically dispatches interactive WhatsApp updates to customers when restaurant managers or delivery partners update order statuses.
  10. **15-Scenario Automated Verification Suite (`test_complete_whatsapp_payment_system.js`):** 100% verified test coverage across webhook signature validation, idempotency, live status reconciliation, screenshot ingestion, and privacy gates.

---

## 6. Interactive UI Experience, Audio-Visual & Theme System

* **24/7 Floating Support Widget (`js/help-assistance.js`):** Injects a floating help/WhatsApp AI trigger across site pages, offering both live in-app Care Desk chat (`POST /api/whatsapp/chat`) and direct WhatsApp deep-links (`wa.me/918500457005`).
* **Cinematic Culinary Audio Engine (`js/culinary-audio.js`):** Synchronizes looped kitchen soundscapes (`audio/pizza-sound.wav`, `audio/wok-sound.wav`, `audio/burger-sound.wav`) with hero video scenes and smooth volume fading/mute toggles.
* **60fps 3D Tilt & Parallax Engine (`js/animations-3d.js`):** Hardware-accelerated card tilt, dynamic mouse-tracking glare overlays (`.fw-card-glare`), and reduced-motion accessibility compliance (`prefers-reduced-motion`).
* **Dark/Light Theme & Palette Switcher (`js/theme.js`):** Persists theme (`dark`/`light` synced with system preference) and dynamic palettes (`sunset`, `sapphire`, `amber`, `emerald`) in `localStorage`.

---

## 7. Database Schema, Cloud Infrastructure & Automation Tooling

### 7.1 Complete Relational Schema (`fudwala` — 25 Tables)
Verified live in TiDB Cloud Serverless (`8.0.11-TiDB-v8.5.3-serverless`):
* **Core Operations:** `user`, `address`, `restaurant`, `menu_category`, `menu`, `cart`, `cart_item`, `orders`, `order_item`, `order_status_history`, `payment`, `delivery_partner`
* **Promotions & Engagement:** `coupons`, `coupon_usage`, `favorites`, `reviews`, `notifications`, `activity_log`, `login_history`
* **Support & WhatsApp AI:** `whatsapp_users`, `whatsapp_conversations`, `whatsapp_messages`, `whatsapp_sessions`, `support_tickets`, `faq`

### 7.2 Database & Deployment Implementation
* **SSL Connection Pool & URI Support (`server/db.js`):** Supports both discrete env vars (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_SSL`) and 1-click `DATABASE_URL` / `MYSQL_URL` parsing with TLS SSL enabled for TiDB Cloud.
* **Database Seed & Migrations:** Consolidated in `cloud_seed.sql`, `migrations.sql`, `database/cloud_schema.sql`, `database/whatsapp_support_schema.sql`, `database/whatsapp_v2_migration.sql`, and `scripts/seed_tidb_cloud.js`.
* **Local Auto-Tunnel & Windows Automation:**
  * `scripts/tunnel.js` spawns `cloudflared` to expose local port `5000` and auto-registers the ephemeral HTTPS callback with Meta Graph API.
  * `start_foodwala_services.bat` and `stop_foodwala_services.bat` orchestrate daemon worker consoles (`--run-server`, `--run-tunnel`), clean zombie processes, and `scripts/setup_autostart.js` manages the Windows Startup shortcut.
  * `render.yaml` defines Render deployment settings (`rootDir: server`, `region: singapore`, `DB_PORT: 4000`, `healthCheckPath: /api/health`) paired with `scripts/watch_and_activate_render.js` for automated webhook cutover.

### 7.3 Legacy / Reference Java EE Architecture (`src/main/java/com/tap/`)
* Preserves a full MVC/DAO Java Web layer alongside the Node.js runtime: **23 Servlets** in `com.tap.controller` (`HomeController`, `LoginController`, `RegistrationController`, `CartController`, `CheckoutController`, `PaymentController`, `DeliveryController`, `RestaurantDashboardController`, `SendOTPServlet`, `VerifyOTPServlet`, etc.), **9 DAO interfaces/implementations** (`com.tap.dao`, `com.tap.daoimpl`), **13 domain models** (`com.tap.model`), **services** (`OrderService`, `PaymentService`, `RazorpayService`, `SMSService`), and **utilities** (`DBConnection`, `PasswordUtil`, `FuzzySearchUtil`, `FoodAliasDictionary`, `LocationUtil`, `CORSFilter`).

---

## 8. Verification & Test Suites

Automated test & diagnostic scripts in `scripts/` and Java suites in `src/main/java/com/tap/test/` cover:
* **WhatsApp AI End-to-End (`scripts/test_whatsapp_phase11_suite.js`, `scripts/test_whatsapp_full_suite.js`, `scripts/test_whatsapp_webhook.js`):** Menu search, spelling variants, deduplication, HMAC-SHA256 webhook verification, full order state machine + idempotency, tracking, cancellation, ticketing, multilingual detection, Error `190` handling, LLM fallback, and 200-message load benchmark (`p95 < 3000ms`).
* **Auth, Partner & UI Verification:** `scripts/test_auth_complete.js`, `scripts/test_restaurant_manager_isolation_and_auth.js`, `scripts/test_delivery_and_admin_suite.js`, `scripts/test_admin_and_managers_suite.js`, `scripts/verify_all_html_scripts.js`, and Java verification suites (`FoodWalaFullSystemVerification.java`, `TestAuthenticationSecuritySuite.java`).
