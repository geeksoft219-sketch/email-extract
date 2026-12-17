// Email priority + extraction-mode logic (runs in the browser, no server change needed)

export const DEFAULT_PRIORITY = [
  '@domain', 'info@', 'sales@', 'support@', 'contact@', 'admin@', 'hello@',
  'editor@', 'marketing@', 'feedback@', 'hr@', 'team@', 'customerservice@',
  'office@', 'mail@', 'enquiries@', '@gmail', '@hotmail', '@yahoo',
];

/** domain = the website's own domain, role = "info@" style, free = gmail/hotmail/yahoo */
export function chipKind(chip) {
  if (chip === '@domain') return 'domain';
  if (chip.startsWith('@')) return 'free';
  return 'role';
}

const bare = (h) => h.toLowerCase().replace(/^www\./, '');

function chipMatches(chip, local, domain, siteHost) {
  const kind = chipKind(chip);
  if (kind === 'domain') {
    return domain === siteHost || domain.endsWith('.' + siteHost) || siteHost.endsWith('.' + domain);
  }
  if (kind === 'free') {
    return domain.split('.')[0] === chip.slice(1); // gmail.com, hotmail.co.uk, yahoo.in ...
  }
  const name = chip.slice(0, -1); // "info@" -> "info"
  return local === name || new RegExp('^' + name + '[._-]').test(local);
}

export function rankEmail(email, siteHost, priority) {
  const [local, domain] = email.toLowerCase().split('@');
  let best = Infinity;
  let bestRole = Infinity;
  const matched = [];
  priority.forEach((chip, i) => {
    if (chipMatches(chip, local, domain, siteHost)) {
      matched.push(chip);
      best = Math.min(best, i);
      if (chipKind(chip) === 'role') bestRole = Math.min(bestRole, i);
    }
  });
  return {
    score: best === Infinity ? priority.length : best,
    role: bestRole === Infinity ? priority.length : bestRole,
    matched,
  };
}

/**
 * Sort each website's emails by priority (top chip wins).
 * mode "single"   -> keep only the best email per website
 * mode "multiple" -> keep all, best first
 */
export function applyPriority(results, priority, mode) {
  return results.map((r) => {
    let host = '';
    try { host = bare(new URL(r.url).hostname); } catch { /* ignore */ }
    let list = r.emails.map((e) => ({ ...e, ...rankEmail(e.email, host, priority) }));
    list.sort((a, b) => a.score - b.score || a.role - b.role || a.email.localeCompare(b.email));
    if (mode === 'single') list = list.slice(0, 1);
    return { ...r, emails: list };
  });
}
