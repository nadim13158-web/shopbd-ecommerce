const express = require('express');
const { q, q1, run } = require('../db');
const { requireAdmin } = require('../middleware/auth');

const router = express.Router();
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
router.use(requireAdmin);

const STATUSES = ['pending', 'confirmed', 'shipped', 'delivered', 'cancelled'];

// GET /api/admin/stats
router.get('/stats', ah(async (req, res) => {
  // money we have actually collected: paid online/manual orders + delivered COD
  const revenue = (await q1(
    "SELECT COALESCE(SUM(total), 0) AS v FROM orders WHERE status != 'cancelled' AND (payment_status = 'paid' OR (payment_method = 'cod' AND status = 'delivered'))"
  )).v;
  const awaitingPayment = (await q1("SELECT COUNT(*) AS c FROM orders WHERE payment_status = 'unpaid' AND status != 'cancelled'")).c;
  const orders = (await q1('SELECT COUNT(*) AS c FROM orders')).c;
  const users = (await q1('SELECT COUNT(*) AS c FROM users')).c;
  const products = (await q1('SELECT COUNT(*) AS c FROM products')).c;
  const pending = (await q1("SELECT COUNT(*) AS c FROM orders WHERE status = 'pending'")).c;
  res.json({ revenue, orders, users, products, pending, awaitingPayment });
}));

// GET /api/admin/orders?status=
router.get('/orders', ah(async (req, res) => {
  const { status } = req.query;
  const orders = status
    ? await q('SELECT * FROM orders WHERE status = ? ORDER BY id DESC', [status])
    : await q('SELECT * FROM orders ORDER BY id DESC LIMIT 200');
  orders.forEach((o) => (o.items = JSON.parse(o.items_json)));
  res.json({ orders });
}));

// PATCH /api/admin/orders/:id/status  { status }
router.patch('/orders/:id/status', ah(async (req, res) => {
  const { status } = req.body || {};
  if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status.' });

  const order = await q1('SELECT * FROM orders WHERE id = ?', [req.params.id]);
  if (!order) return res.status(404).json({ error: 'Order not found.' });

  // put the stock back when an order is cancelled
  if (status === 'cancelled' && order.status !== 'cancelled') {
    const items = JSON.parse(order.items_json);
    for (const i of items) {
      await run('UPDATE products SET stock = stock + ?, sold = MAX(0, sold - ?) WHERE id = ?', [i.qty, i.qty, i.id]);
    }
  }

  await run('UPDATE orders SET status = ? WHERE id = ?', [status, order.id]);
  res.json({ message: `Order #${order.id} marked as ${status}.` });
}));

// PATCH /api/admin/orders/:id/payment  { paid: true, note }
// Used for manual bKash / Nagad / bank transfers once the TrxID is verified.
router.patch('/orders/:id/payment', ah(async (req, res) => {
  const order = await q1('SELECT * FROM orders WHERE id = ?', [req.params.id]);
  if (!order) return res.status(404).json({ error: 'Order not found.' });

  const paid = Boolean(req.body && req.body.paid);
  await run("UPDATE orders SET payment_status = ?, pay_channel = COALESCE(pay_channel, ?) WHERE id = ?", [
    paid ? 'paid' : 'unpaid',
    order.pay_channel || order.payment_method,
    order.id,
  ]);
  res.json({ message: `Order #${order.id} marked as ${paid ? 'paid' : 'unpaid'}.` });
}));

// POST /api/admin/products
// GET /api/admin/products - every product including the hidden ones
router.get('/products', ah(async (req, res) => {
  const products = await q('SELECT * FROM products ORDER BY id DESC');
  res.json({ products });
}));

router.post('/products', ah(async (req, res) => {
  const { name, category, price, oldPrice, stock, description, emoji, color, image } = req.body || {};
  if (!name || !category || !(Number(price) > 0)) {
    return res.status(400).json({ error: 'Name, category and a valid price are required.' });
  }
  const { id } = await run(
    'INSERT INTO products (name, category, price, old_price, stock, description, emoji, color, image) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [name, category, Number(price), oldPrice ? Number(oldPrice) : null, parseInt(stock, 10) || 0, description || '', emoji || '🛍️', color || '#e0f2fe', image || null]
  );

  const product = await q1('SELECT * FROM products WHERE id = ?', [id]);
  res.status(201).json({ product });
}));

// PUT /api/admin/products/:id
router.put('/products/:id', ah(async (req, res) => {
  const { name, category, price, oldPrice, stock, description, isFlash, active } = req.body || {};
  const product = await q1('SELECT * FROM products WHERE id = ?', [req.params.id]);
  if (!product) return res.status(404).json({ error: 'Product not found.' });

  await run(
    'UPDATE products SET name = ?, category = ?, price = ?, old_price = ?, stock = ?, description = ?, is_flash = ?, active = ? WHERE id = ?',
    [
      name || product.name,
      category || product.category,
      Number(price) > 0 ? Number(price) : product.price,
      oldPrice !== undefined && oldPrice !== null ? Number(oldPrice) || null : product.old_price,
      stock !== undefined ? parseInt(stock, 10) || 0 : product.stock,
      description !== undefined ? description : product.description,
      isFlash !== undefined ? (isFlash ? 1 : 0) : product.is_flash,
      // active is what the admin panel's status switch sends
      active !== undefined ? (active ? 1 : 0) : product.active,
      product.id,
    ]
  );

  res.json({ message: 'Product updated.' });
}));

// DELETE /api/admin/products/:id
router.delete('/products/:id', ah(async (req, res) => {
  await run('DELETE FROM products WHERE id = ?', [req.params.id]);
  res.json({ message: 'Product deleted.' });
}));

// GET /api/admin/coupons
router.get('/coupons', ah(async (req, res) => {
  res.json({ coupons: await q('SELECT * FROM coupons') });
}));

// POST /api/admin/coupons  { code, percent, minOrder }
router.post('/coupons', ah(async (req, res) => {
  const { code, percent, minOrder } = req.body || {};
  if (!code || !(Number(percent) > 0) || Number(percent) > 90) {
    return res.status(400).json({ error: 'Enter a code and a discount percent (1-90).' });
  }
  try {
    await run('INSERT INTO coupons (code, percent, min_order) VALUES (?, ?, ?)',
      [code.trim().toUpperCase(), Number(percent), Number(minOrder) || 0]);
  } catch (e) {
    return res.status(409).json({ error: 'This coupon code already exists.' });
  }
  res.status(201).json({ message: 'Coupon created.' });
}));

module.exports = router;
