import * as cheerio from 'cheerio';
import dns from 'node:dns/promises';
import net from 'node:net';

const UA = 'Mozilla/5.0 (compatible; DemoEmailExtractor/1.0)';
const MAX_PAGES = 6;
const DELAY_MS = 500; // pause between requests: be polite to servers
const CONTACT_WORDS = ['contact', 'about', 'team', 'support', 'help', 'career', 'reach', 'connect', 'enquir', 'inquir', 'touch', 'company', 'privacy'];
const COMMON_PATHS = ['/contact', '/contact-us', '/about', '/about-us', '/support'];
const BAD_SUFFIX = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.css', '.js', '.woff', '.woff2'];
const BAD_DOMAINS = ['example.com', 'domain.com', 'sentry.io', 'yourdomain.com', 'email.com'];

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const EMAIL_EXACT = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const OBFUSCATED_RE = /([A-Za-z0-9._%+-]+)\s*[[({]\s*at\s*[\])}]\s*([A-Za-z0-9-]+(?:\s*[[({]\s*dot\s*[\])}]\s*[A-Za-z0-9-]+)+)/gi;
const DOT_RE = /\s*[[({]\s*dot\s*[\])}]\s*/gi;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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

async function assertPublic(hostname) {
  if (process.env.ALLOW_PRIVATE === '1') return; // for local testing only
  const host = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('blocked');
    return;
  }
  const addrs = await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('blocked');
}

/* ---------- Fetching ---------- */
async function fetchText(url, hops = 0) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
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
      const loc = res.headers.get('location');
      if (!loc || hops >= 4) return null;
      return await fetchText(new URL(loc, url).href, hops + 1);
    }
    if (!res.ok) return null;
    const type = res.headers.get('content-type') || '';
    if (!type.includes('html') && !type.includes('text')) return null;
    return { text: (await res.text()).slice(0, 2_000_000), url };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function loadDisallowed(origin) {
  const page = await fetchText(origin + '/robots.txt');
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

export function extractEmails(html) {
  const $ = cheerio.load(html);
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
  const text = $.text();
  for (const source of [html, text]) found.push(...(source.match(EMAIL_RE) || []));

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

function findLinks(html, baseUrl) {
  const $ = cheerio.load(html);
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

/* ---------- Scan one website ---------- */
export async function scanSite(startUrl) {
  const start = new URL(startUrl);
  const origin = start.origin;
  const host = bare(start.hostname);

  try {
    await assertPublic(start.hostname);
  } catch {
    return { url: startUrl, status: 'Blocked (private or unknown address)', pages: 0, emails: [] };
  }

  const disallowed = await loadDisallowed(origin);
  const queue = [startUrl, ...COMMON_PATHS.map((p) => origin + p)];
  const seen = new Set();
  const found = new Map(); // email -> Set(pages)
  let scanned = 0;

  while (queue.length && scanned < MAX_PAGES) {
    const url = queue.shift().split('#')[0];
    if (seen.has(url)) continue;
    seen.add(url);
    if (!allowed(url, disallowed)) continue;

    const page = await fetchText(url);
    await sleep(DELAY_MS);
    if (!page) continue;
    scanned++;

    for (const email of extractEmails(page.text)) {
      if (!found.has(email)) found.set(email, new Set());
      found.get(email).add(url);
    }

    // On the home page, discover contact-style links on the same domain
    if (scanned === 1) {
      for (const link of findLinks(page.text, page.url)) {
        const u = new URL(link);
        if (bare(u.hostname) === host && CONTACT_WORDS.some((w) => u.pathname.toLowerCase().includes(w))) {
          queue.push(link);
        }
      }
    }
  }

  const emails = [...found.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([email, pages]) => ({ email, pages: [...pages] }));

  if (scanned === 0) return { url: startUrl, status: 'Could not open site', pages: 0, emails: [] };
  return { url: startUrl, status: emails.length ? 'OK' : 'No emails found', pages: scanned, emails };
}
