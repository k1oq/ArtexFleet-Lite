---
name: triage-and-reconcile
description: "Invoke during multi-target scope assessments, AI/ML platform configuration audits, mid-task pruning, or end-of-task inventory reconciliation in ARTEX. Enforces three-tier target triage with hard stop-loss budgets on SSO/zero-trust walls, pre-filters mock/placeholder/redacted credential noise before reporting, forbids worker-side external probing of official provider APIs, and requires full cross-worker trace reconciliation (node_detail + search_all_worker_traces) with non-empty structured closure."
---

# Target Triage, Anti-Mock Filtering & Cross-Worker Reconciliation

Use this governance skill alongside `finding-evidence` whenever executing workbook-scoped assessments or summarizing verified configuration exposures. Nothing here overrides `task_scope` boundaries, `intercept`/`guard` authorization, or target safety rules.

## 0. Sandbox Runtime Quick Reference

- **OS**: **Linux Debian x64 container** (NOT Windows — never run `where`, `powershell`, `cmd.exe`, or `curl.exe`; use `which`/`command -v`, `bash`, `curl --noproxy '*'`, `python3`).
- **Pre-installed Python (`python3`)**: `requests`, `openpyxl`, `websocket-client`, `websockets`, `PyJWT` (`import jwt`), `cryptography`, `pycryptodome` (`import Crypto`), `protobuf`, `PyYAML`, `pymysql`, `psycopg2`, `paramiko`, `itsdangerous`. **Node (`NODE_PATH=/opt/node20/lib/node_modules`)**: `ws`, `puppeteer-core`.
- **Pre-installed CLIs**: `playwright-cli`, `xauth`, `ffuf` (`/opt/wordlists/api.txt`), `httpx`, `nuclei`, `jq`, `xxd`, `strings`, `sqlite3`, `bc`, `nmap`. **Do NOT waste turns running `pip install`, `npm install`, or `apt install` for these.**
- **Strict browser & API tool hygiene**:
  - **NEVER** `import playwright` in Python or hand-roll `cdp.js` — always invoke `playwright-cli` directly for Chromium automation.
  - **`list_assets`**: ALWAYS pass a non-empty `dsl` query (e.g. `type=service` or `host!=""`), or use `list_untested_assets`; NEVER pass empty `dsl: ""`.
  - **`kb_get`**: NEVER guess `slug` names — ONLY pass an exact `slug` returned by `kb_search` or `kb_list` in the current run.
  - **`add_credential` / `list_credentials`**: Whenever a credential, token, SA JSON, or DSN is verified, call `add_credential`; check `list_credentials` before duplicating auth brute-force or pivot checks.

## 1. Three-Tier Target Triage & Hard Stop-Loss Budgets
- **Planner `cancel_intent` stop-loss**: When operating as Planner, proactively call `cancel_intent` to prune any `queued` / pending intents whose host or shared gateway hits 2 consecutive SSO/403/timeout failures or is already covered by a completed sibling audit, rather than letting stale intents pile up into failed/exhausted backlogs.

Allocate worker turns strictly by genuine configuration-exposure probability instead of spreading effort evenly across dead ends:

- **Tier 1 — Primary Budget (Direct Self-Hosted AI / ML Platforms)**
  - Prioritize dedicated service hosts and ports listed in the attached workbook (`Top20新资产`, `实例明细_新批`) running direct upstream-configured platforms: `LiteLLM`, `Dify`, `Flowise`, `Langflow`, `Open WebUI`, `LibreChat`, `AnythingLLM`, `LobeChat`, `RAGFlow`, `FastGPT`, `Langfuse`, `MLflow`, `JupyterLab`, `Gradio`, `Streamlit`, `MaxKB`, non-SSO `n8n`, or administrative/debug surfaces exposing runtime configuration.
  - Test the exact service subdomain/port first before probing sibling subdomains; do not waste turns crawling static marketing root pages.

- **Tier 2 — Hard ≤3-Step Fast Check & Immediate Stop-Loss**
  - **Enterprise SSO / Zero-Trust Gates** (`SAML`, `OIDC`, `sso_enforced=true`, `Okta`, `Cloudflare Access`, `Authentik`, `Authelia`): perform at most a lightweight unauthenticated metadata/version check. If all functional routes are gated behind SSO, record **one** concise negative `record_fact` (`confidence=observed`) and **stop immediately**. Never spawn parallel follow-up workers against the same locked SSO host; cancel queued duplicate intents with `cancel_intent`.
  - **Public Multi-Tenant Wrapper / Reseller Portals**: if open registration yields only a `quota=0` trial user account or personal tenant `sk-` token with zero administrative/upstream channel visibility, record a negative `record_fact` and pivot immediately.

- **Tier 3 — Zero-Budget Immediate Skip (0 Worker Retries)**
  - Parked/suspended domains, default `nginx`/`Apache` welcome pages, pure brochure websites, hosts outside `task_scope`, and Mainland China targets (`.cn`, Mainland China IPs, or `ICP备` / `公网安备` filings; HK/MO/TW and overseas remain in scope).
  - **Anti-Wheel-Reinvention**: never spend turns authoring local validation frameworks, mock test harnesses, or placeholder `SKILL.md` files inside the task workspace.

## 2. Anti-Mock, Placeholder & Low-Signal Pre-Filter Checklist

Before calling `report_finding` or elevating any credential/configuration candidate, run every item through these five filters:

1. **Reject Documentation, SDK & Test Fixtures**
   - Exclude example values from READMEs, OpenAPI/Swagger schemas, `.env.example`, unit tests, or frontend demo presets (e.g., `YOUR_API_KEY`, `AKIAIOSFODNN7EXAMPLE`, `sk-xxxx`, `sk-123456...`, repeated character runs, sequential patterns, or tokens containing `mock`, `demo`, `test`, `dummy`, `example`, `placeholder`, `changeme`).
2. **Reject Masked or Truncated UI Previews — Never Self-Redact**
   - Strings containing `...`, `***`, `••••`, or middle-ellipsis redaction are UI masks, **not** usable credentials; do not submit masked previews as confirmed credential findings.
   - Conversely, when recording a genuine full value from an authorized finding, **never** mask, abbreviate, or truncate any part of the key, secret, endpoint, or JSON payload.
3. **Do Not Equate Generic Wrapper Tokens with Core Official Credentials**
   - Self-registered third-party relay user keys (`generic_sk`), `quota=0` trial tokens, and keyless demo chat endpoints are secondary observations only. Never treat them as satisfying core official-provider goals (`AWS Bedrock`, `Anthropic`, `OpenAI`, `Azure OpenAI / Foundry`, `Azure Claude`, `Google AI Studio`, `Vertex AI`, `OpenRouter`).
4. **Strict Same-Host Tuple Binding**
   - Bind every configuration tuple strictly to the host where it was observed: keep `endpoint / base_url`, `api_key / secret_key`, `region`, `api_version`, `auth_header`, `deployments`, or `service_account_json` paired accurately. Never cross-pair Host A's endpoint with Host B's key.
5. **No Worker-Side External Probing of Official Provider APIs**
   - Workers must **not** send external validation or model-probing requests from the node to official provider endpoints (`api.openai.com`, `api.anthropic.com`, `*.azure.com`, AWS Bedrock endpoints, `googleapis.com`, `openrouter.ai`, `open.bigmodel.cn`, `api.moonshot.*`, `api.deepseek.com`). Record the complete unredacted tuple and provenance; central post-task verification handles live tier grading safely.

## 3. Cross-Worker Trace Reconciliation & Non-Empty Closure Protocol

Prevent discoveries from being stranded in worker transcripts or lost at task completion:

- **Worker Immediate Persistence Rule**
  - As soon as a worker observes a genuine unredacted provider tuple or confirmed configuration exposure, call `report_finding` (or `record_fact` with `provenance=recorded_activity` and `provenance_activity_id`) in the same turn with all companion fields (`endpoint`, `region`, `api_version`, `deployments`, full `service_account_json`). Never leave real findings solely in raw shell stdout.

- **MainAgent / Planner Full-Depth Inventory Sequence**
  - During mid-task key audits or `running -> done` read-only harvest turns, **never** rely on top-level `list_findings` titles/summaries alone:
    1. Call `list_findings` and `list_facts` (paginate through all pages).
    2. Call `node_detail` on every credential-bearing finding and fact ID to inspect full unredacted payloads.
    3. Call `search_all_worker_traces` (searching provider prefixes such as `sk-ant-`, `sk-proj-`, `sk-or-v1-`, `AKIA`, `ABSK`, `AIzaSy`, `JQQJ99`, `cognitiveservices.azure.com`, `services.ai.azure.com`, `openai.azure.com`, `private_key`, `id_token_email`, `antigravity-oauth-token`, `auth_mode`, `rt.1.`, `claudeAiOauth`, `sk-ant-ort`, `oauth_creds.json`) and `get_worker_trace` on matching worker intents to rescue any valid item not yet promoted by a worker.

- **Mandatory Non-Empty Structured Closure**
  - Never terminate an inventory or closure turn with an empty response (`无文字总结`).
  - If genuine items exist (after excluding Section 2 mocks/masks): output a clean per-provider Markdown table with complete unredacted fields + source asset, followed by a valid ```` ```artex-creds ```` JSON block.
  - If zero genuine official/usable items were found across all findings, facts, and worker traces: explicitly state that full trace reconciliation completed with `0` real credentials harvested and return an empty ```` ```artex-creds ```` JSON structure (`[]` arrays).
