import { createServer } from 'http';
import { readFileSync, existsSync } from 'fs';
import { join, extname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PORT = 3333;

// Load .env file
const envPath = join(__dirname, '.env');
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf-8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx > 0) {
      const key = trimmed.slice(0, idx).trim();
      const val = trimmed.slice(idx + 1).trim();
      if (!process.env[key]) process.env[key] = val;
    }
  }
}

const MIME = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

async function handleApiGenerate(req, res) {
  let body = '';
  for await (const chunk of req) body += chunk;
  const { default: handler } = await import('./api/generate.js');

  // Minimal adapter: Vercel-like req/res
  const parsed = JSON.parse(body);
  const fakeReq = {
    method: 'POST',
    body: parsed,
    headers: req.headers,
  };
  const fakeRes = {
    statusCode: 200,
    _headers: {},
    headersSent: false,
    setHeader(k, v) { this._headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(data) {
      this.headersSent = true;
      res.writeHead(this.statusCode, { 'Content-Type': 'application/json', ...this._headers });
      res.end(JSON.stringify(data));
    },
    write(chunk) {
      if (!this.headersSent) {
        this.headersSent = true;
        res.writeHead(this.statusCode, this._headers);
      }
      res.write(chunk);
    },
    end() { res.end(); },
  };

  await handler(fakeReq, fakeRes);
}

const server = createServer(async (req, res) => {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // API route
  if (req.url === '/api/generate' && req.method === 'POST') {
    try {
      await handleApiGenerate(req, res);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    }
    return;
  }

  // Static files
  let filePath = req.url === '/' ? '/index.html' : req.url;
  const fullPath = join(__dirname, 'public', filePath);

  if (!existsSync(fullPath)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const ext = extname(fullPath);
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  res.end(readFileSync(fullPath));
});

server.listen(PORT, () => {
  console.log(`\n  Dev server running at http://localhost:${PORT}\n`);
});
