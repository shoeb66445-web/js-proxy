import { createServer } from 'http';
import { URL } from 'url';
import handler from './api/live-proxy.js';

const PORT = process.env.PORT || 3000;

const server = createServer((req, res) => {
  // Parse query string
  const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const query = {};
  for (const [key, value] of fullUrl.searchParams) {
    query[key] = value;
  }

  // Create Vercel-compatible req/res objects
  const vercelReq = {
    method: req.method,
    url: req.url,
    headers: req.headers,
    query,
  };

  const vercelRes = {
    statusCode: 200,
    headers: {},
    setHeader(key, value) {
      this.headers[key] = value;
      res.setHeader(key, value);
    },
    status(code) {
      this.statusCode = code;
      res.statusCode = code;
      return this;
    },
    send(body) {
      if (body && typeof body === 'object') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(body));
      } else if (Buffer.isBuffer(body)) {
        res.end(body);
      } else {
        res.end(String(body));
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
    }
  });
});

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

