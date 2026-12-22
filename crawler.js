// Crawler core. No rendering here, so it can be tested outside the browser.

// Proxies used when a page cannot be fetched directly (most sites do not send CORS headers).
// These are third-party services: they can be slow, rate-limited or go down.
// Replace or add entries here if one stops working.
export const CORS_PROXIES = [
  (target) => `https://api.allorigins.win/raw?url=${encodeURIComponent(target)}`,
  (target) => `https://corsproxy.io/?${encodeURIComponent(target)}`,
];

const WIKI_HOST = /(^|\.)wikipedia\.org$/i;

// Wikipedia namespaces that are not articles (Special:, File:, Help:, ...).
const NON_ARTICLE = /^(Special|File|Image|Help|Category|Talk|Portal|Wikipedia|Template|Module|Draft|User|Media|MediaWiki|Book|TimedText)(_talk)?:/i;

// Page parts that are navigation or citations rather than content links.
const NOISE_SELECTOR = [
  'nav', 'header', 'footer', 'aside', 'script', 'style',
  '.navbox', '.vertical-navbox', '.sidebar', '.metadata', '.mw-editsection',
  '.reference', '.mw-references-wrap', '.printfooter', '.catlinks',
].join(', ');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

// Returns an absolute http(s) URL without #fragment, or null if the link should be ignored.
export function normalizeUrl(href, base) {
  let u;
  try {
    u = base ? new URL(href, base) : new URL(href);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  u.hash = '';
  if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
    u.pathname = u.pathname.slice(0, -1);
  }
  if (WIKI_HOST.test(u.hostname)) {
    const title = u.pathname.slice('/wiki/'.length);
    if (!u.pathname.startsWith('/wiki/') || !title) return null;
    if (NON_ARTICLE.test(title)) return null;
  }
  return u.href;
}

export function siteKey(url) {
  return new URL(url).hostname.replace(/^www\./, '');
}

export function labelFromUrl(url) {
  const u = new URL(url);
  const last = safeDecode(u.pathname.split('/').filter(Boolean).pop() || '');
  return (last || u.hostname).replace(/_/g, ' ');
}

// Extracts the page title and the list of unique outgoing links from HTML.
export function parsePage(html, baseUrl) {
  const base = normalizeUrl(baseUrl);
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const heading = doc.querySelector('h1')?.textContent?.trim();
  const title = doc.title?.trim() || heading || labelFromUrl(base);

  const root = doc.querySelector('#mw-content-text, main, article') || doc.body;
  root.querySelectorAll(NOISE_SELECTOR).forEach((el) => el.remove());

  const seen = new Set();
  const links = [];
  for (const a of root.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href');
    if (!href || href.startsWith('#')) continue;
    const url = normalizeUrl(href, base);
    if (url && url !== base && !seen.has(url)) {
      seen.add(url);
      links.push(url);
    }
  }
  return { title, links };
}

async function fetchText(target) {
  const res = await fetch(target);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function fetchHtml(url) {
  const u = new URL(url);
  const attempts = [];
  if (WIKI_HOST.test(u.hostname)) {
    // Wikipedia's REST endpoint sends CORS headers; normal article pages do not.
    attempts.push(`${u.origin}/api/rest_v1/page/html/${u.pathname.slice('/wiki/'.length)}`);
  }
  attempts.push(url, ...CORS_PROXIES.map((make) => make(url)));

  let lastError;
  for (const target of attempts) {
    try {
      return await fetchText(target);
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`could not load (${lastError?.message ?? 'unknown error'})`);
}

export async function getPage(url) {
  const html = await fetchHtml(url);
  return parsePage(html, url);
}

/**
 * Breadth-first crawl from startUrl.
 *
 * - maxDepth: number of link hops to follow; null = no depth limit.
 * - maxPages: how many pages to load (fetch). Infinity = no limit.
 * - maxLinksPerPage: how many links per page are followed (keeps the map readable).
 *   Links to pages already on the map are kept as cross-connections (node.refs).
 * - maxNodes: cap on discovered pages, so the map stays renderable. Infinity = no limit.
 * - sameSiteOnly: only follow links on the same host as startUrl.
 * - Every URL is visited at most once, so loops end naturally.
 *
 * Each discovered page gets a parent (the page that linked to it first). That makes the
 * result a spanning tree, which is what the mind map draws.
 */
export async function crawl({
  startUrl,
  maxDepth = null,
  maxPages = Infinity,
  maxLinksPerPage = 10,
  maxNodes = Infinity,
  sameSiteOnly = true,
  concurrency = 4,
  delayMs = 200,
  load = getPage,
  shouldStop = () => false,
  onProgress = () => {},
}) {
  const start = normalizeUrl(startUrl);
  if (!start) throw new Error('Please enter a valid http(s) address (Wikipedia links must point to an article).');

  const site = siteKey(start);
  const nodes = new Map();
  nodes.set(start, newNode(start, 0, null));

  let frontier = [start];
  let depth = 0;
  let started = 0;  // pages requested so far (counts in-flight loads)
  let fetched = 0;  // pages finished (successful or not)
  let capped = false;
  let nodeCapped = false;
  let stopReason = 'exhausted'; // 'exhausted' | 'depth' | 'pageLimit' | 'nodeLimit' | 'stopped'

  while (frontier.length > 0) {
    if (shouldStop()) { stopReason = 'stopped'; break; }
    if (capped) break;
    if (maxDepth !== null && depth >= maxDepth) { stopReason = 'depth'; break; }

    const current = frontier;
    const next = [];
    let index = 0;

    const worker = async () => {
      while (index < current.length && !shouldStop() && !capped) {
        if (started >= maxPages) { capped = true; break; }
        const url = current[index++];
        const node = nodes.get(url);
        started++;
        try {
          const page = await load(url);
          node.title = page.title || node.title;
          node.fetched = true;
          let considered = 0;
          for (const link of page.links) {
            if (considered >= maxLinksPerPage) break;
            if (sameSiteOnly && siteKey(link) !== site) continue;
            considered++;
            if (nodes.has(link)) {
              // Already on the map: a connection between two pages, not a new branch.
              if (link !== url) node.refs.push(link);
              continue;
            }
            if (nodes.size >= maxNodes) { nodeCapped = true; capped = true; break; }
            nodes.set(link, newNode(link, depth + 1, url));
            node.children.push(link);
            next.push(link);
          }
        } catch (err) {
          node.error = err.message;
        }
        fetched++;
        onProgress({ nodes, fetched, depth, current: url, queued: next.length });
        if (delayMs) await sleep(delayMs);
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, current.length) }, worker));
    frontier = next;
    depth++;
  }

  // The cap can be hit on the last level, when no frontier is left to report it.
  if (capped && stopReason === 'exhausted') stopReason = nodeCapped ? 'nodeLimit' : 'pageLimit';

  return { nodes, fetched, stopReason };
}

function newNode(url, depth, parent) {
  return { url, title: labelFromUrl(url), depth, parent, children: [], refs: [], fetched: false, error: null };
}
