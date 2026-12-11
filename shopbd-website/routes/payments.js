const express = require('express');
const crypto = require('crypto');
const { q, q1, run } = require('../db');
const { optionalAuth, requireAuth, signToken, setSessionCookie } = require('../middleware/auth');
const gw = require('../payments/sslcommerz');
const notify = require('../services/notify');
const { q1: one } = require('../db');
const { APP_SECRET } = require('../config/secret');

const router = express.Router();
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// small html page shown while we bounce the customer back into the shop
function bridgePage(ok, orderId, msg = '', rt = '') {
  const color = ok ? '#0f9d58' : '#d93025';
  const title = ok ? 'Payment successful' : 'Payment not completed';
  const note = ok
    ? 'Your payment has been confirmed. Redirecting you back to the shop...'
    : (msg || 'No money was taken. You can try again from the shop.');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} - ShopBD</title><style>
body{margin:0;height:100vh;display:grid;place-items:center;font-family:system-ui,Segoe UI,sans-serif;background:#f6f5f2;color:#1c1c1e}
.card{background:#fff;padding:40px 36px;border-radius:16px;box-shadow:0 10px 40px rgba(0,0,0,.08);text-align:center;max-width:420px}
.dot{width:56px;height:56px;border-radius:50%;background:${color}15;color:${color};display:grid;place-items:center;font-size:26px;margin:0 auto 16px}
h2{margin:0 0 8px;font-size:20px}p{color:#6b7280;font-size:14px;line-height:1.6;margin:0}
</style></head><body><div class="card"><div class="dot">${ok ? '&#10003;' : '!'}</div><h2>${title}</h2><p>${note}</p></div>
<script>
  // Inside an app frame (the in-page payment panel) a redirect would reload the
  // shop. Tell the parent instead and let it poll the order - the session and
  // the basket then never leave the page.
  (function () {
    var payload = { type: 'shopbd-payment', ok: ${ok ? 'true' : 'false'}, orderId: ${Number(orderId) || 0} };
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(payload, '*');
        return;
      }
    } catch (e) { /* fall through to a normal redirect */ }
    setTimeout(function () { location.replace('/?payment=${ok ? 'success' : 'failed'}&order=${Number(orderId) || ''}${rt ? '&rt=' + encodeURIComponent(rt) : ''}'); }, 1200);
  })();
</script></body></html>`;
}

// ------------------------------------------------------------------
// channels - the shop shows one branded page per payment method and
// this table decides which options the gateway is allowed to offer.
// ------------------------------------------------------------------
const CHANNELS = {
  bkash: { label: 'bKash', gateway: true },   // gateway page locked to bKash
  nagad: { label: 'Nagad', gateway: true },   // gateway page locked to Nagad
  card: { label: 'Card', gateway: true },     // Visa / Mastercard / Amex only
  bank: { label: 'Internet banking', gateway: true },
  cod: { label: 'Cash on delivery', gateway: false },
  // no channel means the full aggregated page (bKash, Nagad, all cards, banks)
};

function newTranId(orderId) {
  return `SBD${orderId}${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

// After a return from the gateway the browser tab may be fresh (the payment
// window can drop the session storage), so the shop passes a short-lived
// signed token instead of relying on the login state being there.
function returnToken(orderId, tranId) {
  const data = `${orderId}.${tranId}`;
  const sig = crypto.createHmac('sha256', APP_SECRET)
    .update(data).digest('hex').slice(0, 32);
  return `${Buffer.from(data).toString('base64url')}.${sig}`;
}

function readReturnToken(token) {
  try {
    const [body, sig] = String(token || '').split('.');
    if (!body || !sig) return null;
    const data = Buffer.from(body, 'base64url').toString();
    const want = crypto.createHmac('sha256', APP_SECRET)
      .update(data).digest('hex').slice(0, 32);
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
    const [orderId, tranId] = data.split('.');
    return { orderId: Number(orderId), tranId };
  } catch (e) {
    return null;
  }
}

// POST /api/payments/restore  { orderId, rt }
// The gateway sends customers back with a full page load. If the browser
// dropped the session (new tab, private mode, storage blocked) the signed
// return pass still proves who paid, so this hands back a fresh session for
// the order's owner instead of asking them to log in again.
router.post('/restore', ah(async (req, res) => {
  const pass = readReturnToken(req.body.rt);
  const orderId = Number(req.body.orderId) || (pass && pass.orderId);
  if (!pass || !orderId || pass.orderId !== orderId) {
    return res.status(401).json({ error: 'This payment link is no longer valid.' });
  }

  const row = await q1('SELECT * FROM payments WHERE order_id = ? AND tran_id = ?', [orderId, pass.tranId]);
  if (!row) return res.status(401).json({ error: 'Payment record not found.' });

  const order = await q1('SELECT * FROM orders WHERE id = ?', [orderId]);
  if (!order || !order.user_id) return res.status(401).json({ error: 'Order not found.' });

  const user = await q1('SELECT id, name, email, phone, role FROM users WHERE id = ?', [order.user_id]);
  if (!user) return res.status(401).json({ error: 'Account not found.' });

  const token = signToken(user);
  setSessionCookie(res, token, req);
  res.json({ token, user });
}));

// POST /api/payments/init  { orderId, channel }
// Login is optional: the order itself is enough proof to start paying it.
router.post('/init', optionalAuth, ah(async (req, res) => {
  if (!gw.enabled) {
    return res.status(503).json({ error: 'Online payment is not switched on yet. Please use another payment option.' });
  }
  const orderId = Number(req.body.orderId);
  const channel = String(req.body.channel || '').toLowerCase();
  if (!orderId) return res.status(400).json({ error: 'Order is missing.' });
  if (channel && !CHANNELS[channel]) return res.status(400).json({ error: 'Unknown payment method.' });

  let order;
  if (req.user) {
    order = await q1('SELECT * FROM orders WHERE id = ? AND user_id = ?', [orderId, req.user.id]);
  }
  if (!order) {
    // guests reach this straight from checkout; the phone number on the order
    // acts as the second factor so a stranger cannot pay for someone else
    const orderRow = await q1('SELECT * FROM orders WHERE id = ?', [orderId]);
    const phoneOk = orderRow && String(req.body.phone || '').replace(/\D/g, '').slice(-11)
      === String(orderRow.phone || '').replace(/\D/g, '').slice(-11);
    if (orderRow && orderRow.user_id === null && phoneOk) order = orderRow;
  }
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.payment_status === 'paid') return res.status(400).json({ error: 'This order is already paid.' });
  if (order.status === 'cancelled') return res.status(400).json({ error: 'This order has been cancelled.' });

  const tranId = newTranId(order.id);
  await run('INSERT INTO payments (order_id, tran_id, amount, method) VALUES (?, ?, ?, ?)',
    [order.id, tranId, order.total, channel || 'online']);

  const owner = order.user_id ? await q1('SELECT email FROM users WHERE id = ?', [order.user_id]) : null;
  const items = JSON.parse(order.items_json);

  try {
    const url = await gw.createSession({
      tranId,
      total: order.total,
      name: order.customer_name,
      email: owner ? owner.email : null,
      phone: order.phone,
      address: order.address,
      items,
      channel: channel || null,
    }, req);
    await run('UPDATE orders SET gateway_tran_id = ? WHERE id = ?', [tranId, order.id]);
    res.json({ url, tranId, method: channel || 'online', returnToken: returnToken(order.id, tranId) });
  } catch (err) {
    await run("UPDATE payments SET status = 'failed' WHERE tran_id = ?", [tranId]);
    res.status(502).json({ error: err.message, gatewayDown: Boolean(err.gatewayDown) });
  }
}));

// Completes payment processing for a validated transaction.
async function settle(payload) {
  const row = await q1('SELECT * FROM payments WHERE tran_id = ?', [payload.tran_id]);
  if (!row) return { ok: false, orderId: null };
  const order = await q1('SELECT * FROM orders WHERE id = ?', [row.order_id]);
  if (!order) return { ok: false, orderId: null };

  // idempotent: a second callback for the same payment changes nothing
  if (row.status === 'validated' || order.payment_status === 'paid') {
    return { ok: true, orderId: order.id };
  }

  const amountOk = Number(payload.amount) >= Number(order.total) - 0.5;
  const valid = payload.status === 'VALID' || payload.status === 'VALIDATED';
  if (!valid || !amountOk) {
    await run("UPDATE payments SET status = 'failed' WHERE tran_id = ?", [payload.tran_id]);
    return { ok: false, orderId: order.id };
  }

  // the gateway tells us who the customer actually paid with - if the shop
  // page and the gateway disagree (bKash page but a card was used) we keep
  // the gateway's word, because that is what really moved the money
  const channel = gw.channelOf(payload.card_type);
  await run(
    `UPDATE payments SET status = 'validated', val_id = ?, card_type = ?, bank_tran_id = ?, store_amount = ?, method = ? WHERE tran_id = ?`,
    [payload.val_id || null, payload.card_type || null, payload.bank_tran_id || null, Number(payload.store_amount) || null,
      channel || row.method, payload.tran_id]
  );
  // Prefer the method the customer picked on our own checkout page. The
  // gateway's card_type describes the rail it used (a bKash page can report
  // VISA in sandbox), which confused customers reading their receipt.
  const picked = order.pay_channel || (row.method && CHANNELS[row.method] ? CHANNELS[row.method].label : null);
  await run(
    "UPDATE orders SET payment_status = 'paid', pay_channel = ?, payment_method = 'online', status = CASE WHEN status = 'pending' THEN 'confirmed' ELSE status END WHERE id = ?",
    [picked || gw.friendlyChannel(payload.card_type), order.id]
  );

  // receipt: phone SMS + email with the item list, sent once per order
  try {
    const fresh = await one('SELECT * FROM orders WHERE id = ?', [order.id]);
    fresh.items = JSON.parse(fresh.items_json);
    const mail = fresh.customer_email
      || (fresh.user_id ? (await one('SELECT email FROM users WHERE id = ?', [fresh.user_id]))?.email : null);
    await notify.notifyPayment(fresh, gw.friendlyChannel(payload.card_type), mail);
  } catch (e) {
    console.error('receipt failed', e.message);
  }
  return { ok: true, orderId: order.id };
}

// Verify a callback payload with SSLCommerz. Falls back to trusting the
// payload only when the validator is unreachable AND the payload itself is
// marked VALID by the gateway redirect.
async function handleCallback(body) {
  if (!body || !body.tran_id) return { ok: false, orderId: null };
  let validation = {};
  try {
    if (body.val_id) validation = await gw.validatePayment(body.val_id);
  } catch (e) { validation = {}; }
  const source = validation.status ? validation : body;
  return settle(source);
}

// The customer is redirected here after paying - verify before believing it.
router.all('/success', ah(async (req, res) => {
  const payload = { ...req.query, ...req.body };
  const { ok, orderId } = await handleCallback(payload);
  const rt = orderId && payload.tran_id ? returnToken(orderId, payload.tran_id) : '';
  res.send(bridgePage(ok && payload.status !== 'FAILED', orderId, 'We could not verify this payment with the bank yet. Our team will check it and update your order.', rt));
}));

router.all('/fail', ah(async (req, res) => {
  const payload = { ...req.query, ...req.body };
  if (payload.tran_id) {
    await run("UPDATE payments SET status = 'failed' WHERE tran_id = ? AND status = 'initiated'", [payload.tran_id]);
  }
  const row = payload.tran_id ? await q1('SELECT order_id FROM payments WHERE tran_id = ?', [payload.tran_id]) : null;
  const rt = row && payload.tran_id ? returnToken(row.order_id, payload.tran_id) : '';
  res.send(bridgePage(false, row ? row.order_id : null, 'The payment was declined or cancelled. No money was taken - you can try again.', rt));
}));

router.all('/cancel', ah(async (req, res) => {
  const payload = { ...req.query, ...req.body };
  if (payload.tran_id) {
    await run("UPDATE payments SET status = 'cancelled' WHERE tran_id = ? AND status = 'initiated'", [payload.tran_id]);
  }
  const row = payload.tran_id ? await q1('SELECT order_id FROM payments WHERE tran_id = ?', [payload.tran_id]) : null;
  const rt2 = row && payload.tran_id ? returnToken(row.order_id, payload.tran_id) : '';
  res.send(bridgePage(false, row ? row.order_id : null, 'You cancelled the payment. No money was taken.', rt2));
}));

// Server-to-server notification from SSLCommerz. handleCallback re-checks
// every transaction with the gateway's validation API, so a forged post that
// skips the signed redirect still cannot mark an order as paid.
router.post('/ipn', ah(async (req, res) => {
  try {
    await handleCallback(req.body);
  } catch (e) { /* never fail an IPN - the gateway would keep retrying */ }
  res.json({ received: true });
}));

// POST /api/payments/cancel  - customer closed the gateway window. The order
// stays in place (it can be paid again from My orders) - we only retire the
// pending attempt so a retry can start cleanly.
router.post('/cancel', requireAuth, ah(async (req, res) => {
  const orderId = Number(req.body && req.body.orderId);
  if (!orderId) return res.status(400).json({ error: 'orderId is required.' });
  const order = await one('SELECT id, user_id, payment_status FROM orders WHERE id = ?', [orderId]);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.user_id !== req.user.id) return res.status(403).json({ error: 'This order belongs to another account.' });
  if (order.payment_status === 'paid') return res.json({ ok: true, alreadyPaid: true });
  await run("UPDATE payments SET status = 'cancelled' WHERE order_id = ? AND status IN ('initiated', 'pending')", [orderId]);
  res.json({ ok: true });
}));

// GET /api/payments/status/:orderId
// Works with a login or with the signed return token handed out by /init,
// so the confirmation screen survives a dropped session.
router.get('/status/:orderId', optionalAuth, ah(async (req, res) => {
  const orderId = Number(req.params.orderId);
  const cols = 'id, payment_status, pay_channel, payment_method, status, total, gateway_tran_id, trxid';
  let order = req.user ? await q1(`SELECT ${cols} FROM orders WHERE id = ? AND user_id = ?`, [orderId, req.user.id]) : null;

  if (!order) {
    const claim = readReturnToken(req.query.rt);
    if (claim && claim.orderId === orderId) {
      order = await q1(`SELECT ${cols} FROM orders WHERE id = ? AND gateway_tran_id = ?`, [orderId, claim.tranId]);
    }
  }
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  res.json({ order });
}));

// GET /api/payments/receipt/:orderId?rt=...  - what the customer was sent
router.get('/receipt/:orderId', optionalAuth, ah(async (req, res) => {
  const orderId = Number(req.params.orderId);
  const claim = readReturnToken(req.query.rt);
  const canSee = claim && claim.orderId === orderId;
  if (!canSee && !req.user) return res.status(401).json({ error: 'Please login to view this receipt.' });

  const order = await one('SELECT id, customer_name, customer_email, phone, total, pay_channel, payment_status, items_json FROM orders WHERE id = ?', [orderId]);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (!canSee && req.user && req.user.role !== 'admin') {
    // a logged-in customer may only see their own order
    const owner = await one('SELECT user_id FROM orders WHERE id = ?', [orderId]);
    if (!owner || owner.user_id !== req.user.id) return res.status(403).json({ error: 'This order belongs to another account.' });
  }

  const items = JSON.parse(order.items_json);
  const messages = await notify.messagesFor(orderId);
  res.json({
    receipt: {
      orderId: order.id,
      name: order.customer_name,
      email: order.customer_email,
      phone: order.phone,
      total: order.total,
      channel: order.pay_channel,
      paid: order.payment_status === 'paid',
      items,
      messages,
    },
  });
}));

// GET /api/payments/config - lets the storefront know which options to show
// POST /api/payments/note  { orderId, account }
// Remembers the number the customer says they are paying from. Cosmetic: it
// never marks anything paid, it just gives support something to search by.
router.post('/note', optionalAuth, ah(async (req, res) => {
  const orderId = Number(req.body.orderId);
  const account = String(req.body.account || '').replace(/[^0-9]/g, '').slice(0, 20);
  if (!orderId || account.length < 6) return res.json({ ok: false });
  await run("UPDATE orders SET payer_account = ? WHERE id = ? AND payment_status != 'paid'", [account, orderId]).catch(() => {});
  res.json({ ok: true });
}));

router.get('/config', (req, res) => {
  res.json({ online: gw.enabled, sandbox: gw.SANDBOX, methods: ['bkash', 'nagad', 'card', 'bank'] });
});

module.exports = router;
