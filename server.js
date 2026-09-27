import { createServer } from 'http';
import { URL, URLSearchParams } from 'url';
import { ProxyAgent } from 'undici';

const PORT = process.env.PORT || 3000;

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const HOTSTAR_UA =
  'Hotstar;in.startv.hotstar/25.02.24.8.11169@Premium Plugx(Android/15)';

const SONY_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const ALLOWED = [
  'fancode.com',
  'akamaized.net',
  'hotstar.com',
  'slivcdn.com',
  'jio.com',
];

const NEEDS_RESIDENTIAL = [
  'sonydaimenew.akamaized.net',
  'slivcdn.com',
  'hotstar.com',
];

const NEEDS_HOTSTAR_UA = [
  'jcevents.hotstar.com',
  'livetv.hotstar.com',
  'live09p.hotstar.com',
];

const NEEDS_SONY_UA = [
  'slivcdn.com',
  'sonydaimenew.akamaized.net',
];

const SONY_ORIGIN   = 'https://www.sonyliv.com';
const SONY_REFERER  = 'https://www.sonyliv.com/';

const PROXY_LIST =
  'https://raw.githubusercontent.com/databay-labs/free-proxy-list/master/by-country/in/http.txt';

const allowed          = (h) => ALLOWED.some(s => h === s || h.endsWith('.' + s));
const needsResidential = (h) => NEEDS_RESIDENTIAL.some(s => h === s || h.endsWith('.' + s));
const needsHotstarUA   = (h) => NEEDS_HOTSTAR_UA.some(s => h === s || h.endsWith('.' + s));
const needsSonyUA      = (h) => NEEDS_SONY_UA.some(s => h === s || h.endsWith('.' + s));
const isSlivCDN        = (h) => h === 'slivcdn.com' || h.endsWith('.slivcdn.com');
const isHotstarHost    = (h) => h === 'hotstar.com' || h.endsWith('.hotstar.com');

let pool = { list: [], at: 0 };
let known = new Map();

async function proxyList() {
  if (pool.list.length && Date.now() - pool.at < 15 * 60_000) return pool.list;
  try {
    const r = await fetch(PROXY_LIST, { cache: 'no-store' });
    const txt = await r.text();
    const list = txt.split('\n').map(l => l.trim())
      .filter(l => /^\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/.test(l));
    if (list.length) pool = { list, at: Date.now() };
  } catch { }
  return pool.list;
}

function get(url, headers, proxy, ms) {
  const opts = { headers, signal: AbortSignal.timeout(ms) };
  if (proxy) opts.dispatcher = new ProxyAgent({ uri: `http://${proxy}`, connectTimeout: ms });
  return fetch(url, opts);
}

async function findProxy(url, headers, hostname, skip = '') {
  const list = await proxyList();
  if (!list.length) return null;

  const remembered = known.get(hostname);
  const rest = list.filter(p => p !== remembered && p !== skip);
  const ordered = remembered && remembered !== skip ? [remembered, ...rest] : rest;

  for (let i = 0; i < Math.min(ordered.length, 48); i += 8) {
    const batch = ordered.slice(i, i + 8);
    const hit = await Promise.any(batch.map(async (p) => {
      const r = await get(url, headers, p, 7000);
      if (!r.ok) throw new Error(String(r.status));
      return { proxy: p, res: r };
    })).catch(() => null);
    if (hit) { known.set(hostname, hit.proxy); return hit; }
  }
  return null;
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
}

async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  const { url: target, cookie = '', ref = '', ua = '', via = '' } = req.query;
  if (!target) return res.status(400).send('Missing ?url=');

  let targetUrl;
  try { targetUrl = new URL(target); } catch { return res.status(400).send('Invalid url'); }
  if (!allowed(targetUrl.hostname)) return res.status(403).send('Host not allowed');

  let effectiveUA, effectiveRef, effectiveOrigin;

  if (needsHotstarUA(targetUrl.hostname)) {
    effectiveUA     = ua  || HOTSTAR_UA;
    effectiveRef    = ref || 'https://www.hotstar.com/';
    effectiveOrigin = 'https://www.hotstar.com';
  } else if (isSlivCDN(targetUrl.hostname)) {
    effectiveUA     = ua  || SONY_UA;
    effectiveRef    = ref || SONY_REFERER;
    effectiveOrigin = SONY_ORIGIN;
  } else if (isHotstarHost(targetUrl.hostname)) {
    effectiveUA     = ua  || DEFAULT_UA;
    effectiveRef    = ref || 'https://www.hotstar.com/';
    effectiveOrigin = 'https://www.hotstar.com';
  } else if (needsSonyUA(targetUrl.hostname)) {
    effectiveUA     = ua  || SONY_UA;
    effectiveRef    = ref || SONY_REFERER;
    effectiveOrigin = SONY_ORIGIN;
  } else {
    effectiveUA     = ua  || DEFAULT_UA;
    const refOrigin = (() => {
      if (ref) { try { return new URL(ref).origin; } catch { } }
      return targetUrl.origin;
    })();
    effectiveRef    = ref || targetUrl.origin + '/';
    effectiveOrigin = refOrigin;
  }

  const headers = {
    'User-Agent':    effectiveUA,
    'Referer':       effectiveRef,
    'Origin':        effectiveOrigin,
    'Accept':        '*/*',
    ...(cookie ? { Cookie: cookie } : {}),
  };

  let upstream, usedProxy = '';
  try {
    if (via) {
      const pinned = known.get(targetUrl.hostname) || via;
      usedProxy = pinned;
      try { upstream = await get(targetUrl.toString(), headers, pinned, 8000); }
      catch { upstream = null; }
      if (!upstream || !upstream.ok) {
        if (known.get(targetUrl.hostname) === pinned) known.delete(targetUrl.hostname);
        const hit = await findProxy(targetUrl.toString(), headers, targetUrl.hostname, pinned);
        if (hit) { upstream = hit.res; usedProxy = hit.proxy; }
        else if (!upstream) { upstream = await get(targetUrl.toString(), headers, null, 15000); usedProxy = ''; }
      }
    } else if (needsResidential(targetUrl.hostname)) {
      const hit = await findProxy(targetUrl.toString(), headers, targetUrl.hostname);
      if (hit) { upstream = hit.res; usedProxy = hit.proxy; }
      else upstream = await get(targetUrl.toString(), headers, null, 15000);
    } else {
      upstream = await get(targetUrl.toString(), headers, null, 15000);
    }
  } catch (e) {
    return res.status(502).send('Upstream failed: ' + e.message);
  }

  if (usedProxy) res.setHeader('X-Proxy-Via', usedProxy);

  if (!upstream.ok) {
    const body = await upstream.text();
    res.setHeader('X-Proxy-Upstream', String(upstream.status));
    return res.status(upstream.status).send(body.slice(0, 2000));
  }

  const ct = upstream.headers.get('content-type') || '';
  const lower = targetUrl.pathname.toLowerCase();
  const isPlaylist = lower.endsWith('.m3u8') || ct.includes('mpegurl');
  const isDash = lower.endsWith('.mpd') || ct.includes('dash+xml');

  if (isDash) {
    let xml = await upstream.text();
    const dir = targetUrl.href.slice(0, targetUrl.href.lastIndexOf('/') + 1);
    if (!/<BaseURL>\s*https?:/i.test(xml)) {
      xml = xml.replace(/(<MPD\b[^>]*>)/i, `$1<BaseURL>${dir}</BaseURL>`);
    }
    res.setHeader('Content-Type', 'application/dash+xml');
    res.setHeader('Cache-Control', 'no-cache');
    return res.status(200).send(xml);
  }

  if (isPlaylist) {
    const text = await upstream.text();
    const base = `https://${req.headers.host}/api/live-proxy`;

    const extras =
      (cookie ? '&cookie=' + encodeURIComponent(cookie) : '') +
      (ref    ? '&ref='    + encodeURIComponent(ref)    : '') +
      (ua     ? '&ua='     + encodeURIComponent(ua)     : '') +
      (usedProxy ? '&via=' + encodeURIComponent(usedProxy) : '');

    const parentQuery = targetUrl.search;
    const toAbs = (r) => {
      const u = new URL(r, targetUrl);
      if (!u.search && parentQuery) u.search = parentQuery;
      return u.toString();
    };
    const wrap = (abs) => base + '?url=' + encodeURIComponent(abs) + extras;

    const body = text.split('\n').map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${wrap(toAbs(u))}"`);
      return wrap(toAbs(t));
    }).join('\n');

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-cache');
    return res.status(200).send(body);
  }

  res.setHeader('Content-Type', ct || 'application/octet-stream');
  res.setHeader('Cache-Control', upstream.headers.get('cache-control') || 'no-cache');
  return res.status(200).send(Buffer.from(await upstream.arrayBuffer()));
}

const server = createServer((req, res) => {
  const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const query = {};
  for (const [key, value] of fullUrl.searchParams) {
    query[key] = value;
  }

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

