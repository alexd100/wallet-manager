const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Secure password hashing
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const verify = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(verify, 'hex'));
}
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const WW_API_KEY = process.env.WW_API_KEY;
const WW_BASE = 'https://api.walletwallet.dev';
const HOTELS_FILE = path.join(__dirname, 'hotels.json');
const PASSES_FILE = path.join(__dirname, 'passes.json');

if (!WW_API_KEY || WW_API_KEY.includes('your_key')) {
  console.warn('WARNING: Set WW_API_KEY in .env file');
}

app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Simple health check (no auth)
app.get('/api/health', (req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

// --- Data helpers ---
function loadHotels() {
  try {
    return JSON.parse(fs.readFileSync(HOTELS_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function saveHotels(hotels) {
  fs.writeFileSync(HOTELS_FILE, JSON.stringify(hotels, null, 2));
}

function loadAllPasses() {
  try {
    return JSON.parse(fs.readFileSync(PASSES_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveAllPasses(data) {
  fs.writeFileSync(PASSES_FILE, JSON.stringify(data, null, 2));
}

function getHotelPasses(hotelId) {
  const all = loadAllPasses();
  return all[hotelId] || [];
}

function saveHotelPasses(hotelId, passes) {
  const all = loadAllPasses();
  all[hotelId] = passes;
  saveAllPasses(all);
}

// --- Auth ---
// Persist sessions to disk so they survive restarts
const SESSIONS_FILE = path.join(__dirname, 'sessions.json');

function loadSessions() {
  try {
    const data = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    return new Map(Object.entries(data));
  } catch {
    return new Map();
  }
}

function saveSessions() {
  const obj = Object.fromEntries(sessions);
  fs.writeFileSync(SESSIONS_FILE, JSON.stringify(obj));
}

const sessions = loadSessions();

function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const hotelId = sessions.get(token);
  if (!hotelId) return res.status(401).json({ error: 'Not logged in' });
  req.hotelId = hotelId;
  next();
}

// Login
app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  const hotels = loadHotels();
  const hotel = hotels.find(h => h.username === username);
  if (!hotel || !verifyPassword(password, hotel.password)) {
    return res.status(401).json({ error: 'Invalid username or password' });
  }

  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, hotel.id);
  saveSessions();
  res.json({ token, hotelName: hotel.name, hotelId: hotel.id });
});

// Simple admin auth (change the password in production)
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';

app.post('/api/admin/login', (req, res) => {
  const { username, password } = req.body;
  if (username === ADMIN_USER && password === ADMIN_PASS) {
    const token = 'admin-' + crypto.randomBytes(16).toString('hex');
    sessions.set(token, 'admin');
    saveSessions();
    return res.json({ token, role: 'admin' });
  }
  res.status(401).json({ error: 'Invalid admin credentials' });
});

function adminAuth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (sessions.get(token) !== 'admin') return res.status(401).json({ error: 'Admin only' });
  next();
}

// List hotels (admin only)
app.get('/api/hotels', adminAuth, (req, res) => {
  try {
    const hotels = loadHotels().map(h => ({ id: h.id, name: h.name, username: h.username }));
    res.json(hotels);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create hotel (admin only)
app.post('/api/hotels', adminAuth, (req, res) => {
  const { name, username, password } = req.body;
  if (!name || !username || !password) return res.status(400).json({ error: 'name, username, password required' });

  const hotels = loadHotels();
  if (hotels.some(h => h.username === username)) return res.status(400).json({ error: 'Username already exists' });

  const hotel = {
    id: crypto.randomBytes(8).toString('hex'),
    name,
    username,
    password: hashPassword(password)   // stored hashed
  };
  hotels.push(hotel);
  saveHotels(hotels);
  res.json({ id: hotel.id, name: hotel.name, username: hotel.username });
});

// Delete hotel
app.delete('/api/hotels/:id', adminAuth, (req, res) => {
  const hotels = loadHotels().filter(h => h.id !== req.params.id);
  saveHotels(hotels);
  // Also remove their passes
  const allPasses = loadAllPasses();
  delete allPasses[req.params.id];
  saveAllPasses(allPasses);
  res.json({ success: true });
});

// Update hotel (name or password)
app.put('/api/hotels/:id', adminAuth, (req, res) => {
  const { name, password } = req.body;
  const hotels = loadHotels();
  const idx = hotels.findIndex(h => h.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Hotel not found' });

  if (name) hotels[idx].name = name;
  if (password) hotels[idx].password = hashPassword(password);
  saveHotels(hotels);
  res.json({ success: true, name: hotels[idx].name, username: hotels[idx].username });
});

// --- WalletWallet proxy ---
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

// List passes for logged-in hotel
app.get('/api/passes', auth, (req, res) => {
  res.json(getHotelPasses(req.hotelId));
});

// Create pass
app.post('/api/passes', auth, async (req, res) => {
  try {
    const payload = req.body;
    const result = await wwRequest('POST', '/api/passes', payload);

    const pass = {
      serialNumber: result.serialNumber,
      googleSaveUrl: result.googleSaveUrl,
      shareUrl: result.shareUrl,
      createdAt: new Date().toISOString(),
      lastUpdated: new Date().toISOString(),
      payload,
      notification: payload.notification || null
    };

    const passes = getHotelPasses(req.hotelId);
    passes.unshift(pass);
    saveHotelPasses(req.hotelId, passes);

    res.json(pass);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Update pass
app.put('/api/passes/:serial', auth, async (req, res) => {
  try {
    const { serial } = req.params;
    const payload = req.body;

    await wwRequest('PUT', `/api/passes/${serial}`, payload);

    const passes = getHotelPasses(req.hotelId);
    const idx = passes.findIndex(p => p.serialNumber === serial);
    if (idx >= 0) {
      passes[idx].payload = { ...passes[idx].payload, ...payload };
      passes[idx].lastUpdated = new Date().toISOString();
      if (payload.notification !== undefined) passes[idx].notification = payload.notification;
      saveHotelPasses(req.hotelId, passes);
    }

    res.json({ success: true, serialNumber: serial });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Notify
app.post('/api/passes/:serial/notify', auth, async (req, res) => {
  try {
    const { serial } = req.params;
    const { message } = req.body;
    if (!message) return res.status(400).json({ error: 'message required' });

    const passes = getHotelPasses(req.hotelId);
    const existing = passes.find(p => p.serialNumber === serial);
    const payload = { ...(existing?.payload || {}), notification: message };

    await wwRequest('PUT', `/api/passes/${serial}`, payload);

    if (existing) {
      existing.payload = payload;
      existing.notification = message;
      existing.lastUpdated = new Date().toISOString();
      saveHotelPasses(req.hotelId, passes);
    }

    res.json({ success: true, message });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Delete
app.delete('/api/passes/:serial', auth, async (req, res) => {
  try {
    const { serial } = req.params;
    await wwRequest('DELETE', `/api/passes/${serial}`);

    const passes = getHotelPasses(req.hotelId).filter(p => p.serialNumber !== serial);
    saveHotelPasses(req.hotelId, passes);

    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Usage (shared for now)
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
  console.log(`API key loaded: ${WW_API_KEY ? 'yes' : 'NO'}`);
});
