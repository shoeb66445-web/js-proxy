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

const PROXY_SOURCES = [
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/countries/IN/data.txt',
  'https://raw.githubusercontent.com/databay-labs/free-proxy-list/master/by-country/in/http.txt',
];

let pool = { list: [], at: 0 };

const known          = new Map(); // hostname -> { proxy, ms, at }
const healthyPool    = new Map(); // hostname -> [{ proxy, ms, at }, ...]
const inflightProbe  = new Map(); // hostname -> Promise<string|null>
const sweepAt        = new Map(); // hostname -> last background sweep timestamp
const manifestCache  = new Map(); // cacheKey -> { text, ct, status, proxy, at }
const PROXY_EVICT_MS = 4500;
const MANIFEST_TTL   = 2500;
const agentCache     = new Map(); // proxy -> { agent, lastUsed }
const MAX_AGENTS     = 500;

function getProxyAgent(proxy) {
  let entry = agentCache.get(proxy);
  if (entry) {
    entry.lastUsed = Date.now();
    return entry.agent;
  }
  const agent = new ProxyAgent({
    uri: `http://${proxy}`,
    connectTimeout: 2800,
    headersTimeout: 5000,
    bodyTimeout: 25000,
    keepAliveTimeout: 20000,
    pipelining: 0,
  });
  if (agentCache.size >= MAX_AGENTS) {
    let oldestKey = null;
    let oldestTime = Infinity;
    for (const [k, v] of agentCache) {
      if (v.lastUsed < oldestTime) {
        oldestTime = v.lastUsed;
        oldestKey = k;
      }
    }
    if (oldestKey) {
      const old = agentCache.get(oldestKey);
      agentCache.delete(oldestKey);
      old?.agent?.close?.().catch(() => {});
    }
  }
  agentCache.set(proxy, { agent, lastUsed: Date.now() });
  return agent;
}

function recordHealthy(hostname, proxy, ms) {
  const now = Date.now();
  const prev = known.get(hostname);
  if (!prev || prev.proxy === proxy || ms <= prev.ms || now - prev.at > 60_000) {
    known.set(hostname, { proxy, ms, at: now });
  }
  const arr = (healthyPool.get(hostname) || []).filter(e => e.proxy !== proxy && now - e.at < 10 * 60_000);
  arr.push({ proxy, ms, at: now });
  arr.sort((a, b) => a.ms - b.ms);
  if (arr.length > 15) arr.length = 15;
  healthyPool.set(hostname, arr);
}

function dropHealthy(hostname, proxy) {
  if (known.get(hostname)?.proxy === proxy) known.delete(hostname);
  const arr = healthyPool.get(hostname);
  if (arr) {
    const next = arr.filter(e => e.proxy !== proxy);
    if (next.length) healthyPool.set(hostname, next);
    else healthyPool.delete(hostname);
  }
}

async function proxyList() {
  if (pool.list.length && Date.now() - pool.at < 10 * 60_000) return pool.list;
  const seen = new Set();
  const list = [];
  const results = await Promise.allSettled(
    PROXY_SOURCES.map(async (src) => {
      const r = await undiciFetch(src, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
      if (!r.ok) return [];
      const txt = await r.text();
      return txt.split(/\r?\n/)
        .map(l => l.trim().replace(/^http:\/\//i, ''))
        .filter(l => /^\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/.test(l));
    })
  );
  for (const res of results) {
    if (res.status !== 'fulfilled') continue;
    for (const p of res.value) {
      if (!seen.has(p)) {
        seen.add(p);
        list.push(p);
      }
    }
  }
  if (list.length) pool = { list, at: Date.now() };
  return pool.list;
}

/* Fetch headers with a fast header deadline, then clear the header timer once
   headers arrive so multi-megabyte video segments are never aborted mid-body
   at 2-3 seconds. */
async function fetchWithHeaderTimeout(url, headers, proxy, headerMs, bodyMs = 25000) {
  const ctrl = new AbortController();
  const headerTimer = setTimeout(() => ctrl.abort(new Error('header timeout')), headerMs);
  const bodyTimer = setTimeout(() => ctrl.abort(new Error('body timeout')), bodyMs);
  const cleanup = () => {
    clearTimeout(headerTimer);
    clearTimeout(bodyTimer);
  };
  try {
    const t0 = Date.now();
    const opts = { headers, signal: ctrl.signal };
    if (proxy) opts.dispatcher = getProxyAgent(proxy);
    const res = await undiciFetch(url, opts);
    clearTimeout(headerTimer);
    return { res, ms: Date.now() - t0, cleanup };
  } catch (e) {
    cleanup();
    throw e;
  }
}

async function tryCandidates(url, headers, hostname, candidates, headerMs) {
  if (!candidates.length) return null;
  const probes = candidates.map(async (p) => {
    try {
      const { res, ms, cleanup } = await fetchWithHeaderTimeout(url, headers, p, headerMs);
      if (res.ok) {
        if (ms <= PROXY_EVICT_MS) recordHealthy(hostname, p, ms);
        else dropHealthy(hostname, p);
        return { proxy: p, res, ms, cleanup };
      }
      cleanup();
      res.body?.cancel?.().catch(() => {});
      dropHealthy(hostname, p);
      throw new Error(String(res.status));
    } catch (e) {
      dropHealthy(hostname, p);
      throw e;
    }
  });

  const hit = await Promise.any(probes).catch(() => null);
  if (hit) {
    probes.forEach(pr => {
      pr.then(other => {
        if (other && other.proxy !== hit.proxy) {
          other.cleanup();
          other.res.body?.cancel?.().catch(() => {});
        }
      }).catch(() => {});
    });
  }
  return hit;
}

function triggerBackgroundSweep(url, headers, hostname, list, startIndex) {
  if (process.env.VERCEL) return;
  const now = Date.now();
  if ((healthyPool.get(hostname)?.length || 0) >= 5) return;
  if (now - (sweepAt.get(hostname) || 0) < 120_000) return;
  sweepAt.set(hostname, now);
  (async () => {
    const step = 30;
    const end = Math.min(list.length, startIndex + 150);
    for (let i = startIndex; i < end; i += step) {
      if ((healthyPool.get(hostname)?.length || 0) >= 6) break;
      const slice = list.slice(i, i + step);
      await Promise.allSettled(slice.map(async (p) => {
        try {
          const { res, ms, cleanup } = await fetchWithHeaderTimeout(url, headers, p, 3500, 5000);
          if (res.ok) recordHealthy(hostname, p, ms);
          cleanup();
          res.body?.cancel?.().catch(() => {});
        } catch { /* ignore */ }
      }));
    }
  })().catch(() => {});
}

async function findProxy(url, headers, hostname, skip = '') {
  // 1. Race ranked healthy proxies already discovered for this hostname in parallel.
  const now = Date.now();
  const cached = (healthyPool.get(hostname) || [])
    .filter(e => e.proxy !== skip && now - e.at < 10 * 60_000 && e.ms <= PROXY_EVICT_MS)
    .map(e => e.proxy);
  if (cached.length) {
    const fastHit = await tryCandidates(url, headers, hostname, cached.slice(0, 8), 2400);
    if (fastHit) return fastHit;
  }

  // 2. If another request for this hostname is already probing, wait for its winner
  //    instead of launching duplicate proxy storms.
  const activeProbe = inflightProbe.get(hostname);
  if (activeProbe) {
    const winnerProxy = await activeProbe;
    if (winnerProxy && winnerProxy !== skip) {
      const joined = await tryCandidates(url, headers, hostname, [winnerProxy], 4200);
      if (joined) return joined;
    }
  }

  const list = await proxyList();
  if (!list.length) return null;

  const BATCH    = process.env.VERCEL ? (isSlivCDN(hostname) ? 55 : 65) : 140;
  const PROBE_MS = process.env.VERCEL ? 3200 : 4000;
  const deadline = Date.now() + (process.env.VERCEL ? 7000 : 12000);
  const skipSet  = new Set([skip, ...cached]);
  const ordered  = list.filter(p => !skipSet.has(p));

  let resolveProbe;
  const probePromise = new Promise(r => { resolveProbe = r; });
  inflightProbe.set(hostname, probePromise);

  try {
    for (let i = 0; i < ordered.length && Date.now() < deadline; i += BATCH) {
      const batch = ordered.slice(i, i + BATCH);
      const timeout = Math.min(PROBE_MS, Math.max(1500, deadline - Date.now()));
      const probes = batch.map(async (p) => {
        const { res, ms, cleanup } = await fetchWithHeaderTimeout(url, headers, p, timeout);
        if (!res.ok) {
          cleanup();
          res.body?.cancel?.().catch(() => {});
          throw new Error(String(res.status));
        }
        return { proxy: p, res, ms, cleanup };
      });

      const hit = await Promise.any(probes).catch(() => null);
      if (hit) {
        recordHealthy(hostname, hit.proxy, hit.ms);
        resolveProbe(hit.proxy);
        probes.forEach(pr => {
          pr.then(other => {
            if (other && other.proxy !== hit.proxy) {
              recordHealthy(hostname, other.proxy, other.ms);
              other.cleanup();
              other.res.body?.cancel?.().catch(() => {});
            }
          }).catch(() => {});
        });
        triggerBackgroundSweep(url, headers, hostname, ordered, i + BATCH);
        return hit;
      }
    }
    resolveProbe(null);
    return null;
  } finally {
    if (inflightProbe.get(hostname) === probePromise) {
      inflightProbe.delete(hostname);
    }
  }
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

  let found = false;
  let out = xml.replace(/<BaseURL\b([^>]*)>([^<]+)<\/BaseURL>/gi, (_, attrs, u) => {
    found = true;
    return `<BaseURL${attrs}>${toAbs(u)}</BaseURL>`;
  });

  out = out.replace(
    /\b(media|initialization)="(https?:\/\/[^"]+)"/gi,
    (_, attr, u) => `${attr}="${toAbs(u)}"`
  );
  out = out.replace(
    /\b(media|initialization)='(https?:\/\/[^']+)'/gi,
    (_, attr, u) => `${attr}='${toAbs(u)}'`
  );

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

let warmingActive = false;
export async function warmHotstarPool() {
  if (process.env.VERCEL || warmingActive) return;
  warmingActive = true;
  try {
    const bust = HOTSTAR_M3U_URL + (HOTSTAR_M3U_URL.includes('?') ? '&' : '?') + '_=' + Date.now();
    const [res, list] = await Promise.all([
      undiciFetch(bust, {
        cache: 'no-store',
        signal: AbortSignal.timeout(12000),
        headers: {
          'accept': 'text/plain, */*',
          'user-agent': 'Mozilla/5.0 (Linux; Android 10; Pixel 4) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
          'referer': 'https://premiumplugx.com/',
        },
      }),
      proxyList(),
    ]);
    if (!res.ok || !list.length) return;
    const text = await res.text();
    const { channels } = parseHotstarM3U(text);
    if (!channels.length) return;

    // Pick one representative channel per Hotstar CDN host (jcevents, livetv, live09p)
    const samples = [];
    const seenHosts = new Set();
    for (const ch of channels) {
      try {
        const h = new URL(ch.url).hostname;
        if (!seenHosts.has(h)) {
          seenHosts.add(h);
          samples.push({ host: h, ch });
        }
      } catch { /* ignore */ }
    }

    await Promise.allSettled(samples.map(async ({ host, ch }) => {
      const existing = (healthyPool.get(host) || []).filter(e => Date.now() - e.at < 120_000);
      if (existing.length >= 4) return;

      const hdrs = {
        'User-Agent': ch.ua || HOTSTAR_UA,
        'Referer': ch.ref || 'https://www.hotstar.com/',
        'Origin': ch.origin || 'https://www.hotstar.com',
        'Accept': '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'cross-site',
        ...(ch.cookie ? { Cookie: ch.cookie } : {}),
      };

      for (let i = 0; i < Math.min(list.length, 240); i += 60) {
        if ((healthyPool.get(host)?.length || 0) >= 6) break;
        const slice = list.slice(i, i + 60);
        await Promise.allSettled(slice.map(async (p) => {
          try {
            const { res: r, ms, cleanup } = await fetchWithHeaderTimeout(ch.url, hdrs, p, 3500, 5000);
            if (r.ok) recordHealthy(host, p, ms);
            cleanup();
            r.body?.cancel?.().catch(() => {});
          } catch { /* ignore */ }
        }));
      }
    }));
  } catch (e) {
    console.warn('warmHotstarPool skipped:', e.message);
  } finally {
    warmingActive = false;
  }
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

  // Serve fresh manifest micro-cache hit immediately (0ms) for rapid retries/preflights
  const lowerPath = targetUrl.pathname.toLowerCase();
  const maybeManifest = lowerPath.endsWith('.m3u8') || lowerPath.endsWith('.mpd');
  const mCacheKey = maybeManifest ? `${targetUrl.toString()}|${cookie}` : '';
  if (mCacheKey) {
    const mc = manifestCache.get(mCacheKey);
    if (mc && Date.now() - mc.at < MANIFEST_TTL) {
      if (mc.proxy) res.setHeader('X-Proxy-Via', mc.proxy);
      if (mc.isDash) {
        const out = rewriteDashXml(mc.text, targetUrl);
        res.setHeader('Content-Type', 'application/dash+xml');
        res.setHeader('Cache-Control', 'no-cache');
        return res.status(200).send(out);
      }
      const base = getProxyBase(req);
      const extras =
        (cookie   ? '&cookie=' + encodeURIComponent(cookie)   : '') +
        (ref      ? '&ref='    + encodeURIComponent(ref)      : '') +
        (ua       ? '&ua='     + encodeURIComponent(ua)       : '') +
        (mc.proxy ? '&via='    + encodeURIComponent(mc.proxy) : '');
      const parentQuery = targetUrl.search;
      const toAbs = (r) => {
        try {
          const u = new URL(r, targetUrl);
          if (!u.search && parentQuery) u.search = parentQuery;
          return u.toString();
        } catch { return null; }
      };
      const wrap = (abs) => base + '?url=' + encodeURIComponent(abs) + extras;
      const body = mc.text.split(/\r?\n/).map((line) => {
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
  }

  // ── Upstream fetch strategy ────────────────────────────────
  let upstream, usedProxy = '', cleanup = () => {};

  try {
    if (via) {
      const entry  = known.get(targetUrl.hostname);
      const pinned = (entry && entry.ms <= PROXY_EVICT_MS) ? entry.proxy : via;
      const backups = (healthyPool.get(targetUrl.hostname) || [])
        .map(e => e.proxy)
        .filter(p => p !== pinned)
        .slice(0, 3);
      const raceList = [pinned, ...backups];

      let hit = await tryCandidates(targetUrl.toString(), headers, targetUrl.hostname, raceList, 4000);

      if (!hit) {
        hit = await findProxy(targetUrl.toString(), headers, targetUrl.hostname, pinned);
      }

      if (hit) {
        upstream  = hit.res;
        usedProxy = hit.proxy;
        cleanup   = hit.cleanup;
      } else {
        const direct = await fetchWithHeaderTimeout(targetUrl.toString(), headers, null, 5000);
        upstream = direct.res;
        cleanup  = direct.cleanup;
        usedProxy = '';
      }

    } else if (isHotstarHost(targetUrl.hostname)) {
      if (HOTSTAR_RELAY) {
        try {
          const relayHit = await fetchWithHeaderTimeout(targetUrl.toString(), headers, HOTSTAR_RELAY, 4000);
          if (relayHit.res.ok) {
            upstream  = relayHit.res;
            usedProxy = HOTSTAR_RELAY;
            cleanup   = relayHit.cleanup;
            recordHealthy(targetUrl.hostname, HOTSTAR_RELAY, relayHit.ms);
          } else {
            relayHit.cleanup();
            relayHit.res.body?.cancel?.().catch(() => {});
          }
        } catch { /* fall to pool */ }
      }

      if (!upstream) {
        const hit = await findProxy(targetUrl.toString(), headers, targetUrl.hostname);
        if (hit) {
          upstream  = hit.res;
          usedProxy = hit.proxy;
          cleanup   = hit.cleanup;
        } else {
          const direct = await fetchWithHeaderTimeout(targetUrl.toString(), headers, null, 5000);
          upstream = direct.res;
          cleanup  = direct.cleanup;
        }
      }

    } else if (needsResidential(targetUrl.hostname)) {
      const hit = await findProxy(targetUrl.toString(), headers, targetUrl.hostname);
      if (hit) {
        upstream  = hit.res;
        usedProxy = hit.proxy;
        cleanup   = hit.cleanup;
      } else {
        const direct = await fetchWithHeaderTimeout(targetUrl.toString(), headers, null, 5000);
        upstream = direct.res;
        cleanup  = direct.cleanup;
      }

    } else {
      const direct = await fetchWithHeaderTimeout(targetUrl.toString(), headers, null, 12000);
      upstream = direct.res;
      cleanup  = direct.cleanup;
    }
  } catch (e) {
    cleanup();
    console.error('Fetch error:', e.message);
    return res.status(502).send('Upstream failed: ' + e.message);
  }

  if (usedProxy) res.setHeader('X-Proxy-Via', usedProxy);

  if (!upstream || !upstream.ok) {
    let body = 'Upstream unreachable';
    try {
      if (upstream) body = await upstream.text();
    } catch { /* ignore */ } finally {
      cleanup();
    }
    res.setHeader('X-Proxy-Upstream', String(upstream?.status || 0));
    return res.status(upstream?.status || 502).send(body.slice(0, 2000));
  }

  const ct             = upstream.headers.get('content-type') || '';
  const lower          = targetUrl.pathname.toLowerCase();
  const isM3U8         = lower.endsWith('.m3u8') || ct.includes('mpegurl');
  const isDashManifest = lower.endsWith('.mpd') || ct.includes('dash+xml');

  // ── DASH manifest ──────────────────────────────────────────
  if (isDashManifest) {
    try {
      const xml = await upstream.text();
      if (mCacheKey) {
        if (manifestCache.size > 100) manifestCache.delete(manifestCache.keys().next().value);
        manifestCache.set(mCacheKey, { text: xml, isDash: true, proxy: usedProxy, at: Date.now() });
      }
      const out = rewriteDashXml(xml, targetUrl);
      res.setHeader('Content-Type', 'application/dash+xml');
      res.setHeader('Cache-Control', 'no-cache');
      return res.status(200).send(out);
    } catch (e) {
      return res.status(502).send('Manifest read failed: ' + e.message);
    } finally {
      cleanup();
    }
  }

  // ── HLS playlist ───────────────────────────────────────────
  if (isM3U8) {
    try {
      const text = await upstream.text();
      if (mCacheKey) {
        if (manifestCache.size > 100) manifestCache.delete(manifestCache.keys().next().value);
        manifestCache.set(mCacheKey, { text, isDash: false, proxy: usedProxy, at: Date.now() });
      }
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
    } catch (e) {
      return res.status(502).send('Playlist read failed: ' + e.message);
    } finally {
      cleanup();
    }
  }

  // ── Segments, keys, everything else ───────────────────────
  res.setHeader('Content-Type', ct || 'application/octet-stream');
  res.setHeader('Cache-Control', upstream.headers.get('cache-control') || 'no-cache');
  const cl = upstream.headers.get('content-length');
  if (cl) res.setHeader('Content-Length', cl);

  if (typeof res.stream === 'function' && upstream.body) {
    res.status(200);
    return res.stream(upstream.body, cleanup);
  }

  try {
    return res.status(200).send(Buffer.from(await upstream.arrayBuffer()));
  } catch (e) {
    if (usedProxy) dropHealthy(targetUrl.hostname, usedProxy);
    return res.status(502).send('Segment read failed: ' + e.message);
  } finally {
    cleanup();
  }
}
