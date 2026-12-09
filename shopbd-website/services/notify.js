// Customer notifications: order confirmations and payment receipts.
//
// Out of the box nothing is sent - every message is written to the
// notifications table so the shop owner (and the customer's order page) can
// see exactly what went out. Drop credentials into .env and the same
// functions start sending real messages with no code changes:
//
//   SMS   - BulksmsBD / any gateway with a simple GET or POST API
//           SMS_API_KEY=xxx            (from bulksmsbd.net or similar)
//           SMS_SENDER_ID=88096xxxxxxx
//   EMAIL - Resend (resend.com), free tier is enough for a small shop
//           RESEND_API_KEY=re_xxx
//           SHOP_EMAIL_FROM=orders@yourdomain.com
//
// If the customer gave a phone number we text them, and if they gave an
// email we email them. Both are recorded either way.

const { run, q } = require('../db');

const SMS_API_KEY = process.env.SMS_API_KEY || '';
const SMS_SENDER_ID = process.env.SMS_SENDER_ID || '';
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const FROM = process.env.SHOP_EMAIL_FROM || 'ShopBD <onboarding@resend.dev>';
const SHOP_NAME = process.env.SHOP_NAME || 'ShopBD';
const SHOP_PHONE = process.env.SHOP_PHONE || '09638-000000';

function itemLines(items, max = 4) {
  const shown = items.slice(0, max).map((i) => `${i.name} x${i.qty}`);
  if (items.length > max) shown.push(`+${items.length - max} more`);
  return shown.join(', ');
}

// "Zayn, your ShopBD order #18 is PAID (৳2,450 via bKash). Items: Wireless
//  Earbuds Pro x1, Power Bank x1. We will call you before delivery."
function paymentMessage(order, channel) {
  return `${order.customer_name.split(' ')[0]}, your ${SHOP_NAME} order #${order.id} is PAID `
    + `(BDT ${Number(order.total).toLocaleString('en-US')} via ${channel || 'online'}). `
    + `Items: ${itemLines(order.items)}. We will call you before delivery. Queries: ${SHOP_PHONE}`;
}

function codMessage(order) {
  return `${order.customer_name.split(' ')[0]}, your ${SHOP_NAME} order #${order.id} is confirmed `
    + `(BDT ${Number(order.total).toLocaleString('en-US')}, cash on delivery). `
    + `Items: ${itemLines(order.items)}. Please keep the amount ready. Queries: ${SHOP_PHONE}`;
}

async function sendSms(phone, text) {
  if (!SMS_API_KEY || !phone) return { sent: false, reason: 'no gateway' };
  try {
    const url = new URL('https://bulksmsbd.net/api/smsapi');
    url.searchParams.set('api_key', SMS_API_KEY);
    url.searchParams.set('type', 'text');
    url.searchParams.set('number', String(phone).replace(/\D/g, ''));
    url.searchParams.set('senderid', SMS_SENDER_ID);
    url.searchParams.set('message', text);
    const res = await fetch(url, { method: 'GET' });
    const body = await res.text();
    return { sent: res.ok, detail: body.slice(0, 200) };
  } catch (err) {
    return { sent: false, reason: err.message };
  }
}

function receiptHtml(order, channel) {
  const rows = order.items.map((i) => `
    <tr>
      <td style="padding:8px 0;border-bottom:1px solid #eee">${i.name}</td>
      <td style="padding:8px 0;border-bottom:1px solid #eee;text-align:center">${i.qty}</td>
      <td style="padding:8px 0;border-bottom:1px solid #eee;text-align:right">৳${(i.price * i.qty).toLocaleString('en-US')}</td>
    </tr>`).join('');
  return `<!DOCTYPE html><html><body style="margin:0;background:#f6f5f2;font-family:Arial,sans-serif;color:#1c1c1e">
  <div style="max-width:560px;margin:24px auto;background:#fff;border-radius:14px;overflow:hidden">
    <div style="background:#23272f;color:#fff;padding:22px 26px">
      <div style="font-size:20px;font-weight:800">Shop<span style="color:#e8611a">BD</span></div>
      <div style="font-size:13px;color:#c9ced6;margin-top:2px">Payment receipt</div>
    </div>
    <div style="padding:24px 26px">
      <p style="margin:0 0 4px;font-size:15px">Hi ${order.customer_name.split(' ')[0]},</p>
      <p style="margin:0 0 18px;font-size:13.5px;color:#5b626c">
        We received your payment of <b style="color:#0f9d58">৳${Number(order.total).toLocaleString('en-US')}</b>
        via <b>${channel || 'online'}</b>. Your order is confirmed.
      </p>
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead><tr style="color:#8a8f98;font-size:11px;text-transform:uppercase">
          <th style="text-align:left;padding-bottom:6px">Item</th>
          <th style="padding-bottom:6px">Qty</th>
          <th style="text-align:right;padding-bottom:6px">Amount</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div style="display:flex;justify-content:space-between;font-size:14px;font-weight:700;padding-top:12px">
        <span>Order #${order.id}</span><span>৳${Number(order.total).toLocaleString('en-US')}</span>
      </div>
      <p style="margin:18px 0 0;font-size:12.5px;color:#5b626c;line-height:1.6">
        Delivering to: ${order.address}<br>
        Phone: ${order.phone}<br>
        Questions? Call ${SHOP_PHONE}.
      </p>
    </div>
  </div>
</body></html>`;
}

async function sendEmail(to, subject, html) {
  if (!RESEND_API_KEY || !to) return { sent: false, reason: 'no gateway' };
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [to], subject, html }),
    });
    return { sent: res.ok, detail: (await res.text()).slice(0, 200) };
  } catch (err) {
    return { sent: false, reason: err.message };
  }
}

// Sends the receipt on every channel we can reach and records each attempt.
async function notifyPayment(order, channel, email) {
  const text = paymentMessage(order, channel);
  const results = [];

  const sms = await sendSms(order.phone, text);
  results.push({ kind: 'sms', target: order.phone, body: text, status: sms.sent ? 'sent' : 'logged' });
  await run('INSERT INTO notifications (order_id, kind, target, body, status) VALUES (?, ?, ?, ?, ?)',
    [order.id, 'sms', order.phone, text, sms.sent ? 'sent' : 'logged']);

  if (email) {
    const mail = await sendEmail(email, `Payment received - order #${order.id}`, receiptHtml(order, channel));
    results.push({ kind: 'email', target: email, body: `Payment receipt for order #${order.id}`, status: mail.sent ? 'sent' : 'logged' });
    await run('INSERT INTO notifications (order_id, kind, target, body, status) VALUES (?, ?, ?, ?, ?)',
      [order.id, 'email', email, `Payment receipt for order #${order.id} (${channel})`, mail.sent ? 'sent' : 'logged']);
  }
  return results;
}

async function notifyCod(order, email) {
  const text = codMessage(order);
  const sms = await sendSms(order.phone, text);
  await run('INSERT INTO notifications (order_id, kind, target, body, status) VALUES (?, ?, ?, ?, ?)',
    [order.id, 'sms', order.phone, text, sms.sent ? 'sent' : 'logged']);

  if (email) {
    const mail = await sendEmail(email, `Order confirmed - #${order.id}`, receiptHtml(order, 'Cash on delivery'));
    await run('INSERT INTO notifications (order_id, kind, target, body, status) VALUES (?, ?, ?, ?, ?)',
      [order.id, 'email', email, `Order confirmation for #${order.id}`, mail.sent ? 'sent' : 'logged']);
  }
}

// every message that went out for an order (shown in the customer's order view)
async function messagesFor(orderId) {
  return q('SELECT kind, target, body, status, created_at FROM notifications WHERE order_id = ? ORDER BY id', [orderId]);
}

module.exports = { notifyPayment, notifyCod, messagesFor, paymentMessage, codMessage, sendSms, sendEmail };
