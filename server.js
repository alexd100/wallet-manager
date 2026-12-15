const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const WW_API_KEY = process.env.WW_API_KEY;
const WW_BASE = 'https://api.walletwallet.dev';

if (!WW_API_KEY || WW_API_KEY.includes('your_key')) {
  console.warn('WARNING: Set WW_API_KEY in .env file');
}

// MySQL connection
const db = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10
});

app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

// --- Password hashing ---
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const verify = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(verify, 'hex'));
}

// --- Auth ---
const sessions = new Map();

function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const hotelId = sessions.get(token);
  if (!hotelId) return res.status(401).json({ error: 'Not logged in' });
  req.hotelId = hotelId;
  next();
}

const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';

app.post('/api/admin/login', (req, res) => {
  const { username, password } = req.body;
  if (username === ADMIN_USER && password === ADMIN_PASS) {
    const token = 'admin-' + crypto.randomBytes(16).toString('hex');
    sessions.set(token, 'admin');
    return res.json({ token, role: 'admin' });
  }
  res.status(401).json({ error: 'Invalid admin credentials' });
});

function adminAuth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (sessions.get(token) !== 'admin') return res.status(401).json({ error: 'Admin only' });
  next();
}

// --- Hotels ---
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  try {
    const [rows] = await db.query('SELECT * FROM hotels WHERE username = ?', [username]);
    const hotel = rows[0];
    if (!hotel || !verifyPassword(password, hotel.password)) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }
    const token = crypto.randomBytes(24).toString('hex');
    sessions.set(token, hotel.id);
    res.json({ token, hotelName: hotel.name, hotelId: hotel.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/hotels', adminAuth, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT id, name, username FROM hotels ORDER BY name');
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/hotels', adminAuth, async (req, res) => {
  const { name, username, password } = req.body;
  if (!name || !username || !password) return res.status(400).json({ error: 'name, username, password required' });
  try {
    const id = crypto.randomBytes(8).toString('hex');
    await db.query(
      'INSERT INTO hotels (id, name, username, password) VALUES (?, ?, ?, ?)',
      [id, name, username, hashPassword(password)]
    );
    res.json({ id, name, username });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'Username already exists' });
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/hotels/:id', adminAuth, async (req, res) => {
  const { name, password } = req.body;
  try {
    if (name) await db.query('UPDATE hotels SET name = ? WHERE id = ?', [name, req.params.id]);
    if (password) await db.query('UPDATE hotels SET password = ? WHERE id = ?', [hashPassword(password), req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/hotels/:id', adminAuth, async (req, res) => {
  try {
    await db.query('DELETE FROM passes WHERE hotel_id = ?', [req.params.id]);
    await db.query('DELETE FROM hotels WHERE id = ?', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Passes ---
async function wwRequest(method, endpoint, body = null) {
  const options = {
    method,
    headers: {
      'Authorization': `Bearer ${WW_API_KEY}`,
      'Content-Type': 'application/json'
    }
  };
  if (body) options.body = JSON.stringify(body);
  const res = await fetch(`${WW_BASE}${endpoint}`, options);
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(data.error || text || `HTTP ${res.status}`);
  return data;
}

app.get('/api/passes', auth, async (req, res) => {
  try {
    const [rows] = await db.query(
      'SELECT * FROM passes WHERE hotel_id = ? ORDER BY created_at DESC',
      [req.hotelId]
    );
    const passes = rows.map(r => ({
      serialNumber: r.serial_number,
      googleSaveUrl: r.google_save_url,
      shareUrl: r.share_url,
      createdAt: r.created_at,
      lastUpdated: r.updated_at,
      payload: JSON.parse(r.payload || '{}'),
      notification: r.notification
    }));
    res.json(passes);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/passes', auth, async (req, res) => {
  try {
    const payload = req.body;
    const result = await wwRequest('POST', '/api/passes', payload);
    await db.query(
      `INSERT INTO passes (serial_number, hotel_id, google_save_url, share_url, payload, notification, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NOW(), NOW())`,
      [result.serialNumber, req.hotelId, result.googleSaveUrl, result.shareUrl, JSON.stringify(payload), payload.notification || null]
    );
    res.json({
      serialNumber: result.serialNumber,
      googleSaveUrl: result.googleSaveUrl,
      shareUrl: result.shareUrl,
      payload,
      notification: payload.notification || null
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/passes/:serial', auth, async (req, res) => {
  try {
    const payload = req.body;
    await wwRequest('PUT', `/api/passes/${req.params.serial}`, payload);
    await db.query(
      'UPDATE passes SET payload = ?, notification = ?, updated_at = NOW() WHERE serial_number = ? AND hotel_id = ?',
      [JSON.stringify(payload), payload.notification || null, req.params.serial, req.hotelId]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/passes/:serial/notify', auth, async (req, res) => {
  try {
    const { message } = req.body;
    if (!message) return res.status(400).json({ error: 'message required' });
    const [rows] = await db.query('SELECT payload FROM passes WHERE serial_number = ? AND hotel_id = ?', [req.params.serial, req.hotelId]);
    const payload = rows[0] ? JSON.parse(rows[0].payload || '{}') : {};
    payload.notification = message;
    await wwRequest('PUT', `/api/passes/${req.params.serial}`, payload);
    await db.query('UPDATE passes SET payload = ?, notification = ?, updated_at = NOW() WHERE serial_number = ?', [JSON.stringify(payload), message, req.params.serial]);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/passes/:serial', auth, async (req, res) => {
  try {
    await wwRequest('DELETE', `/api/passes/${req.params.serial}`);
    await db.query('DELETE FROM passes WHERE serial_number = ? AND hotel_id = ?', [req.params.serial, req.hotelId]);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/usage', auth, async (req, res) => {
  try {
    const data = await wwRequest('GET', '/api/auth/usage');
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Wallet manager running at http://localhost:${PORT}`);
});
