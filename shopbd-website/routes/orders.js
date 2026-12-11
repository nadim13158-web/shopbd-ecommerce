const express = require('express');
const { q, q1, run, batch } = require('../db');
const { requireAuth } = require('../middleware/auth');
const notify = require('../services/notify');

const router = express.Router();
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// 'online' goes through the SSLCommerz gateway; the rest are manual flows
// (mobile banking transfer / bank deposit / cash on delivery).
const PAYMENT_METHODS = ['online', 'bkash', 'nagad', 'card', 'bank', 'cod'];
const FREE_DELIVERY_MIN = 1500;
const DELIVERY_CHARGE = 60;
const PHONE_RE = /^01[3-9]\d{8}$/;

// POST /api/orders/coupons/validate  { code, subtotal }
// A mistyped coupon is a normal thing customers do, so this answers 200 with
// { valid: false, error } instead of a 4xx. Browsers paint 4xx responses in
// red in the console and that made a working shop look broken.
router.post('/coupons/validate', ah(async (req, res) => {
  const { code, subtotal } = req.body || {};
  if (!code || !String(code).trim()) return res.json({ valid: false, error: 'Enter a coupon code.' });

  const coupon = await q1('SELECT * FROM coupons WHERE code = ? AND active = 1', [String(code).trim().toUpperCase()]);
  if (!coupon) return res.json({ valid: false, error: 'Invalid coupon code.' });

  const sub = Number(subtotal) || 0;
  if (sub < coupon.min_order) {
    return res.json({ valid: false, error: `This coupon needs a minimum order of ৳${coupon.min_order}.` });
  }

  const discount = Math.round((sub * coupon.percent) / 100);
  res.json({ valid: true, code: coupon.code, percent: coupon.percent, discount });
}));

// POST /api/orders  (login required - the shop needs a customer to notify)
// Prices are always re-checked from the database - never trust the client.
router.post('/', requireAuth, ah(async (req, res) => {
  const { items, customerName, phone, address, paymentMethod, trxid, coupon } = req.body || {};

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Your cart is empty.' });
  }
  if (!customerName || customerName.trim().length < 2) {
    return res.status(400).json({ error: 'Please enter your name.' });
  }
  if (!phone || !PHONE_RE.test(phone.replace(/[\s-]/g, ''))) {
    return res.status(400).json({ error: 'Please enter a valid phone number (01XXXXXXXXX).' });
  }
  if (!address || address.trim().length < 8) {
    return res.status(400).json({ error: 'Please enter your full delivery address.' });
  }
  if (!PAYMENT_METHODS.includes(paymentMethod)) {
    return res.status(400).json({ error: 'Please choose a payment method.' });
  }
  // bKash / Nagad / card / bank are completed on their own online payment
  // page, so the transaction is recorded by the gateway instead of the customer
  const manualMethod = false;

  // rebuild the order from the database and check stock
  const orderItems = [];
  let subtotal = 0;

  for (const item of items) {
    const qty = Math.max(1, Math.min(parseInt(item.qty, 10) || 1, 20));
    const product = await q1('SELECT * FROM products WHERE id = ?', [parseInt(item.id, 10)]);
    if (!product) return res.status(400).json({ error: `Product #${item.id} is no longer available.` });
    if (product.stock < qty) {
      return res.status(400).json({ error: `"${product.name}" has only ${product.stock} item(s) left.` });
    }
    orderItems.push({ id: product.id, name: product.name, price: product.price, qty });
    subtotal += product.price * qty;
  }

  // coupon discount
  let discount = 0;
  let couponCode = null;
  if (coupon) {
    const c = await q1('SELECT * FROM coupons WHERE code = ? AND active = 1', [String(coupon).trim().toUpperCase()]);
    if (c && subtotal >= c.min_order) {
      discount = Math.round((subtotal * c.percent) / 100);
      couponCode = c.code;
    }
  }

  const delivery = subtotal - discount >= FREE_DELIVERY_MIN ? 0 : DELIVERY_CHARGE;
  const total = subtotal - discount + delivery;

  // insert order + decrement stock atomically
  const statements = [
    {
      sql: `INSERT INTO orders (user_id, customer_name, phone, address, customer_email, items_json, subtotal, delivery_charge, discount, total, payment_method, pay_channel, trxid, coupon)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        req.user.id,
        customerName.trim(),
        phone.replace(/[\s-]/g, ''),
        address.trim(),
        (await q1('SELECT email FROM users WHERE id = ?', [req.user.id]))?.email || null,
        JSON.stringify(orderItems),
        subtotal,
        delivery,
        discount,
        total,
        paymentMethod,
        // remember which branded counter the customer picked (bkash/nagad/...)
        paymentMethod !== 'cod' && paymentMethod !== 'online' ? paymentMethod : null,
        manualMethod && trxid ? trxid.trim().toUpperCase() : null,
        couponCode,
      ],
    },
    ...orderItems.map((i) => ({
      sql: 'UPDATE products SET stock = stock - ?, sold = sold + ? WHERE id = ?',
      args: [i.qty, i.qty, i.id],
    })),
  ];

  const results = await batch(statements);
  const orderId = Number(results[0].lastInsertRowid);

  const order = await q1('SELECT * FROM orders WHERE id = ?', [orderId]);
  order.items = JSON.parse(order.items_json);

  if (paymentMethod === 'cod') {
    const email = order.customer_email;
    notify.notifyCod(order, email).catch((e) => console.error('notify failed', e.message));
  }

  res.status(201).json({ order });
}));

// GET /api/orders/mine
router.get('/mine', requireAuth, ah(async (req, res) => {
  const orders = await q('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC', [req.user.id]);
  orders.forEach((o) => (o.items = JSON.parse(o.items_json)));
  res.json({ orders });
}));

// GET /api/orders/track/:id?phone=01XXXXXXXXX  (public - for guests to track)
// Answers 200 with { ok:false } for "not found" / "wrong phone". These are
// ordinary outcomes of a lookup form, not server faults, and a 4xx makes the
// browser print a scary red line in the console for something the page has
// already explained in plain words.
router.get('/track/:id', ah(async (req, res) => {
  const order = await q1('SELECT * FROM orders WHERE id = ?', [req.params.id]);
  if (!order) return res.json({ ok: false, error: 'No order found with this ID.' });
  if (req.query.phone && req.query.phone.replace(/[\s-]/g, '') !== order.phone) {
    return res.json({ ok: false, error: 'Phone number does not match this order.' });
  }
  order.items = JSON.parse(order.items_json);
  res.json({ ok: true, order });
}));

// POST /api/orders/:id/cancel  (only while still pending)
router.post('/:id/cancel', requireAuth, ah(async (req, res) => {
  const order = await q1('SELECT * FROM orders WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.status !== 'pending') {
    return res.status(400).json({ error: 'This order can no longer be cancelled.' });
  }
  if (order.payment_status === 'paid') {
    return res.status(400).json({ error: 'This order is already paid. Please contact support for a refund.' });
  }

  await run("UPDATE orders SET status = 'cancelled' WHERE id = ?", [order.id]);

  // release the reserved stock back into the catalogue
  const items = JSON.parse(order.items_json);
  for (const i of items) {
    await run('UPDATE products SET stock = stock + ?, sold = MAX(0, sold - ?) WHERE id = ?', [i.qty, i.qty, i.id]);
  }

  res.json({ message: 'Order cancelled successfully.' });
}));

module.exports = router;
