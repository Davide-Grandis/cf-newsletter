// What a campaign really contains, for the approver: every link (with where it
// goes and why it may be suspicious) and how the plain-text version compares with
// the HTML version. Static analysis only: nothing is fetched, so the author's
// servers never learn that a campaign is under review. Pure functions (no I/O).

export type Severity = 'danger' | 'warn' | 'info';

export type LinkFlag =
  | 'dangerous-scheme' | 'credentials' | 'text-mismatch' | 'ip-address' | 'look-alike'
  | 'insecure-http' | 'shortener' | 'hidden' | 'unusual-port' | 'only-in-text' | 'relative'
  | 'tracking-pixel' | 'tracking-redirect' | 'unsubscribe';

const SEVERITY: Record<LinkFlag, Severity> = {
  'dangerous-scheme': 'danger', credentials: 'danger', 'text-mismatch': 'danger', 'ip-address': 'danger', 'look-alike': 'danger',
  'insecure-http': 'warn', shortener: 'warn', hidden: 'warn', 'unusual-port': 'warn', 'only-in-text': 'warn', relative: 'warn',
  'tracking-pixel': 'info', 'tracking-redirect': 'info', unsubscribe: 'info',
};

export interface ReviewedLink {
  url: string;
  kind: 'link' | 'image' | 'form' | 'text';
  /** What the reader sees for a link (anchor text), trimmed. */
  text: string;
  scheme: string;
  /** Host (or mail domain), lowercase; empty for relative links. */
  domain: string;
  flags: LinkFlag[];
  severity: Severity | null;
}

export interface TextComparison {
  /** Plain-text part has links the HTML part does not. */
  onlyInText: number;
  /** HTML links missing from the plain-text part (only counted when it has any link). */
  onlyInHtml: number;
  /** Share of the plain-text part's words that appear in the HTML; null when too short to judge. */
  containment: number | null;
  differs: boolean;
}

export interface ContentReview {
  links: ReviewedLink[];
  /** Links found in total (the list is capped). */
  total: number;
  counts: { danger: number; warn: number; info: number };
  domains: Array<{ domain: string; count: number; flagged: number }>;
  text: TextComparison;
}

export const MAX_REVIEWED_LINKS = 400;

const SHORTENERS = [
  'bit.ly', 't.co', 'tinyurl.com', 'goo.gl', 'ow.ly', 'is.gd', 'buff.ly', 'rebrand.ly', 'cutt.ly', 'lnkd.in',
  't.ly', 'shorturl.at', 'rb.gy', 'tiny.cc', 'bl.ink', 'soo.gd', 'v.gd', 'qr.ae', 'shorte.st', 'adf.ly',
];
const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'or', 'ne', 'go']);
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title']);
const HIDDEN_STYLE = /display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?:px|pt|em|rem|%)?\s*(?:;|!|$)|(?:max-)?height\s*:\s*0(?:px|pt)?\s*(?:;|!|$)|(?:max-)?width\s*:\s*0(?:px|pt)?\s*(?:;|!|$)|opacity\s*:\s*0(?:\.0+)?\s*(?:;|!|$)/i;

export function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);?/gi, (_, h: string) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);?/g, (_, d: string) => safeCodePoint(parseInt(d, 10)))
    .replace(/&nbsp;/gi, ' ').replace(/&quot;/gi, '"').replace(/&apos;|&#39;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&amp;/gi, '&');
}

function safeCodePoint(n: number): string {
  return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
}

function parseAttrs(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (let m = re.exec(src); m; m = re.exec(src)) out[m[1]!.toLowerCase()] ??= decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  return out;
}

/** The registrable part of a host, roughly (no public-suffix list): example.co.uk, example.com. */
export function registrableDomain(host: string): string {
  const labels = host.toLowerCase().replace(/\.$/, '').split('.');
  if (labels.length <= 2) return labels.join('.');
  const last = labels[labels.length - 1]!;
  const second = labels[labels.length - 2]!;
  return (last.length === 2 && SECOND_LEVEL.has(second) ? labels.slice(-3) : labels.slice(-2)).join('.');
}

// The unsubscribe placeholder, as typed or as mail clients' link dialogs mangle it
// (prefixed with http(s):// and/or with percent-encoded braces). The system replaces
// it with the real https unsubscribe link when the campaign is sent.
const UNSUBSCRIBE_PLACEHOLDER = /^(?:https?:\/\/)?(?:\{\{|%7B%7B)\s*unsubscribe_url\s*(?:\}\}|%7D%7D)$/i;

function analyze(rawUrl: string, kind: ReviewedLink['kind'], text: string): ReviewedLink | null {
  const url = rawUrl.trim();
  if (!url || url.startsWith('#') || /^cid:/i.test(url) || /^data:image\//i.test(url)) return null;
  if (UNSUBSCRIBE_PLACEHOLDER.test(url)) return { url: '{{unsubscribe_url}}', kind, text: text.trim().slice(0, 160), scheme: '', domain: '', flags: ['unsubscribe'], severity: null };
  const flags: LinkFlag[] = [];
  let scheme = '';
  let domain = '';
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(url);
  if (!schemeMatch) {
    flags.push('relative');
  } else {
    scheme = schemeMatch[1]!.toLowerCase();
    if (scheme === 'mailto') {
      domain = (url.slice(7).split('?')[0] ?? '').split('@')[1]?.toLowerCase() ?? '';
    } else if (scheme === 'tel' || scheme === 'sms') {
      // nothing to check
    } else if (scheme === 'http' || scheme === 'https') {
      try {
        const u = new URL(url);
        domain = u.hostname.toLowerCase();
        if (scheme === 'http') flags.push('insecure-http');
        if (u.username || u.password) flags.push('credentials');
        if (/^\d+\.\d+\.\d+\.\d+$/.test(domain) || domain.startsWith('[')) flags.push('ip-address');
        if (domain.split('.').some((l) => l.startsWith('xn--'))) flags.push('look-alike');
        if (u.port) flags.push('unusual-port');
        if (SHORTENERS.some((s) => domain === s || domain.endsWith(`.${s}`))) flags.push('shortener');
      } catch {
        flags.push('relative');
      }
    } else {
      flags.push('dangerous-scheme');
    }
  }
  return { url: url.slice(0, 2000), kind, text: text.trim().slice(0, 160), scheme, domain, flags, severity: null };
}

// Click-tracking redirects used by newsletter platforms: the shown address is the
// real article and the link goes through the platform's tracker. Matched on the
// exact host (or a subdomain) and the redirect path, so look-alike hosts don't qualify.
const TRACKING_REDIRECTS: Array<{ host: string; path: string }> = [
  { host: 'link.sbstck.com', path: '/redirect/' },
  { host: 'substack.com', path: '/redirect/' },
  { host: 'list-manage.com', path: '/track/click' },
];

function isTrackingRedirect(link: ReviewedLink): boolean {
  if (link.scheme !== 'https') return false;
  try {
    const path = new URL(link.url).pathname;
    return TRACKING_REDIRECTS.some((r) => (link.domain === r.host || link.domain.endsWith(`.${r.host}`)) && path.startsWith(r.path));
  } catch {
    return false;
  }
}

/** The visible text of a link names a different site than the link goes to. */
function flagMismatch(link: ReviewedLink): void {
  if (link.kind !== 'link' || !link.domain || (link.scheme !== 'http' && link.scheme !== 'https')) return;
  const shown = /^(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?:[\/:?#].*)?$/i.exec(link.text.trim());
  if (!shown || registrableDomain(shown[1]!) === registrableDomain(link.domain) || link.flags.includes('text-mismatch') || link.flags.includes('tracking-redirect')) return;
  link.flags.push(isTrackingRedirect(link) ? 'tracking-redirect' : 'text-mismatch');
}

function severityOf(flags: LinkFlag[]): Severity | null {
  for (const level of ['danger', 'warn', 'info'] as const) if (flags.some((f) => SEVERITY[f] === level)) return level;
  return null;
}

interface OpenEl { name: string; hidden: boolean; link?: ReviewedLink | null; text?: string }

/** Every link-like reference in an HTML document, in order, as the recipients' clients would see it. */
export function extractHtmlLinks(html: string): ReviewedLink[] {
  const found: ReviewedLink[] = [];
  const stack: OpenEl[] = [];
  const add = (link: ReviewedLink | null) => { if (link) found.push(link); };
  const anchor = (): OpenEl | undefined => { for (let i = stack.length - 1; i >= 0; i--) if (stack[i]!.name === 'a') return stack[i]; return undefined; };
  const hiddenNow = () => stack.some((e) => e.hidden);
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    const textEnd = lt < 0 ? n : lt;
    if (textEnd > i) {
      const a = anchor();
      if (a) a.text = `${a.text ?? ''}${decodeEntities(html.slice(i, textEnd))}`;
    }
    if (lt < 0) break;
    i = lt;
    if (html.startsWith('<!--', i)) { const e = html.indexOf('-->', i + 4); i = e < 0 ? n : e + 3; continue; }
    if (html[i + 1] === '!' || html[i + 1] === '?') { const e = html.indexOf('>', i); i = e < 0 ? n : e + 1; continue; }
    if (html[i + 1] === '/') {
      const e = html.indexOf('>', i);
      const name = /^<\/\s*([a-z0-9:-]+)/i.exec(html.slice(i, e < 0 ? n : e))?.[1]?.toLowerCase();
      i = e < 0 ? n : e + 1;
      if (!name) continue;
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k]!.name !== name) continue;
        const closed = stack.splice(k)[0]!;
        if (closed.name === 'a' && closed.link) { closed.link.text = (closed.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 160); flagMismatch(closed.link); }
        break;
      }
      continue;
    }
    const open = /^<([a-z][a-z0-9:-]*)/i.exec(html.slice(i, i + 40));
    if (!open) { i += 1; continue; }
    // Find the end of the tag, honouring quoted attribute values.
    let j = i + open[0].length;
    let quote = '';
    for (; j < n; j++) {
      const c = html[j]!;
      if (quote) { if (c === quote) quote = ''; } else if (c === '"' || c === "'") quote = c; else if (c === '>') break;
    }
    const name = open[1]!.toLowerCase();
    const attrs = parseAttrs(html.slice(i + open[0].length, j));
    i = j + 1;
    const selfHidden = 'hidden' in attrs || HIDDEN_STYLE.test(attrs.style ?? '');
    const hidden = hiddenNow() || selfHidden;
    const flagHidden = (link: ReviewedLink | null) => { if (link && hidden) link.flags.push('hidden'); return link; };
    if (RAW_TEXT.has(name)) {
      const close = new RegExp(`</\\s*${name}\\b`, 'i').exec(html.slice(i));
      i = close ? i + close.index : n;
      continue;
    }
    if (name === 'a') {
      const link = attrs.href !== undefined ? flagHidden(analyze(attrs.href, 'link', '')) : null;
      if (link) found.push(link);
      stack.push({ name, hidden: selfHidden, link, text: '' });
    } else if (name === 'area') {
      const area = flagHidden(analyze(attrs.href ?? '', 'link', attrs.alt ?? ''));
      if (area) flagMismatch(area);
      add(area);
    } else if (name === 'form') {
      add(flagHidden(analyze(attrs.action ?? '', 'form', '')));
      stack.push({ name, hidden: selfHidden });
    } else if (name === 'img') {
      const a = anchor();
      if (a) a.text = `${a.text ?? ''} ${attrs.alt ? attrs.alt : '[image]'} `;
      const img = flagHidden(analyze(attrs.src ?? '', 'image', attrs.alt ?? ''));
      if (img) {
        const tiny = (v: string | undefined) => v !== undefined && /^0*[01](?:px)?$/.test(v.trim());
        if (tiny(attrs.width) || tiny(attrs.height)) img.flags.push('tracking-pixel');
        found.push(img);
      }
    } else if (!VOID.has(name) && !/\/\s*$/.test(html.slice(Math.max(i - 3, 0), i - 1))) {
      stack.push({ name, hidden: selfHidden });
    }
  }
  // Anchors left open at the end of the document still have their text so far.
  for (const e of stack) if (e.name === 'a' && e.link) { e.link.text = (e.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 160); flagMismatch(e.link); }
  for (const link of found) link.severity = severityOf(link.flags);
  return found;
}

/** http(s) URLs written in a plain-text part. */
export function extractTextUrls(text: string): string[] {
  return Array.from(text.matchAll(/\bhttps?:\/\/[^\s<>"'\])]+/gi), (m) => m[0].replace(/[.,;:!?)]+$/, ''));
}

function normalize(url: string): string {
  if (UNSUBSCRIBE_PLACEHOLDER.test(url.trim())) return '{{unsubscribe_url}}';
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return url.trim();
  }
}

function words(s: string): Set<string> {
  return new Set((s.toLowerCase().match(/\p{L}{4,}/gu) ?? []));
}

function visibleText(html: string): string {
  return decodeEntities(html.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<[^>]+>/g, ' '));
}

export function reviewContent(html: string | null, text: string | null): ContentReview {
  const htmlLinks = extractHtmlLinks(html ?? '');
  const textUrls = extractTextUrls(text ?? '');
  const inHtml = new Set(htmlLinks.filter((l) => l.kind !== 'image').map((l) => normalize(l.url)));
  const inText = new Set(textUrls.map(normalize));
  // A URL the reader can see in the HTML (typically as the text of a link that goes
  // elsewhere, e.g. through a tracker) is not hidden from the HTML version.
  const shownInHtml = new Set(extractTextUrls(visibleText(html ?? '')).map(normalize));
  const textOnly: ReviewedLink[] = [];
  for (const url of new Set(textUrls)) {
    if (inHtml.has(normalize(url)) || shownInHtml.has(normalize(url)) || !(html ?? '').trim()) continue;
    const link = analyze(url, 'text', '');
    if (link && !link.flags.includes('unsubscribe')) { link.flags.push('only-in-text'); link.severity = severityOf(link.flags); textOnly.push(link); }
  }
  // Without HTML the text part is the message: its links are ordinary.
  const plainOnly = !(html ?? '').trim();
  const textLinks = plainOnly
    ? Array.from(new Set(textUrls)).map((u) => analyze(u, 'text', '')).filter((l): l is ReviewedLink => !!l).map((l) => ({ ...l, severity: severityOf(l.flags) }))
    : textOnly;
  const all = [...htmlLinks, ...textLinks];
  const order = { danger: 0, warn: 1, info: 2 } as const;
  all.sort((a, b) => (a.severity ? order[a.severity] : 3) - (b.severity ? order[b.severity] : 3));
  const counts = { danger: 0, warn: 0, info: 0 };
  const byDomain = new Map<string, { count: number; flagged: number }>();
  for (const l of all) {
    if (l.severity) counts[l.severity]++;
    if (l.kind === 'image' || !l.domain) continue;
    const key = l.scheme === 'mailto' ? l.domain : registrableDomain(l.domain);
    const d = byDomain.get(key) ?? { count: 0, flagged: 0 };
    d.count++;
    if (l.severity === 'danger' || l.severity === 'warn') d.flagged++;
    byDomain.set(key, d);
  }
  const textWords = words(text ?? '');
  const htmlWords = words(visibleText(html ?? ''));
  const judge = !plainOnly && textWords.size >= 15 && htmlWords.size >= 15;
  let found = 0;
  for (const w of textWords) if (htmlWords.has(w)) found++;
  const containment = judge ? found / textWords.size : null;
  const onlyInHtml = inText.size > 0 ? Array.from(inHtml).filter((u) => !inText.has(u)).length : 0;
  return {
    links: all.slice(0, MAX_REVIEWED_LINKS),
    total: all.length,
    counts,
    domains: Array.from(byDomain, ([domain, v]) => ({ domain, ...v })).sort((a, b) => b.flagged - a.flagged || b.count - a.count).slice(0, 15),
    text: { onlyInText: textOnly.length, onlyInHtml, containment, differs: containment !== null && containment < 0.5 },
  };
}
