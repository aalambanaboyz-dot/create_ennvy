# ennvy-uk-scraper

Server-side Node.js scraper to collect male profiles from ennvy.com (UK locations). This version respects robots.txt, supports HTTP(S) proxies, and includes retries with exponential backoff.

Important: scraping personal data and/or the site may be subject to legal, privacy, and terms-of-service restrictions. Do not run this against sites you do not have permission to crawl.

## Setup

1. Install dependencies
   ```
   npm install
   ```

2. Configure (environment variables or edit constants in `scraper.js`):
   - BASE_URL (default https://www.ennvy.com)
   - UK_LOCATIONS (comma-separated)
   - MAX_PAGES (default 3)
   - CONCURRENCY (default 5)
   - DELAY_MS (base delay between requests)
   - MAX_RETRIES (default 3)
   - OUTPUT (CSV filename)
   - USER_AGENT (default `ennvy-scraper/1.0`)
   - REQUEST_TIMEOUT_MS (timeout for HTTP requests)
   - HTTP_PROXY / HTTPS_PROXY / PROXY (optional proxy URL)

3. Run
   ```
   node scraper.js
   ```

CSV output will be written to `ennvy_uk_profiles.csv` (or the file set in OUTPUT env var).

## Proxy example
```
HTTPS_PROXY="http://127.0.0.1:8080" node scraper.js
```

## Notes & limitations
- robots.txt is checked and enforced for listing and profile URLs. If robots disallow crawling, the script will stop or skip the disallowed pages.
- The script uses retries for transient errors (5xx, network timeouts, 429). For more robust scale, add rate limit handling per-site headers.
- CORS is irrelevant on the server side, but some sites block requests by IP or require javascript — pages depending on client-side rendering won't be fully scraped by this approach. For JS-rendered pages use a headless browser (Puppeteer) instead.
- Consider adding exponential backoff on 429 responses, politeness delays per domain, and a crawler identification page/contact info in your UA string.
