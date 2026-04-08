// ── DecentGear Order Server ────────────────────────────────
// Express + SQLite + Nodemailer
// Receives orders & email signups from all stores.
// Sends you an email alert. Stores everything locally.
// You own the data. Delete anytime via API.

'use strict';

const express    = require('express');
const cors       = require('cors');
const Database   = require('better-sqlite3');
const nodemailer = require('nodemailer');
const path       = require('path');
const fs         = require('fs');
require('dotenv').config();

// ── Config (set these in your .env file) ──────────────────
const PORT        = process.env.PORT        || 3001;
const API_KEY     = process.env.API_KEY     || 'change-this-secret-key';
const ADMIN_KEY   = process.env.ADMIN_KEY   || 'change-this-admin-key';
const SMTP_HOST   = process.env.SMTP_HOST   || 'smtp.gmail.com';
const SMTP_PORT   = parseInt(process.env.SMTP_PORT || '587');
const SMTP_USER   = process.env.SMTP_USER   || '';
const SMTP_PASS   = process.env.SMTP_PASS   || '';
const NOTIFY_TO   = process.env.NOTIFY_TO   || '';   // your email address
const DB_PATH     = process.env.DB_PATH     || path.join(__dirname, 'data', 'orders.db');

// ── Allowed store origins ──────────────────────────────────
// Add your store domains here. Requests from other origins are blocked.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim());

// ── Database setup ─────────────────────────────────────────
const dataDir = path.dirname(DB_PATH);
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(DB_PATH);

// Enable WAL mode for better concurrent performance
db.pragma('journal_mode = WAL');

// Create tables if they don't exist
db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    store       TEXT    NOT NULL DEFAULT 'unknown',
    tx_hash     TEXT,
    chain       TEXT,
    chain_name  TEXT,
    total_usd   REAL,
    total_native TEXT,
    native_symbol TEXT,
    items       TEXT,   -- JSON string
    wallet      TEXT,
    email       TEXT,
    shipping    TEXT,   -- JSON string
    explorer_url TEXT,
    received_at TEXT    NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS email_signups (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    store       TEXT    NOT NULL DEFAULT 'unknown',
    email       TEXT    NOT NULL,
    page        TEXT,
    device      TEXT,
    signed_up_at TEXT   NOT NULL DEFAULT (datetime('now'))
  );
`);

console.log(`[Server] Database ready at ${DB_PATH}`);

// ── Prepared statements ────────────────────────────────────
const insertOrder = db.prepare(`
  INSERT INTO orders
    (store, tx_hash, chain, chain_name, total_usd, total_native, native_symbol,
     items, wallet, email, shipping, explorer_url, received_at)
  VALUES
    (@store, @tx_hash, @chain, @chain_name, @total_usd, @total_native, @native_symbol,
     @items, @wallet, @email, @shipping, @explorer_url, datetime('now'))
`);

const insertSignup = db.prepare(`
  INSERT INTO email_signups (store, email, page, device, signed_up_at)
  VALUES (@store, @email, @page, @device, datetime('now'))
`);

// ── Nodemailer setup ───────────────────────────────────────
let transporter = null;

function getTransporter() {
  if (transporter) return transporter;
  if (!SMTP_USER || !SMTP_PASS) {
    console.warn('[Server] SMTP not configured — email alerts disabled.');
    return null;
  }
  transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_PORT === 465,
    auth: { user: SMTP_USER, pass: SMTP_PASS }
  });
  return transporter;
}

async function sendEmail(subject, html) {
  const t = getTransporter();
  if (!t || !NOTIFY_TO) return;
  try {
    await t.sendMail({
      from: `"Store Orders" <${SMTP_USER}>`,
      to: NOTIFY_TO,
      subject,
      html
    });
    console.log('[Server] Email sent:', subject);
  } catch (err) {
    console.warn('[Server] Email send failed:', err.message);
  }
}

// ── Express app ────────────────────────────────────────────
const app = express();

// CORS
const corsOptions = {
  origin: (origin, callback) => {
    // Allow requests with no origin (server-to-server, curl, etc.)
    if (!origin) return callback(null, true);
    if (ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(origin)) {
      return callback(null, true);
    }
    callback(new Error(`CORS blocked: ${origin}`));
  },
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'x-api-key']
};
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(express.json({ limit: '256kb' }));

// ── Middleware: API key auth ───────────────────────────────
function requireApiKey(req, res, next) {
  const key = req.headers['x-api-key'] || req.query.key;
  if (!key || key !== API_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

function requireAdminKey(req, res, next) {
  const key = req.headers['x-api-key'] || req.query.key;
  if (!key || key !== ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// ── Health check ──────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

// ── POST /orders ──────────────────────────────────────────
// Called by wallet.js after every confirmed checkout
app.post('/orders', requireApiKey, (req, res) => {
  const d = req.body;
  if (!d || !d.txHash) {
    return res.status(400).json({ error: 'Missing txHash' });
  }

  const row = {
    store:          d.store        || 'decentgear',
    tx_hash:        d.txHash       || null,
    chain:          d.chain        || null,
    chain_name:     d.chainName    || null,
    total_usd:      parseFloat(d.totalUSD)    || 0,
    total_native:   d.totalNative  || null,
    native_symbol:  d.nativeSymbol || null,
    items:          JSON.stringify(d.items || []),
    wallet:         d.customerWallet || d.wallet || null,
    email:          d.email        || null,
    shipping:       JSON.stringify(d.shipping || d.shippingInfo || null),
    explorer_url:   d.explorerUrl  || null
  };

  try {
    const info = insertOrder.run(row);
    console.log(`[Server] Order saved #${info.lastInsertRowid} from ${row.store}`);

    // Fire email alert (non-blocking)
    const itemList = (d.items || []).map(i =>
      `<li><strong>${i.name}</strong>${i.size ? ` (${i.size})` : ''}${i.qty > 1 ? ` ×${i.qty}` : ''} — $${Number(i.price || 0).toFixed(2)}</li>`
    ).join('');

    sendEmail(
      `🧾 New Order — ${row.store} — $${row.total_usd.toFixed(2)}`,
      `
      <h2 style="font-family:sans-serif;">New Order Received</h2>
      <table style="font-family:sans-serif;font-size:14px;border-collapse:collapse;">
        <tr><td style="padding:4px 12px 4px 0;color:#666;">Store</td><td><strong>${row.store}</strong></td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666;">Chain</td><td>${row.chain_name || row.chain || '—'}</td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666;">Total</td><td><strong>$${row.total_usd.toFixed(2)}</strong> (${row.total_native} ${row.native_symbol})</td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666;">Wallet</td><td><code>${row.wallet || '—'}</code></td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666;">Email</td><td>${row.email || '—'}</td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666;">Tx</td><td><a href="${row.explorer_url}">${row.tx_hash}</a></td></tr>
      </table>
      <h3 style="font-family:sans-serif;">Items</h3>
      <ul style="font-family:sans-serif;font-size:14px;">${itemList}</ul>
      ${d.shipping ? `<h3 style="font-family:sans-serif;">Shipping</h3><pre style="font-size:13px;">${JSON.stringify(d.shipping, null, 2)}</pre>` : ''}
      <hr>
      <p style="font-family:sans-serif;font-size:12px;color:#999;">This email was sent by your private order server. Delete this email after reviewing.</p>
      `
    );

    res.json({ success: true, id: info.lastInsertRowid });
  } catch (err) {
    console.error('[Server] Failed to save order:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ── POST /signups ─────────────────────────────────────────
// Called by footer email join forms on all pages
app.post('/signups', requireApiKey, (req, res) => {
  const d = req.body;
  if (!d || !d.email) {
    return res.status(400).json({ error: 'Missing email' });
  }

  const row = {
    store:  d.store  || 'unknown',
    email:  d.email.trim().toLowerCase(),
    page:   d.page   || null,
    device: d.device || null
  };

  try {
    const info = insertSignup.run(row);
    console.log(`[Server] Signup saved #${info.lastInsertRowid}: ${row.email} (${row.store})`);

    sendEmail(
      `📧 New Signup — ${row.store} — ${row.email}`,
      `
      <h2 style="font-family:sans-serif;">New Email Signup</h2>
      <table style="font-family:sans-serif;font-size:14px;border-collapse:collapse;">
        <tr><td style="padding:4px 12px 4px 0;color:#666;">Store</td><td><strong>${row.store}</strong></td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666;">Email</td><td>${row.email}</td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666;">Page</td><td>${row.page || '—'}</td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666;">Device</td><td>${row.device || '—'}</td></tr>
      </table>
      <p style="font-family:sans-serif;font-size:12px;color:#999;">Delete this email after reviewing per your data deletion policy.</p>
      `
    );

    res.json({ success: true, id: info.lastInsertRowid });
  } catch (err) {
    console.error('[Server] Failed to save signup:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ── GET /admin/orders ─────────────────────────────────────
// Returns all orders. Requires ADMIN_KEY.
// Optional query params: ?store=decentgear&limit=50&offset=0
app.get('/admin/orders', requireAdminKey, (req, res) => {
  const { store, limit = 100, offset = 0 } = req.query;
  let rows;
  if (store) {
    rows = db.prepare(
      'SELECT * FROM orders WHERE store=? ORDER BY id DESC LIMIT ? OFFSET ?'
    ).all(store, parseInt(limit), parseInt(offset));
  } else {
    rows = db.prepare(
      'SELECT * FROM orders ORDER BY id DESC LIMIT ? OFFSET ?'
    ).all(parseInt(limit), parseInt(offset));
  }
  // Parse JSON fields back out
  rows = rows.map(r => ({
    ...r,
    items:    tryParse(r.items, []),
    shipping: tryParse(r.shipping, null)
  }));
  res.json({ count: rows.length, orders: rows });
});

// ── GET /admin/signups ────────────────────────────────────
app.get('/admin/signups', requireAdminKey, (req, res) => {
  const { store, limit = 100, offset = 0 } = req.query;
  let rows;
  if (store) {
    rows = db.prepare(
      'SELECT * FROM email_signups WHERE store=? ORDER BY id DESC LIMIT ? OFFSET ?'
    ).all(store, parseInt(limit), parseInt(offset));
  } else {
    rows = db.prepare(
      'SELECT * FROM email_signups ORDER BY id DESC LIMIT ? OFFSET ?'
    ).all(parseInt(limit), parseInt(offset));
  }
  res.json({ count: rows.length, signups: rows });
});

// ── DELETE /admin/orders/:id ──────────────────────────────
// Delete a single order by ID
app.delete('/admin/orders/:id', requireAdminKey, (req, res) => {
  const info = db.prepare('DELETE FROM orders WHERE id=?').run(parseInt(req.params.id));
  if (info.changes === 0) return res.status(404).json({ error: 'Not found' });
  res.json({ success: true });
});

// ── DELETE /admin/signups/:id ─────────────────────────────
app.delete('/admin/signups/:id', requireAdminKey, (req, res) => {
  const info = db.prepare('DELETE FROM email_signups WHERE id=?').run(parseInt(req.params.id));
  if (info.changes === 0) return res.status(404).json({ error: 'Not found' });
  res.json({ success: true });
});

// ── DELETE /admin/orders ──────────────────────────────────
// Bulk delete — all orders older than N days, or all orders for a store
// Body: { olderThanDays: 30 } or { store: 'decentgear' } or { all: true }
app.delete('/admin/orders', requireAdminKey, (req, res) => {
  const { olderThanDays, store, all } = req.body || {};
  let info;
  if (all) {
    info = db.prepare('DELETE FROM orders').run();
  } else if (olderThanDays) {
    info = db.prepare(
      `DELETE FROM orders WHERE received_at < datetime('now', '-${parseInt(olderThanDays)} days')`
    ).run();
  } else if (store) {
    info = db.prepare('DELETE FROM orders WHERE store=?').run(store);
  } else {
    return res.status(400).json({ error: 'Specify olderThanDays, store, or all:true' });
  }
  res.json({ success: true, deleted: info.changes });
});

// ── DELETE /admin/signups ─────────────────────────────────
app.delete('/admin/signups', requireAdminKey, (req, res) => {
  const { olderThanDays, store, all } = req.body || {};
  let info;
  if (all) {
    info = db.prepare('DELETE FROM email_signups').run();
  } else if (olderThanDays) {
    info = db.prepare(
      `DELETE FROM email_signups WHERE signed_up_at < datetime('now', '-${parseInt(olderThanDays)} days')`
    ).run();
  } else if (store) {
    info = db.prepare('DELETE FROM email_signups WHERE store=?').run(store);
  } else {
    return res.status(400).json({ error: 'Specify olderThanDays, store, or all:true' });
  }
  res.json({ success: true, deleted: info.changes });
});

// ── Helper ────────────────────────────────────────────────
function tryParse(str, fallback) {
  if (!str) return fallback;
  try { return JSON.parse(str); } catch { return fallback; }
}

// ── Auto-deletion scheduler ───────────────────────────────
// Runs once on startup, then every 24 hours.
// Deletes orders older than ORDER_RETENTION_DAYS (default 90).
// Deletes signups older than SIGNUP_RETENTION_DAYS (default 365).
// Set either value to 0 in .env to disable that auto-deletion.

const ORDER_RETENTION_DAYS  = parseInt(process.env.ORDER_RETENTION_DAYS  || '90');
const SIGNUP_RETENTION_DAYS = parseInt(process.env.SIGNUP_RETENTION_DAYS || '365');

function runAutoDelete() {
  const now = new Date().toISOString();
  let orderCount = 0;
  let signupCount = 0;

  if (ORDER_RETENTION_DAYS > 0) {
    const result = db.prepare(
      `DELETE FROM orders WHERE received_at < datetime('now', '-${ORDER_RETENTION_DAYS} days')`
    ).run();
    orderCount = result.changes;
  }

  if (SIGNUP_RETENTION_DAYS > 0) {
    const result = db.prepare(
      `DELETE FROM email_signups WHERE signed_up_at < datetime('now', '-${SIGNUP_RETENTION_DAYS} days')`
    ).run();
    signupCount = result.changes;
  }

  if (orderCount > 0 || signupCount > 0) {
    console.log(`[AutoDelete] ${now} — removed ${orderCount} order(s) older than ${ORDER_RETENTION_DAYS}d, ${signupCount} signup(s) older than ${SIGNUP_RETENTION_DAYS}d`);
  } else {
    console.log(`[AutoDelete] ${now} — nothing to delete`);
  }
}

// Run once on boot, then every 24 hours
runAutoDelete();
setInterval(runAutoDelete, 24 * 60 * 60 * 1000);

// ── Start ─────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`[Server] Running on port ${PORT}`);
  console.log(`[Server] Health: http://localhost:${PORT}/health`);
  console.log(`[AutoDelete] Orders retained for ${ORDER_RETENTION_DAYS} days, signups for ${SIGNUP_RETENTION_DAYS} days`);
  if (!SMTP_USER) console.warn('[Server] ⚠️  SMTP not configured — set SMTP_USER, SMTP_PASS, NOTIFY_TO in .env');
  if (API_KEY === 'change-this-secret-key') console.warn('[Server] ⚠️  Using default API_KEY — change it in .env before deploying!');
});
