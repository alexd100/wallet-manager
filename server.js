const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const WW_API_KEY = process.env.WW_API_KEY;
const WW_BASE = 'https://api.walletwallet.dev';
const DATA_FILE = path.join(__dirname, 'passes.json');

if (!WW_API_KEY || WW_API_KEY.includes('your_key')) {
  console.warn('WARNING: Set WW_API_KEY in .env file');
}

app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Explicitly serve the main page
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

function loadPasses() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function savePasses(passes) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(passes, null, 2));
}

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
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }

  if (!res.ok) {
    throw new Error(data.error || text || `HTTP ${res.status}`);
  }
  return data;
}

// List locally tracked passes
app.get('/api/passes', (req, res) => {
  res.json(loadPasses());
});

// Create pass
app.post('/api/passes', async (req, res) => {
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

    const passes = loadPasses();
    passes.unshift(pass);
    savePasses(passes);

    res.json(pass);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Update pass
app.put('/api/passes/:serial', async (req, res) => {
  try {
    const { serial } = req.params;
    const payload = req.body;

    await wwRequest('PUT', `/api/passes/${serial}`, payload);

    const passes = loadPasses();
    const idx = passes.findIndex(p => p.serialNumber === serial);
    if (idx >= 0) {
      passes[idx].payload = { ...passes[idx].payload, ...payload };
      passes[idx].lastUpdated = new Date().toISOString();
      if (payload.notification !== undefined) {
        passes[idx].notification = payload.notification;
      }
      savePasses(passes);
    }

    res.json({ success: true, serialNumber: serial });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Send notification
app.post('/api/passes/:serial/notify', async (req, res) => {
  try {
    const { serial } = req.params;
    const { message } = req.body;
    if (!message) return res.status(400).json({ error: 'message required' });

    const passes = loadPasses();
    const existing = passes.find(p => p.serialNumber === serial);
    const payload = { ...(existing?.payload || {}), notification: message };

    await wwRequest('PUT', `/api/passes/${serial}`, payload);

    if (existing) {
      existing.payload = payload;
      existing.notification = message;
      existing.lastUpdated = new Date().toISOString();
      savePasses(passes);
    }

    res.json({ success: true, message });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Revoke / delete pass
app.delete('/api/passes/:serial', async (req, res) => {
  try {
    const { serial } = req.params;
    await wwRequest('DELETE', `/api/passes/${serial}`);

    const passes = loadPasses().filter(p => p.serialNumber !== serial);
    savePasses(passes);

    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Usage stats
app.get('/api/usage', async (req, res) => {
  try {
    const data = await wwRequest('GET', '/api/auth/usage');
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Wallet manager running at http://localhost:${PORT}`);
  console.log(`API key loaded: ${WW_API_KEY ? 'yes' : 'NO - set WW_API_KEY in .env'}`);
});
