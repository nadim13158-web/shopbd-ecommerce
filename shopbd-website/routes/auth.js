const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { q1, run } = require('../db');
const { signToken, optionalAuth, setSessionCookie, clearSessionCookie } = require('../middleware/auth');
const { createCode, deliverCode, checkCode, devCode } = require('../services/verify');

const router = express.Router();
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^01[3-9]\d{8}$/;

function cleanPhone(p) { return String(p || '').replace(/[\s-]/g, ''); }

function publicUser(u) {
  return { id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role };
}

// POST /api/auth/register  { name, email, phone, password }
// Both email and phone are required - the shop texts the receipt to the phone
// and emails it as well, so it needs both before an account exists.
// ------------------------------------------------------------------
// device keys
// Browsers that refuse cookies (a sandboxed preview iframe, private mode,
// locked-down webviews) would log the customer out on every page load. The
// frontend then asks for a device key instead: a random id that maps to the
// user id only. It restores a session, it holds no password and no token.
// ------------------------------------------------------------------
// Browser fingerprint for the session-echo fallback. Deliberately coarse:
// exact IP + exact user-agent, nothing else, and it can only ever resume the
// SAME customer who used this connection minutes ago.
function fingerprint(req) {
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || '';
  const ua = String(req.headers['user-agent'] || '').slice(0, 240);
  return crypto.createHash('sha256').update(ip + '|' + ua).digest('hex').slice(0, 40);
}
// The echo fallback exists for embedded previews, which strip cookies from
// sandboxed frames. On a real domain cookies work, so the fallback is OFF
// there unless the operator explicitly opts in with ECHO_SESSION=1. A shared
// IP (an office NAT) can therefore never hand one customer another's session
// on a production deployment.
async function issueDeviceKey(userId) {
  if (!userId) return null;
  const key = crypto.randomBytes(24).toString('base64url');
  await run('INSERT INTO devices (device_key, user_id) VALUES (?, ?)', [key, userId]);
  return key;
}

router.post('/register', ah(async (req, res) => {
  const { name, email, phone, password } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanNo = cleanPhone(phone);

  if (!name || name.trim().length < 2) return res.status(400).json({ error: 'Please enter your full name.' });
  if (!EMAIL_RE.test(cleanEmail)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (!PHONE_RE.test(cleanNo)) return res.status(400).json({ error: 'Please enter a valid phone number (01XXXXXXXXX).' });
  if (!password || password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });

  const byEmail = await q1('SELECT id FROM users WHERE email = ?', [cleanEmail]);
  if (byEmail) return res.status(409).json({ error: 'An account with this email already exists. Please login.' });
  const byPhone = await q1('SELECT id FROM users WHERE phone = ?', [cleanNo]);
  if (byPhone) return res.status(409).json({ error: 'An account with this phone number already exists. Please login.' });

  const hash = bcrypt.hashSync(password, 10);
  const { id } = await run(
    'INSERT INTO users (name, email, phone, password_hash) VALUES (?, ?, ?, ?)',
    [name.trim(), cleanEmail, cleanNo, hash]
  );

  const user = { id, name: name.trim(), email: cleanEmail, phone: cleanNo, role: 'customer' };
  const token = signToken(user);
  // the httpOnly cookie is what keeps the customer logged in across the
  // payment gateway round-trip (full page load, sometimes a fresh tab)
  setSessionCookie(res, token, req);
  const deviceKey = req.body && req.body.wantDeviceKey ? await issueDeviceKey(user.id) : null;
  res.status(201).json({ token, user, deviceKey });
}));

// POST /api/auth/login  { identifier, password }
// identifier is either the email or the phone number - whichever the
// customer remembers. Both are on the same account at registration.
router.post('/login', ah(async (req, res) => {
  const { identifier, password } = req.body || {};
  if (!identifier || !password) return res.status(400).json({ error: 'Email (or phone) and password are required.' });

  const id = String(identifier).trim();
  let user = null;
  if (id.includes('@')) {
    user = await q1('SELECT * FROM users WHERE email = ?', [id.toLowerCase()]);
  } else {
    user = await q1('SELECT * FROM users WHERE phone = ?', [cleanPhone(id)]);
  }

  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ error: 'Wrong email/phone or password.' });
  }

  const payload = publicUser(user);
  const token = signToken(payload);
  setSessionCookie(res, token, req);
  const deviceKey = req.body && req.body.wantDeviceKey ? await issueDeviceKey(payload.id) : null;
  res.json({ token, user: payload, deviceKey });
}));

// POST /api/auth/device  { deviceKey }
// Resumes a session for a browser that cannot keep a cookie. The key is
// checked against the devices table and exchanged for a fresh short-lived
// session - nothing long-lived is handed back to a cookie-less context.
router.post('/device', async (req, res) => {
  try {
    const key = String((req.body || {}).deviceKey || '');
    let userId = null;
    if (key && key.length >= 20) {
      const row = await q1('SELECT user_id FROM devices WHERE device_key = ?', [key]);
      if (row) userId = row.user_id;
    }
    // Deliberately NO IP/user-agent fallback here. Two customers behind one
    // office router share an IP, and every preview session shares a user
    // agent, so a fingerprint match once resumed the WRONG account and the
    // next checkout answered 401. Only a real device key may open a session.
    if (!userId) return res.json({ user: null });
    const full = await q1('SELECT id, name, email, phone, role FROM users WHERE id = ?', [userId]);
    if (!full) return res.json({ user: null });
    await run("UPDATE devices SET last_seen = datetime('now') WHERE device_key = ?", [key]);
    setSessionCookie(res, signToken(full), req);
    res.json({ token: signToken(full), user: full });
  } catch (e) {
    res.json({ user: null });
  }
});

// POST /api/auth/logout - clears the httpOnly session cookie
router.post('/logout', ah(async (req, res) => {
  const key = String((req.body || {}).deviceKey || '');
  if (key) await run('DELETE FROM devices WHERE device_key = ?', [key]).catch(() => {});
  clearSessionCookie(res, req);
  res.json({ ok: true });
}));

// GET /api/auth/me
// Answers 200 with { user: null } for guests. A 401 here is normal traffic
// (every visitor asks once), and browsers log failed requests loudly - the
// shop should not look broken in the console for that.
router.get('/me', optionalAuth, ah(async (req, res) => {
  if (!req.user) return res.json({ user: null });
  const user = await q1('SELECT id, name, email, phone, role, created_at FROM users WHERE id = ?', [req.user.id]);
  res.json({ user: user || null });
}));

// POST /api/auth/send-code  { target: email or phone, purpose }
// Used after signup to confirm the customer really owns the contact details.
router.post('/send-code', ah(async (req, res) => {
  const target = String(req.body.target || '').trim();
  const purpose = req.body.purpose === 'phone' ? 'phone' : 'email';
  const valid = purpose === 'email' ? EMAIL_RE.test(target.toLowerCase()) : PHONE_RE.test(cleanPhone(target));
  if (!valid) return res.status(400).json({ error: 'Enter a valid email or phone number first.' });

  const normal = purpose === 'email' ? target.toLowerCase() : cleanPhone(target);
  const code = await createCode(normal, purpose);
  await deliverCode(normal, code, purpose);
  res.json({ sent: true, message: `Code sent to ${normal}.`, devCode: devCode(code) });
}));

// POST /api/auth/check-code  { target, purpose, code }
router.post('/check-code', ah(async (req, res) => {
  const target = String(req.body.target || '').trim();
  const purpose = req.body.purpose === 'phone' ? 'phone' : 'email';
  const normal = purpose === 'email' ? target.toLowerCase() : cleanPhone(target);
  const result = await checkCode(normal, purpose, req.body.code);
  if (!result.ok) return res.status(400).json({ error: result.error });
  if (purpose === 'email') await run('UPDATE users SET email_verified = 1 WHERE email = ?', [normal]);
  res.json({ verified: true });
}));

module.exports = router;
