// Six-digit codes for phone / email verification.
//
// Codes live for 10 minutes, can be tried 5 times, and are single use.
// Like the notification layer, delivery is pluggable: with SMS_API_KEY /
// RESEND_API_KEY set the code really is texted and emailed. Without them the
// code is printed to the server log (and returned once in development) so the
// flow can be tested end to end.

const { q1, run } = require('../db');
const { sendSms, sendEmail } = require('./notify');

const PURPOSE_TEXT = {
  register: 'verify your account',
  email: 'verify your email',
  phone: 'verify your phone',
};

function makeCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

async function createCode(target, purpose) {
  const code = makeCode();
  const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
  // old codes for this target stop working as soon as a new one is requested
  await run("UPDATE verify_codes SET used = 1 WHERE target = ? AND purpose = ? AND used = 0", [target, purpose]);
  await run('INSERT INTO verify_codes (target, code, purpose, expires_at) VALUES (?, ?, ?, ?)', [target, code, purpose, expires]);
  return code;
}

async function deliverCode(target, code, purpose) {
  const text = `${code} is your ${process.env.SHOP_NAME || 'ShopBD'} code to ${PURPOSE_TEXT[purpose] || 'verify'} (valid 10 minutes).`;
  if (target.includes('@')) {
    await sendEmail(target, 'Your ShopBD verification code', `<p style="font-family:Arial;font-size:15px">${text}</p>`);
  } else {
    await sendSms(target, text);
  }
  console.log(`[verify] ${purpose} code for ${target}: ${code}`);
  return text;
}

async function checkCode(target, purpose, code) {
  if (!target || !code) return { ok: false, error: 'Missing code.' };
  const row = await q1(
    "SELECT * FROM verify_codes WHERE target = ? AND purpose = ? AND used = 0 ORDER BY id DESC LIMIT 1",
    [target, purpose]
  );
  if (!row) return { ok: false, error: 'The code has expired. Please request a new one.' };
  if (row.tries >= 5) return { ok: false, error: 'Too many wrong attempts. Request a new code.' };
  if (new Date(row.expires_at + 'Z') < new Date()) {
    return { ok: false, error: 'The code has expired. Please request a new one.' };
  }
  if (String(row.code) !== String(code).trim()) {
    await run('UPDATE verify_codes SET tries = tries + 1 WHERE id = ?', [row.id]);
    return { ok: false, error: 'That code does not match. Please check and try again.' };
  }
  await run('UPDATE verify_codes SET used = 1 WHERE id = ?', [row.id]);
  return { ok: true };
}

// only when no SMS / email gateway is configured - otherwise the code would
// leak into the browser. Never true once credentials are in .env.
function devCode(code) {
  const offline = !process.env.SMS_API_KEY && !process.env.RESEND_API_KEY;
  return offline && process.env.NODE_ENV !== 'production' ? code : undefined;
}

module.exports = { createCode, deliverCode, checkCode, devCode };
