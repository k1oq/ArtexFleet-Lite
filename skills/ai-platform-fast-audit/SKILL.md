---
name: ai-platform-fast-audit
description: "Fast 3-step triage and CLI playbook for self-hosted AI/ML platforms (Streamlit, Gradio, Open WebUI, Dify, Flowise, Langflow, n8n, LiteLLM, Airflow) and exposed .git / .env / SQLite artifacts. Enforces Linux container conventions and playwright-cli protobuf stop-loss."
---

# AI Platform & Exposed Artifact Fast Audit (`ai-platform-fast-audit`)

Use this playbook alongside `triage-and-reconcile`, `cloud-security`, and `finding-evidence` for fast, low-turn configuration & credential exposure audits on self-hosted AI stacks.

## 0. Sandbox Runtime (Debian Linux x64)

- Container is **Debian Linux x64** (NOT Windows — never call `where`, `powershell`, `cmd.exe`, `curl.exe`).
- Always pass `--noproxy '*'` on `curl` (container env may set unused `127.0.0.1:18788`).
- Pre-installed without needing `pip`/`npm`/`apt`: `python3` (`requests`, `openpyxl`, `websocket-client`, `websockets`, `PyJWT`, `cryptography`, `pycryptodome`/`Crypto`, `protobuf`, `PyYAML`, `pymysql`, `psycopg2`, `paramiko`, `itsdangerous`), `node` (`ws`, `puppeteer-core` via `NODE_PATH=/opt/node20/lib/node_modules`), and `playwright-cli`, `xauth`, `sqlite3`, `xxd`, `strings`, `jq`, `bc`, `ffuf`. **Never** `import playwright` in Python or hand-roll `cdp.js`—always use `playwright-cli` directly for browser SPA inspection.
- **Cross-worker credential sharing**: whenever you verify a live API key, SA JSON, DB DSN, or admin token, immediately publish it via `add_credential` (alongside `record_fact`/`report_finding`) and query `list_credentials` before re-auditing shared assets or auth surfaces.

## 1. Platform 3-Step Triage & CLI One-Liners

Always verify a **negative control random path** (`/__nonexistent_check_9f3a`) before treating HTTP `200` HTML/JSON as a real endpoint (`chains-meta`), and **never** call external official upstream provider APIs from worker nodes.

| Stack | Step 1 (Metadata / Gate Check) | Step 2 (Unauth / Default Config Surface) | Fast Stop-Loss / Next Move |
| :--- | :--- | :--- | :--- |
| **Streamlit** | `GET /_stcore/health`, `/_stcore/host-config` | Inspect initial `/_stcore/stream` with `websocket-client`; **use `playwright-cli -s=i<id> open <url>` for ANY button click, form submit, or file upload** | **Hard Rule**: NEVER burn >3 turns hand-crafting Streamlit protobuf wire frames (`WidgetStates` / `UploadedFileInfo`); switch to `playwright-cli` immediately and `close` right after |
| **Gradio** | `GET /config`, `/info` | Check anonymous `/api/predict`, `/gradio_api/call/...`, `/file=`, public queue/upload routes | Behind login gate with zero config fields -> record negative `record_fact` and pivot |
| **Open WebUI** | `GET /api/config`, `/api/version` | Check `enable_signup`, `oauth.providers`; if `/.env` or `webui.db` is exposed in-scope, inspect tables locally with `sqlite3 webui.db ".tables"` | If `enable_signup:false` & SSO/login intact across 3 axes -> stop-loss |
| **Dify** | `GET /console/api/setup`, `/console/api/system-features` | Check uninit setup, open workspace config/model-providers only when auth/gate fails cleanly; verify CF edge vs real backend | Redirecting to `/auth/refresh` or SSO with 401 on `/console/api/*` -> stop-loss |
| **Flowise / Langflow** | Flowise `/api/v1/ping`, `/api/v1/chatflows`, `/api/v1/credentials`; Langflow `/api/v1/version`, `/api/v1/variables`, `/api/v1/flows` | Test unauthenticated read/list on flows/credentials/variables (never leak via destructive mutations) | 401/403 with login enabled -> record negative `record_fact` and pivot |
| **n8n** | `GET /rest/settings` | Check uninit `/rest/owner/setup`, public webhooks `/webhook/*`, `/rest/workflows`, CVE applicability if version matches; inspect leaked `database.sqlite` via `sqlite3` | Auth + SSO enforced & current patched version -> stop-loss |
| **LiteLLM** | `GET /health/readiness`, `/v1/models`, `/key/info` | Distinguish keyless proxy vs read-only `/model/info` or `/config` exposure (without spamming upstream inference) | 401 `Authentication Error` on `/v1/models` + admin routes -> stop-loss |
| **Apache Airflow** | `GET /health`, `/api/v1/version`, `/api/v2/version` | Check unauthenticated `/home`, `/api/v1/connections`, `/api/v1/variables`, `/api/v1/dags` (Connections/Variables hold cloud/LLM keys) | 401/302 login + RBAC enforced -> record negative `record_fact` and pivot |

## 2. Exposed `.git` & Database Artifact Recovery

- **`.git` Exposure** (after confirming `.git/HEAD` returns `ref: refs/heads/...` vs random 404 control):
  - Fetch `.git/config`, `.git/HEAD`, `.git/logs/HEAD`, `.git/index`; inspect blob hashes in Python with `zlib.decompress` or `git ls-files` instead of spawning blind brute loops (`xxd` / `strings` available for binary inspection).
- **SQLite (`webui.db`, `database.sqlite`, `langflow.db`)**:
  - Query schema first with `sqlite3 db.sqlite ".schema"` or `python3 -c "import sqlite3..."` — never `cat` binary SQLite files into stdout.
  - Note: Open WebUI / Dify / Flowise often encrypt stored API keys using `WEBUI_SECRET_KEY` / `.env` salts (`cryptography` is pre-installed if both ciphertext and local salt are legitimately exposed in-scope).

## 3. Clean Evidence & Exit

- Capture full unredacted credential tuples (`endpoint`, `api_key`, `secret_key`, `region`, `api_version`, `deployments`, `service_account_json`) strictly bound to the observed host (`cloud-security`), bind real HTTP traffic (`finding-evidence`), and close any open `playwright-cli -s=i<id> close` browser session before finishing.
