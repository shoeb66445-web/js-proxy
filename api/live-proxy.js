import dns from 'dns';
import { fetch as undiciFetch, ProxyAgent } from 'undici';

dns.setDefaultResultOrder('ipv4first');

// ── Identity constants ────────────────────────────────────────

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/* jcevents.hotstar.com returns 403 to a desktop UA even through residential. */
const HOTSTAR_UA =
  'Hotstar;in.startv.hotstar/25.02.24.8.11169@Premium Plugx(Android/15)';

const SONY_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const HOTSTAR_M3U_URL = 'https://premiumplugx.com/notimp/hot/hot.php?playlist=1';

// ── Optional residential relay for Hotstar ───────────────────
const HOTSTAR_RELAY = process.env.HOTSTAR_RELAY || ''; // e.g. "103.x.x.x:3128"

// ── Allow / block lists ──────────────────────────────────────

const ALLOWED = [
  'fancode.com',
  'akamaized.net',
  'hotstar.com',
  'slivcdn.com',
  'jio.com',
  'cloudfront.net',
  'pv-cdn.net',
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
  'adfree.hotstar.com',
];

const SONY_ORIGIN  = 'https://www.sonyliv.com';
const SONY_REFERER = 'https://www.sonyliv.com/';

const allowed          = (h) => ALLOWED.some(s => h === s || h.endsWith('.' + s));
const needsResidential = (h) => NEEDS_RESIDENTIAL.some(s => h === s || h.endsWith('.' + s));
const needsHotstarUA   = (h) => NEEDS_HOTSTAR_UA.some(s => h === s || h.endsWith('.' + s));
const isSlivCDN        = (h) => h === 'slivcdn.com' || h.endsWith('.slivcdn.com');
const isHotstarHost    = (h) => h === 'hotstar.com' || h.endsWith('.hotstar.com');
const needsSonyUA      = (h) => isSlivCDN(h) || h === 'sonydaimenew.akamaized.net';

// ── Proxy pool ───────────────────────────────────────────────

const PROXY_LIST =
  'https://raw.githubusercontent.com/databay-labs/free-proxy-list/master/by-country/in/http.txt';

let pool = { list: [], at: 0 };

const known          = new Map();
const PROXY_EVICT_MS = 1800;
const agentCache     = new Map();
const MAX_AGENTS     = 64;

function getProxyAgent(proxy, ms) {
  let agent = agentCache.get(proxy);
  if (agent) return agent;
  agent = new ProxyAgent({ uri: `http://${proxy}`, connectTimeout: ms });
  if (agentCache.size >= MAX_AGENTS) {
    const oldestKey = agentCache.keys().next().value;
    const oldest = agentCache.get(oldestKey);
    agentCache.delete(oldestKey);
    oldest?.close?.().catch(() => {});
  }
  agentCache.set(proxy, agent);
  return agent;
}

async function proxyList() {
  if (pool.list.length && Date.now() - pool.at < 15 * 60_000) return pool.list;
  try {
    const r    = await undiciFetch(PROXY_LIST, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    const txt  = await r.text();
    const list = txt.split(/\r?\n/).map(l => l.trim())
      .filter(l => /^\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/.test(l));
    if (list.length) pool = { list, at: Date.now() };
  } catch (e) {
    console.error('Failed to fetch proxy list:', e.message);
  }
  return pool.list;
}

function get(url, headers, proxy, ms) {
  const opts = { headers, signal: AbortSignal.timeout(ms) };
  if (proxy) opts.dispatcher = getProxyAgent(proxy, ms);
  return undiciFetch(url, opts);
}

async function timedGet(url, headers, proxy, timeoutMs) {
  const t0  = Date.now();
  const res = await get(url, headers, proxy, timeoutMs);
  return { res, ms: Date.now() - t0 };
}

async function findProxy(url, headers, hostname, skip = '') {
  const list = await proxyList();
  if (!list.length) return null;

  const BATCH    = isSlivCDN(hostname) ? 55 : 75;
  const PROBE_MS = 1800;
  const deadline = Date.now() + 5500;

  const entry   = known.get(hostname);
  const stale   = entry && entry.ms > PROXY_EVICT_MS;
  const pinned  = entry && !stale && entry.proxy !== skip ? entry.proxy : null;
  const rest    = list.filter(p => p !== pinned && p !== skip);
  const ordered = pinned ? [pinned, ...rest] : rest;

  if (pinned) {
    try {
      const { res, ms } = await timedGet(url, headers, pinned, 2500);
      if (res.ok) {
        if (ms > PROXY_EVICT_MS) known.delete(hostname);
        else known.set(hostname, { proxy: pinned, ms, at: Date.now() });
        return { proxy: pinned, res, ms };
      }
      res.body?.cancel?.().catch(() => {});
    } catch { /* fall through to batch race */ }
  }

  for (let i = (pinned ? 1 : 0); i < ordered.length && Date.now() < deadline; i += BATCH) {
    const batch = ordered.slice(i, i + BATCH);
    const timeout = Math.min(PROBE_MS, Math.max(1200, deadline - Date.now()));
    const hit = await Promise.any(batch.map(async (p) => {
      const { res, ms } = await timedGet(url, headers, p, timeout);
      if (!res.ok) {
        res.body?.cancel?.().catch(() => {});
        throw new Error(String(res.status));
      }
      return { proxy: p, res, ms };
    })).catch(() => null);

    if (hit) {
      known.set(hostname, { proxy: hit.proxy, ms: hit.ms, at: Date.now() });
      return hit;
    }
  }
  return null;
}

// ── CORS helper ──────────────────────────────────────────────

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Expose-Headers', 'X-Proxy-Via, X-Proxy-Upstream, X-Feed-Source, X-Channel-Count');
}

// ── Hotstar M3U feed parser ──────────────────────────────────

function slugId(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'channel';
}

function parseExtInfName(line, fallback) {
  const lastQuote = line.lastIndexOf('"');
  const commaIdx = line.indexOf(',', lastQuote > -1 ? lastQuote : line.indexOf(':'));
  const name = (commaIdx > -1 ? line.slice(commaIdx + 1) : '').trim();
  return name || fallback || 'Channel';
}

function parseHotstarM3U(text) {
  const lines = text.split(/\r?\n/);
  const channels = [];
  const usedIds = new Set();
  let token = '', ua = '';
  let i = 0;

  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXTINF:')) { i++; continue; }

    const attr    = (k) => (new RegExp(k + '="([^"]*)"', 'i').exec(line) || [, ''])[1];
    const tvgName = attr('tvg-name');
    const tvgLogo = attr('tvg-logo');
    const group   = attr('group-title');
    const name    = parseExtInfName(line, tvgName);

    let keyId = '', key = '', cookie = '', chUa = '', ref = '', origin = '', url = '';
    i++;

    while (i < lines.length) {
      const dl = lines[i].trim();

      if (dl && !dl.startsWith('#')) {
        const pipeIdx = dl.indexOf('?|');
        if (pipeIdx > -1) {
          url = dl.slice(0, pipeIdx);
          const pipeParams = new URLSearchParams(dl.slice(pipeIdx + 2));
          if (!cookie && pipeParams.get('cookie')) cookie = pipeParams.get('cookie');
          if (!ref && pipeParams.get('referer')) ref = pipeParams.get('referer');
          if (!origin && pipeParams.get('origin')) origin = pipeParams.get('origin');
          if (!chUa && pipeParams.get('user-agent')) chUa = pipeParams.get('user-agent');
        } else {
          url = dl;
        }
        i++;
        break;
      }

      if (dl.startsWith('#KODIPROP:inputstream.adaptive.license_key=')) {
        const kv = dl.slice(dl.indexOf('=') + 1).trim();
        const colon = kv.indexOf(':');
        if (colon > -1) { keyId = kv.slice(0, colon).trim(); key = kv.slice(colon + 1).trim(); }
      } else if (dl.startsWith('#EXTVLCOPT:http-cookie=')) {
        cookie = dl.slice('#EXTVLCOPT:http-cookie='.length).trim();
      } else if (dl.startsWith('#EXTVLCOPT:http-user-agent=')) {
        chUa = dl.slice('#EXTVLCOPT:http-user-agent='.length).trim();
      } else if (dl.startsWith('#EXTVLCOPT:http-referrer=')) {
        ref = dl.slice('#EXTVLCOPT:http-referrer='.length).trim();
      } else if (dl.startsWith('#EXTVLCOPT:http-extra-headers=')) {
        const hdr = dl.slice('#EXTVLCOPT:http-extra-headers='.length).trim();
        const m = /^origin\s*:\s*(.+)$/i.exec(hdr);
        if (m) origin = m[1].trim();
      } else if (dl.startsWith('#EXTHTTP:')) {
        try {
          const obj = JSON.parse(dl.slice('#EXTHTTP:'.length).trim());
          if (!cookie && obj.Cookie) cookie = String(obj.Cookie);
          if (!ref && obj.Referer) ref = String(obj.Referer);
          if (!origin && obj.Origin) origin = String(obj.Origin);
          if (!chUa && obj['User-Agent']) chUa = String(obj['User-Agent']);
        } catch { /* ignore malformed #EXTHTTP */ }
      }
      i++;
    }

    if (!url || !name) continue;
    if (!token && cookie) token = cookie;
    if (!ua && chUa) ua = chUa;

    const dashCdn =
      url.includes('live09p.hotstar.com') ||
      url.includes('adfree.hotstar.com') ||
      /\.mpd(\?|$)/i.test(url);

    const baseId = slugId(tvgName || name);
    let id = baseId;
    let n = 2;
    while (usedIds.has(id)) {
      id = `${baseId}-${n++}`;
    }
    usedIds.add(id);

    channels.push({
      id,
      name: tvgName || name,
      logo: tvgLogo,
      group: group || 'Other',
      url,
      keyId,
      key,
      cookie,
      ua: chUa || ua || '',
      ref: ref || 'https://www.hotstar.com/',
      origin: origin || 'https://www.hotstar.com',
      isDash: dashCdn,
    });
  }

  return { token, ua, channels };
}

async function handleHotstarFeed(res) {
  try {
    const bust = HOTSTAR_M3U_URL + (HOTSTAR_M3U_URL.includes('?') ? '&' : '?') + '_=' + Date.now();
    const upstream = await undiciFetch(bust, {
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
      headers: {
        'accept':     'text/plain, */*',
        'user-agent': 'Mozilla/5.0 (Linux; Android 10; Pixel 4) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
        'referer':    'https://premiumplugx.com/',
      },
    });
    const text = await upstream.text();
    if (!upstream.ok || !text.trim().startsWith('#EXTM3U')) {
      return res.status(502).send({ error: 'hotstar_feed', detail: `HTTP ${upstream.status}` });
    }
    const { token, ua, channels } = parseHotstarM3U(text);
    if (!channels.length) {
      return res.status(502).send({ error: 'hotstar_feed', detail: 'parsed 0 channels' });
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('X-Feed-Source', 'premiumplugx');
    res.setHeader('X-Channel-Count', String(channels.length));
    return res.status(200).send({ token, ua, channels });
  } catch (e) {
    return res.status(502).send({
      error: 'hotstar_feed',
      detail: e.name === 'TimeoutError' || e.name === 'AbortError' ? 'timeout' : e.message,
    });
  }
}

// ── DASH manifest rewriter ───────────────────────────────────

function rewriteDashXml(xml, manifestUrl) {
  const dir = manifestUrl.origin + manifestUrl.pathname.slice(0, manifestUrl.pathname.lastIndexOf('/') + 1);
  const xmlSafeDir = dir.replace(/&/g, '&amp;');

  const toAbs = (ref) => {
    try {
      const unescaped = ref.trim().replace(/&amp;/g, '&');
      return new URL(unescaped, manifestUrl).toString().replace(/&/g, '&amp;');
    } catch {
      return ref;
    }
  };

  /* Step 1: resolve all existing <BaseURL> values to absolute across MPD, Period, and AdaptationSet levels. */
  let found = false;
  let out = xml.replace(/<BaseURL\b([^>]*)>([^<]+)<\/BaseURL>/gi, (_, attrs, u) => {
    found = true;
    return `<BaseURL${attrs}>${toAbs(u)}</BaseURL>`;
  });

  /* Step 2: SegmentTemplate absolute URLs (media and initialization attributes). */
  out = out.replace(
    /\b(media|initialization)="(https?:\/\/[^"]+)"/gi,
    (_, attr, u) => `${attr}="${toAbs(u)}"`
  );
  out = out.replace(
    /\b(media|initialization)='(https?:\/\/[^']+)'/gi,
    (_, attr, u) => `${attr}='${toAbs(u)}'`
  );

  /* Step 3: no <BaseURL> at any level — inject at MPD level (v1 fallback). */
  if (!found) {
    out = out.replace(/(<MPD\b[^>]*>)/i, `$1<BaseURL>${xmlSafeDir}</BaseURL>`);
  }

  return out;
}

function getProxyBase(req) {
  const host = req.headers.host || 'localhost';
  const fwdProto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host);
  const proto = fwdProto || (req.socket?.encrypted ? 'https' : (isLocal ? 'http' : 'https'));
  return `${proto}://${host}/api/live-proxy`;
}

// ── Main handler ─────────────────────────────────────────────

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  const { url: target, feed = '', cookie = '', ref = '', ua = '', via = '' } = req.query;

  if (feed === 'hotstar') {
    return handleHotstarFeed(res);
  }

  if (!target) return res.status(400).send('Missing ?url=');

  let targetUrl;
  try { targetUrl = new URL(target); } catch { return res.status(400).send('Invalid url'); }
  if (!/^https?:$/i.test(targetUrl.protocol)) return res.status(400).send('Invalid protocol');
  if (!allowed(targetUrl.hostname)) return res.status(403).send('Host not allowed');

  // ── Per-host identity ──────────────────────────────────────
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
    effectiveUA     = ua || DEFAULT_UA;
    const refOrigin = (() => {
      if (ref) { try { return new URL(ref).origin; } catch { /* fall */ } }
      return targetUrl.origin;
    })();
    effectiveRef    = ref || targetUrl.origin + '/';
    effectiveOrigin = refOrigin;
  }

  const headers = {
    'User-Agent': effectiveUA,
    'Referer':    effectiveRef,
    'Origin':     effectiveOrigin,
    'Accept':     '*/*',
    ...(isHotstarHost(targetUrl.hostname) ? {
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-Fetch-Dest':  'empty',
      'Sec-Fetch-Mode':  'cors',
      'Sec-Fetch-Site':  'cross-site',
    } : {}),
    ...(cookie ? { Cookie: cookie } : {}),
  };

  // ── Upstream fetch strategy ────────────────────────────────
  let upstream, usedProxy = '';

  try {
    if (via) {
      const entry  = known.get(targetUrl.hostname);
      const pinned = (entry && entry.ms <= PROXY_EVICT_MS) ? entry.proxy : via;

      let hit = null;
      try {
        const { res: r, ms } = await timedGet(targetUrl.toString(), headers, pinned, 2500);
        if (r.ok) {
          hit = { res: r, proxy: pinned };
          if (ms > PROXY_EVICT_MS) known.delete(targetUrl.hostname);
          else known.set(targetUrl.hostname, { proxy: pinned, ms, at: Date.now() });
        } else {
          r.body?.cancel?.().catch(() => {});
          if (known.get(targetUrl.hostname)?.proxy === pinned) known.delete(targetUrl.hostname);
        }
      } catch {
        if (known.get(targetUrl.hostname)?.proxy === pinned) known.delete(targetUrl.hostname);
      }

      if (!hit) {
        hit = await findProxy(targetUrl.toString(), headers, targetUrl.hostname, pinned);
      }

      if (hit) { upstream = hit.res; usedProxy = hit.proxy; }
      else     { upstream = await get(targetUrl.toString(), headers, null, 4000); usedProxy = ''; }

    } else if (isHotstarHost(targetUrl.hostname)) {
      if (HOTSTAR_RELAY) {
        try {
          const { res: r, ms } = await timedGet(targetUrl.toString(), headers, HOTSTAR_RELAY, 4000);
          if (r.ok) {
            upstream  = r;
            usedProxy = HOTSTAR_RELAY;
            known.set(targetUrl.hostname, { proxy: HOTSTAR_RELAY, ms, at: Date.now() });
          } else {
            r.body?.cancel?.().catch(() => {});
          }
        } catch { /* fall to pool */ }
      }

      if (!upstream) {
        const hit = await findProxy(targetUrl.toString(), headers, targetUrl.hostname);
        if (hit) { upstream = hit.res; usedProxy = hit.proxy; }
        else       upstream = await get(targetUrl.toString(), headers, null, 4000);
      }

    } else if (needsResidential(targetUrl.hostname)) {
      const hit = await findProxy(targetUrl.toString(), headers, targetUrl.hostname);
      if (hit) { upstream = hit.res; usedProxy = hit.proxy; }
      else       upstream = await get(targetUrl.toString(), headers, null, 4000);

    } else {
      upstream = await get(targetUrl.toString(), headers, null, 15000);
    }
  } catch (e) {
    console.error('Fetch error:', e.message);
    return res.status(502).send('Upstream failed: ' + e.message);
  }

  if (usedProxy) res.setHeader('X-Proxy-Via', usedProxy);

  if (!upstream || !upstream.ok) {
    const body = upstream ? await upstream.text().catch(() => '') : 'Upstream unreachable';
    res.setHeader('X-Proxy-Upstream', String(upstream?.status || 0));
    return res.status(upstream?.status || 502).send(body.slice(0, 2000));
  }

  const ct             = upstream.headers.get('content-type') || '';
  const lower          = targetUrl.pathname.toLowerCase();
  const isM3U8         = lower.endsWith('.m3u8') || ct.includes('mpegurl');
  const isDashManifest = lower.endsWith('.mpd') || ct.includes('dash+xml');

  // ── DASH manifest ──────────────────────────────────────────
  if (isDashManifest) {
    const xml = await upstream.text();
    const out = rewriteDashXml(xml, targetUrl);
    res.setHeader('Content-Type', 'application/dash+xml');
    res.setHeader('Cache-Control', 'no-cache');
    return res.status(200).send(out);
  }

  // ── HLS playlist ───────────────────────────────────────────
  if (isM3U8) {
    const text   = await upstream.text();
    const base   = getProxyBase(req);
    const extras =
      (cookie    ? '&cookie=' + encodeURIComponent(cookie)    : '') +
      (ref       ? '&ref='    + encodeURIComponent(ref)       : '') +
      (ua        ? '&ua='     + encodeURIComponent(ua)        : '') +
      (usedProxy ? '&via='    + encodeURIComponent(usedProxy) : '');

    const parentQuery = targetUrl.search;
    const toAbs = (r) => {
      try {
        const u = new URL(r, targetUrl);
        if (!u.search && parentQuery) u.search = parentQuery;
        return u.toString();
      } catch {
        return null;
      }
    };
    const wrap = (abs) => base + '?url=' + encodeURIComponent(abs) + extras;

    const body = text.split(/\r?\n/).map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (full, u) => {
          const abs = toAbs(u);
          return abs ? `URI="${wrap(abs)}"` : full;
        });
      }
      const abs = toAbs(t);
      return abs ? wrap(abs) : line;
    }).join('\n');

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-cache');
    return res.status(200).send(body);
  }

  // ── Segments, keys, everything else ───────────────────────
  res.setHeader('Content-Type', ct || 'application/octet-stream');
  res.setHeader('Cache-Control', upstream.headers.get('cache-control') || 'no-cache');
  return res.status(200).send(Buffer.from(await upstream.arrayBuffer()));
}
