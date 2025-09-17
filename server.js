/*
 * Shortlink & QR Code Generator (MVP)
 * Stack: Node.js + Express + better-sqlite3 + nanoid + qrcode + EJS-like minimal templating
 * One-file app for easy start. Includes:
 *  - Create short link with optional custom slug & expiration
 *  - Generate QR (PNG/SVG) for any slug
 *  - Redirect with click counting & basic analytics (ip, user-agent)
 *  - Simple admin UI (no auth) to list & delete links (add auth before production)
 *  - Rate limiting (very basic)
 *
 * Quick start:
 *   1) Save as server.js
 *   2) npm init -y
 *   3) npm i express better-sqlite3 nanoid qrcode express-rate-limit ua-parser-js dayjs
 *   4) node server.js
 *   5) Open http://localhost:3000
 *
 * Notes:
 *  - For production, set a reverse proxy and HTTPS, add auth to /admin, and move to a real DB (e.g., Postgres/Supabase).
 *  - ENV: PORT, BASE_URL (e.g., https://yourdomain.com)
 */

const express = require('express');
const Database = require('better-sqlite3');
const { customAlphabet } = require('nanoid');
const QRCode = require('qrcode');
const rateLimit = require('express-rate-limit');
const UAParser = require('ua-parser-js');
const dayjs = require('dayjs');

const app = express();
const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

// --- DB setup ---
const db = new Database('shortener.db');
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT UNIQUE NOT NULL,
    target TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT,
    note TEXT,
    clicks INTEGER DEFAULT 0
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS clicks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL,
    ts TEXT NOT NULL,
    ip TEXT,
    ua TEXT,
    referer TEXT,
    device TEXT,
    os TEXT,
    browser TEXT
  );
`);

// --- Helpers ---
const id = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', 7);
const isValidUrl = (url) => {
  try {
    const u = new URL(url);
    return ['http:', 'https:'].includes(u.protocol);
  } catch {
    return false;
  }
};

const template = (title, body) => `<!doctype html>
<html lang="en">
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${title}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&display=swap" rel="stylesheet">
<style>
  :root { --bg:#0b1220; --card:#10192b; --muted:#9fb0d1; --text:#e6eefc; --acc:#66d9e8; }
  html,body{margin:0;font-family:Inter,system-ui,Arial,sans-serif;background:linear-gradient(180deg,#0b1220,#0b1220 60%,#0e1729);color:var(--text)}
  .wrap{max-width:980px;margin:0 auto;padding:32px}
  .card{background:var(--card);border:1px solid #1b2a4a;border-radius:16px;box-shadow:0 10px 30px rgba(0,0,0,.35);padding:20px}
  h1{font-size:28px;margin:0 0 16px}
  h2{font-size:20px;margin:24px 0 12px}
  p,li,small{color:var(--muted)}
  input,button,select,textarea{background:#0c1324;color:var(--text);border:1px solid #1c2b4d;border-radius:10px;padding:10px 12px}
  input,select{width:100%}
  .row{display:grid;grid-template-columns:1fr 1fr;gap:12px}
  .row3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px}
  .actions{display:flex;gap:10px;flex-wrap:wrap}
  .btn{background:var(--acc);color:#0b1220;border:none;font-weight:700;cursor:pointer}
  table{width:100%;border-collapse:collapse;margin-top:16px}
  th,td{border-bottom:1px solid #1c2b4d;padding:10px;text-align:left;font-size:14px}
  .muted{color:var(--muted)}
  .pill{display:inline-block;padding:4px 8px;border:1px solid #1c2b4d;border-radius:999px;font-size:12px}
  .qr{background:#fff;border-radius:12px;padding:8px;display:inline-block}
  a{color:#8ae9ff}
</style>
<div class="wrap">
  <div class="card">
    <h1>Shortlink & QR Code Generator</h1>
    <form method="POST" action="/shorten">
      <div class="row">
        <div>
          <label>Long URL</label>
          <input required name="target" placeholder="https://example.com/some/very/long/url" />
        </div>
        <div>
          <label>Custom Slug (optional)</label>
          <input name="slug" placeholder="my-event-2025" />
        </div>
      </div>
      <div class="row">
        <div>
          <label>Expires At (optional)</label>
          <input type="datetime-local" name="expires_at" />
        </div>
        <div>
          <label>Note (optional)</label>
          <input name="note" placeholder="Campaign, owner, etc." />
        </div>
      </div>
      <div class="actions" style="margin-top:12px">
        <button class="btn">Create Shortlink</button>
        <a class="pill" href="/admin">Open Admin</a>
        <span class="muted">Base URL: ${BASE_URL}</span>
      </div>
    </form>
  </div>
  ${body}
</div>`;

app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// Rate limiter for POST /shorten (basic)
const createLimiter = rateLimit({ windowMs: 60 * 1000, max: 30 });

// --- Routes ---
app.get('/', (req, res) => {
  const latest = db.prepare('SELECT slug, target, created_at, expires_at, clicks, note FROM links ORDER BY id DESC LIMIT 10').all();
  let body = `<div class="card"><h2>Latest Links</h2>`;
  if (latest.length === 0) body += `<p class="muted">No links yet. Create your first short link above.</p>`;
  else {
    body += `<table><thead><tr><th>Slug</th><th>Target</th><th>Clicks</th><th>Expires</th></tr></thead><tbody>`;
    for (const l of latest) {
      body += `<tr>
        <td><a href="/${l.slug}">${l.slug}</a></td>
        <td style="max-width:420px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><a href="${l.target}">${l.target}</a></td>
        <td>${l.clicks}</td>
        <td>${l.expires_at ? l.expires_at : '<span class="muted">—</span>'}</td>
      </tr>`;
    }
    body += `</tbody></table>`;
  }
  body += `</div>`;
  res.send(template('Shortlink & QR', body));
});

app.post('/shorten', createLimiter, (req, res) => {
  const { target, slug: custom, expires_at, note } = req.body;
  if (!isValidUrl(target)) return res.status(400).send(template('Error', `<div class="card"><p>Invalid URL.</p><p><a href="/">Back</a></p></div>`));
  const slug = (custom && /^[\w-]{3,64}$/.test(custom)) ? custom : id();

  // handle expiration format
  let exp = null;
  if (expires_at && !Number.isNaN(Date.parse(expires_at))) {
    exp = new Date(expires_at).toISOString();
  }

  try {
    db.prepare('INSERT INTO links (slug, target, created_at, expires_at, note) VALUES (?, ?, ?, ?, ?)')
      .run(slug, target, new Date().toISOString(), exp, note || null);
  } catch (e) {
    if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(409).send(template('Slug Taken', `<div class="card"><p>That slug is already in use. Try another.</p><p><a href="/">Back</a></p></div>`));
    }
    return res.status(500).send(template('Server Error', `<div class="card"><p>Unexpected error.</p><pre class="muted">${e.message}</pre></div>`));
  }

  const shortUrl = `${BASE_URL}/${slug}`;
  const body = `<div class="card">
    <h2>Shortlink Created</h2>
    <p><strong>Short URL:</strong> <a href="/${slug}">${shortUrl}</a></p>
    <p><strong>Target:</strong> <a href="${target}">${target}</a></p>
    <div class="actions">
      <a class="pill" href="/qr/${slug}">View QR (PNG)</a>
      <a class="pill" href="/qr/${slug}?format=svg">View QR (SVG)</a>
      <a class="pill" href="/admin">Go to Admin</a>
    </div>
  </div>`;
  res.send(template('Created', body));
});

app.get('/qr/:slug', async (req, res) => {
  const { slug } = req.params;
  const format = (req.query.format || 'png').toString().toLowerCase();
  const row = db.prepare('SELECT slug FROM links WHERE slug = ?').get(slug);
  if (!row) return res.status(404).send('Not found');
  const url = `${BASE_URL}/${slug}`;
  try {
    if (format === 'svg') {
      const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
      res.setHeader('Content-Type', 'image/svg+xml');
      return res.send(svg);
    }
    const png = await QRCode.toBuffer(url, { type: 'png', margin: 1, errorCorrectionLevel: 'M', width: 480 });
    res.setHeader('Content-Type', 'image/png');
    return res.send(png);
  } catch (e) {
    res.status(500).send('Failed to generate QR');
  }
});

app.get('/admin', (req, res) => {
  const rows = db.prepare('SELECT slug, target, created_at, expires_at, clicks, note FROM links ORDER BY id DESC').all();
  let body = `<div class="card"><h2>Admin</h2>
  <p class="muted">⚠️ Demo-only. Add authentication & roles before using publicly.</p>
  <table><thead><tr><th>Slug</th><th>Target</th><th>Clicks</th><th>Created</th><th>Expires</th><th>Note</th><th>QR</th><th>Actions</th></tr></thead><tbody>`;
  for (const r of rows) {
    body += `<tr>
      <td><a href="/${r.slug}">${r.slug}</a></td>
      <td style="max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><a href="${r.target}">${r.target}</a></td>
      <td>${r.clicks}</td>
      <td>${dayjs(r.created_at).format('YYYY-MM-DD HH:mm')}</td>
      <td>${r.expires_at ? dayjs(r.expires_at).format('YYYY-MM-DD HH:mm') : '<span class="muted">—</span>'}</td>
      <td>${r.note || '<span class="muted">—</span>'}</td>
      <td><a class="pill" href="/qr/${r.slug}">PNG</a> <a class="pill" href="/qr/${r.slug}?format=svg">SVG</a></td>
      <td>
        <form style="display:inline" method="POST" action="/delete/${r.slug}" onsubmit="return confirm('Delete ${r.slug}?')">
          <button class="pill" type="submit">Delete</button>
        </form>
      </td>
    </tr>`;
  }
  body += `</tbody></table></div>`;
  res.send(template('Admin', body));
});

app.post('/delete/:slug', (req, res) => {
  const { slug } = req.params;
  db.prepare('DELETE FROM links WHERE slug = ?').run(slug);
  db.prepare('DELETE FROM clicks WHERE slug = ?').run(slug);
  res.redirect('/admin');
});

// Redirect handler (placed last to avoid shadowing other routes)
app.get('/:slug', (req, res) => {
  const { slug } = req.params;
  const row = db.prepare('SELECT target, expires_at FROM links WHERE slug = ?').get(slug);
  if (!row) return res.status(404).send(template('Not found', `<div class="card"><p>Unknown slug.</p><p><a href="/">Home</a></p></div>`));

  if (row.expires_at && new Date(row.expires_at) < new Date()) {
    return res.status(410).send(template('Expired', `<div class="card"><p>This link has expired.</p><p><a href="/">Home</a></p></div>`));
  }

  // log click analytics
  try {
    const ua = new UAParser(req.headers['user-agent'] || '').getResult();
    db.prepare('INSERT INTO clicks (slug, ts, ip, ua, referer, device, os, browser) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(slug, new Date().toISOString(), req.ip, req.headers['user-agent'] || '', req.headers['referer'] || '', ua.device.type || 'desktop', (ua.os.name || '') + ' ' + (ua.os.version || ''), (ua.browser.name || '') + ' ' + (ua.browser.version || ''));
    db.prepare('UPDATE links SET clicks = clicks + 1 WHERE slug = ?').run(slug);
  } catch (e) {
    console.error('Log click failed', e.message);
  }

  res.redirect(row.target);
});

app.listen(PORT, () => console.log(`Shortener running on ${BASE_URL}`));
