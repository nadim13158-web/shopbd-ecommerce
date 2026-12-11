const { createClient } = require('@libsql/client');
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');

// Local development uses a SQLite file. On Vercel (serverless) point
// TURSO_DATABASE_URL + TURSO_AUTH_TOKEN at a free Turso database instead -
// the SQL below is identical, so nothing else changes.
//
// Vercel has two traps worth knowing about:
//  1. the project folder is READ-ONLY, so a file database there fails to open;
//  2. /tmp exists but is per-instance and wiped on every cold start.
// So if someone deploys without Turso we still start (instead of crashing
// every request) but the data does not survive. Turso is the real answer.
const ON_VERCEL = Boolean(process.env.VERCEL || process.env.NOW_REGION);

const DB_URL = process.env.TURSO_DATABASE_URL
  || (ON_VERCEL ? 'file:/tmp/shopbd.db' : 'file:./data/shop.db');

function openClient() {
  // the folder has to exist before the client opens the file
  if (!process.env.TURSO_DATABASE_URL && !ON_VERCEL) {
    try {
      fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
    } catch (err) {
      console.warn('[shopbd] data/ is not writable (' + err.code + ') - using /tmp/shopbd.db instead. Set TURSO_DATABASE_URL for durable storage.');
      return createClient({ url: 'file:/tmp/shopbd.db' });
    }
  }
  try {
    return createClient({ url: DB_URL, authToken: process.env.TURSO_AUTH_TOKEN });
  } catch (err) {
    // read-only filesystem that did not announce itself (custom hosts, Docker
    // images without a volume, a mount that dropped). Booting with an
    // ephemeral database beats a dead site.
    const fallback = 'file:/tmp/shopbd.db';
    if (DB_URL === fallback) throw err;
    console.warn('[shopbd] could not open ' + DB_URL + ' (' + (err.code || err.message) + ') - falling back to ' + fallback + '. Data will not survive a restart; set TURSO_DATABASE_URL for durable storage.');
    return createClient({ url: fallback });
  }
}

let client = openClient();

if (ON_VERCEL && !process.env.TURSO_DATABASE_URL) {
  console.warn('[shopbd] Running on Vercel without TURSO_DATABASE_URL - data will reset on cold starts. See README (Deploy to Vercel).');
}

// ------------------------------------------------------------------
// self-healing connection
// A SQLite file handle dies the moment the file is replaced, truncated or
// recreated (server restart with a wiped data folder, a deploy that swaps
// the volume, someone deleting data/shop.db to reset the shop...). The old
// handle then answers "attempt to write a readonly database"
// (SQLITE_READONLY_DBMOVED) for EVERY write - login and checkout fail with
// a 500 while reads keep working, which looks like "it keeps logging me
// out". Instead of dying, the helpers below notice that specific error,
// throw the stale handle away, reopen the database, make sure the schema
// is there and retry the statement once.
// ------------------------------------------------------------------
const RECONNECT_CODES = new Set([
  'SQLITE_READONLY_DBMOVED',
  'SQLITE_READONLY',
  'SQLITE_IOERR',
  'SQLITE_CANTOPEN',
  'SQLITE_NOTADB',
  'SQLITE_CORRUPT',
  'SQLITE_BUSY',
]);

function isStaleDbError(err) {
  if (!err) return false;
  if (RECONNECT_CODES.has(err.code)) return true;
  const cause = err.cause || {};
  if (RECONNECT_CODES.has(cause.code)) return true;
  const text = `${err.message || ''} ${cause.message || ''}`;
  return /readonly database|database is locked|disk I\/O error|file is not a database|database disk image is malformed/i.test(text);
}

let reconnectPromise = null;
function reconnect() {
  if (!reconnectPromise) {
    reconnectPromise = (async () => {
      try { await client.close(); } catch (e) { /* already dead */ }
      client = openClient();
      initPromise = doInit();  // recreate tables + seed if the file is brand new
      await initPromise;
      console.warn('[shopbd] database connection was stale - reopened it');
    })().finally(() => { reconnectPromise = null; });
  }
  return reconnectPromise;
}

// one automatic retry after a reconnect; never loops forever
async function withRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    if (!isStaleDbError(err)) throw err;
    await reconnect();
    return fn();
  }
}

async function q(sql, args = []) {
  return withRetry(async () => {
    const res = await client.execute({ sql, args });
    return res.rows;
  });
}

async function q1(sql, args = []) {
  const rows = await q(sql, args);
  return rows[0] || null;
}

async function run(sql, args = []) {
  return withRetry(async () => {
    const res = await client.execute({ sql, args });
    return { id: Number(res.lastInsertRowid), changes: Number(res.rowsAffected) };
  });
}

async function batch(statements) {
  return withRetry(() => client.batch(statements, 'write'));
}

// adds a column only if an older database doesn't have it yet
async function ensureColumn(table, column, type) {
  const cols = await q(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await client.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

let initPromise = null;
function initDb() {
  if (!initPromise) {
    initPromise = doInit().catch((err) => {
      initPromise = null; // allow a retry on the next request
      throw err;
    });
  }
  return initPromise;
}

async function doInit() {
  await client.execute(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      phone TEXT,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'customer',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);

  await client.execute(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      price REAL NOT NULL,
      old_price REAL,
      stock INTEGER NOT NULL DEFAULT 0,
      description TEXT DEFAULT '',
      emoji TEXT DEFAULT '🛍️',
      color TEXT DEFAULT '#e0f2fe',
      rating REAL NOT NULL DEFAULT 4.5,
      sold INTEGER NOT NULL DEFAULT 0,
      is_flash INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);

  await client.execute(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id),
      customer_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      address TEXT NOT NULL,
      items_json TEXT NOT NULL,
      subtotal REAL NOT NULL,
      delivery_charge REAL NOT NULL,
      discount REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL,
      payment_method TEXT NOT NULL,
      pay_channel TEXT,
      payment_status TEXT NOT NULL DEFAULT 'unpaid',
      gateway_tran_id TEXT,
      trxid TEXT,
      coupon TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);

  // upgrade databases created by the older version of the app
  await ensureColumn('users', 'email_verified', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('products', 'image', 'TEXT');
  // admin can take a product off the storefront without deleting it
  await ensureColumn('products', 'active', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumn('orders', 'pay_channel', 'TEXT');
  await ensureColumn('orders', 'payment_status', "TEXT NOT NULL DEFAULT 'unpaid'");
  await ensureColumn('orders', 'gateway_tran_id', 'TEXT');
  // the number the customer says they are paying from - support reference only
  await ensureColumn('orders', 'payer_account', 'TEXT');
  await ensureColumn('orders', 'customer_email', 'TEXT');

  await client.execute(`
    CREATE TABLE IF NOT EXISTS coupons (
      code TEXT PRIMARY KEY,
      percent REAL NOT NULL,
      min_order REAL NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1
    )`);

  // 6-digit codes sent for phone / email verification
  await client.execute(`
    CREATE TABLE IF NOT EXISTS verify_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target TEXT NOT NULL,
      code TEXT NOT NULL,
      purpose TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      tries INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  await client.execute('CREATE INDEX IF NOT EXISTS idx_codes_target ON verify_codes (target, purpose)');

  // every attempt to pay through the gateway is tracked here
  await client.execute(`
    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      tran_id TEXT NOT NULL UNIQUE,
      amount REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'initiated',
      val_id TEXT,
      card_type TEXT,
      bank_tran_id TEXT,
      store_amount REAL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  await ensureColumn('payments', 'method', 'TEXT');
  await ensureColumn('payments', 'sender', 'TEXT');

  await client.execute(`
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      target TEXT,
      body TEXT,
      status TEXT NOT NULL DEFAULT 'sent',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  await client.execute('CREATE INDEX IF NOT EXISTS idx_notif_order ON notifications (order_id)');

  // A safe device key, minted when the browser cannot keep a cookie (embedded
  // previews, strict privacy modes, in-app webviews). It maps to a customer
  // id only - never a password, never a token - so even a leaked key can do
  // nothing but resume that one customer's own session.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS devices (
      device_key TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  await client.execute('CREATE INDEX IF NOT EXISTS idx_payments_order ON payments (order_id)');

  // seed only on a completely fresh database
  const count = await q1('SELECT COUNT(*) AS c FROM products');
  if (count && count.c === 0) {
    const seed = [
      ['Wireless Earbuds Pro', 'Electronics', 2450, 3200, 40, 'Bluetooth 5.3, 30h battery backup, ENC clear mic, IPX4 sweat proof.', '🎧', '#dbeafe', 4.8, 320, 1],
      ['Smart Watch Series 8', 'Electronics', 3999, 5500, 25, 'AMOLED display, Bluetooth calling, SpO2 + heart rate tracking.', '⌚', '#ede9fe', 4.7, 210, 1],
      ['Bluetooth Speaker Boom', 'Electronics', 1850, 2400, 35, '20W deep bass, 12h playtime, waterproof body.', '🔊', '#dcfce7', 4.6, 150, 1],
      ['Power Bank 20000mAh', 'Electronics', 1650, 2100, 60, '22.5W fast charging, dual output, LED indicator.', '🔋', '#fef9c3', 4.5, 480, 1],
      ['LED Strip Light 5m RGB', 'Electronics', 780, 1100, 80, 'App + remote control, music sync mode, cuttable strip.', '💡', '#ffedd5', 4.4, 260, 0],
      ["Men's Cotton Panjabi", 'Fashion', 1299, 1800, 50, 'Premium Egyptian cotton, slim fit, Eid collection.', '👕', '#e0e7ff', 4.6, 390, 0],
      ["Women's Three Piece Set", 'Fashion', 1850, 2600, 30, 'Georgette kameez with chiffon dupatta, embroidery work.', '👗', '#fce7f3', 4.7, 275, 0],
      ['Running Shoes Pro', 'Fashion', 2299, 3200, 45, 'Lightweight mesh upper, anti-slip sole, breathable.', '👟', '#fee2e2', 4.5, 190, 0],
      ['Sunglasses UV400', 'Fashion', 899, 1400, 70, 'Polarized lens, UV400 protection, metal frame.', '🕶️', '#fef3c7', 4.3, 140, 0],
      ['Backpack 25L Laptop', 'Fashion', 1150, 1600, 55, 'Padded 15.6" laptop sleeve, water resistant, USB port.', '🎒', '#d1fae5', 4.6, 220, 0],
      ['Electric Kettle 1.8L', 'Home & Kitchen', 1450, 1900, 38, 'Stainless steel body, auto cut-off, 1500W fast boil.', '☕', '#ffedd5', 4.5, 310, 0],
      ['Non-Stick Cookware Set', 'Home & Kitchen', 2750, 3800, 20, '5-piece set with glass lid, PFOA free coating.', '🍳', '#e2e8f0', 4.7, 165, 0],
      ['Air Freshener Combo', 'Home & Kitchen', 450, 650, 90, 'Pack of 3 - lavender, jasmine & citrus scents.', '🌸', '#fce7f3', 4.2, 520, 0],
      ['Face Wash Vitamin C', 'Beauty', 650, 850, 65, 'Gentle daily cleanser, brightening formula, 150ml.', '🧴', '#dbeafe', 4.4, 430, 0],
      ['Hair Oil 300ml', 'Beauty', 380, 520, 100, 'Coconut + almond oil blend for strong shiny hair.', '💇', '#fef9c3', 4.3, 610, 0],
      ['Yoga Mat Anti-Slip 6mm', 'Sports', 950, 1300, 42, 'Extra thick cushioning, carry strap included.', '🧘', '#dcfce7', 4.5, 180, 0],
    ];

    await batch(seed.map((p) => ({
      sql: 'INSERT INTO products (name, category, price, old_price, stock, description, emoji, color, rating, sold, is_flash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      args: p,
    })));

    await batch([
      { sql: 'INSERT INTO coupons (code, percent, min_order) VALUES (?, ?, ?)', args: ['WELCOME10', 10, 0] },
      { sql: 'INSERT INTO coupons (code, percent, min_order) VALUES (?, ?, ?)', args: ['EID20', 20, 2000] },
      { sql: 'INSERT INTO coupons (code, percent, min_order) VALUES (?, ?, ?)', args: ['FLAT5', 5, 500] },
    ]);

    // default admin - change this password after first login!
    const hash = bcrypt.hashSync('admin123', 10);
    await run('INSERT INTO users (name, email, phone, password_hash, role) VALUES (?, ?, ?, ?, ?)',
      ['Admin', 'admin@shopbd.com', '01700000000', hash, 'admin']);

    console.log('Database seeded with demo products, coupons and admin account.');
  }

  // demo photos: runs after seeding so a fresh database gets them too. Only
  // fills products that have no photo yet and whose file really exists.
  for (let id = 1; id <= 16; id++) {
    const file = `images/p${id}.jpg`;
    if (fs.existsSync(path.join(__dirname, 'public', file))) {
      await run('UPDATE products SET image = ? WHERE id = ? AND image IS NULL', [file, id]);
    }
  }
}

module.exports = { client, q, q1, run, batch, initDb };
