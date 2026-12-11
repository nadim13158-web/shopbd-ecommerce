const express = require('express');
const { q, q1 } = require('../db');

const router = express.Router();
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const SORTS = {
  popular: 'sold DESC',
  newest: 'id DESC',
  price_asc: 'price ASC',
  price_desc: 'price DESC',
  rating: 'rating DESC',
};

// GET /api/products?category=&search=&sort=&page=&limit=&flash=1
router.get('/', ah(async (req, res) => {
  const { category, search, sort = 'popular', page = 1, limit = 24, flash } = req.query;

  const where = [];
  const params = [];

  if (category && category !== 'all') {
    where.push('category = ?');
    params.push(category);
  }
  if (search) {
    where.push('(name LIKE ? OR description LIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
  }
  if (flash === '1') {
    where.push('is_flash = 1');
  }
  // hidden products never appear on the storefront
  where.push('active = 1');

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const orderSql = SORTS[sort] || SORTS.popular;

  const perPage = Math.min(Math.max(parseInt(limit, 10) || 24, 1), 100);
  const pageNum = Math.max(parseInt(page, 10) || 1, 1);
  const offset = (pageNum - 1) * perPage;

  const totalRow = await q1(`SELECT COUNT(*) AS c FROM products ${whereSql}`, params);
  const products = await q(
    `SELECT * FROM products ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`,
    [...params, perPage, offset]
  );

  res.json({ products, total: totalRow.c, page: pageNum, pages: Math.ceil(totalRow.c / perPage) });
}));

// GET /api/products/categories
router.get('/categories', ah(async (req, res) => {
  const categories = await q('SELECT category, COUNT(*) AS count FROM products WHERE active = 1 GROUP BY category');
  res.json({ categories });
}));

// GET /api/products/:id
router.get('/:id', ah(async (req, res) => {
  const product = await q1('SELECT * FROM products WHERE id = ?', [req.params.id]);
  if (!product) return res.status(404).json({ error: 'Product not found.' });
  res.json({ product });
}));

module.exports = router;
