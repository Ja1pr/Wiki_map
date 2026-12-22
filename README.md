# Wiki Map

Paste a link, and the app follows the links on that page (and the pages they lead to),
then draws the result as an interactive mind map.

Runs entirely in the browser, so it can be published with GitHub Pages.

Url:
[https://ja1pr.github.io/Wiki_map/]

## Usage

1. Paste a page address (Wikipedia or any other site).
2. Choose how far to follow links:
   - **Limit depth** on: follow N link hops from the start page (depth 0 = start page only).
   - **Limit depth** off: keep following links until no new pages are found, or the page limit is reached.
3. **Links per page** (default 10) is how many new links each page adds to the map. This keeps the map readable;
   Wikipedia articles have hundreds of links.
4. **Max pages** (default 40) is how many pages are loaded. Raise it with care: large maps take time.
5. **Same site only** (on by default) keeps the crawl on the start page's host.
6. Press **Start**. The map grows while pages load. **Stop** ends the crawl and keeps what was found.

Each URL is visited at most once, so loops end on their own.

In the map: click a circle to collapse/expand its branch, click a title to open the page,
scroll to zoom, drag to pan.

## How pages are loaded

- Wikipedia articles are read through Wikipedia's REST API, which allows browser access.
- Other sites are first tried directly, then through public CORS proxies
  (`CORS_PROXIES` in `crawler.js`). Most sites do not allow direct browser access,
  so these proxies are usually needed. They are third-party services and may be slow,
  rate-limited or unavailable. Edit the list to change them.

## Project files

- `index.html`: page layout (loads D3 from a CDN).
- `crawler.js`: fetching, link extraction and the crawl (breadth-first, with depth and page limits).
- `app.js`: form handling, live progress and the mind map.
- `style.css`: styling.

## Publishing on GitHub Pages

Repository **Settings → Pages → Build and deployment → Source: Deploy from a branch**,
branch `main`, folder `/ (root)`. The site is then served at `https://<user>.github.io/Wiki_map/`.

## Running locally

Open `index.html` through a local server (for example `python -m http.server` in this folder),
because browsers block ES modules opened directly from disk.
