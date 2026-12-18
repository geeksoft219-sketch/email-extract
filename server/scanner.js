import * as cheerio from 'cheerio';
import dns from 'node:dns/promises';
import net from 'node:net';

const UA = 'Mozilla/5.0 (compatible; DemoEmailExtractor/1.0)';

// ---- Speed settings (all can be tuned here) ----
const CONCURRENCY = Number(process.env.SCAN_CONCURRENCY) || 25; // websites scanned at the same time
const MAX_EXTRA_PAGES = 8;        // contact-style pages tried per site, besides the start page (fetched in parallel)
const REQUEST_TIMEOUT_MS = 8000;  // one page
const ROBOTS_TIMEOUT_MS = 3000;   // robots.txt is optional, never wait long for it
const SITE_DEADLINE_MS = 15000;   // hard limit for a whole website; emails found so far are kept
const MAX_BODY_BYTES = 1_500_000; // stop downloading huge pages

// ordered by usefulness: the most likely place for an email comes first
const CONTACT_WORDS = ['contact', 'enquir', 'inquir', 'reach', 'touch', 'connect', 'about', 'team', 'support', 'help', 'company', 'career', 'privacy'];
const COMMON_PATHS = ['/contact', '/contact-us', '/about', '/about-us', '/support'];
const BAD_SUFFIX = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.css', '.js', '.woff', '.woff2'];
const BAD_DOMAINS = ['example.com', 'domain.com', 'sentry.io', 'yourdomain.com', 'email.com'];

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const EMAIL_EXACT = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const OBFUSCATED_RE = /([A-Za-z0-9._%+-]+)\s*[[({]\s*at\s*[\])}]\s*([A-Za-z0-9-]+(?:\s*[[({]\s*dot\s*[\])}]\s*[A-Za-z0-9-]+)+)/gi;
const DOT_RE = /\s*[[({]\s*dot\s*[\])}]\s*/gi;

const bare = (host) => host.toLowerCase().replace(/^www\./, '');

/** "softtechlab.com" -> "https://softtechlab.com". Returns null if it is not a usable URL. */
export function normalizeUrl(raw) {
  let s = String(raw || '').trim();
  if (!s || s.startsWith('#')) return null;
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  try {
    const u = new URL(s);
    return u.hostname.includes('.') || net.isIP(u.hostname) ? u.href : null;
  } catch {
    return null;
  }
}

/* ---------- Safety: never let users scan localhost / internal networks ---------- */
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) {
    const rest = v.slice(7);
    return net.isIPv4(rest) ? isPrivateIp(rest) : true;
  }
  return v === '::1' || v === '::' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
}

// DNS answers are remembered for a minute, so the many requests to one site do ONE lookup
const dnsCache = new Map(); // host -> { p: Promise, t: time }
function assertPublic(hostname) {
  if (process.env.ALLOW_PRIVATE === '1') return Promise.resolve(); // for local testing only
  const host = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    return isPrivateIp(host) ? Promise.reject(new Error('blocked')) : Promise.resolve();
  }
  const hit = dnsCache.get(host);
  if (hit && Date.now() - hit.t < 60_000) return hit.p;
  const p = dns.lookup(host, { all: true }).then((addrs) => {
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('blocked');
  });
  p.catch(() => {}); // the caller handles the error; this only prevents an "unhandled rejection" warning
  if (dnsCache.size > 2000) dnsCache.clear();
  dnsCache.set(host, { p, t: Date.now() });
  return p;
}

/* ---------- Fetching ---------- */

/** Read the body but stop after `max` bytes, so one giant page can't slow everything down. */
async function readCapped(res, max) {
  if (!res.body) return (await res.text()).slice(0, max);
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let out = '';
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      out += decoder.decode(value, { stream: true });
      if (size >= max) { await reader.cancel(); break; }
    }
  } catch {
    if (!out) throw new Error('read failed'); // timed out mid-download: keep what we already have
  }
  return out;
}

const drop = (res) => { res.body?.cancel().catch(() => {}); }; // free the connection when we don't need the body

async function fetchText(url, { signal, timeout = REQUEST_TIMEOUT_MS, hops = 0 } = {}) {
  if (signal?.aborted) return null;
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const u = new URL(url);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    await assertPublic(u.hostname);
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html,text/plain,*/*' },
      redirect: 'manual', // follow redirects ourselves so each hop is safety-checked
      signal: ctrl.signal,
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      drop(res);
      const loc = res.headers.get('location');
      if (!loc || hops >= 4) return null;
      return await fetchText(new URL(loc, url).href, { signal, timeout, hops: hops + 1 });
    }
    if (!res.ok) { drop(res); return null; }
    const type = res.headers.get('content-type') || '';
    if (!type.includes('html') && !type.includes('text')) { drop(res); return null; }
    return { text: await readCapped(res, MAX_BODY_BYTES), url };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function loadDisallowed(origin, signal) {
  const page = await fetchText(origin + '/robots.txt', { signal, timeout: ROBOTS_TIMEOUT_MS });
  if (!page) return [];
  const rules = [];
  let applies = false;
  for (let line of page.text.split(/\r?\n/)) {
    line = line.replace(/#.*/, '').trim();
    if (/^user-agent:/i.test(line)) applies = line.slice(11).trim() === '*';
    else if (applies && /^disallow:/i.test(line)) {
      const p = line.slice(9).trim();
      if (p && !p.includes('*') && !p.includes('$')) rules.push(p);
    }
  }
  return rules;
}

const allowed = (url, rules) => {
  const path = new URL(url).pathname || '/';
  return !rules.some((r) => path.startsWith(r));
};

/* ---------- Email extraction ---------- */
function decodeCloudflare(hex) {
  const key = parseInt(hex.slice(0, 2), 16);
  let out = '';
  for (let i = 2; i < hex.length - 1; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key);
  return out;
}

// htmlparser2 is ~2.5x faster than cheerio's default parser and is plenty for finding emails
const parse = (html) => cheerio.load(html, { xml: { xmlMode: false, decodeEntities: true } });

// An email can never contain a 120+ character unbroken run. Pages with inline base64 images have such runs,
// and they make EMAIL_RE backtrack for MINUTES (it froze the whole server). Blank them out first.
const stripBlobs = (s) => s.replace(/[A-Za-z0-9+/=_-]{120,}/g, ' ');

function emailsFrom($, html) {
  const found = [];

  // mailto: links
  $('a[href]').each((_, a) => {
    const href = $(a).attr('href') || '';
    if (/^mailto:/i.test(href)) {
      let addr = href.slice(7).split('?')[0];
      try { addr = decodeURIComponent(addr); } catch { /* keep raw */ }
      found.push(...addr.split(','));
    }
  });

  // Cloudflare-protected emails
  $('[data-cfemail]').each((_, el) => {
    const hex = $(el).attr('data-cfemail');
    if (hex) found.push(decodeCloudflare(hex));
  });

  // plain emails in source + visible text
  const text = stripBlobs($.text());
  for (const source of [stripBlobs(html), text]) found.push(...(source.match(EMAIL_RE) || []));

  // "name [at] domain [dot] com"
  for (const m of text.matchAll(OBFUSCATED_RE)) found.push(`${m[1]}@${m[2].replace(DOT_RE, '.')}`);

  const clean = new Set();
  for (let e of found) {
    e = e.replace(/^[\s.,;:<>()[\]"']+|[\s.,;:<>()[\]"']+$/g, '').toLowerCase();
    if (!e || e.length > 254 || !EMAIL_EXACT.test(e)) continue;
    if (BAD_SUFFIX.some((s) => e.endsWith(s))) continue;
    if (BAD_DOMAINS.some((d) => e.endsWith('@' + d))) continue;
    clean.add(e);
  }
  return [...clean];
}

export function extractEmails(html) {
  return emailsFrom(parse(html), html);
}

function findLinks($, baseUrl) {
  const links = new Set();
  $('a[href]').each((_, a) => {
    const href = ($(a).attr('href') || '').trim();
    if (!href || /^(#|mailto:|tel:|javascript:)/i.test(href)) return;
    try {
      const u = new URL(href, baseUrl);
      if (['http:', 'https:'].includes(u.protocol)) links.add(u.href);
    } catch { /* ignore bad link */ }
  });
  return [...links];
}

/** Same-site contact-style links from the start page, best match first ("contact" beats "privacy"). */
function contactLinks($, baseUrl, host) {
  const scored = [];
  for (const link of findLinks($, baseUrl)) {
    const u = new URL(link);
    if (bare(u.hostname) !== host) continue;
    const rank = CONTACT_WORDS.findIndex((w) => u.pathname.toLowerCase().includes(w));
    if (rank !== -1) scored.push({ href: u.href.split('#')[0], rank });
  }
  return scored.sort((a, b) => a.rank - b.rank).map((x) => x.href);
}

/* ---------- Scan one website ---------- */
export async function scanSite(startUrl, { signal } = {}) {
  // One shared deadline per website: whatever was found before it hits is still returned.
  const site = new AbortController();
  const stop = () => site.abort();
  signal?.addEventListener('abort', stop, { once: true });
  const deadline = setTimeout(stop, SITE_DEADLINE_MS);
  try {
    return await scan(startUrl, site.signal);
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', stop);
  }
}

async function scan(startUrl, signal) {
  const start = new URL(startUrl);
  const origin = start.origin;
  const host = bare(start.hostname);

  try {
    await assertPublic(start.hostname);
  } catch {
    return { url: startUrl, status: 'Blocked (private or unknown address)', pages: 0, emails: [] };
  }

  const disallowed = await loadDisallowed(origin, signal);
  if (!allowed(startUrl, disallowed)) {
    return { url: startUrl, status: 'Blocked by robots.txt', pages: 0, emails: [] };
  }

  const startClean = startUrl.split('#')[0];
  const first = await fetchText(startClean, { signal });
  if (!first) return { url: startUrl, status: 'Could not open site', pages: 0, emails: [] };

  const found = new Map(); // email -> Set(pages)
  const seenPages = new Set([startClean, first.url.split('#')[0]]); // also remembers where redirects ended up
  let scanned = 0;

  const collect = ($, html, pageUrl) => {
    scanned++;
    for (const email of emailsFrom($, html)) {
      if (!found.has(email)) found.set(email, new Set());
      found.get(email).add(pageUrl);
    }
  };

  const $first = parse(first.text);
  collect($first, first.text, startClean);

  // Pages worth trying: links found on the start page first, then the usual /contact, /about ... guesses
  const candidates = [];
  const queued = new Set(seenPages);
  for (const url of [...contactLinks($first, first.url, host), ...COMMON_PATHS.map((p) => origin + p)]) {
    if (candidates.length >= MAX_EXTRA_PAGES) break;
    if (queued.has(url) || !allowed(url, disallowed)) continue;
    queued.add(url);
    candidates.push(url);
  }

  // All of them AT THE SAME TIME (this used to be one by one with a 500 ms pause after each)
  const pages = await Promise.all(candidates.map((url) => fetchText(url, { signal })));
  pages.forEach((page, i) => {
    if (!page) return;
    const finalUrl = page.url.split('#')[0];
    if (seenPages.has(finalUrl)) return; // e.g. /contact just redirected back to the home page
    seenPages.add(finalUrl);
    collect(parse(page.text), page.text, candidates[i]);
  });

  const emails = [...found.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([email, pages]) => ({ email, pages: [...pages] }));

  return { url: startUrl, status: emails.length ? 'OK' : 'No emails found', pages: scanned, emails };
}

/** Scan many websites at once (a pool of CONCURRENCY workers). onResult(index, result) fires as each one finishes. */
export async function scanMany(urls, { signal, onResult, concurrency = CONCURRENCY } = {}) {
  let next = 0;
  const worker = async () => {
    while (!signal?.aborted) {
      const i = next++;
      if (i >= urls.length) return;
      let result;
      try {
        result = await scanSite(urls[i], { signal });
      } catch (err) {
        result = { url: urls[i], status: 'Error: ' + (err?.name || 'unknown'), pages: 0, emails: [] };
      }
      if (signal?.aborted) return;
      onResult?.(i, result);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));
}
