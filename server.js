import dns from 'dns';
import { createServer } from 'http';
import { readFile } from 'fs/promises';
import { dirname, join } from 'path';
import { Readable } from 'stream';
import { fileURLToPath, URL } from 'url';
import handler, { warmHotstarPool } from './api/live-proxy.js';

dns.setDefaultResultOrder('ipv4first');

const PORT = process.env.PORT || 3000;
const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = join(__dirname, 'index.html');

const server = createServer(async (req, res) => {
  const fullUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = fullUrl.pathname;

  // Serve the player UI at root
  if (pathname === '/' || pathname === '/index.html') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.statusCode = 405;
      return res.end('Method Not Allowed');
    }
    try {
      const html = await readFile(INDEX_PATH);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.statusCode = 200;
      return res.end(req.method === 'HEAD' ? undefined : html);
    } catch (err) {
      console.error('Failed to read index.html:', err);
      res.statusCode = 500;
      return res.end('Failed to load index.html');
    }
  }

  if (pathname === '/favicon.ico') {
    res.statusCode = 204;
    return res.end();
  }

  if (pathname !== '/api/live-proxy' && pathname !== '/api/live-proxy.js') {
    res.statusCode = 404;
    return res.end('Not Found');
  }

  // Parse query string
  const query = {};
  for (const [key, value] of fullUrl.searchParams) {
    query[key] = value;
  }

  // Create Vercel-compatible req/res objects with native Web-stream piping support
  const vercelReq = {
    method: req.method,
    url: req.url,
    headers: req.headers,
    socket: req.socket,
    query,
  };

  const vercelRes = {
    statusCode: 200,
    headers: {},
    setHeader(key, value) {
      this.headers[key] = value;
      if (!res.headersSent) res.setHeader(key, value);
    },
    status(code) {
      this.statusCode = code;
      if (!res.headersSent) res.statusCode = code;
      return this;
    },
    stream(webBody, cleanup) {
      if (!webBody) {
        cleanup?.();
        return res.end();
      }
      const nodeStream = Readable.fromWeb(webBody);
      const done = () => cleanup?.();
      nodeStream.once('end', done);
      nodeStream.once('close', done);
      nodeStream.once('error', (err) => {
        done();
        console.error('Upstream stream error:', err.message);
        if (!res.destroyed) res.destroy();
      });
      res.once('close', () => {
        done();
        if (!nodeStream.destroyed) nodeStream.destroy();
      });
      nodeStream.pipe(res);
    },
    send(body) {
      if (Buffer.isBuffer(body)) {
        res.end(body);
      } else if (body && typeof body === 'object') {
        if (!res.hasHeader('Content-Type')) {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
        }
        res.end(JSON.stringify(body));
      } else {
        res.end(body == null ? '' : String(body));
      }
    },
    end() {
      res.end();
    },
  };

  // Call the handler
  handler(vercelReq, vercelRes).catch(err => {
    console.error('Handler error:', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.end('Internal Server Error');
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
});

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  warmHotstarPool();
  setInterval(warmHotstarPool, 120_000).unref();
});
