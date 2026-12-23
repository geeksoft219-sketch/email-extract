import * as cheerio from 'cheerio';
import dns from 'node:dns/promises';
import net from 'node:net';

const UA = 'Mozilla/5.0 (compatible; DemoEmailExtractor/1.0)';
const MAX_PAGES = 8;
const PAGE_CONCURRENCY = 3;    // parallel requests to ONE site (keep low to stay polite)
const REQUEST_TIMEOUT = 7000;
const ROBOTS_TIMEOUT = 3000;
const SITE_BUDGET = 15000;     // hard time limit per website
const MAX_BYTES = 1_500_000;
const CONTACT_WORDS = ['contact', 'about', 'team', 'support', 'help', 'career', 'reach', 'connect', 'enquir', 'inquir', 'touch', 'company', 'privacy'];
const COMMON_PATHS = ['/contact', '/contact-us', '/about', '/about-us', '/support'];
const BAD_SUFFIX = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.css', '.js', '.woff', '.woff2'];
const BAD_DOMAINS = ['example.com', 'domain.com', 'sentry.io', 'yourdomain.com', 'email.com'];

const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const EMAIL_EXACT = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const OBFUSCATED_RE = /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]+)\s*[[({]\s*at\s*[\])}]\s*([A-Za-z0-9-]+(?:\s*[[({]\s*dot\s*[\])}]\s*[A-Za-z0-9-]+)+)/gi;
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

const dnsCache = new Map(); // host -> { at, promise }
function resolveHost(host) {
  const hit = dnsCache.get(host);
  if (hit && Date.now() - hit.at < 60_000) return hit.promise;
  const promise = dns.lookup(host, { all: true });
  if (dnsCache.size > 1000) dnsCache.clear();
  dnsCache.set(host, { at: Date.now(), promise });
  promise.catch(() => dnsCache.delete(host));
  return promise;
}

async function assertPublic(hostname) {
  if (process.env.ALLOW_PRIVATE === '1') return; // for local testing only
  const host = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('blocked');
    return;
  }
  const addrs = await resolveHost(host);
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('blocked');
}

/* ---------- Fetching ---------- */
async function readCapped(res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= MAX_BYTES) break; // stop downloading huge pages
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchText(url, deadline, timeout = REQUEST_TIMEOUT, hops = 0) {
  const ms = Math.min(timeout, deadline - Date.now());
  if (ms <= 0) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const u = new URL(url);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    await assertPublic(u.hostname);
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html,text/plain,*/*' },
      redirect: 'manual', // follow redirects ourselves so each hop is safety-checked
      signal: ctrl.signal,
    });
    const type = res.headers.get('content-type') || '';
    if (res.ok && res.body && (type.includes('html') || type.includes('text'))) {
      return { text: await readCapped(res), url };
    }
    await res.body?.cancel(); // free the connection
    const loc = res.headers.get('location');
    if ([301, 302, 303, 307, 308].includes(res.status) && loc && hops < 4) {
      return await fetchText(new URL(loc, url).href, deadline, timeout, hops + 1);
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function loadDisallowed(origin, deadline) {
  const page = await fetchText(origin + '/robots.txt', deadline, ROBOTS_TIMEOUT);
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

export function extractEmails(html, $ = cheerio.load(html)) {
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
  $('body *').append(' '); // otherwise "info@x.com</p><p>Phone" is read as "info@x.comphone"
  const text = $.text();
  for (const source of [html, text]) found.push(...(source.match(EMAIL_RE) || []));

  // "name [at] domain [dot] com"
  for (const m of text.matchAll(OBFUSCATED_RE)) found.push(`${m[1]}@${m[2].replace(DOT_RE, '.')}`);

  const clean = new Set();
  for (let e of found) {
    e = e.replace(/^[\s.,;:<>()[\]"']+|[\s.,;:<>()[\]"']+$/g, '').toLowerCase();
    if (!e || e.length > 254 || !EMAIL_EXACT.test(e)) continue;
    if (BAD_SUFFIX.some((s) => e.endsWith(s))) continue;
    if (BAD_DOMAINS.some((d) => e.endsWith('@' + d) || e.endsWith('.' + d))) continue;
    clean.add(e);
  }
  return [...clean];
}

function findLinks($, baseUrl) {
  const links = new Set();
  $('a[href]').each((_, a) => {
    const href = ($(a).attr('href') || '').trim();
    if (!href || /^(#|mailto:|tel:|javascript:)/i.test(href)) return;
    try {
      const u = new URL(href, baseUrl);
      u.hash = '';
      if (['http:', 'https:'].includes(u.protocol)) links.add(u.href);
    } catch { /* ignore bad link */ }
  });
  return [...links];
}

/* ---------- Scan one website ---------- */
// Lower number = more likely to list an email (order of CONTACT_WORDS)
const linkRank = (link) => {
  const p = new URL(link).pathname.toLowerCase();
  return CONTACT_WORDS.findIndex((w) => p.includes(w));
};

// Home page, with www / http fallbacks for sites that only answer on one of them
async function openHome(startUrl, deadline) {
  const alt = new URL(startUrl);
  alt.hostname = alt.hostname.startsWith('www.') ? alt.hostname.slice(4) : 'www.' + alt.hostname;
  const http = new URL(startUrl);
  http.protocol = 'http:';
  for (const url of new Set([startUrl, alt.href, http.href])) {
    const page = await fetchText(url, deadline);
    if (page) return page;
  }
  return null;
}

export async function scanSite(startUrl) {
  const start = new URL(startUrl);
  const deadline = Date.now() + SITE_BUDGET;
  const fail = (status) => ({ url: startUrl, status, pages: 0, emails: [] });

  try {
    await assertPublic(start.hostname);
  } catch {
    // the bare domain may not resolve while www does
    try { await assertPublic('www.' + start.hostname); } catch { return fail('Blocked (private or unknown address)'); }
  }

  const disallowed = await loadDisallowed(start.origin, deadline);
  if (!allowed(startUrl, disallowed)) return fail('Blocked by robots.txt');

  const home = await openHome(startUrl, deadline);
  if (!home) return fail('Could not open site'); // no point trying other pages

  const { origin, hostname } = new URL(home.url); // address after redirects
  const host = bare(hostname);
  const rules = origin === start.origin ? disallowed : await loadDisallowed(origin, deadline);
  const found = new Map(); // email -> Set(pages)
  let scanned = 0;

  const collect = (page, $) => {
    scanned++;
    for (const email of extractEmails(page.text, $)) {
      if (!found.has(email)) found.set(email, new Set());
      found.get(email).add(page.url);
    }
  };

  const $home = cheerio.load(home.text);
  const links = findLinks($home, home.url)
    .filter((l) => bare(new URL(l).hostname) === host && linkRank(l) >= 0)
    .sort((a, b) => linkRank(a) - linkRank(b));
  collect(home, $home);

  // Prefer real links, then common paths; continue discovering relevant links while crawling.
  const key = (u) => u.replace(/\/+$/, '');
  const seen = new Set([key(startUrl), key(home.url)]);
  const queue = [...links, ...COMMON_PATHS.map((p) => origin + p)].filter((u) => {
    if (seen.has(key(u)) || !allowed(u, rules)) return false;
    seen.add(key(u));
    return true;
  });

  const visited = new Set([key(home.url)]);
  let attempted = 1;
  while (queue.length && attempted < MAX_PAGES && Date.now() < deadline) {
    const batch = queue.splice(0, Math.min(PAGE_CONCURRENCY, MAX_PAGES - attempted));
    attempted += batch.length;
    const pages = await Promise.all(batch.map((url) => fetchText(url, deadline)));
    for (const page of pages) {
      // Several URLs can redirect to the same page: count it once.
      if (!page || visited.has(key(page.url))) continue;
      visited.add(key(page.url));
      const $page = cheerio.load(page.text);
      collect(page, $page);
      const moreLinks = findLinks($page, page.url)
        .filter((link) => bare(new URL(link).hostname) === host && linkRank(link) >= 0)
        .filter((link) => {
          if (seen.has(key(link)) || !allowed(link, rules)) return false;
          seen.add(key(link));
          return true;
        });
      queue.push(...moreLinks);
    }
    queue.sort((a, b) => linkRank(a) - linkRank(b));
  }

  const emails = [...found.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([email, pages]) => ({ email, pages: [...pages] }));

  return { url: startUrl, status: emails.length ? 'OK' : 'No emails found', pages: scanned, emails };
}
