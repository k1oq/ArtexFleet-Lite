---
name: api-recon
description: Invoke this skill when collecting a website's API endpoints, frontend routes, and UI interaction trigger points from an SPA/MPA bundle or live runtime session.
---

# API Recon (Frontend & Runtime API Reconnaissance)

Under an **authorized** engagement, map **backend APIs** (methods, paths, parameters, sample responses), **frontend routes**, and **WS/SSE endpoints**.

## 1. Scope Boundaries & Runtime Assumptions

- **Recon Only**: Map endpoints/routes/parameters; do not run brute-force/SQLi/XSS/destructive writes during recon.
- **Credential-Free Mock Strategy**: Do not ask for or guess real user passwords/OTP/OAuth logins to explore client gates. Copy and adapt `preload.js` / `runtime_harvest.js` to stub client bootstrap/menu/permission responses (empty valid business payloads are expected) so the SPA renders post-login views and fires outbound XHR/fetch/WS requests.
- **Pre-Installed Container Runtime (Linux Debian x64)**:
  - `puppeteer-core` and `ws` are **already pre-installed globally** (`NODE_PATH=/opt/node20/lib/node_modules`) alongside `/usr/bin/chromium` (`PUPPETEER_SKIP_DOWNLOAD=1`). **Never waste turns running `npm ci` / `npm install`.**
  - `scripts/harvest_static.py`, `scripts/spider_mpa.py`, and `scripts/runtime_harvest.js` automatically ignore dead loopback proxy `127.0.0.1:18788` unless overridden in `config.json`.
  - **Context Hygiene**: Never `Read` or `grep` minified bundles `>100 KB` (`index-*.js`) directly into context. Run `OUTDIR/harvest_static.py` first, then run targeted bounded greps (`grep ... | head -20`) on `OUTDIR/js/*.js`.

## 2. Fast Two-Step Workflow

Always copy needed reference scripts from `/app/skills/api-recon/scripts/` into a task work dir `OUTDIR` (e.g. `recon/`) and adapt them cleanly instead of editing or running `scripts/` in place as final.

### Step 1 — Static Bundle or MPA Crawl

- **SPA (Webpack / Vite / React / Vue / Angular)**:
  ```bash
  mkdir -p recon
  cp /app/skills/api-recon/scripts/harvest_static.py recon/
  python3 recon/harvest_static.py <BASE_URL> recon/
  wc -l recon/api_static.txt recon/routes.txt && ls recon/js | wc -l
  ```
  Outputs: `recon/js/*.js`, `recon/api_static.txt`, `recon/routes.txt`, `recon/chunkmap.txt`. On missing chunks or low path counts, tune `publicPath` / regex inside `recon/harvest_static.py` (see `reference.md` Section E).
- **MPA (Server-rendered HTML/forms without chunk manifests)**:
  ```bash
  cp /app/skills/api-recon/scripts/spider_mpa.py recon/
  python3 recon/spider_mpa.py <BASE_URL> recon/ --max 250 --depth 4
  ```
  Produces `forms.txt`, `links.txt`, `api_inline.txt`.

### Step 2 — Dynamic Runtime & UI Trigger Capture

1. **Identify Client Auth Gates** in `recon/js/*.js` (bounded grep; recipes in `reference.md` Section A):
   - **Render gate**: token/cookie/localStorage checked before rendering shell;
   - **Interceptor gate**: status/code field triggering redirect to `/login`;
   - **Content gate**: menu/role/permission endpoint needed to render module routes.
2. **Run Headless Harvester (`runtime_harvest.js`)**:
   ```bash
   cp /app/skills/api-recon/scripts/runtime_harvest.js /app/skills/api-recon/scripts/preload.js recon/
   # Create recon/config.json (schema in reference.md Section B)
   NODE_PATH=/opt/node20/lib/node_modules node recon/runtime_harvest.js recon/config.json
   ```
   Outputs `recon/runtime_api.json` (methods, request/response snippets, WS endpoints/frames via CDP, SSE endpoints) and `recon/api_merged.txt`.
3. **Quick Interactive Fallback (`playwright-cli`)**:
   - When you only need to render a live page, trigger a form/upload button, or dump cookies/network calls quickly without building a stub `config.json`, prefer `playwright-cli -s=i<intent_id> open <url>` (and close immediately after).
4. **If Module Pages Still Render Blank**: follow `reference.md` Section I (`extract_route_map.py` + `build_perm_tree.py`) to synthesize permission stubs and rerun Step 2.

## 3. Parameter Reverse-Engineering & Hand-Off

1. **Bounded Static + Multi-Sample Diff**: inspect payload wrappers around target paths in `recon/js/*.js` (`grep -rhoaE '.{0,120}"/api/[^"]+".{0,200}' recon/js/*.js | head -20`) and compare live request bodies across search/filter/create triggers (recipes in `reference.md` Section J).
2. **Evidence & Asset Persistence**: save discovered service and endpoint paths with `insert_assets`, record verified runtime observations via `record_fact`, and summarize gaps (SSR, WASM/JSVMP, hard backend auth walls) honestly.

## 4. Reference Manual

Detailed templates and edge-case playbooks live in [reference.md](reference.md):
- **A**: Three-gate grep recipes · **B**: `config.json` & dual-stub templates · **C/D**: `preload.js` options
- **E/F/G**: Regex tuning, troubleshooting & hardened SPAs · **I**: Permission-tree scripts · **J**: Parameter reverse-engineering
