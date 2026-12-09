const jwt = require('jsonwebtoken');
const crypto = require('crypto');

// One shared secret for login tokens and payment return passes - see
// config/secret.js for why it must never be defined in two places.
const { APP_SECRET: JWT_SECRET } = require('../config/secret');

const SESSION_DAYS = 7;
const COOKIE_NAME = 'shopbd_token';

function signToken(user) {
  return jwt.sign(
    { id: user.id, email: user.email, role: user.role },
    JWT_SECRET,
    { expiresIn: `${SESSION_DAYS}d` }
  );
}

// ------------------------------------------------------------------
// session cookie helpers
// The token is ALSO kept in an httpOnly cookie. The payment gateway sends
// the customer back with a full page load, which wipes anything that only
// lived in JavaScript memory, and some browsers (private mode, in-app
// webviews, storage-blocked iframes) refuse localStorage completely. A
// cookie survives both cases, so "login -> pay -> login again" cannot
// happen because of the browser's storage policy.
// ------------------------------------------------------------------
function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      try { return decodeURIComponent(part.slice(eq + 1)); } catch (e) { return null; }
    }
  }
  return null;
}

function isHttps(req) {
  return req.secure || req.headers['x-forwarded-proto'] === 'https';
}

function setSessionCookie(res, token, req) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',           // sent on top-level returns from the gateway
    `Max-Age=${SESSION_DAYS * 24 * 3600}`,
  ];
  if (isHttps(req)) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res, req) {
  const parts = [`${COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isHttps(req)) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

// The token can arrive in the Authorization header (JS clients) or in the
// httpOnly cookie (browser page loads). Header wins so a stale cookie can
// never override an explicit client session.
function tokenFrom(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7);
  return readCookie(req, COOKIE_NAME);
}

// blocks the request unless a valid token is present
function requireAuth(req, res, next) {
  const token = tokenFrom(req);
  if (!token) return res.status(401).json({ error: 'Please login first.' });

  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (err) {
    // a dead cookie must not keep the browser stuck - clear it so the next
    // login writes a fresh one
    clearSessionCookie(res, req);
    return res.status(401).json({ error: 'Session expired. Please login again.' });
  }
}

// attaches req.user when a valid token is present, but never blocks
function optionalAuth(req, res, next) {
  const token = tokenFrom(req);
  if (token) {
    try { req.user = jwt.verify(token, JWT_SECRET); } catch (e) { /* treat as guest */ }
  }
  next();
}

// only for admin routes
function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin access required.' });
    }
    next();
  });
}

module.exports = {
  signToken,
  requireAuth,
  optionalAuth,
  requireAdmin,
  setSessionCookie,
  clearSessionCookie,
  JWT_SECRET,
};
