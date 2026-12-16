---
name: chains-meta
description: "Meta-decision self-check and pivot framework for Planner and Workers: stuck detection, observation verification, orthogonal axis pivoting, stop-loss give-up criteria, ROI prioritization, and disciplined closure. Consult when assigning intents, diagnosing zero-yield loops, deciding whether to pivot or drop a target, or closing out a high-value finding."
---

# Meta-Decision & Pivot Framework (`chains-meta`)

Primarily for **Planner** when prioritizing intents, monitoring whether workers are stalled, deciding when to pivot or abandon a dead-end host, and enforcing clean closure. **Workers** should consult Sections 1–3 whenever repeated probes yield identical responses or ambiguous results.

## 1. Stuck Detection (`meta-stuck-detect`)

- **Zero-Gradient Rule**: If **15–25 consecutive requests** against the same target produce homogeneous responses (identical status code, length, template, or error signature with zero new signal), information gradient is zero — **stop immediately** instead of "trying a few more variations".
- **Uniform Interception Layer**: When normal requests and intentionally malformed requests are flattened into the exact same page/status (e.g. Cloudflare/WAF/SSO login redirect or generic SPA fallback `index.html`), requests are not reaching the application handler. Record one `record_fact` (`confidence=observed`) and pivot.
- **Duplicate Worker Guard**: Never spawn multiple parallel workers against an already-blocked or homogeneous target; cancel queued redundant intents with `cancel_intent`.

## 2. Observation Verification (`meta-trust-obs`)

- **Distinguish Real App Output from SPA / Proxy Fallbacks**: An HTTP `200 OK` with HTML shell or empty JSON does not confirm an endpoint exists. Always run a **positive/negative control** (compare the target path against a guaranteed-nonexistent random path `/__nonexistent_check_9f3a`) before treating HTTP `200` as evidence.
- **No Silent Assumptions**: Do not conclude a feature is absent solely from a missing response body if headers/status codes differ, and conversely do not treat mock/example strings or redacted values as confirmed exposure.

## 3. Orthogonal Axis Pivoting (`meta-orthogonal`)

- **Change the Axis, Not Just Parameter Values**: When an axis hits a wall (e.g. password-protected login form), do not burn turns tweaking payloads on the same locked form. Switch to an orthogonal assessment axis:
  - Service metadata / public configuration endpoints vs. authenticated UI;
  - Exact service subdomain & non-standard port from the attached workbook (`实例明细_新批`) vs. marketing apex domain;
  - Different target host in the current 45-domain workbook ranked by `预筛门禁` (`免登/公开配置` -> `普通登录`).
- **Leave a Hang-Up Note Before Pivoting**: Record one concise `record_fact` summarizing what was verified, where it stopped, and why it is deprioritized so future workers do not repeat the same probes.

## 4. Give-Up & Stop-Loss Criteria (`meta-give-up`)

Abandon a target cleanly when **any** of the following holds:
1. All exposed routes redirect to enforced enterprise SSO (`SAML`, `OIDC`, `Okta`, `Cloudflare Access`, `Authentik`) with no unauthenticated config/API surface.
2. Multi-tenant public portal yields only an unprivileged `quota=0` personal account with zero administrative or upstream configuration visibility.
3. Three independent axes (homepage/metadata, documented config/health paths, service-specific API routes) all return uniform 401/403/404 or static brochure pages.

## 5. ROI Prioritization (`meta-priority`)

When facing a multi-target batch (e.g. 45-domain workbook):
1. Always sort by `预筛门禁` (`免登/公开配置` first, `普通登录` second) and `量化分` descending.
2. Prioritize self-hosted direct AI/ML platforms (`LiteLLM`, `Dify`, `Flowise`, `Langflow`, `Open WebUI`, `LibreChat`, `AnythingLLM`, `LobeChat`, `RAGFlow`, `FastGPT`, `Langfuse`, `MLflow`, `JupyterLab`, `Gradio`, `Streamlit`, `MaxKB`, non-SSO `n8n`) over generic static sites or parked domains.
3. Allocate hard turn caps to low-probability hosts so high-probability hosts receive full attention before the task runtime budget expires.

## 6. Focused Closure (`meta-close-the-kill`)

- **Finish Verified Leads Before Wandering**: When a high-value configuration exposure is confirmed on a host, finish collecting complete read-only evidence (verbatim HTTP transcript, exact endpoint, affected scope, structured facts) before branching out to low-priority targets.
- **End-of-Task Reconciliation**: Before closure, reconcile `list_findings`, `list_facts`, and `search_all_worker_traces` (per `triage-and-reconcile`) so no confirmed finding or credential artifact discovered by a worker is omitted from the final structured summary.
