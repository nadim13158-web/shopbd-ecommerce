// The app secret used to sign login tokens AND the short-lived payment
// return passes. Both must agree - if they used different values a
// customer would come back from the gateway and be told to log in again
// even though they never logged out. That regression is exactly why this
// lives in one module instead of being read twice.
const crypto = require('crypto');

const DEV_SECRET = 'shopbd-dev-secret-change-in-production';

// IMPORTANT: the fallback has to stay the SAME value on every start.
// A per-process random secret would log every customer out on each cold
// start (serverless functions restart constantly), which is the exact bug
// this file exists to prevent. The fallback is public, so production shops
// must set JWT_SECRET - the README and .env.example both say so, and we
// print a warning here so nobody forgets.
let secret = process.env.JWT_SECRET;
if (!secret) {
  secret = DEV_SECRET;
  if (process.env.VERCEL) {
    console.warn('[shopbd] JWT_SECRET is not set. Sessions will work, but anyone who reads the source can forge a login. Set JWT_SECRET in Vercel project settings.');
  }
}

module.exports = { APP_SECRET: secret };
