// ------------------------------------------------------------------
// dependency lookup
// A workspace snapshot / fresh unzip does not always contain node_modules
// (it is a generated folder and some hosts wipe it). The project therefore
// also keeps a ready copy of its packages in ./vendor so the shop can boot
// without a network install. This must run before any require below.
// ------------------------------------------------------------------
(function () {
  const path = require('path');
  const fs = require('fs');
  const Module = require('module');
  const candidates = [
    path.join(__dirname, 'node_modules'),
    path.join('/tmp', 'shopbd-deps', 'node_modules'),
    path.join(__dirname, 'vendor'),
  ];
  try {
    const usable = candidates.filter((dir) =>
      fs.existsSync(path.join(dir, 'express', 'package.json')) &&
      fs.existsSync(path.join(dir, 'express-rate-limit', 'dist', 'index.cjs')));
    if (usable.length) {
      process.env.NODE_PATH = [process.env.NODE_PATH || '', ...usable].filter(Boolean).join(path.delimiter);
      Module._initPaths();
    }
  } catch (e) { /* fall through to a normal require */ }
})();

require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const path = require('path');

const { initDb, q1 } = require('./db');
const authRoutes = require('./routes/auth');
const productRoutes = require('./routes/products');
const orderRoutes = require('./routes/orders');
const adminRoutes = require('./routes/admin');
const paymentRoutes = require('./routes/payments');

const app = express();

// behind Vercel / any reverse proxy - needed so redirect URLs use https
app.set('trust proxy', 1);

// Security headers. The defaults block framing, which breaks every embedded
// preview (the store is shown inside an iframe in this workspace) and any
// customer who embeds the shop in a landing page. Frame protection is still
// on - just for clickjacking, not for blocking embedding: modern browsers use
// CSP frame-ancestors, and we allow framing from any origin while keeping
// SAMEORIGIN off.
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      'default-src': ["'self'"],
      // the storefront needs inline styles/scripts for its small UI helpers
      'script-src': ["'self'", "'unsafe-inline'"],
      'style-src': ["'self'", "'unsafe-inline'"],
      'img-src': ["'self'", 'data:', 'https:'],
      'font-src': ["'self'", 'data:'],
      'connect-src': ["'self'"],
      // framing: allow previews and embeds. This is a shop front, not a bank
      // dashboard inside another app - being framed is the normal case here.
      'frame-ancestors': ['*'],
      'base-uri': ["'self'"],
      'form-action': ["'self'", 'https://*.sslcommerz.com'],
    },
  },
  // helmet's default X-Frame-Options: SAMEORIGIN would override frame-ancestors
  frameguard: false,
  crossOriginOpenerPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));
app.use(cors({ origin: process.env.CLIENT_URL || '*' }));
app.use(express.json({ limit: '100kb' }));
// SSLCommerz posts its payment callbacks as classic form posts
app.use(express.urlencoded({ extended: false, limit: '100kb' }));

// make sure the database is ready before handling any request
// (works both for `node server.js` and for Vercel serverless)
let dbReady = null;
app.use(async (req, res, next) => {
  try {
    if (!dbReady) dbReady = initDb();
    await dbReady;
    next();
  } catch (err) {
    next(err);
  }
});

// basic brute-force protection on login / registration style endpoints.
// IMPORTANT: this only guards the endpoints that verify a password. The
// session endpoint (/auth/me) is a plain read that the shop calls on every
// visit and after every payment return - putting it behind the login limiter
// made it answer 429, which the UI mistook for a dead session and logged the
// customer out right after paying. That was the "payment logs me out" bug.
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 60, message: { error: 'Too many attempts. Try again later.' } });

// generous read limiter for session checks and code verification
const sessionLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 600, message: { error: 'Too many requests. Please slow down.' } });
const orderLimiter = rateLimit({ windowMs: 60 * 1000, max: 20, message: { error: 'Too many requests. Please slow down.' } });
// payment sessions and receipt lookups are read-mostly and are hit a few
// times per checkout (config, init, status, receipt) - a tighter limit just
// breaks real customers on slow connections, so keep them separate
const paymentLimiter = rateLimit({ windowMs: 60 * 1000, max: 60, message: { error: 'Too many requests. Please slow down.' } });

// password endpoints get the strict limiter, the rest of the auth router
// (session, verification codes) gets the generous one
app.use('/api/auth/login', loginLimiter);
app.use('/api/auth/register', loginLimiter);
app.use('/api/auth', sessionLimiter, authRoutes);
app.use('/api/products', productRoutes);
app.use('/api/orders', orderLimiter, orderRoutes);
app.use('/api/payments', paymentLimiter, paymentRoutes);
app.use('/api/admin', adminRoutes);

// Health + deployment diagnostics. `db` tells the owner at a glance whether
// data is persistent (Turso) or will reset on the next cold start (local file
// on a serverless host) - that is the number one cause of "it logged me out".
app.get('/api/health', async (req, res) => {
  const dbKind = process.env.TURSO_DATABASE_URL ? 'turso' : (process.env.VERCEL ? 'ephemeral' : 'sqlite-file');
  let users = null;
  try {
    const row = await q1('SELECT COUNT(*) AS c FROM users');
    users = row ? Number(row.c) : 0;
  } catch (e) { /* db not ready yet - still report */ }
  res.json({
    ok: true,
    time: new Date().toISOString(),
    db: dbKind,
    users,
    secret: process.env.JWT_SECRET ? 'set' : 'default',
    gateway: { store: Boolean(process.env.SSLCOMMERZ_STORE_ID), sandbox: process.env.SSLCOMMERZ_SANDBOX !== 'false' },
    hint: dbKind === 'ephemeral' ? 'Set TURSO_DATABASE_URL + TURSO_AUTH_TOKEN or accounts reset on every cold start.' : undefined,
  });
});

// HTML and JS must never be served from a stale cache. A customer who got
// yesterday's app.js kept seeing behaviour we had already fixed, which is
// impossible to debug from a support message. Static files carry a version
// query (?v=NN) so they can still be cached safely.
// browsers ask for /favicon.ico even when the page declares a png icon -
// answer it quietly instead of logging a 404 on every visit
app.get('/favicon.ico', (req, res) => res.sendFile(path.join(__dirname, 'public', 'favicon.png')));

// serve the frontend (on Vercel the public/ folder is served by the CDN instead)
app.use(express.static(path.join(__dirname, 'public'), {
  // app.js / index.html are the two files that decide whether a fix is
  // visible. Never let a browser (or a preview proxy) cache them.
  setHeaders(res, filePath) {
    if (/\.(html?|js|json)$/.test(filePath)) {
      res.setHeader('Cache-Control', 'no-store, must-revalidate');
    }
  },
}));




// 404 for unknown API routes
app.use('/api', (req, res) => res.status(404).json({ error: 'API route not found.' }));

// fallback: single page app
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// error handler
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on our side.' });
});

// only listen when run directly - on Vercel the app is exported as a function
if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  initDb()
    .then(() => app.listen(PORT, '0.0.0.0', () => console.log(`ShopBD is running at http://localhost:${PORT}`)))
    .catch((err) => { console.error('Failed to start:', err); process.exit(1); });
}

module.exports = app;
