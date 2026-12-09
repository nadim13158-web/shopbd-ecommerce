# ShopBD

## Deploy to Vercel (step by step)

Vercel runs `server.js` as one serverless function and serves `public/` from
its CDN. Four things need to be right:

1. **Push the project** to GitHub (or run `vercel` from this folder).
2. **Set the environment variables** (Project -> Settings -> Environment
   Variables). The three that matter for a real shop:
   - `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` - free database at turso.tech.
     Without them the app still boots, but it writes to `/tmp` and every
     product/account resets on a cold start.
   - `JWT_SECRET` - any long random string (`openssl rand -hex 32`). Without
     it a public fallback secret is used and anyone could forge a login.
   - `BASE_URL` - your final domain, e.g. `https://shopbd.vercel.app`. The
     payment gateway redirects customers back here.
3. **SSLCommerz**: set `SSLCOMMERZ_STORE_ID`, `SSLCOMMERZ_STORE_PASSWORD` and
   `SSLCOMMERZ_SANDBOX=false` when the live store id is ready. Sandbox keys
   work out of the box for testing.
4. **Deploy**. `vercel.json` already sets `maxDuration: 30` for the function.

Do **not** commit `node_modules` or `deps.tgz` to the repo for Vercel -
`npm install` runs there. `deps.tgz` only exists so the shop can boot in
sandboxes / offline copies where `npm install` cannot run.


> **In this build:** members-only shopping (login required before cart or
> checkout), login with either email or phone, checkout rebuilt with a
> step-by-step layout, each payment method opens its own branded page, and every
> paid order ends with a PAID receipt plus an SMS + email to the customer.

A complete e-commerce site for Bangladesh: storefront, accounts, cart, coupons,
order tracking, admin dashboard and **real online payments** through SSLCommerz
(bKash, Nagad, cards, net banking) plus cash on delivery.

Built with Node.js + Express + a SQLite/Turso database. One codebase runs
locally and on Vercel.

---

## 1. Run it locally

```bash
npm install
cp .env.example .env      # then edit the values
npm start
```

Open http://localhost:3000

The database file is created automatically at `data/shop.db` and seeded with
16 demo products, 3 coupons and an admin account.

### Demo logins

| Role     | Email              | Password  |
|----------|--------------------|-----------|
| Admin    | admin@shopbd.com   | admin123  |
| Customer | register any email | —         |

**Change the admin password after your first login.**

### Demo coupons

`WELCOME10` (10% off), `EID20` (20% over ৳2,000), `FLAT5` (5% over ৳500).

---

## 2. Online payments — how they work

The checkout shows one branded tile per method, and **every online method opens
its own payment page directly** — the customer never sees SSLCommerz's generic
"choose a method" screen and never types a transaction ID:

- **bKash** — opens the gateway locked to bKash Mobile Banking.
- **Nagad** — opens the gateway locked to Nagad.
- **Debit / Credit card** — cards only (Visa, Mastercard, American Express).
- **Internet banking** — the bank list only.
- **Cash on delivery** — nothing to collect now.

Whichever channel the customer picks is stored with the payment row, so the
admin panel and the order screen show the real result (e.g. "Paid via bKash").
The shop never sees card or wallet PINs — SSLCommerz's page handles that.
Works out of the box in sandbox mode with SSLCommerz's public test credentials.

**After a successful payment** the customer sees a receipt with a green PAID
stamp, the items they bought, the amount and the channel, plus proof that the
SMS and email went out. The same message is texted to their phone and emailed
to their address — wire up the two optional gateways below and it really sends.

Only payments **verified against SSLCommerz's validation API** turn an order
into `paid`. Typing a success URL by hand does not work, and every callback is
re-checked server-side before the order is updated.

### SMS and email receipts

Every paid order sends the customer a short receipt ("Rahim, your ShopBD order
#12 is PAID (BDT 2,450 via bKash). Items: ... "). Without credentials the
message is written to the `notifications` table and shown on the receipt screen
so nothing is lost. Add either service to `.env` and real messages go out:

```
# SMS - any provider with a simple HTTP API (BulksmsBD shown below)
SMS_API_KEY=your_api_key
SMS_SENDER_ID=8809600000000

# Email - Resend has a free tier (resend.com)
RESEND_API_KEY=re_xxxxxxxx
SHOP_EMAIL_FROM=orders@yourdomain.com
```

### Going live with real money

1. Sign up at https://sslcommerz.com.bd (merchant account, free to start).
2. SSLCommerz emails you a **Store ID** and **Store Password** once the account
   is approved.
3. Set these environment variables (locally in `.env`, on Vercel in
   Settings → Environment Variables):

   ```
   SSLCOMMERZ_SANDBOX=false
   SSLCOMMERZ_STORE_ID=your_store_id
   SSLCOMMERZ_STORE_PASSWORD=your_store_password
   BASE_URL=https://your-domain.com
   ```

4. In your SSLCommerz merchant panel, set the IPN / callback base URL to your
   domain (the app already registers `success_url`, `fail_url`, `cancel_url`
   and `ipn_url` per transaction).

Sandbox test card: `4111 1111 1111 1111`, any future expiry, any CVC.
The OTP screen simply asks you to pick **Success** or **Failed**.

> Channel names and the gateway filter live in `routes/payments.js` (`CHANNELS`)
> and `payments/sslcommerz.js` (`CHANNEL_FILTER`). A return from the gateway is
> confirmed with a short-lived signed token, so the success screen still works
> even if the browser dropped the login session on the way back.

---

## 3. Deploy to Vercel

Vercel's serverless functions have no persistent disk, so the database lives on
**Turso** (free tier is plenty for a small shop). The code does not change.

**Step 1 — create the database**

```bash
# install the Turso CLI: https://docs.turso.tech/cli/installation
turso auth login
turso db create shopbd
turso db show shopbd --url          # copy DATABASE_URL
turso db tokens create shopbd       # copy the token
```

**Step 2 — push the project to GitHub**

```bash
git init
git add .
git commit -m "ShopBD store"
git branch -M main
git remote add origin https://github.com/<you>/shopbd.git
git push -u origin main
```

**Step 3 — import on Vercel**

1. vercel.com → **Add New → Project** → pick the repo.
2. Framework preset: **Other** (no build step needed).
3. **Root Directory** stays empty and **Build Command** stays empty — Vercel
   detects `server.js` automatically (Express zero-config), builds it into one
   serverless function and serves `public/` from the CDN.
4. Add environment variables:

   | Name                    | Value                                  |
   |-------------------------|----------------------------------------|
   | `TURSO_DATABASE_URL`    | `libsql://shopbd-<you>.turso.io`       |
   | `TURSO_AUTH_TOKEN`      | the token from step 1                  |
   | `JWT_SECRET`            | a long random string                   |
   | `BASE_URL`              | `https://<your-project>.vercel.app`    |
   | `SSLCOMMERZ_SANDBOX`    | `true` while testing                   |
   | `SSLCOMMERZ_STORE_ID`   | your store id (or leave empty)         |
   | `SSLCOMMERZ_STORE_PASSWORD` | your store password                |

5. **Deploy.** On first request the tables and demo data are created on Turso
   (`CREATE TABLE IF NOT EXISTS` - safe to run on every cold start).
6. Login as the admin and change the password.

**Step 4 — check the deployment**

Open `https://<your-project>.vercel.app/api/health`. It answers with:

```json
{ "ok": true, "db": "turso", "users": 1, "secret": "set", "gateway": { "store": true, "sandbox": true } }
```

| Field            | What it must say               | If it is wrong                                  |
|------------------|--------------------------------|-------------------------------------------------|
| `db`             | `turso`                        | `ephemeral` = TURSO env vars missing → **accounts and orders reset on every cold start** (this is what makes the shop look like it "logged everyone out") |
| `secret`         | `set`                          | `default` = JWT_SECRET missing → add it, otherwise anyone can forge a login |
| `gateway.store`  | `true` when selling live       | false = SSLCommerz store id/password missing    |

**If you ever see users being logged out right after paying**, the cause is
almost always `db: "ephemeral"` above - the monthly free tier of Vercel wipes
`/tmp` between cold starts. Add the two Turso variables and redeploy.

---

## 4. What's inside

**Storefront**
- Responsive layout (2-column product grid on phones → 4 columns on desktop)
- Light and dark theme, remembered across visits, follows the OS by default
- Live search with suggestions, category filters, sorting, flash sale countdown
- Product detail modal, wishlist, cart drawer with free-delivery progress
- Coupons, order tracking by ID + phone, "my orders" with a pay-again button

**Accounts**
- Register with name, email **and** phone (both are required so receipts can
  reach the customer). Login works with either the email or the phone number.
- Sessions are bcrypt-hashed passwords plus 7-day signed JWTs
- Shopping is members-only: adding to the cart or checking out while logged
  out opens the login box and carries on where you left off afterwards
- Admin panel: revenue, orders, status updates, product creation, coupons,
  payment verification (Mark paid)

**Backend**
- Prices and stock are always re-read from the database at checkout — a tampered
  cart cannot change what you pay
- Stock is reserved atomically with the order and released when an order is
  cancelled
- Rate limiting on auth, orders and payments; helmet security headers
- Parameterised SQL everywhere

---

## 5. Project layout

```
api/index.js            Vercel serverless entry (exports the Express app)
server.js               Express app; static files, routing, security middleware
db.js                   Database helpers, schema, migrations and seed data
middleware/auth.js      JWT signing and route guards
routes/auth.js          Register, login, session
routes/products.js      Catalogue, categories, search
routes/orders.js        Checkout, coupons, tracking, cancellation
routes/payments.js      SSLCommerz session creation, callbacks, verification
routes/admin.js         Admin stats, orders, products, coupons
payments/sslcommerz.js  Gateway client (sandbox + live)
public/                 Storefront (HTML, CSS, JS, images)
vercel.json             /api/* → api/index.js
```

---

## 6. Common questions

**Do I need a payment gateway account to start?**
No. In sandbox mode the app uses SSLCommerz's public test credentials, so you
can run the entire payment flow today and connect a live account later.

**Can I use bKash or Nagad directly instead?**
Their direct merchant APIs need a signed agreement with each provider. Going
through SSLCommerz gets you bKash, Nagad, cards and banks in one integration,
which is why it is the default here.

**How do I add a product photo?**
Drop the file in `public/images/` and pass its path (`images/yourfile.jpg`) as
the `image` field. Products without a photo show their emoji tile instead.

**What happens if the database file is replaced while the shop runs?**
Nothing visible. A SQLite handle dies when its file is replaced (server
restart with a wiped `data/` folder, a deploy that swaps the volume). Writes
then answer "attempt to write a readonly database" and login/checkout would
fail with a 500. `db.js` recognises that exact error, reopens the connection,
recreates the schema and retries the statement once - so the shop heals
itself instead of getting stuck. If you ever see writes failing on a host,
check the server log for `database connection was stale - reopened it`.

**My Vercel deploy starts but all products disappear after a while - why?**
Vercel's project folder is read-only and `/tmp` is wiped on every cold start.
The app detects this and falls back to `file:/tmp/shopbd.db` so the site boots
instead of crashing (log line: `falling back to file:/tmp/shopbd.db`), but that
data is temporary by design. Create a free database at turso.tech, then set
`TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` in Vercel -> Project Settings ->
Environment Variables. The same SQL runs on SQLite locally and Turso in
production, so nothing else changes.

**Why does the download ship a deps.tgz instead of node_modules?**
Generated folders like node_modules are often excluded from project snapshots
(and some hosts wipe them), which once left the server crash-looping on
`Cannot find module 'dotenv'` while the page still loaded - it looked exactly
like "login broken after Continue to bKash". `npm start` runs `start.js`,
which unpacks `deps.tgz` into `/tmp/shopbd-deps` (one file, ~11 MB) and boots
the server from there. The server also looks in node_modules, that /tmp copy
and ./vendor, so any one of them is enough. To rebuild after changing
package.json: `npm install && tar -czf deps.tgz node_modules`.

**What if the session is still missing exactly when I press "Continue to bKash"?**
The request layer heals itself. `api()` in `public/js/app.js` catches any 401
on a non-auth route, trades the device key (or the embedded echo) for a fresh
session, and replays the same request once. The customer sees the bKash page,
not a login form. The basket rides along too: a compact copy lives in the same
`window.name` bag whenever the browser blocks localStorage, so a reload no
longer empties the cart. In a normal browser localStorage works and the bag
stays empty on purpose - `window.name` is readable by other sites in that tab,
so nothing is parked there unless there is no other choice.

**A preview iframe drops my login - how does the shop survive that?**
That was a real bug with three layers of answer, because a sandboxed preview
can block cookies, localStorage AND sessionStorage at once:
1. `window.name` holds a random device key. It survived the gateway round-trip
   and a full page reload in testing, sandboxed frames included.
2. Server side that key maps to a user id only (`devices` table). It can
   resume a session; it cannot do anything else.
3. If the iframe is re-mounted and the key is gone too, an embedded page may
   ask for the *echo* fallback: same IP + exact user-agent, within 45 minutes.
   The echo is only served to embedded pages on preview hosts - a normal
   visitor on a real domain never inherits a session this way.

**Will the shop work inside an embedded preview / iframe?**
Yes, deliberately. Two things had to be handled: the security headers now send
`Content-Security-Policy: frame-ancestors *` (and no `X-Frame-Options`) so the
page may be embedded anywhere you like, and no part of the checkout depends on
`localStorage` or on a real HTML form submission - both are blocked inside
locked-down sandboxed iframes. Every form goes through `bindForm()` in
`public/js/app.js`, which fires on a plain button click as well as on a real
submit, with a 600 ms guard so a normal browser never posts twice. If you embed
the shop somewhere even stricter (no scripts at all) nothing can help - but any
`allow-scripts` embed works.

**What happens if the database file is replaced while the shop runs?**
The session lives in an httpOnly cookie *and* is mirrored into
localStorage/sessionStorage. The payment gateway returns the customer with a
full page load - sometimes in a fresh tab - and private mode / in-app browsers
can block web storage entirely. Because the browser attaches the cookie to every
request automatically, the server still knows who you are. If the cookie is
somehow dropped too, the signed return pass (`rt`) trades for a fresh session
the moment the gateway sends you back. That is what stops the
"login -> pay -> login asked again" loop.

**The header's lines button does nothing on desktop - is that a bug?**
No. It is the phone/tablet menu: below 860px wide it slides up a sheet with
categories, tracking, wishlist, offers, theme and account. On desktop every one
of those links is already visible in the header, so the button is hidden.

**Is it secure enough for a small shop?**
Passwords are bcrypt-hashed, sessions are signed JWTs, SQL is parameterised,
admin routes require an admin role, payments are verified with the gateway and
rate limits slow down brute force attempts. For a bigger operation, move
sessions to httpOnly cookies and put the shop behind Cloudflare.
