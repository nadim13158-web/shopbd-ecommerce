// SSLCommerz payment gateway client
//
// SSLCommerz is the largest payment gateway in Bangladesh. One integration
// gives customers every option they expect: bKash, Nagad, Rocket, Upay,
// all major debit/credit cards, internet banking and the bank list.
//
// Setup:
//   1. Create a merchant account at https://sslcommerz.com (free sandbox available)
//   2. Put your credentials in .env:
//        SSLCOMMERZ_STORE_ID=your_store_id
//        SSLCOMMERZ_STORE_PASSWORD=your_store_password
//        SSLCOMMERZ_SANDBOX=true   (use false for live payments)
//        BASE_URL=https://yourdomain.com
//   3. Done. Without credentials the shop quietly falls back to the
//      manual bKash/Nagad/bank verification flow, so development never breaks.

const crypto = require('crypto');

const SANDBOX = String(process.env.SSLCOMMERZ_SANDBOX || 'true') !== 'false';

// SSLCommerz publishes these test credentials for their sandbox - they accept
// any payment without real money, which makes end-to-end testing possible.
const STORE_ID = process.env.SSLCOMMERZ_STORE_ID || (SANDBOX ? 'testbox' : '');
const STORE_PASS = process.env.SSLCOMMERZ_STORE_PASSWORD || (SANDBOX ? 'qwerty' : '');

// The gateway occasionally hangs for tens of seconds. Vercel kills the
// function at ~10s, so we give each gateway call its own deadline and retry
// once - the customer sees "Opening bKash page" for a few seconds at most
// instead of a 502 after the platform timeout.
function fetchWithDeadline(url, options = {}, timeoutMs = 7000) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
}

async function fetchGateway(url, options, attempts = 2, timeoutMs = 4500) {
  let lastErr;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fetchWithDeadline(url, options, timeoutMs);
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 250));
    }
  }
  const e = new Error('The payment gateway is not responding. Please try again in a minute.');
  e.gatewayDown = true;
  e.cause = lastErr;
  throw e;
}

const API_BASE = SANDBOX
  ? 'https://sandbox.sslcommerz.com'
  : 'https://securepay.sslcommerz.com';

const enabled = Boolean(STORE_ID && STORE_PASS);

function baseUrl(req) {
  return (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
}

// Creates a payment session and returns the gateway URL to redirect the
// customer to. Throws with a readable message if the gateway refuses.
// Keeps the gateway page focused on the channel the customer picked on our
// site (e.g. a bKash-only session). V4 honours this on the mobile-banking tab;
// the pre-filtering below is what actually pins it down.
// gateway key appended to redirectGatewayURL: this skips SSLCommerz's own
// "choose a method" screen and lands the customer straight on the page for
// the method they already picked on our checkout.
const CHANNEL_FILTER = {
  bkash: 'bkash',
  nagad: 'nagad',
  rocket: 'dbblmobilebanking',
  upay: 'upay',
  card: 'visacard',
  bank: 'internetbank',
};

async function createSession(order, req) {
  const root = baseUrl(req);

  const body = new URLSearchParams({
    store_id: STORE_ID,
    store_passwd: STORE_PASS,
    total_amount: String(order.total),
    currency: 'BDT',
    tran_id: order.tranId,
    success_url: `${root}/api/payments/success`,
    fail_url: `${root}/api/payments/fail`,
    cancel_url: `${root}/api/payments/cancel`,
    ipn_url: `${root}/api/payments/ipn`,
    cus_name: order.name,
    cus_email: order.email || 'customer@shopbd.com',
    cus_add1: order.address.slice(0, 100),
    cus_city: 'Dhaka',
    cus_state: 'Dhaka',
    cus_postcode: '1200',
    cus_country: 'Bangladesh',
    cus_phone: order.phone,
    shipping_method: 'NO',
    product_name: order.items.map((i) => i.name).join(', ').slice(0, 250),
    product_category: 'General',
    product_profile: 'general',
    num_of_item: String(order.items.reduce((s, i) => s + i.qty, 0)),
  });

  if (order.channel && CHANNEL_FILTER[order.channel]) {
    body.append('multi_card_name', CHANNEL_FILTER[order.channel]);
  }

  const res = await fetchGateway(`${API_BASE}/gwprocess/v4/api.php`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const data = await res.json().catch(() => ({}));

  if (data.status !== 'SUCCESS' || !data.GatewayPageURL) {
    throw new Error(data.failedreason || 'Payment gateway did not start. Please try again.');
  }
  // The plain GatewayPageURL always starts on the card tab, which confused
  // customers who had just tapped bKash. redirectGatewayURL + the channel key
  // opens the matching page directly; if SSLCommerz does not return one we
  // fall back to the normal URL.
  const key = order.channel && CHANNEL_FILTER[order.channel];
  if (key && data.redirectGatewayURL) {
    return `${data.redirectGatewayURL}${key}`;
  }
  return data.GatewayPageURL;
}

// Validates a payment with SSLCommerz before we mark an order as paid.
// Never trust the redirect alone - anyone can type a success URL.
async function validatePayment(valId) {
  const qs = new URLSearchParams({
    val_id: valId,
    store_id: STORE_ID,
    store_passwd: STORE_PASS,
    format: 'json',
  });
  const res = await fetchGateway(`${API_BASE}/validator/api/validationserverAPI.php?${qs}`, {}, 2);
  const data = await res.json().catch(() => ({}));
  return data;
}

// SSLCommerz signs IPN messages; verifying this stops forged callback posts.
function verifyIpnSignature(payload) {
  const received = payload.verify_sign;
  if (!received) return false;
  const keys = Object.keys(payload)
    .filter((k) => k !== 'verify_sign' && k !== 'verify_key' && k !== 'verify_sign_sha2')
    .sort();
  const str = keys.map((k) => `${k}=${payload[k]}`).join('&');
  const key = crypto.createHash('md5').update(STORE_PASS).digest('hex');
  // SSLCommerz signs this string MD5 (v1) and SHA-256 (v2)
  const md5 = crypto.createHmac('md5', key).update(str).digest('hex');
  const sha256 = crypto.createHmac('sha256', key).update(str).digest('hex');
  return received === md5 || received === sha256 || received === payload.verify_sign_sha2;
}

// maps the gateway's card_type back to the shop's channel keys
function channelOf(cardType = '') {
  const t = String(cardType).toLowerCase();
  if (t.includes('bkash')) return 'bkash';
  if (t.includes('nagad')) return 'nagad';
  if (t.includes('rocket') || t.includes('dbbl')) return 'rocket';
  if (t.includes('upay')) return 'upay';
  if (t.includes('bank') || t.includes('internet') || t.includes('nexus')) return 'bank';
  if (t) return 'card';
  return null;
}

function friendlyChannel(cardType = '') {
  const t = String(cardType).toLowerCase();
  if (t.includes('bkash')) return 'bKash';
  if (t.includes('nagad')) return 'Nagad';
  if (t.includes('rocket') || t.includes('dbbl')) return 'Rocket';
  if (t.includes('upay')) return 'Upay';
  if (t.includes('visa')) return 'Visa card';
  if (t.includes('master')) return 'Mastercard';
  if (t.includes('amex')) return 'American Express';
  if (t.includes('bank') || t.includes('internet')) return 'Internet banking';
  return cardType || 'Online payment';
}

module.exports = { enabled, SANDBOX, createSession, validatePayment, verifyIpnSignature, friendlyChannel, channelOf, CHANNEL_FILTER };
