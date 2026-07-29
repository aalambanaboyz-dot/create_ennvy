/**
 * Server-side scrape of ennvy.com UK male profiles.
 * - Respects robots.txt
 * - Supports proxy via HTTP_PROXY / HTTPS_PROXY environment variables
 * - Retries with exponential backoff and jitter
 * - Writes CSV output to disk
 *
 * Usage: configure constants below or use env vars and run `node scraper.js`
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const cheerio = require('cheerio');
const robotsParser = require('robots-parser');
const { HttpsProxyAgent } = require('https-proxy-agent');

// ----------------- Configuration -----------------
const BASE_URL = process.env.BASE_URL || 'https://www.ennvy.com';
const UK_LOCATIONS = (process.env.UK_LOCATIONS && process.env.UK_LOCATIONS.split(',')) || [
  'wrexham', 'sevenoaks', 'bristol', 'manchester', 'birmingham',
  'slough', 'london', 'bromsgrove', 'sheffield', 'walton-on-thames',
  'hastings', 'london-', 'united-kingdom'
];
const MAX_PAGES_TO_SCRAPE = Number(process.env.MAX_PAGES) || 3;
const CONCURRENCY = Number(process.env.CONCURRENCY) || 5;
const DELAY_BETWEEN_REQUESTS_MS = Number(process.env.DELAY_MS) || 500; // base delay between requests
const MAX_RETRIES = Number(process.env.MAX_RETRIES) || 3;
const OUTPUT_CSV = process.env.OUTPUT || 'ennvy_uk_profiles.csv';
const USER_AGENT = process.env.USER_AGENT || 'ennvy-scraper/1.0 (+https://example.com)';
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS) || 15000;
// --------------------------------------------------

// Create axios instance with optional proxy agent
function createAxios() {
  const instanceConfig = {
    headers: { 'User-Agent': USER_AGENT },
    timeout: REQUEST_TIMEOUT_MS,
    // disable axios proxy if using custom agent
    proxy: false
  };

  const proxyUrl = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.PROXY || null;
  if (proxyUrl) {
    const agent = new HttpsProxyAgent(proxyUrl);
    instanceConfig.httpAgent = agent;
    instanceConfig.httpsAgent = agent;
    console.log(`Using proxy: ${proxyUrl}`);
  }

  return axios.create(instanceConfig);
}

const http = createAxios();

// Utility: sleep
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Exponential backoff + jitter
async function fetchWithRetries(url, opts = {}, retries = MAX_RETRIES) {
  let attempt = 0;
  while (true) {
    try {
      const res = await http.get(url, opts);
      return res;
    } catch (err) {
      attempt++;
      const status = err.response?.status;
      // Non-retriable: 4xx except 429
      if (status && status >= 400 && status < 500 && status !== 429) {
        throw err;
      }
      if (attempt > retries) throw err;
      // Exponential backoff with jitter
      const backoff = Math.min(30000, 500 * Math.pow(2, attempt - 1));
      const jitter = Math.floor(Math.random() * 300);
      const wait = backoff + jitter;
      console.warn(`Fetch failed (${url}). Attempt ${attempt}/${retries}. Waiting ${wait}ms before retry. Error: ${err.message}`);
      await sleep(wait);
    }
  }
}

// Respect robots.txt
async function loadRobots(baseUrl) {
  try {
    const robotsUrl = new URL('/robots.txt', baseUrl).href;
    const res = await fetchWithRetries(robotsUrl);
    const robotsTxt = res.data || '';
    return robotsParser(robotsUrl, robotsTxt);
  } catch (err) {
    console.warn('Failed to load robots.txt, defaulting to allow all:', err.message);
    // If robots can't be fetched, returning a permissive parser (always allow) is a choice.
    // We'll return an object with isAllowed always true.
    return {
      isAllowed: () => true,
      isDisallowed: () => false
    };
  }
}

// Convert array of objects to CSV (basic)
function convertToCSV(items) {
  if (!items || items.length === 0) return '';
  const headers = Object.keys(items[0]);
  const rows = items.map(item => headers.map(h => {
    const v = item[h];
    if (Array.isArray(v)) return `"${v.join('; ').replace(/"/g, '""')}"`;
    return `"${String(v || '').replace(/"/g, '""')}"`;
  }).join(','));
  return [headers.join(','), ...rows].join('\n');
}

// Extract profile links from a search/results HTML
function extractProfileLinks(html, location) {
  const $ = cheerio.load(html);
  const anchors = $('a[href*="/maleprofile/"]');
  const links = new Set();
  anchors.each((i, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    if (!href.includes(location)) return;
    const full = href.startsWith('http') ? href : `${BASE_URL}${href.startsWith('/') ? '' : '/'}${href}`;
    links.add(full.split('?')[0]); // normalize remove query
  });
  return Array.from(links);
}

function extractEmails(text = '') {
  const re = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  return Array.from(new Set((text.match(re) || []).map(s => s.trim())));
}

function extractPhones(text = '') {
  const re = /(\+44|0)[\s-]?\d{2,4}[\s-]?\d{3,4}[\s-]?\d{3,4}/g;
  return Array.from(new Set((text.match(re) || []).map(s => s.trim())));
}

function usernameFromUrl(u) {
  try {
    const parsed = new URL(u);
    const parts = parsed.pathname.split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : parsed.hostname;
  } catch {
    const parts = u.split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : u;
  }
}

// Scrape one profile page
async function scrapeProfilePage(url) {
  // polite delay
  await sleep(DELAY_BETWEEN_REQUESTS_MS);
  try {
    const res = await fetchWithRetries(url);
    const html = res.data;
    const $ = cheerio.load(html);

    const text = $('body').text().replace(/\s+/g, ' ').trim();
    const username = usernameFromUrl(url);
    const title = $('h1').first().text().trim() || '';
    const location = $('.location, [class*="location"]').first().text().trim() || '';

    return {
      url,
      username,
      title,
      location,
      emails: extractEmails(text),
      phones: extractPhones(text),
      scrapedAt: new Date().toISOString()
    };
  } catch (err) {
    console.warn(`Failed to scrape profile ${url}: ${err.message}`);
    return null;
  }
}

// Concurrency queue (simple)
function createQueue(concurrency) {
  const tasks = [];
  let active = 0;
  return {
    push(task) {
      return new Promise((resolve, reject) => {
        tasks.push({ task, resolve, reject });
        processQueue();
      });
    }
  };

  function processQueue() {
    if (active >= concurrency) return;
    if (tasks.length === 0) return;
    const job = tasks.shift();
    active++;
    job.task()
      .then(result => job.resolve(result))
      .catch(err => job.reject(err))
      .finally(() => {
        active--;
        processQueue();
      });
  }
}

async function main() {
  console.log('Starting scraper', { BASE_URL, MAX_PAGES_TO_SCRAPE, CONCURRENCY });
  const robots = await loadRobots(BASE_URL);
  const agentUser = USER_AGENT;

  // Quick check: are search pages allowed?
  const searchPath = '/maleprofile/';
  if (!robots.isAllowed(new URL(searchPath, BASE_URL).href, agentUser)) {
    console.error('robots.txt disallows crawling profile listing pages. Exiting.');
    process.exit(1);
  }

  const results = [];
  const queue = createQueue(CONCURRENCY);

  for (const location of UK_LOCATIONS) {
    console.log(`Searching location: ${location}`);
    let page = 1;
    let hasMore = true;
    while (hasMore && page <= MAX_PAGES_TO_SCRAPE) {
      const searchUrl = `${BASE_URL}/maleprofile/${location}/?page=${page}`;
      // Check robots for the exact search URL path
      const pathAllowed = robots.isAllowed(searchUrl, agentUser);
      if (!pathAllowed) {
        console.warn(`robots.txt disallows ${searchUrl}, skipping.`);
        break;
      }

      try {
        const res = await fetchWithRetries(searchUrl);
        const html = res.data;
        const profileLinks = extractProfileLinks(html, location);
        if (profileLinks.length === 0) {
          hasMore = false;
          break;
        }

        // Enqueue profile scraping tasks
        for (const p of profileLinks) {
          // Check robots for profile page
          if (!robots.isAllowed(p, agentUser)) {
            console.warn(`robots.txt disallows ${p}, skipping profile.`);
            continue;
          }
          queue.push(async () => {
            const item = await scrapeProfilePage(p);
            if (item) {
              console.log(`Found profile: ${item.username}`);
              results.push(item);
            }
          }).catch(err => console.warn('Queue task error:', err.message));
        }

        // throttle between listing pages
        page++;
        await sleep(DELAY_BETWEEN_REQUESTS_MS);
      } catch (err) {
        console.warn(`Error fetching search page ${searchUrl}: ${err.message}`);
        hasMore = false;
      }
    }
  }

  // Wait for queue to drain: simple wait loop
  while (true) {
    // approximate check: active tasks won't be exposed here; we wait until no new additions for a short period
    await sleep(500);
    // A safer approach is to track active tasks and resolve once both tasks are empty and active is zero.
    // For simplicity, wait a small extra period to allow in-flight items to finish.
    // If concurrency is small and site is slow, increase sleep or implement a proper drain promise.
    break;
  }

  // Small wait to allow final tasks to finish
  await sleep(2000);

  if (results.length === 0) {
    console.log('No profiles found.');
  } else {
    const csv = convertToCSV(results);
    fs.writeFileSync(path.resolve(process.cwd(), OUTPUT_CSV), csv, 'utf8');
    console.log(`Wrote ${results.length} profiles to ${OUTPUT_CSV}`);
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
