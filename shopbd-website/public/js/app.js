/* ShopBD storefront logic */
'use strict';

const API = '/api';
const FREE_SHIP_MIN = 1500;
const DELIVERY_CHARGE = 60;

// ------------------------------------------------------------------
// storage helper
// Some embedded previews / privacy modes throw on localStorage. Without
// this guard a single throw on load would kill the whole script, so every
// read and write goes through here and simply degrades to memory.
// ------------------------------------------------------------------
// ------------------------------------------------------------------
// window.name bag - the session/cart storage that survives everything
// A sandboxed preview blocks cookies, localStorage AND sessionStorage. In
// testing window.name was the only slot that survived a gateway round-trip,
// a reload and even a frame re-mount, so it holds one small JSON bag:
//   { d: <device key>, c: <cart items> }
// ------------------------------------------------------------------
const NAME_BAG = 'shopbd:';
// Detect once whether a real store works. In a normal browser localStorage
// does the job and the bag stays empty - window.name is readable by any site
// the user later opens in that tab, so it must not hold anything secret
// unless there is no other choice.
const STORAGE_OK = (() => {
  try {
    localStorage.setItem('shopbd_probe', '1');
    localStorage.removeItem('shopbd_probe');
    return true;
  } catch (e) { return false; }
})();
function readNameBag() {
  try {
    const n = String(window.name || '');
    if (n.startsWith(NAME_BAG)) return JSON.parse(n.slice(NAME_BAG.length)) || {};
  } catch (e) { /* corrupt bag - start fresh */ }
  return {};
}
function writeNameBag(patch) {
  if (STORAGE_OK) return;   // a real store is available - keep the bag empty
  try { window.name = NAME_BAG + JSON.stringify({ ...readNameBag(), ...patch }); } catch (e) { /* ignore */ }
}

const store = (() => {
  const memory = {};
  function safe(fn, fallback) {
    try { return fn(); } catch (e) { return fallback; }
  }
  return {
    get(key) { return safe(() => localStorage.getItem(key), undefined) ?? memory[key] ?? null; },
    set(key, value) {
      memory[key] = value;
      safe(() => localStorage.setItem(key, value), null);
    },
    remove(key) {
      delete memory[key];
      safe(() => localStorage.removeItem(key), null);
    },
    json(key, fallback) {
      try { return JSON.parse(this.get(key) || 'null') ?? fallback; } catch (e) { return fallback; }
    },
  };
})();

// ------------------------------------------------------------------
// device key - the session that survives without cookies
// An embedded preview (or private mode) can refuse cookies AND throw on
// localStorage. The customer then loses their login on every page load,
// which reads as "pay -> login again". window.name is the one storage that
// survives a cross-origin trip (it followed us to the gateway and back in
// testing, sandboxed frame included), so a random device key is parked there
// and in the server's devices table. On boot the key is traded for a fresh
// session. It is an opaque id, not a password and not the login token.
// ------------------------------------------------------------------
function readDeviceKey() {
  return readNameBag().d || store.get('shopbd_device') || '';
}
function rememberDeviceKey(key) {
  if (!key) return;
  writeNameBag({ d: key });
  store.set('shopbd_device', key);
}
function forgetDeviceKey() {
  writeNameBag({ d: null });
  store.remove('shopbd_device');
}

// ------------------------------------------------------------------
// static data
// ------------------------------------------------------------------
// Each payment method hands the order to the gateway with its own channel,
// so the customer continues on the matching branded page.
const PAY_META = {
  bkash: { label: 'bKash', online: true },
  nagad: { label: 'Nagad', online: true },
  card: { label: 'Card', online: true },
  bank: { label: 'Internet banking', online: true },
  cod: { label: 'Cash on delivery', online: false },
};

const STATUS_STEPS = ['pending', 'confirmed', 'shipped', 'delivered'];
const STATUS_LABEL = { pending: 'Pending', confirmed: 'Confirmed', shipped: 'Shipped', delivered: 'Delivered', cancelled: 'Cancelled' };

// tiny inline icon set used inside rendered markup
const ICON = {
  star: '<svg class="i" viewBox="0 0 24 24"><path d="M12 2.8l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.6l-5.8 3.1 1.1-6.5L2.6 9.6l6.5-.9L12 2.8z"/></svg>',
  heart: '<svg class="i" viewBox="0 0 24 24"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21l7.8-7.6 1-1a5.5 5.5 0 0 0 0-7.8z"/></svg>',
  check: '<svg class="i" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>',
  alert: '<svg class="i" viewBox="0 0 24 24"><path d="M12 8v5M12 16.5v.5"/><circle cx="12" cy="12" r="9"/></svg>',
  arrow: '<svg class="i" viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
};

// ------------------------------------------------------------------
// state
// ------------------------------------------------------------------
// The basket must survive a reload even when localStorage is blocked (an
// embedded preview). window.name is the one slot that survived every test,
// so a compact copy rides along there and is the fallback on boot.
let cart = (() => {
  const stored = store.json('shopbd_cart', null);
  if (Array.isArray(stored) && stored.length) return stored;
  const fromBag = readNameBag().c;
  return Array.isArray(fromBag) ? fromBag : (Array.isArray(stored) ? stored : []);
})();
let wishlist = store.json('shopbd_wish', []);
let user = store.json('shopbd_user', null);
// The payment gateway can bounce the customer back through a fresh tab, so
// the session token is kept in both storages - whichever one survives wins.
function readToken() {
  const primary = store.get('shopbd_token');
  if (primary) return primary;
  try { return sessionStorage.getItem('shopbd_token'); } catch (e) { return null; }
}
function writeToken(value) {
  store.set('shopbd_token', value);
  try { sessionStorage.setItem('shopbd_token', value); } catch (e) { /* private mode */ }
}
function clearToken() {
  store.remove('shopbd_token');
  try { sessionStorage.removeItem('shopbd_token'); } catch (e) { /* private mode */ }
}
let token = readToken();
let appliedCoupon = null;
let currentCategory = 'all';
let currentSearch = '';
let wishlistMode = false;
let modalQty = 1;
let modalProductId = null;
let adminTab = 'stats';
let gwEnabled = true;
let searchTimer = null;

const productCache = new Map();
function cacheProducts(list) { list.forEach((p) => productCache.set(p.id, p)); }

// ------------------------------------------------------------------
// iframe-safe forms
// The store is often embedded (previews, landing pages) inside a sandboxed
// iframe without the allow-forms permission. The browser then refuses to
// fire the form's submit event at all: clicking "Login" does nothing, with
// no error message - which looks exactly like "it keeps logging me out".
// So every form here is driven by the button's click handler (and Enter on
// its inputs), never by relying on the form element's submit event alone.
// ------------------------------------------------------------------
function bindForm(formEl, onFire) {
  if (!formEl) return;
  // In a normal browser a click on submit fires BOTH the button's click and
  // the form's submit event, and Enter fires keydown + submit. Without this
  // guard the handler would run twice and double-place orders, so anything
  // inside the debounce window is ignored.
  let last = 0;
  const fire = (e) => {
    if (e) e.preventDefault();
    const now = Date.now();
    if (now - last < 600) return;
    last = now;
    onFire();
  };
  const submitBtn = formEl.querySelector('button[type="submit"], button:not([type])');
  if (submitBtn) submitBtn.addEventListener('click', fire);
  // Enter in any text field should submit too (normal browser habit)
  formEl.querySelectorAll('input, select, textarea').forEach((input) => {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && input.tagName !== 'TEXTAREA') fire(e);
    });
  });
  // still honour a real submit when the environment allows it
  formEl.addEventListener('submit', fire);
}

// ------------------------------------------------------------------
// helpers
// ------------------------------------------------------------------
const $ = (id) => document.getElementById(id);
const fmt = (n) => '৳' + Number(n || 0).toLocaleString('en-US');

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove('show'), 2600);
}

async function api(path, options = {}, _retried = false) {
  const res = await fetch(API + path, {
    credentials: 'same-origin',   // carry the httpOnly session cookie
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));

  // A dead session must never interrupt a checkout. Cookies are stripped in
  // embedded previews, so the token can vanish between two clicks while the
  // device key survives. Recover silently and replay the request once.
  if (res.status === 401 && !_retried && !path.startsWith('/auth/')) {
    if (await recoverSession()) {
      return api(path, options, true);
    }
  }

  if (!res.ok) {
    const err = new Error(data.error || 'Something went wrong.');
    err.status = res.status;
    err.gatewayDown = Boolean(data.gatewayDown);
    // A 429 (rate limited) or a 5xx says nothing about the session. Only a
    // real 401 means the token is dead - everything else must never log the
    // customer out mid-checkout.
    err.authFailure = res.status === 401;
    throw err;
  }
  return data;
}

// Trades the device key (window.name / localStorage) or, inside an embedded
// frame only, the browser echo for a fresh session. Returns true when we are
// logged in again - callers then simply retry the request they were making.
let recovering = null;
function recoverSession() {
  if (recovering) return recovering;
  const deviceKey = readDeviceKey();
  if (!deviceKey) return Promise.resolve(false);
  recovering = api('/auth/device', {
    method: 'POST',
    body: JSON.stringify({ deviceKey }),
  }, true)
    .then((data) => {
      if (data && data.user) { setSession(data); return true; }
      return false;
    })
    .catch(() => false)
    .finally(() => { recovering = null; });
  return recovering;
}

// Returns true when the customer is logged in. If not, it opens the login
// modal and remembers what they were trying to do so it can continue after
// a successful login. Shopping is members-only by design so every order has a
// customer to text and email.
let pendingIntent = null;

function requireLogin(intent) {
  // `user` is the source of truth: the httpOnly cookie can hold a valid
  // session even when JS storage is empty (payment return, private mode).
  if (token || user) return true;
  pendingIntent = intent || null;
  $('authMsg').textContent = '';
  $('authIntro').textContent = intent === 'checkout'
    ? 'Login to finish your order — receipts go to your phone and email.'
    : 'Login to shop — your cart, orders and receipts stay in one place.';
  openModal('authModal');
  return false;
}

function saveCart() {
  store.set('shopbd_cart', JSON.stringify(cart));
  writeNameBag({ c: cart });
}
function saveWish() { store.set('shopbd_wish', JSON.stringify(wishlist)); }

function cartTotals() {
  const subtotal = cart.reduce((s, i) => s + i.price * i.qty, 0);
  const discount = appliedCoupon ? Math.min(appliedCoupon.discount, subtotal) : 0;
  const delivery = cart.length === 0 ? 0 : (subtotal - discount >= FREE_SHIP_MIN ? 0 : DELIVERY_CHARGE);
  return { subtotal, discount, delivery, total: subtotal - discount + delivery };
}

function thumbHtml(product, cls = '') {
  if (product.image) return `<img class="${cls}" src="${escapeHtml(product.image)}" alt="${escapeHtml(product.name)}" loading="lazy">`;
  return `<span>${escapeHtml(product.emoji || '🛍️')}</span>`;
}

// ------------------------------------------------------------------
// theme
// ------------------------------------------------------------------
(function initTheme() {
  const saved = store.get('shopbd_theme') || (window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = saved;
})();

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  store.set('shopbd_theme', next);
  toast(next === 'dark' ? 'Dark mode on' : 'Light mode on');
}

// ------------------------------------------------------------------
// modals / drawer
// ------------------------------------------------------------------
function openModal(id) {
  $(id).classList.add('show');
  document.body.classList.add('no-scroll');
  $('overlay').classList.add('show');
}
function closeModal(id) {
  $(id).classList.remove('show');
  if (!document.querySelector('.modal.show')) document.body.classList.remove('no-scroll');
  if (!document.querySelector('.drawer.open')) $('overlay').classList.remove('show');
}
function openCart() {
  renderCart();
  $('cartDrawer').classList.add('open');
  $('overlay').classList.add('show');
  document.body.classList.add('no-scroll');
}
function closeCart() {
  $('cartDrawer').classList.remove('open');
  $('overlay').classList.remove('show');
  if (!document.querySelector('.modal.show')) document.body.classList.remove('no-scroll');
}

// ------------------------------------------------------------------
// products
// ------------------------------------------------------------------
function selectCategory(cat) {
  currentCategory = cat;
  wishlistMode = false;
  loadCategories();
  loadProducts();
  $('shopSection').scrollIntoView({ behavior: 'smooth' });
}

async function loadCategories() {
  try {
    const { categories } = await api('/products/categories');
    const cats = [{ category: 'all', count: categories.reduce((s, c) => s + c.count, 0) }, ...categories];
    $('catBar').innerHTML = cats.map((c) => `
      <button class="cat-chip ${currentCategory === c.category ? 'active' : ''}" data-cat="${escapeHtml(c.category)}">
        ${c.category === 'all' ? 'All products' : escapeHtml(c.category)}
      </button>`).join('');
    $('catBar').querySelectorAll('.cat-chip').forEach((b) => {
      b.onclick = () => selectCategory(b.dataset.cat);
    });
  } catch (e) { /* categories are a nice-to-have, the grid still works */ }
}

async function loadProducts() {
  const grid = $('productGrid');
  grid.innerHTML = '<div class="skeleton-row">' + Array(8).fill('<div class="skeleton-card"></div>').join('') + '</div>';
  try {
    const params = new URLSearchParams({ sort: $('sortSelect').value, limit: 100 });
    if (wishlistMode) {
      const { products } = await api('/products?limit=100');
      cacheProducts(products);
      const list = products.filter((p) => wishlist.includes(p.id));
      renderProducts(list);
      $('shopTitle').textContent = 'Your wishlist';
      $('shopCount').textContent = `${list.length} saved ${list.length === 1 ? 'item' : 'items'}`;
      return;
    }
    if (currentCategory !== 'all') params.set('category', currentCategory);
    if (currentSearch) params.set('search', currentSearch);

    const data = await api('/products?' + params);
    cacheProducts(data.products);
    renderProducts(data.products);
    $('shopTitle').textContent = currentSearch ? `Results for “${currentSearch}”` : (currentCategory === 'all' ? 'All products' : currentCategory);
    $('shopCount').textContent = `${data.total} ${data.total === 1 ? 'product' : 'products'}`;
  } catch (e) {
    grid.innerHTML = '';
    toast(e.message);
  }
}

function renderProducts(list) {
  const grid = $('productGrid');
  const empty = $('emptyState');
  if (!list.length) {
    grid.innerHTML = '';
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  grid.innerHTML = list.map((p) => productCard(p)).join('');
  grid.querySelectorAll('[data-open]').forEach((el) => {
    el.onclick = () => openProduct(Number(el.dataset.open));
  });
  grid.querySelectorAll('[data-wish]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); toggleWish(Number(b.dataset.wish)); };
  });
  grid.querySelectorAll('[data-add]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); addToCart(Number(b.dataset.add)); };
  });
}

function productCard(p) {
  const off = p.old_price ? Math.round((1 - p.price / p.old_price) * 100) : 0;
  const inWish = wishlist.includes(p.id);
  return `
  <article class="p-card">
    <div class="p-thumb" data-open="${p.id}">
      ${p.is_flash ? '<i class="flash-badge">Flash sale</i>' : ''}
      <button class="wish-btn ${inWish ? 'active' : ''}" data-wish="${p.id}" aria-label="Wishlist">${ICON.heart}</button>
      ${thumbHtml(p)}
    </div>
    <div class="p-body">
      <span class="p-cat">${escapeHtml(p.category)}</span>
      <h3 class="p-name" data-open="${p.id}">${escapeHtml(p.name)}</h3>
      <div class="p-rating">${ICON.star} ${Number(p.rating).toFixed(1)} <span>(${p.sold} sold)</span></div>
      <div class="p-price">
        <b>${fmt(p.price)}</b>
        ${p.old_price ? `<s>${fmt(p.old_price)}</s>` : ''}
        ${off ? `<span class="p-off">-${off}%</span>` : ''}
      </div>
      <button class="btn btn-outline btn-sm btn-add" data-add="${p.id}" ${p.stock < 1 ? 'disabled' : ''}>
        ${p.stock < 1 ? 'Out of stock' : 'Add to cart'}
      </button>
    </div>
  </article>`;
}

async function loadFlash() {
  try {
    const { products } = await api('/products?flash=1&limit=8');
    if (!products.length) { $('flashSection').hidden = true; return; }
    $('flashRow').innerHTML = products.map((p) => `
      <article class="p-card">
        <div class="p-thumb" data-open="${p.id}">
          <i class="flash-badge">Flash sale</i>
          ${thumbHtml(p)}
        </div>
        <div class="p-body">
          <h3 class="p-name" data-open="${p.id}">${escapeHtml(p.name)}</h3>
          <div class="p-price"><b>${fmt(p.price)}</b>${p.old_price ? `<s>${fmt(p.old_price)}</s>` : ''}</div>
          <button class="btn btn-outline btn-sm btn-add" data-add="${p.id}">Add to cart</button>
        </div>
      </article>`).join('');
    $('flashRow').querySelectorAll('[data-open]').forEach((el) => {
      el.onclick = () => openProduct(Number(el.dataset.open));
    });
    $('flashRow').querySelectorAll('[data-add]').forEach((b) => {
      b.onclick = () => addToCart(Number(b.dataset.add));
    });
  } catch (e) { $('flashSection').hidden = true; }
}

// counts down to midnight, refreshed every second
function tickCountdown() {
  const now = new Date();
  const end = new Date(now);
  end.setHours(23, 59, 59, 999);
  let diff = Math.max(0, end - now);
  const h = Math.floor(diff / 3600000);
  const m = Math.floor((diff % 3600000) / 60000);
  const s = Math.floor((diff % 60000) / 1000);
  const pad = (n) => String(n).padStart(2, '0');
  $('cdH').textContent = pad(h);
  $('cdM').textContent = pad(m);
  $('cdS').textContent = pad(s);
  setTimeout(tickCountdown, 1000);
}

async function openProduct(id) {
  let p = productCache.get(id);
  if (!p) {
    try {
      const data = await api('/products/' + id);
      p = data.product;
      cacheProducts([p]);
    } catch (e) { return toast(e.message); }
  }
  modalProductId = id;
  modalQty = 1;
  const off = p.old_price ? Math.round((1 - p.price / p.old_price) * 100) : 0;
  $('productModalBody').innerHTML = `
    <div class="pm-grid">
      <div class="pm-thumb ${p.image ? 'has-img' : ''}" ${p.image ? '' : `style="background:${escapeHtml(p.color || '#f1efe9')}"`}>${thumbHtml(p)}</div>
      <div class="pm-info">
        <span class="p-cat">${escapeHtml(p.category)}</span>
        <h2>${escapeHtml(p.name)}</h2>
        <div class="p-rating">${ICON.star} ${Number(p.rating).toFixed(1)} <span>· ${p.sold} sold · ${p.stock > 0 ? p.stock + ' in stock' : 'Out of stock'}</span></div>
        <div class="pm-price"><b>${fmt(p.price)}</b>${p.old_price ? `<s>${fmt(p.old_price)}</s>` : ''}${off ? `<span class="off">Save ${off}%</span>` : ''}</div>
        <p class="pm-desc">${escapeHtml(p.description || '')}</p>
        <div class="pm-meta">
          <span><b>Delivery</b> 24–48h Dhaka</span>
          <span><b>Payment</b> bKash · Nagad · Card · Bank</span>
          <span><b>Returns</b> 7 days</span>
        </div>
        <div class="pm-buy">
          <div class="pm-qty">
            <button type="button" data-pq="-1">−</button><span id="modalQty">1</span><button type="button" data-pq="1">+</button>
          </div>
          <button class="btn btn-primary" id="pmAddBtn" ${p.stock < 1 ? 'disabled' : ''}>Add to cart ${ICON.arrow}</button>
        </div>
      </div>
    </div>`;
  $('productModalBody').querySelectorAll('[data-pq]').forEach((b) => {
    b.onclick = () => {
      modalQty = Math.max(1, Math.min(p.stock || 1, modalQty + Number(b.dataset.pq)));
      $('modalQty').textContent = modalQty;
    };
  });
  $('pmAddBtn').onclick = () => {
    addToCart(id, modalQty);
    closeModal('productModal');
  };
  openModal('productModal');
}

function toggleWish(id) {
  const i = wishlist.indexOf(id);
  if (i >= 0) wishlist.splice(i, 1);
  else wishlist.push(id);
  saveWish();
  updateBadges();
  document.querySelectorAll(`[data-wish="${id}"]`).forEach((b) => b.classList.toggle('active', wishlist.includes(id)));
  toast(wishlist.includes(id) ? 'Saved to wishlist' : 'Removed from wishlist');
}

// ------------------------------------------------------------------
// cart
// ------------------------------------------------------------------
function addToCart(id, qty = 1) {
  if (!requireLogin('cart')) return;
  const p = productCache.get(id);
  if (!p) return toast('Product not available');
  const line = cart.find((i) => i.id === id);
  const nextQty = (line ? line.qty : 0) + qty;
  if (nextQty > p.stock) return toast(`Only ${p.stock} left in stock`);
  if (line) line.qty = nextQty;
  else cart.push({ id, name: p.name, price: p.price, image: p.image, emoji: p.emoji, color: p.color, qty });
  saveCart();
  renderCart();
  updateBadges();
  toast(`${p.name} added to cart`);
}

function setQty(id, qty) {
  const line = cart.find((i) => i.id === id);
  if (!line) return;
  const p = productCache.get(id);
  const max = p ? p.stock : 99;
  if (qty > max) return toast(`Only ${max} left in stock`);
  if (qty < 1) return removeFromCart(id);
  line.qty = qty;
  saveCart();
  renderCart();
  updateBadges();
}

function removeFromCart(id) {
  cart = cart.filter((i) => i.id !== id);
  saveCart();
  renderCart();
  updateBadges();
}

function renderCart() {
  const box = $('cartItems');
  const t = cartTotals();
  $('cartSubtotal').textContent = fmt(t.subtotal);
  $('cartDiscount').textContent = '− ' + fmt(t.discount);
  $('cartDelivery').textContent = t.delivery === 0 ? 'Free' : fmt(t.delivery);
  $('cartTotal').textContent = fmt(t.total);
  $('drawerCount').textContent = cart.length ? `(${cart.reduce((s, i) => s + i.qty, 0)})` : '';

  // free-shipping progress bar
  const need = FREE_SHIP_MIN - (t.subtotal - t.discount);
  $('freeShipFill').style.width = Math.min(100, ((t.subtotal - t.discount) / FREE_SHIP_MIN) * 100) + '%';
  $('freeShipText').innerHTML = need > 0
    ? `Add <b>${fmt(need)}</b> more for free delivery`
    : 'You unlocked <b>free delivery</b>';

  if (!cart.length) {
    box.innerHTML = `<div class="cart-empty">
      <svg class="i" viewBox="0 0 24 24"><path d="M6 6h15l-1.7 9.5H7.2L6 6z"/><path d="M6 6L5 2.5H2"/><circle cx="9" cy="20" r="1.6"/><circle cx="17" cy="20" r="1.6"/></svg>
      <b>Your cart is empty</b><span>Browse the shop and add something you like.</span>
      <button class="btn btn-primary" data-close-cart>Start shopping</button>
    </div>`;
    box.querySelector('[data-close-cart]').onclick = () => { closeCart(); $('shopSection').scrollIntoView({ behavior: 'smooth' }); };
    return;
  }

  box.innerHTML = cart.map((i) => `
    <div class="cart-item">
      <div class="cart-thumb" style="background:${escapeHtml(i.color || '#f1efe9')}">${i.image ? `<img src="${escapeHtml(i.image)}" alt="">` : escapeHtml(i.emoji || '🛍️')}</div>
      <div class="cart-info">
        <b>${escapeHtml(i.name)}</b>
        <small>${fmt(i.price)} each</small>
        <div class="qty-ctrl">
          <button data-cq="${i.id}" data-d="-1">−</button><span>${i.qty}</span><button data-cq="${i.id}" data-d="1">+</button>
        </div>
      </div>
      <div class="cart-side">
        <b>${fmt(i.price * i.qty)}</b>
        <button class="icon-btn" data-crm="${i.id}" aria-label="Remove">${ICON.heart && '<svg class="i" viewBox="0 0 24 24"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>'}</button>
      </div>
    </div>`).join('');

  box.querySelectorAll('[data-cq]').forEach((b) => {
    b.onclick = () => {
      const line = cart.find((i) => i.id === Number(b.dataset.cq));
      if (line) setQty(line.id, line.qty + Number(b.dataset.d));
    };
  });
  box.querySelectorAll('[data-crm]').forEach((b) => {
    b.onclick = () => removeFromCart(Number(b.dataset.crm));
  });
}

function updateBadges() {
  const total = cart.reduce((s, i) => s + i.qty, 0);
  [$('cartCount'), $('cartCountM')].forEach((el) => {
    if (!el) return;
    el.textContent = total;
    el.classList.toggle('zero', total === 0);
  });
  $('wishCount').textContent = wishlist.length;
  $('wishCount').classList.toggle('zero', wishlist.length === 0);
}

// ------------------------------------------------------------------
// search
// ------------------------------------------------------------------
function doSearch() {
  currentSearch = $('searchInput').value.trim();
  wishlistMode = false;
  $('suggestions').classList.remove('show');
  loadProducts();
  $('shopSection').scrollIntoView({ behavior: 'smooth' });
}

function showSuggestions(q) {
  const box = $('suggestions');
  if (!q) { box.classList.remove('show'); return; }
  const matches = [...productCache.values()]
    .filter((p) => p.name.toLowerCase().includes(q.toLowerCase()))
    .slice(0, 6);
  if (!matches.length) { box.classList.remove('show'); return; }
  box.innerHTML = matches.map((p) => `
    <button class="suggestion" data-sg="${p.id}">
      <span class="sug-thumb">${thumbHtml(p)}</span>
      <span class="sug-name">${escapeHtml(p.name)}</span>
      <b>${fmt(p.price)}</b>
    </button>`).join('');
  box.classList.add('show');
  box.querySelectorAll('[data-sg]').forEach((b) => {
    b.onclick = () => {
      box.classList.remove('show');
      $('searchInput').value = '';
      openProduct(Number(b.dataset.sg));
    };
  });
}

// ------------------------------------------------------------------
// checkout
// ------------------------------------------------------------------
function renderCheckout() {
  $('checkoutItems').innerHTML = cart.map((i) => `
    <div class="co-item">
      <div class="co-thumb" style="background:${escapeHtml(i.color || '#f1efe9')}">${i.image ? `<img src="${escapeHtml(i.image)}" alt="">` : escapeHtml(i.emoji || '🛍️')}</div>
      <div class="co-name"><b>${escapeHtml(i.name)}</b><small>Qty ${i.qty} × ${fmt(i.price)}</small></div>
      <b>${fmt(i.price * i.qty)}</b>
    </div>`).join('');

  const t = cartTotals();
  $('checkoutSummary').innerHTML = `
    <div class="row"><span>Subtotal</span><b>${fmt(t.subtotal)}</b></div>
    <div class="row"><span>Discount${appliedCoupon ? ` (${escapeHtml(appliedCoupon.code)})` : ''}</span><b>− ${fmt(t.discount)}</b></div>
    <div class="row"><span>Delivery</span><b>${t.delivery === 0 ? 'Free' : fmt(t.delivery)}</b></div>
    <div class="row total"><span>Total</span><b>${fmt(t.total)}</b></div>`;
}

async function openCheckout() {
  if (!requireLogin('checkout')) return;
  // A locally remembered user can be stale (the cookie expired, the device
  // key was revoked). Confirm with the server now - healing silently - so the
  // order never fails with a 401 after the customer filled in the form.
  try {
    const { user: me } = await api('/auth/me');
    if (!me && !(await recoverSession())) {
      pendingIntent = 'checkout';
      $('authMsg').textContent = 'Please login once more - your cart is saved.';
      openModal('authModal');
      return;
    }
    if (me) { user = me; $('accountLabel').textContent = me.name.split(' ')[0]; }
  } catch (e) { /* network hiccup - let the order attempt decide */ }
  if (!cart.length) return toast('Your cart is empty');
  closeCart();
  if (user) {
    if (!$('coName').value) $('coName').value = user.name || '';
    if (!$('coPhone').value && user.phone) $('coPhone').value = user.phone;
    if (user.email) $('coAccount').innerHTML = `<svg class="i" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg> Ordering as ${escapeHtml(user.email)}`;
  }
  renderCheckout();
  updatePayUI();
  openModal('checkoutModal');
}

function selectedPay() {
  const r = document.querySelector('input[name="pay"]:checked');
  return r ? r.value : 'bkash';
}

const METHOD_NOTE = {
  bkash: 'You will be taken straight to the <b>bKash</b> payment page. Enter your bKash number and PIN there to approve the payment.',
  nagad: 'You will be taken straight to the <b>Nagad</b> payment page. Enter your Nagad number and PIN there to approve the payment.',
  card: 'You will be taken to the <b>secure card page</b> where visa, mastercard and amex are accepted, protected by 3-D Secure OTP.',
  bank: 'You will be taken to your <b>bank\'s internet banking</b> page to approve the payment.',
};

function updatePayUI() {
  const method = selectedPay();
  const note = $('payMethodNote');
  if (note) {
    const text = METHOD_NOTE[method];
    note.hidden = !text;
    if (text) note.innerHTML = `<svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 8h.01M11 12h1v4h1"/></svg><span>${text}</span>`;
  }
  const cod = $('codNote');
  if (cod) {
    cod.hidden = method !== 'cod';
    if (method === 'cod') $('codAmount').textContent = fmt(cartTotals().total);
  }
  const meta = PAY_META[method];
  $('placeOrderBtn').textContent = meta && meta.online ? 'Continue to ' + meta.label : 'Place order';
}

async function placeOrder(e) {
  e.preventDefault();
  const btn = $('placeOrderBtn');
  const method = selectedPay();
  const payload = {
    customerName: $('coName').value.trim(),
    phone: $('coPhone').value.trim(),
    address: $('coAddress').value.trim(),
    paymentMethod: method,
    coupon: appliedCoupon ? appliedCoupon.code : null,
    items: cart.map((i) => ({ id: i.id, qty: i.qty })),
  };

  // friendly, immediate validation - the server checks all of this again,
  // but a customer should not wait for a round-trip to learn the obvious
  const fields = [
    ['coName', payload.customerName.length >= 2, 'Please enter your full name.'],
    ['coPhone', /^01[3-9]\d{8}$/.test(payload.phone.replace(/[\s-]/g, '')), 'Phone must look like 01XXXXXXXXX.'],
    ['coAddress', payload.address.length >= 8, 'Please enter your full delivery address.'],
  ];
  const bad = fields.find(([, ok]) => !ok);
  if (bad) {
    const [, , message] = bad;
    $('coError').textContent = message;
    $(bad[0]).focus();
    toast(message);
    return;
  }
  $('coError').textContent = '';

  btn.disabled = true;
  btn.textContent = 'Placing order...';
  try {
    const { order } = await api('/orders', { method: 'POST', body: JSON.stringify(payload) });

    // cash on delivery finishes right here
    if (method === 'cod') {
      cart = []; appliedCoupon = null;
      saveCart(); renderCart(); updateBadges();
      closeModal('checkoutModal');
      showSuccess('Order placed', 'Thank you! Keep the amount ready — our delivery partner will collect it at your door.', order.id, true);
      return;
    }

    // Every online method opens OUR branded pay page INSIDE the shop. The
    // page must never navigate to the gateway's own origin: an embedded
    // preview re-mounts its iframe as soon as the URL is cross-origin, which
    // wipes the session and shows the login form again (the exact "login
    // after Continue to bKash" complaint). Staying on this page keeps the
    // session, cart and order alive no matter where the shop is embedded.
    btn.textContent = 'Opening ' + (PAY_META[method] ? PAY_META[method].label : 'payment') + ' page...';
    let res;
    try {
      res = await api('/payments/init', {
        method: 'POST',
        body: JSON.stringify({ orderId: order.id, channel: method, phone: payload.phone }),
      });
    } catch (err) {
      closeModal('checkoutModal');
      const why = err.gatewayDown
        ? 'The bKash/Nagad/bank payment gateway is not responding right now.'
        : 'The payment page could not open right now.';
      showSuccess('Order saved', `Order <b>#${order.id}</b> is saved - no money was taken.<br>${why} Open <b>My orders</b> and tap <b>Pay now</b> to finish it in a minute.`, order.id, false);
      btn.disabled = false;
      updatePayUI();
      return;
    }

    if (res.returnToken) store.set('shopbd_rt_' + order.id, res.returnToken);
    cart = [];
    saveCart(); renderCart(); updateBadges();
    closeModal('checkoutModal');
    openPayPage(order, method, res.url, res.returnToken);
  } catch (err) {
    btn.disabled = false;
    updatePayUI();
    // the session ended while the checkout was open: send them through the
    // login and come straight back to the same checkout afterwards
    if (err.authFailure) {
      pendingIntent = 'checkout';
      $('authMsg').textContent = 'One quick login to confirm it is you - your cart and details are saved.';
      openModal('authModal');
      return;
    }
    toast(err.message);
  }
}

// ------------------------------------------------------------------
// in-page payment page
// Branded per method, stays inside the shop, and polls /api/payments/status
// so the confirmation lands here instead of on a redirect page.
// ------------------------------------------------------------------
const PAY_BRAND = {
  bkash: { label: 'bKash', accent: '#E2136E', account: 'bKash account number', note: 'You will receive a confirmation SMS from bKash.' },
  nagad: { label: 'Nagad', accent: '#F5821F', account: 'Nagad account number', note: 'You will receive a confirmation SMS from Nagad.' },
  card: { label: 'Card', accent: '#2b4c7e', account: 'Card number', note: 'Your card details are handled by the bank, never stored here.' },
  bank: { label: 'Internet banking', accent: '#0f766e', account: 'Account number', note: 'Log in to your bank in the secure panel below.' },
  rocket: { label: 'Rocket', accent: '#8e2a8e', account: 'Rocket account number', note: 'You will receive a confirmation SMS from Rocket.' },
};
let payPollTimer = null;
let payState = null;

function openPayPage(order, method, gatewayUrl, returnToken) {
  const meta = PAY_BRAND[method] || PAY_BRAND.bkash;
  payState = { orderId: order.id, method, gatewayUrl, returnToken, polling: true };
  const card = document.querySelector('#payModal .pay-card');
  card.setAttribute('data-brand', method);
  $('payBrand').textContent = meta.label;
  $('payAmount').textContent = '৳' + Number(order.total || 0).toLocaleString('en-US');
  $('payOrderLine').textContent = 'Order #' + order.id + ' · ' + (order.items ? order.items.length : 0) + ' item(s)';
  $('payAccountLabel').textContent = meta.account;
  $('payHint').textContent = meta.note;
  $('payAccount').value = (user && user.phone) || '';
  $('payConfirmBtn').textContent = 'Pay ৳' + Number(order.total || 0).toLocaleString('en-US') + ' securely';

  $('payAccountBox').hidden = false;
  $('payWaitBox').hidden = true;
  $('payDoneBox').hidden = true;
  openModal('payModal');
}

// The customer confirmed on our page: show the secure gateway panel and start
// watching the order. The gateway still does the actual charge - we only keep
// the customer on our own origin while it happens.
function startGatewayPanel() {
  if (!payState) return;
  const account = ($('payAccount').value || '').trim();
  if (account.length < 6) return toast('Enter the account number you are paying from');

  // Saving the number against the order lets support match a manual transfer
  // if a customer ever calls about a payment.
  api('/payments/note', { method: 'POST', body: JSON.stringify({ orderId: payState.orderId, account }) })
    .catch(() => { /* cosmetic only */ });

  $('payAccountBox').hidden = true;
  $('payWaitBox').hidden = false;
  $('payWaitTitle').textContent = 'Complete the payment in the secure window';
  $('payStatusNote').textContent = 'Waiting for the bank to confirm...';

  // The bank page opens in its own tab. A nested sandbox (embedded preview)
  // refuses to load the gateway inside an iframe, and navigating THIS page
  // would remount the preview and wipe the session - a new tab does neither.
  let win = null;
  try { win = window.open(payState.gatewayUrl, 'shopbd_bank'); } catch (e) { /* popup blocked */ }
  if (win) {
    $('payWaitText').textContent = 'A secure ' + (PAY_BRAND[payState.method] || {}).label +
      ' window has been opened. Finish the steps there - this page updates itself when the payment clears.';
    $('payOpenGateway').textContent = 'Reopen the secure window';
  } else {
    $('payWaitText').textContent = 'Your browser blocked the secure window. Use the button below to open it.';
    $('payOpenGateway').textContent = 'Open the secure payment window';
  }
  // keep the iframe hidden but usable as a last resort on big screens
  const wrap = document.querySelector('.pay-gw-wrap');
  if (wrap) wrap.hidden = true;
  pollPayment();
}

function stopPayPolling() {
  if (payPollTimer) clearInterval(payPollTimer);
  payPollTimer = null;
}

async function pollPayment() {
  stopPayPolling();
  const started = Date.now();
  payPollTimer = setInterval(async () => {
    if (!payState) return stopPayPolling();
    if (Date.now() - started > 15 * 60 * 1000) { stopPayPolling(); return; }
    try {
      const data = await api('/payments/status/' + payState.orderId);
      const order = data.order || {};
      if (order.payment_status === 'paid') {
        stopPayPolling();
        await finishPayPage(true);
      } else if (order.status === 'cancelled') {
        stopPayPolling();
        await finishPayPage(false);
      }
    } catch (e) { /* network hiccup - keep waiting */ }
  }, 3000);
}

// Reads the receipt (SMS/email proof) and shows the confirmation card.
async function finishPayPage(paid) {
  const orderId = payState ? payState.orderId : null;
  let receipt = null;
  if (paid && orderId) {
    // The bank settles a moment after it redirects, so a single immediate
    // read can race the webhook. Give it a few tries before falling back.
    for (let attempt = 0; attempt < 6 && !receipt; attempt += 1) {
      try {
        const data = await api('/payments/receipt/' + orderId);
        if (data.receipt) receipt = data.receipt;
      } catch (e) { /* keep waiting */ }
      if (!receipt) await new Promise((r) => setTimeout(r, 2500));
    }
  }
  $('payWaitBox').hidden = true;
  $('payDoneBox').hidden = false;
  $('payDoneBox').querySelector('b').textContent = paid ? 'Payment successful' : 'Payment not completed';
  $('payDoneText').textContent = paid
    ? 'Order #' + orderId + ' is confirmed. A receipt went to your phone and email.'
    : 'No money was taken. Your order is saved - try again from My orders.';
  if (paid && receipt) {
    closeModal('payModal');
    showReceipt(receipt);
  }
}

function showSuccess(title, text, orderId, ok = true) {
  $('successIcon').className = 'success-icon' + (ok ? '' : ' fail');
  $('successIcon').innerHTML = ok ? ICON.check : ICON.alert;
  $('successTitle').textContent = title;
  $('successText').innerHTML = text;
  $('successOrderLine').innerHTML = orderId ? `Order <b>#${orderId}</b>` : '';
  $('successOrderLine').hidden = !orderId;
  $('receiptBox').hidden = true;
  $('successText').hidden = false;
  $('paidStamp').hidden = true;
  openModal('successModal');
}

// Fills the confirmation card with what the customer actually bought, the
// amount that cleared, and proof that the SMS / email went out.
function showReceipt(receipt) {
  $('paidStamp').hidden = !receipt.paid;
  $('successIcon').className = 'success-icon' + (receipt.paid ? '' : ' fail');
  $('successIcon').innerHTML = receipt.paid ? ICON.check : ICON.alert;
  $('successTitle').textContent = receipt.paid ? 'Payment successful' : 'Payment received';
  $('successText').hidden = true;
  $('successOrderLine').hidden = true;

  const fmtMoney = (n) => '৳' + Number(n).toLocaleString('en-US');
  $('rcOrderId').textContent = '#' + receipt.orderId;
  $('rcChannel').textContent = receipt.channel || 'online';
  $('rcItems').innerHTML = receipt.items.map((i) => `
    <div class="rc-item">
      <div class="rc-thumb" style="background:${escapeHtml(i.color || '#f1efe9')}">
        ${i.image ? `<img src="${escapeHtml(i.image)}" alt="">` : escapeHtml(i.emoji || '🛍️')}
      </div>
      <div class="rc-name"><b>${escapeHtml(i.name)}</b><small>Qty ${i.qty} × ${fmtMoney(i.price)}</small></div>
      <b>${fmtMoney(i.price * i.qty)}</b>
    </div>`).join('');
  $('rcTotal').textContent = fmtMoney(receipt.total);

  const rows = receipt.messages.map((m) => {
    const icon = m.kind === 'email' ? '✉️' : '📱';
    const where = m.target || '';
    return `<li>${icon} ${m.kind === 'email' ? 'Email' : 'SMS'} sent to <b>${escapeHtml(where)}</b> <span class="rc-status">${m.status === 'sent' ? 'delivered' : 'queued'}</span></li>`;
  }).join('');
  $('rcSent').innerHTML = `<b>Your receipt was sent</b><ul>${rows}</ul>`;

  $('receiptBox').hidden = false;
  openModal('successModal');
}

// ------------------------------------------------------------------
// online payment return handling
// ------------------------------------------------------------------
async function handlePaymentReturn() {
  const params = new URLSearchParams(location.search);
  const result = params.get('payment');
  if (!result) return;

  const orderId = Number(params.get('order')) || null;
  // the signed pass arrives in the URL from the gateway bridge page, and is
  // also stashed in storage at checkout time as a second option
  const rt = params.get('rt') || store.get('shopbd_rt_' + orderId) || '';

  // clean the URL so a refresh doesn't repeat this
  history.replaceState(null, '', location.pathname);

  // The browser can come back from the gateway with no JS token at all
  // (new tab, private mode, storage blocked). The signed return pass proves
  // this customer owns the paid order, so trade it for a fresh session
  // before anything else - that is what stops "it asks me to log in again".
  if (!token && !user && rt) {
    try {
      const data = await api('/payments/restore', {
        method: 'POST',
        body: JSON.stringify({ orderId, rt }),
      });
      setSession(data);
    } catch (e) { /* the receipt still opens; they can log in manually */ }
  }
  refreshSession();

  if (result === 'success') {
    // confirm with our backend rather than trusting the URL. The signed
    // return token keeps this working even if the gateway dropped the session.
    let receipt = null;
    if (orderId) {
      try {
        const data = await api('/payments/receipt/' + orderId + (rt ? '?rt=' + encodeURIComponent(rt) : ''));
        receipt = data.receipt;
      } catch (e) { /* fall through to the soft message */ }
    }
    if (receipt) {
      if (receipt.paid) {
        cart = []; appliedCoupon = null;
        saveCart(); renderCart(); updateBadges();
      }
      store.remove('shopbd_rt_' + orderId);
      showReceipt(receipt);
    } else {
      store.remove('shopbd_rt_' + orderId);
      showSuccess('Payment successful', 'We received your payment. Your order is confirmed and a call will follow shortly.', orderId, true);
    }
  } else {
    store.remove('shopbd_rt_' + orderId);
    showSuccess('Payment not completed',
      'No money was taken. Your order is saved — use <b>Track order</b> or try checkout again whenever you are ready.',
      orderId, false);
  }
}

// ------------------------------------------------------------------
// auth
// ------------------------------------------------------------------
function setSession(data) {
  if (data.token) { token = data.token; writeToken(token); }
  if (data.user) {
    user = data.user;
    store.set('shopbd_user', JSON.stringify(user));
    $('accountLabel').textContent = user.name.split(' ')[0];
  }
}

// Confirms the saved token with the server. Only a definite 401 (the token
// itself is bad) ends the session - a cold start, timeout or 5xx from the
// host must never log the customer out mid-checkout.
async function refreshSession() {
  try {
    const { user: me } = await api('/auth/me');
    if (!me) {
      // guest - quiet (this is the normal state before login)
      user = null; token = null;
      store.remove('shopbd_user'); clearToken();
      $('accountLabel').textContent = 'Login';
      return null;
    }
    user = me;
    store.set('shopbd_user', JSON.stringify(me));
    $('accountLabel').textContent = me.name.split(' ')[0];
    return me;
  } catch (err) {
    if (err.authFailure) {
      // no valid token/cookie on the server - quiet cleanup, no toast
      user = null; token = null;
      store.remove('shopbd_user'); clearToken();
      $('accountLabel').textContent = 'Login';
      return null;
    }
    // 429/5xx/network: keep whatever we had, never log out over this
    if (user) $('accountLabel').textContent = user.name.split(' ')[0];
    return user;
  }
}

function openAccountSheet() {
  if (!user) return;
  const initials = user.name.trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  $('accSheetAvatar').textContent = initials || 'S';
  $('accSheetName').textContent = user.name;
  $('accSheetEmail').textContent = user.email + (user.phone ? ' \u00b7 ' + user.phone : '');
  openModal('accountSheet');
}

// account sheet buttons
(function wireAccountSheet() {
  const wire = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
  wire('accOrdersBtn', () => { closeModal('accountSheet'); showMyOrders(); });
  wire('accTrackBtn', () => { closeModal('accountSheet'); openModal('trackModal'); });
  wire('accLogoutBtn', () => { closeModal('accountSheet'); logout(); });
})();

function logout() {
  const deviceKey = readDeviceKey();
  if (deviceKey) api('/auth/logout', { method: 'POST', body: JSON.stringify({ deviceKey }) }).catch(() => {});
  forgetDeviceKey();
  user = null; token = null;
  store.remove('shopbd_user'); clearToken();
  $('accountLabel').textContent = 'Login';
  // clear the httpOnly session cookie as well, otherwise a reload would
  // silently log the customer back in
  fetch(API + '/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
  toast('Logged out');
}

async function handleAuth(form, path, body) {
  const msg = $('authMsg');
  msg.textContent = '';
  try {
    // wantDeviceKey: if the browser cannot keep our cookie (embedded preview,
    // private mode) the server hands back a device key. Park it in window.name
    // so it survives the gateway round-trip and the next page load.
    const data = await api(path, { method: 'POST', body: JSON.stringify({ ...body, wantDeviceKey: true }) });
    if (data.deviceKey) rememberDeviceKey(data.deviceKey);
    setSession(data);
    closeModal('authModal');
    form.reset();
    toast(path.includes('register') ? 'Account created. Welcome!' : 'Welcome back!');
    const intent = pendingIntent;
    pendingIntent = null;
    if (intent === 'checkout' && cart.length) openCheckout();
    if (intent === 'orders') showMyOrders();
  } catch (err) {
    msg.textContent = err.message;
  }
}

// ------------------------------------------------------------------
// tracking
// ------------------------------------------------------------------
function timelineHtml(order) {
  if (order.status === 'cancelled') {
    return `<div class="track-card"><div class="track-top"><b>Order #${order.id}</b><span class="status-pill cancelled">Cancelled</span></div>
      <p style="font-size:13px;color:var(--muted)">This order was cancelled. If you were charged, the amount will be refunded.</p></div>`;
  }
  const idx = STATUS_STEPS.indexOf(order.status);
  const width = (idx / (STATUS_STEPS.length - 1)) * 100;
  const paidLine = order.payment_status === 'paid'
    ? `Paid${order.pay_channel ? ' via ' + escapeHtml(order.pay_channel) : ''}`
    : 'Payment ' + escapeHtml(order.payment_status);
  return `<div class="track-card">
    <div class="track-top"><b>Order #${order.id}</b><span class="status-pill ${order.status}">${STATUS_LABEL[order.status]}</span></div>
    <div class="timeline">
      <div class="timeline-fill" style="width:calc(${width}% - 24px + 12px)"></div>
      ${STATUS_STEPS.map((s, i) => `
        <div class="tl-step ${i <= idx ? 'done' : ''}">
          <div class="tl-dot">${ICON.check}</div><span>${STATUS_LABEL[s]}</span>
        </div>`).join('')}
    </div>
    <p style="font-size:12.5px;color:var(--muted);margin-top:16px">
      Total ${fmt(order.total)} · ${paidLine} · ${order.items.reduce((s, i) => s + i.qty, 0)} item(s)
    </p>
  </div>`;
}

async function trackOrder(e) {
  e.preventDefault();
  const box = $('trackResult');
  box.innerHTML = '';
  try {
    const data = await api(`/orders/track/${encodeURIComponent($('trackId').value)}?phone=${encodeURIComponent($('trackPhone').value)}`);
    if (data.ok === false) {
      box.innerHTML = `<p class="track-error">${escapeHtml(data.error)}</p>`;
      return;
    }
    box.innerHTML = timelineHtml(data.order);
  } catch (err) {
    if (err.authFailure) {
      pendingIntent = 'orders';
      $('authMsg').textContent = 'Please login again to see your orders.';
      openModal('authModal');
      return;
    }
    box.innerHTML = `<p class="track-error">${escapeHtml(err.message)}</p>`;
  }
}

// ------------------------------------------------------------------
// my orders
// ------------------------------------------------------------------
async function showMyOrders() {
  if (!user) return openModal('authModal');
  const box = $('ordersList');
  box.innerHTML = '<p class="muted">Loading...</p>';
  openModal('ordersModal');
  try {
    const { orders } = await api('/orders/mine');
    if (!orders.length) {
      box.innerHTML = '<p class="muted" style="padding:10px 0">You have not placed any order yet.</p>';
      return;
    }
    box.innerHTML = orders.map((o) => `
      <div class="order-card">
        <div class="order-top">
          <b>Order #${o.id}</b>
          <span class="status-pill ${o.status}">${STATUS_LABEL[o.status]}</span>
          <span class="status-pill ${o.payment_status === 'paid' ? 'paid-pill' : 'unpaid-pill'}">${o.payment_status === 'paid' ? 'Paid' : 'Unpaid'}</span>
        </div>
        <div class="order-items">${o.items.map((i) => `<span class="order-item-chip">${i.name} × ${i.qty}</span>`).join('')}</div>
        <div class="order-foot">
          <span>${new Date(o.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}</span>
          <b>${fmt(o.total)}</b>
        </div>
        ${o.payment_status !== 'paid' && o.status !== 'cancelled' && o.payment_method !== 'cod'
? `<button class="btn btn-sm btn-primary" data-pay-again="${o.id}">Pay now</button>` : ''}
      </div>`).join('');
    box.querySelectorAll('[data-pay-again]').forEach((b) => {
      b.onclick = () => retryPayment(Number(b.dataset.payAgain));
    });
  } catch (err) {
    if (err.authFailure) {
      pendingIntent = 'orders';
      $('authMsg').textContent = 'Please login again to see your orders.';
      openModal('authModal');
      return;
    }
    box.innerHTML = `<p class="track-error">${escapeHtml(err.message)}</p>`;
  }
}

async function retryPayment(orderId) {
  // Same rule as the first checkout: never navigate this page to the
  // gateway. Stay here, show our branded pay page and settle by polling.
  const list = await api('/orders/mine').catch(() => null);
  const order = list && list.orders.find((o) => o.id === orderId);
  const channel = (order && order.pay_channel) || 'online';
  const method = PAY_BRAND[channel] ? channel : 'bkash';
  try {
    toast('Opening payment page...');
    const res = await api('/payments/init', { method: 'POST', body: JSON.stringify({ orderId, channel: method === 'online' ? null : method, phone: order ? order.phone : undefined }) });
    if (!res.url) throw new Error('Payment gateway did not respond. Try again in a minute.');
    if (res.returnToken) store.set('shopbd_rt_' + orderId, res.returnToken);
    closeModal('ordersModal');
    openPayPage(order || { id: orderId, total: 0 }, PAY_BRAND[method] ? method : 'bkash', res.url, res.returnToken);
  } catch (err) {
    toast(err.gatewayDown ? 'The payment gateway is not responding right now. Try again in a minute.' : err.message);
  }
}

// ------------------------------------------------------------------
// full product editor used from the admin -> products table. Built as a
// prompt-style panel so the admin can fix a name, price or description
// without deleting and recreating the product.
function openProductEditor(product) {
  if (!product) return;
  const old = document.getElementById('prodEditModal');
  if (old) old.remove();
  const wrap = document.createElement('div');
  wrap.className = 'modal show';
  wrap.id = 'prodEditModal';
  wrap.innerHTML = `
    <div class="modal-card prod-edit-card" role="dialog" aria-modal="true" aria-labelledby="peTitle">
      <button class="modal-close" data-close-self aria-label="Close">
        <svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>
      </button>
      <h3 id="peTitle">Edit product</h3>
      <form id="prodEditForm" class="admin-form">
        <label>Product name<input type="text" id="peName" required value="${escapeHtml(product.name)}"></label>
        <div class="two">
          <label>Category<input type="text" id="peCat" required value="${escapeHtml(product.category)}"></label>
          <label>Price (৳)<input type="number" id="pePrice" min="1" required value="${Number(product.price)}"></label>
        </div>
        <div class="two">
          <label>Old price (optional)<input type="number" id="peOld" min="1" value="${product.old_price ? Number(product.old_price) : ''}"></label>
          <label>Stock<input type="number" id="peStock" min="0" required value="${Number(product.stock)}"></label>
        </div>
        <label>Description<textarea id="peDesc" rows="3">${escapeHtml(product.description || '')}</textarea></label>
        <div class="pe-row">
          <label class="pe-check"><input type="checkbox" id="peActive" ${product.active ? 'checked' : ''}> Visible on the storefront</label>
          <label class="pe-check"><input type="checkbox" id="peFlash" ${product.is_flash ? 'checked' : ''}> Flash sale</label>
        </div>
        <div class="pe-row">
          <button class="btn btn-primary" type="submit">Save changes</button>
          <button class="btn btn-ghost" type="button" data-close-self>Cancel</button>
        </div>
      </form>
    </div>`;
  document.body.appendChild(wrap);
  wrap.querySelectorAll('[data-close-self]').forEach((b) => (b.onclick = () => wrap.remove()));
  wrap.addEventListener('click', (e) => { if (e.target === wrap) wrap.remove(); });
  wrap.querySelector('#prodEditForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/admin/products/' + product.id, {
        method: 'PUT',
        body: JSON.stringify({
          name: wrap.querySelector('#peName').value.trim(),
          category: wrap.querySelector('#peCat').value.trim(),
          price: Number(wrap.querySelector('#pePrice').value),
          oldPrice: wrap.querySelector('#peOld').value ? Number(wrap.querySelector('#peOld').value) : null,
          stock: Number(wrap.querySelector('#peStock').value),
          description: wrap.querySelector('#peDesc').value,
          active: wrap.querySelector('#peActive').checked,
          isFlash: wrap.querySelector('#peFlash').checked,
        }),
      });
      wrap.remove();
      toast('Product saved');
      loadProducts(); loadCategories();
      renderAdmin();
    } catch (err) { toast(err.message); }
  });
}

// admin panel
// ------------------------------------------------------------------
async function openAdmin() {
  if (!user) return openModal('authModal');
  if (user.role !== 'admin') return toast('Admin access only');
  adminTab = 'stats';
  document.querySelectorAll('.admin-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.atab === 'stats'));
  openModal('adminModal');
  await renderAdmin();
}

async function renderAdmin() {
  const box = $('adminBody');
  box.innerHTML = '<p class="muted">Loading...</p>';
  try {
    if (adminTab === 'stats') {
      const s = await api('/admin/stats');
      box.innerHTML = `
        <div class="stat-grid">
          <div class="stat-card accent"><span>Revenue (collected)</span><b>${fmt(s.revenue)}</b></div>
          <div class="stat-card"><span>Total orders</span><b>${s.orders}</b></div>
          <div class="stat-card"><span>Pending</span><b>${s.pending}</b></div>
          <div class="stat-card"><span>Awaiting payment</span><b>${s.awaitingPayment}</b></div>
          <div class="stat-card"><span>Customers</span><b>${s.users}</b></div>
          <div class="stat-card"><span>Products</span><b>${s.products}</b></div>
        </div>`;
      return;
    }

    if (adminTab === 'orders') {
      const { orders } = await api('/admin/orders');
      if (!orders.length) { box.innerHTML = '<p class="muted">No orders yet.</p>'; return; }
      box.innerHTML = `
        <div class="table-scroll">
        <table class="admin-table">
          <thead><tr><th>#</th><th>Customer</th><th>Total</th><th>Payment</th><th>Status</th><th>Update</th></tr></thead>
          <tbody>
          ${orders.map((o) => `
            <tr>
              <td><b>${o.id}</b></td>
              <td>${escapeHtml(o.customer_name)}<br><small class="muted">${escapeHtml(o.phone)}</small></td>
              <td>${fmt(o.total)}</td>
              <td>
                <span class="status-pill ${o.payment_status === 'paid' ? 'paid-pill' : 'unpaid-pill'}">${o.payment_status === 'paid' ? 'Paid' : 'Unpaid'}</span>
                <br><small class="muted">${escapeHtml(o.pay_channel || o.payment_method)}${o.trxid ? ' · ' + escapeHtml(o.trxid) : ''}</small>
                ${o.payment_status !== 'paid' ? `<br><button class="btn btn-sm btn-outline" data-markpaid="${o.id}">Mark paid</button>` : ''}
              </td>
              <td><span class="status-pill ${o.status}">${STATUS_LABEL[o.status]}</span></td>
              <td>
                <select class="status-select" data-status="${o.id}">
                  ${STATUS_STEPS.map((s) => `<option value="${s}" ${o.status === s ? 'selected' : ''}>${STATUS_LABEL[s]}</option>`).join('')}
                  <option value="cancelled" ${o.status === 'cancelled' ? 'selected' : ''}>Cancelled</option>
                </select>
              </td>
            </tr>`).join('')}
          </tbody>
        </table>
        </div>`;
      box.querySelectorAll('[data-status]').forEach((sel) => {
        sel.onchange = async () => {
          try {
            const data = await api('/admin/orders/' + sel.dataset.status + '/status', {
              method: 'PATCH', body: JSON.stringify({ status: sel.value }),
            });
            toast(data.message);
            renderAdmin();
          } catch (err) { toast(err.message); }
        };
      });
      box.querySelectorAll('[data-markpaid]').forEach((b) => {
        b.onclick = async () => {
          try {
            const data = await api('/admin/orders/' + b.dataset.markpaid + '/payment', {
              method: 'PATCH', body: JSON.stringify({ paid: true }),
            });
            toast(data.message);
            renderAdmin();
          } catch (err) { toast(err.message); }
        };
      });
      return;
    }

    if (adminTab === 'products') {
      box.innerHTML = `
        <form id="addProductForm" class="admin-form">
          <div class="two">
            <label>Product name<input type="text" id="apName" required placeholder="e.g. Wireless earbuds Pro"></label>
            <label>Category<input type="text" id="apCat" required placeholder="Electronics" list="catList">
              <datalist id="catList"><option>Electronics</option><option>Fashion</option><option>Home & Kitchen</option><option>Beauty</option><option>Sports</option></datalist>
            </label>
          </div>
          <div class="two">
            <label>Price (৳)<input type="number" id="apPrice" required min="1" placeholder="990"></label>
            <label>Old price (optional)<input type="number" id="apOld" min="1" placeholder="1290"></label>
          </div>
          <div class="two">
            <label>Stock<input type="number" id="apStock" required min="0" placeholder="50"></label>
            <label>Image path (optional)<input type="text" id="apImage" placeholder="images/p1.jpg"></label>
          </div>
          <label>Description<textarea id="apDesc" rows="2" placeholder="Short description customers will read"></textarea></label>
          <button class="btn btn-primary" type="submit">Add product</button>
        </form>`;
      bindForm($('addProductForm'), async () => {
        const form = $('addProductForm');
        try {
          await api('/admin/products', {
            method: 'POST',
            body: JSON.stringify({
              name: $('apName').value, category: $('apCat').value, price: Number($('apPrice').value),
              oldPrice: $('apOld').value ? Number($('apOld').value) : null, stock: Number($('apStock').value),
              description: $('apDesc').value, image: $('apImage').value.trim() || null,
            }),
          });
          toast('Product added');
          form.reset();
          loadProducts(); loadCategories();
          renderAdmin();   // refresh the admin product list itself
        } catch (err) { toast(err.message); }
      });

      // stock & price management for what is already in the catalogue
      try {
        const { products } = await api('/admin/products');
        box.insertAdjacentHTML('beforeend', `
          <h4 class="admin-sub">Existing products (${products.length})</h4>
          <div class="table-scroll">
          <table class="admin-table">
            <thead><tr><th>Product</th><th>Price</th><th>Stock</th><th>Status</th><th></th></tr></thead>
            <tbody>
            ${products.map((p) => `
              <tr>
                <td><b>${escapeHtml(p.name)}</b><br><small class="muted">${escapeHtml(p.category)}</small></td>
                <td>${fmt(p.price)}</td>
                <td><input class="stock-input" type="number" min="0" value="${p.stock}" data-stock-for="${p.id}" aria-label="Stock for ${escapeHtml(p.name)}"></td>
                <td>
                  ${p.stock === 0 ? '<span class="status-pill cancelled">Out of stock</span>' : p.stock < 5 ? '<span class="status-pill pending">Low</span>' : '<span class="status-pill delivered">In stock</span>'}
                  <div class="prod-status" role="group" aria-label="Visibility of ${escapeHtml(p.name)}">
                    <button type="button" class="ps-btn ${p.active ? 'on' : ''}" data-set-active="1" data-for="${p.id}">Published</button>
                    <button type="button" class="ps-btn ${!p.active ? 'on off' : ''}" data-set-active="0" data-for="${p.id}">Hidden</button>
                  </div>
                </td>
                <td class="admin-actions">
                  <button class="btn btn-sm btn-outline" data-edit-product="${p.id}">Edit</button>
                  <button class="btn btn-sm btn-outline danger" data-del-product="${p.id}">Delete</button>
                </td>
              </tr>`).join('')}
            </tbody>
          </table>
          </div>`);

        box.querySelectorAll('[data-stock-for]').forEach((input) => {
          input.onchange = async () => {
            try {
              const id = input.dataset.stockFor;
              const stock = Math.max(0, parseInt(input.value, 10) || 0);
              await api('/admin/products/' + id, { method: 'PUT', body: JSON.stringify({ stock }) });
              toast('Stock updated');
              loadProducts();
            } catch (err) { toast(err.message); }
          };
        });

        box.querySelectorAll('[data-set-active]').forEach((btn) => {
          btn.onclick = async () => {
            try {
              await api('/admin/products/' + btn.dataset.for, {
                method: 'PUT',
                body: JSON.stringify({ active: btn.dataset.setActive === '1' }),
              });
              toast(btn.dataset.setActive === '1' ? 'Product is live on the storefront' : 'Product hidden from the storefront');
              loadProducts(); loadCategories();
              renderAdmin();
            } catch (err) { toast(err.message); }
          };
        });

        box.querySelectorAll('[data-edit-product]').forEach((btn) => {
          btn.onclick = () => openProductEditor(products.find((x) => String(x.id) === btn.dataset.editProduct));
        });

        box.querySelectorAll('[data-del-product]').forEach((btn) => {
          btn.onclick = async () => {
            if (!confirm('Delete this product? Orders already placed keep their copy.')) return;
            try {
              await api('/admin/products/' + btn.dataset.delProduct, { method: 'DELETE' });
              toast('Product deleted');
              loadProducts(); loadCategories();
              renderAdmin();
            } catch (err) { toast(err.message); }
          };
        });
      } catch (err) { /* the add form still works even if the list fails */ }
      return;
    }

    if (adminTab === 'coupons') {
      const { coupons } = await api('/admin/coupons');
      box.innerHTML = `
        <div class="table-scroll">
        <table class="admin-table">
          <thead><tr><th>Code</th><th>Discount</th><th>Min order</th><th>Active</th></tr></thead>
          <tbody>${coupons.map((c) => `<tr><td><b>${escapeHtml(c.code)}</b></td><td>${c.percent}%</td><td>${fmt(c.min_order)}</td><td>${c.active ? 'Yes' : 'No'}</td></tr>`).join('')}</tbody>
        </table>
        </div>
        <form id="addCouponForm" class="admin-form" style="margin-top:14px">
          <div class="two">
            <label>Code<input type="text" id="acCode" required placeholder="SUMMER15"></label>
            <label>Percent off<input type="number" id="acPct" required min="1" max="90" placeholder="15"></label>
          </div>
          <label>Minimum order (৳)<input type="number" id="acMin" min="0" placeholder="0"></label>
          <button class="btn btn-primary" type="submit">Create coupon</button>
        </form>`;
      bindForm($('addCouponForm'), async () => {
        try {
          await api('/admin/coupons', {
            method: 'POST',
            body: JSON.stringify({ code: $('acCode').value, percent: Number($('acPct').value), minOrder: Number($('acMin').value) || 0 }),
          });
          toast('Coupon created');
          renderAdmin();
        } catch (err) { toast(err.message); }
      });
      return;
    }
  } catch (err) {
    if (err.authFailure) {
      pendingIntent = 'orders';
      $('authMsg').textContent = 'Please login again to see your orders.';
      openModal('authModal');
      return;
    }
    box.innerHTML = `<p class="track-error">${escapeHtml(err.message)}</p>`;
  }
}

// ------------------------------------------------------------------
// coupon
// ------------------------------------------------------------------
async function applyCoupon(field) {
  // `field` may be a real input (from the checkout box) or a click Event
  // (when this runs straight from onclick) - only an element counts.
  const el = field && field.tagName ? field : null;
  const input = el || $('couponInput');
  const code = input.value.trim();
  const msg = el && el.id === 'couponInput2' ? $('couponMsg2') : $('couponMsg');
  if (!code) return;
  try {
    const t = cartTotals();
    const data = await api('/orders/coupons/validate', { method: 'POST', body: JSON.stringify({ code, subtotal: t.subtotal }) });
    if (!data.valid) {
      appliedCoupon = null;
      msg.textContent = data.error || 'Invalid coupon code.';
      msg.className = 'coupon-msg bad';
      renderCart();
      return;
    }
    appliedCoupon = data;
    msg.textContent = `${data.code} applied — you save ${fmt(data.discount)}`;
    msg.className = 'coupon-msg ok';
    renderCart();
  } catch (e) {
    appliedCoupon = null;
    msg.textContent = e.message;
    msg.className = 'coupon-msg err';
    renderCart();
  }
}

// ------------------------------------------------------------------
// wiring
// ------------------------------------------------------------------
$('themeToggle').onclick = toggleTheme;
$('cartBtn').onclick = openCart;
$('closeCart').onclick = closeCart;
let overlayDown = false;
$('overlay').addEventListener('pointerdown', () => { overlayDown = true; });
$('overlay').onclick = () => {
  if (!overlayDown) return;
  overlayDown = false;
  closeCart();
  document.querySelectorAll('.modal.show').forEach((m) => closeModal(m.id));
};
document.querySelectorAll('[data-close]').forEach((b) => {
  b.onclick = () => closeModal(b.dataset.close);
});
// Tap-outside-to-close, but only for a real tap: a scroll/drag that starts
// on the card and ends on the backdrop must not close the modal (on a phone
// that made the payment list feel like it was closing by itself).
document.querySelectorAll('.modal').forEach((m) => {
  let downOnBackdrop = false;
  m.addEventListener('pointerdown', (e) => { downOnBackdrop = e.target === m; });
  m.addEventListener('click', (e) => {
    if (e.target === m && downOnBackdrop) closeModal(m.id);
    downOnBackdrop = false;
  });
});

$('checkoutBtn').onclick = openCheckout;
// The gateway's success/fail bridge page posts this instead of redirecting
// when it is running inside the payment panel.
window.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type !== 'shopbd-payment') return;
  if (!payState || Number(data.orderId) !== Number(payState.orderId)) return;
  if (data.ok) {
    stopPayPolling();
    // give the bank a moment to finish settling, then read the receipt
    setTimeout(() => finishPayPage(true), 1200);
  } else {
    $('payStatusNote').textContent = 'The bank has not confirmed yet. You can retry in the gateway below.';
  }
});

$('payConfirmBtn').addEventListener('click', startGatewayPanel);
$('payOpenGateway').addEventListener('click', () => {
  if (!payState) return;
  try { window.open(payState.gatewayUrl, 'shopbd_bank'); } catch (e) { /* ignore */ }
});
$('payCancel').addEventListener('click', cancelPendingPayment);

// The customer closed the gateway without paying. Keep the order (it is
// still payable from My orders) but release the spinner so the shop is
// usable again - otherwise the pay page simply hangs for fifteen minutes.
async function cancelPendingPayment() {
  const orderId = payState ? payState.orderId : null;
  stopPayPolling();
  payState = null;
  $('payWaitBox').hidden = true;
  $('payDoneBox').hidden = true;
  $('payAccountBox').hidden = false;
  closeModal('payModal');
  if (orderId) {
    try { await api('/payments/cancel', { method: 'POST', body: JSON.stringify({ orderId }) }); } catch (e) { /* the order can still be retried */ }
  }
  toast('Payment cancelled. Your order is saved - pay any time from My orders.');
  openMyOrders();
}

// placeOrder still has the classic signature (event first); bindForm passes
// a synthetic event so the same code path runs in a sandboxed iframe.
bindForm($('checkoutForm'), () => placeOrder({ preventDefault() {} }));
document.querySelectorAll('input[name="pay"]').forEach((r) => r.addEventListener('change', updatePayUI));
$('applyCoupon').onclick = applyCoupon;
$('couponInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyCoupon(); } });
if ($('applyCoupon2')) {
  $('applyCoupon2').onclick = () => applyCoupon(document.getElementById('couponInput2'));
  $('couponInput2').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyCoupon(document.getElementById('couponInput2')); } });
}

$('accountBtn').onclick = () => {
  if (user) {
    // confirm() is blocked inside sandboxed preview frames (allow-modals is
    // not set), which used to make this button do nothing at all. Ask with
    // the in-page dialog instead - it works everywhere.
    openAccountSheet();
  } else openModal('authModal');
};
$('tabLogin').onclick = () => { $('tabLogin').classList.add('active'); $('tabRegister').classList.remove('active'); $('loginForm').hidden = false; $('registerForm').hidden = true; };
$('tabRegister').onclick = () => { $('tabRegister').classList.add('active'); $('tabLogin').classList.remove('active'); $('registerForm').hidden = false; $('loginForm').hidden = true; };
bindForm($('loginForm'), () => handleAuth($('loginForm'), '/auth/login', { identifier: $('liIdent').value, password: $('liPassword').value }));
bindForm($('registerForm'), () => handleAuth($('registerForm'), '/auth/register', { name: $('rgName').value, email: $('rgEmail').value, phone: $('rgPhone').value, password: $('rgPassword').value }));
document.querySelectorAll('[data-switch-register]').forEach((a) => {
  a.onclick = (e) => { e.preventDefault(); $('tabRegister').click(); };
});

$('trackBtn').onclick = () => openModal('trackModal');
$('heroTrackBtn').onclick = () => openModal('trackModal');
$('footTrack').onclick = (e) => { e.preventDefault(); openModal('trackModal'); };
bindForm($('trackForm'), () => trackOrder({ preventDefault() {} }));
$('footOrders').onclick = (e) => { e.preventDefault(); showMyOrders(); };
$('footAdmin').onclick = (e) => { e.preventDefault(); openAdmin(); };
$('wishBtn').onclick = () => { wishlistMode = true; loadProducts(); $('shopSection').scrollIntoView({ behavior: 'smooth' }); };
$('heroShopBtn').onclick = () => $('shopSection').scrollIntoView({ behavior: 'smooth' });
$('logoHome').onclick = (e) => {
  e.preventDefault();
  wishlistMode = false; currentSearch = ''; currentCategory = 'all';
  $('searchInput').value = '';
  loadCategories(); loadProducts();
  window.scrollTo({ top: 0, behavior: 'smooth' });
};
// ------------------------------------------------------------------
// mobile menu sheet
// The lines button in the header opens a bottom sheet with all the
// navigation that the wide header hides on phones.
// ------------------------------------------------------------------
function renderSheetCats() {
  const box = $('sheetCats');
  if (!box) return;
  const cats = ['all', ...[...productCache.values()].map((p) => p.category)].filter(Boolean);
  const unique = [...new Set(cats)];
  box.innerHTML = unique.map((c) => `
    <button data-sheet-cat="${escapeHtml(c)}" class="${c === currentCategory && !wishlistMode ? 'active' : ''}">
      ${c === 'all' ? 'All products' : escapeHtml(c)}
    </button>`).join('');
  box.querySelectorAll('[data-sheet-cat]').forEach((b) => {
    b.onclick = () => {
      closeSheet();
      selectCategory(b.dataset.sheetCat);
    };
  });
  const acct = $('sheetAccountText');
  if (acct) acct.textContent = user ? `Account · ${user.name.split(' ')[0]}` : 'Login / register';
}

function openSheet() {
  renderSheetCats();
  $('menuSheet').classList.add('show');
  document.body.style.overflow = 'hidden';
}

function closeSheet() {
  $('menuSheet').classList.remove('show');
  document.body.style.overflow = '';
}

$('menuBtn').onclick = openSheet;
document.querySelectorAll('[data-sheet-close]').forEach((el) => (el.onclick = closeSheet));
document.querySelectorAll('[data-sheet-action]').forEach((btn) => {
  btn.onclick = () => {
    const action = btn.dataset.sheetAction;
    closeSheet();
    if (action === 'track') openModal('trackModal');
    if (action === 'wishlist') { wishlistMode = true; loadProducts(); $('shopSection').scrollIntoView({ behavior: 'smooth' }); }
    if (action === 'offers') toast('Coupons: WELCOME10 (10% off) · EID20 (20%) · FLAT5 (৳5 off)');
    if (action === 'theme') $('themeToggle').click();
    if (action === 'help') openModal('trackModal');
    if (action === 'account') $('accountBtn').click();
  };
});
$('sortSelect').onchange = loadProducts;
$('searchBtn').onclick = doSearch;
$('searchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });
$('searchInput').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  const val = e.target.value.trim();
  searchTimer = setTimeout(() => showSuggestions(val), 220);
});
document.addEventListener('click', (e) => { if (!e.target.closest('.search-wrap')) $('suggestions').classList.remove('show'); });

bindForm($('newsletterForm'), () => {
  toast('Subscribed. Use code WELCOME10 for 10% off.');
  $('newsletterForm').reset();
});

document.querySelectorAll('.admin-tabs button').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll('.admin-tabs button').forEach((x) => x.classList.toggle('active', x === b));
    adminTab = b.dataset.atab;
    renderAdmin().catch((e) => toast(e.message));
  })
);

document.querySelectorAll('[data-cat-link]').forEach((a) => {
  a.onclick = (e) => {
    e.preventDefault();
    currentCategory = a.dataset.catLink;
    wishlistMode = false;
    loadCategories();
    loadProducts();
    $('shopSection').scrollIntoView({ behavior: 'smooth' });
  };
});

document.querySelectorAll('.mobile-nav button').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll('.mobile-nav button').forEach((x) => x.classList.toggle('active', x === b));
    const nav = b.dataset.nav;
    if (nav === 'home') window.scrollTo({ top: 0, behavior: 'smooth' });
    if (nav === 'shop') $('shopSection').scrollIntoView({ behavior: 'smooth' });
    if (nav === 'cart') openCart();
    if (nav === 'orders') showMyOrders();
    if (nav === 'account') $('accountBtn').click();
  })
);

// price is always re-checked on the server; this only drives the UI
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') document.querySelectorAll('.modal.show').forEach((m) => closeModal(m.id));
});

// ------------------------------------------------------------------
// init
// ------------------------------------------------------------------
(async function init() {
  if (user) $('accountLabel').textContent = user.name.split(' ')[0];
  tickCountdown();
  updateBadges();
  renderCart();

  // which online channels does this deployment support?
  try {
    const cfg = await api('/payments/config');
    gwEnabled = Boolean(cfg.online);
    if (!gwEnabled) {
      document.querySelectorAll('.pay-tile input').forEach((r) => {
        if (r.value !== 'cod') {
          r.disabled = true;
          r.closest('.pay-tile').classList.add('is-disabled');
        }
      });
      const cod = document.querySelector('input[name="pay"][value="cod"]');
      if (cod) cod.checked = true;
      updatePayUI();
    }
  } catch (e) { /* the config endpoint is always there; keep the page alive */ }

  // warm the cache so add-to-cart and suggestions are instant
  try {
    const { products } = await api('/products?limit=100');
    cacheProducts(products);
  } catch (e) { /* the grid loader below will surface a message */ }

  loadCategories();
  loadProducts();
  loadFlash();
  handlePaymentReturn();

  // restore a saved session quietly
  // The session may live in an httpOnly cookie without any JS token (normal
  // after a payment round-trip), so always ask the server once on boot.
  await refreshSession();
  // cookies and localStorage can both be blocked (embedded preview). The
  // device key parked in window.name is the last line of defence - trade it
  // for a real session instead of showing the login form again.
  if (!user) {
    // Only a real device key may restore a session. Anything fingerprint
    // based is gone on purpose - it once resumed the wrong account.
    const deviceKey = readDeviceKey();
    if (deviceKey) {
      try {
        const data = await api('/auth/device', { method: 'POST', body: JSON.stringify({ deviceKey }) });
        if (data.user) {
          setSession(data);
          // prove the token we just received actually works before the
          // checkout relies on it
          await refreshSession();
        }
      } catch (e) { /* stale key - stay a guest */ }
    }
  }
})();
