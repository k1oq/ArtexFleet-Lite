---
name: cloud-security
description: "Read-only cloud configuration and credential exposure governance for authorized assessments covering AWS (Bedrock/IAM), Azure (OpenAI/AI Foundry/Cognitive), GCP (Vertex AI/Service Accounts), Kubernetes, and CI/CD config surfaces. Enforces strict non-destructive read-only boundaries, exact provider/endpoint pairing, anti-mock filtering, and delegating live upstream credential verification to the master controller."
---

# Cloud Configuration & Credential Exposure Governance (`cloud-security`)

Use this skill whenever an in-scope assessment uncovers cloud-provider configuration files, environment dumps, AI platform backend settings, Kubernetes/CI manifests, or suspected cloud/LLM credentials.

## 1. Strict Read-Only & Scope Discipline

- **Non-Destructive Only**: Never create, modify, or delete cloud roles, users, access keys, trust policies, snapshots, or persistence mechanisms. Stay strictly within authorized `task_scope` and read-only configuration evidence collection.
- **Delegate Live Upstream Verification to Master**: Do **not** call official upstream cloud or LLM APIs (AWS STS/Bedrock, Azure OpenAI/Foundry, GCP/Vertex, OpenAI, Anthropic, Gemini, OpenRouter) directly from worker sandboxes, and do **not** spend turns installing heavy cloud CLIs (`aws`, `az`, `gcloud`, `kubectl`, `boto3` are intentionally omitted from the lightweight worker container).
- **Evidence First**: Capture verbatim read-only evidence from the in-scope application/config response (`record_fact` / `report_finding`), preserving exact pairing metadata so the master controller's centralized verifier can classify accurately.

## 2. Cloud & AI Provider Recognition Matrix

When inspecting exposed runtime configs, `.env` files, workflow/channel configs, or application settings, collect **complete paired fields** (never drop the companion secret, region, endpoint, or api-version):

| Provider Family | Key / Artifact Pattern | Required Companion Context to Capture |
| :--- | :--- | :--- |
| **AWS / Bedrock** | `AKIA[0-9A-Z]{16}` (long-term), `ASIA[0-9A-Z]{16}` (STS temporary), `ABSK...` (Bedrock API key) | Exact `AWS_SECRET_ACCESS_KEY` (40 chars), `AWS_SESSION_TOKEN` (for `ASIA*`), `AWS_REGION` / `AWS_DEFAULT_REGION` (e.g. `us-east-1`, `us-west-2`), model IDs if present |
| **Azure OpenAI / AI Foundry** | 32-hex / Azure API key (`api-key` header or `AZURE_OPENAI_API_KEY`) | Exact endpoint host (prefer `*.cognitiveservices.azure.com` or `*.services.ai.azure.com` when both old `*.openai.azure.com` and new endpoints exist), deployment name(s), `api-version` |
| **Azure Claude** | Foundry/Anthropic endpoint key | Exact `.../anthropic/v1/messages` or `services.ai.azure.com` base URL + model/deployment name |
| **GCP / Vertex AI** | Service Account JSON (`"type": "service_account"`, `private_key`, `client_email`, `project_id`) or `AQ.Ab8R...` Express key | Complete valid JSON object (do not truncate `private_key`), `project_id`, `location`/`region` |
| **Container / K8s / CI Config** | `kubeconfig`, mounted `serviceaccount/token`, CI/CD `.env` / pipeline vars | Identify whether any **upstream AI/cloud provider keys** are embedded inside application secrets/configmaps; do not report isolated internal cluster tokens as LLM keys |

## 3. Mandatory Anti-False-Positive Checks

Before recording a cloud credential finding, reject all of the following:
1. **SDK / Documentation / Example Fixtures**: Reject `AKIAIOSFODNN7EXAMPLE`, `wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY`, `AKIA1111...`, `AKIA2222...`, `AKIAABCD...`, or strings extracted from `botocore/data/.../examples-1.json`, `docs/`, `README`, or test fixtures.
2. **S3 Presigned URLs**: A standalone `X-Amz-Credential=AKIA...` inside a public S3 presigned asset URL without a paired `AWS_SECRET_ACCESS_KEY` is not an actionable API credential.
3. **Redacted / Masked UI Echoes**: Reject masked values (`****`, `••••`, `sk-...xxxx`, `<REDACTED>`) unless the unredacted secret was genuinely observed in an in-scope response.
4. **Cross-Host Mis-Pairing**: Never pair an Azure key from host A with an Azure endpoint URL from host B. Every endpoint + key + region/deployment tuple must come from the same verified source record.

## 4. Structured Recording & Hand-Off

- Store each verified in-scope cloud configuration exposure with `record_fact` (including the exact source URL/file and complete unpaired-free metadata) and elevate genuine exposures via `report_finding` per `finding-evidence`.
- During end-of-task reconciliation (`triage-and-reconcile`), include every verified, unredacted cloud/AI provider credential tuple in the final `artex-creds` JSON block with accurate `provider`, `endpoint`, `api_key`, `secret_key`, `region`, `api_version`, `deployments`, and `service_account_json` fields so the master vault ingests and probes them cleanly without loss.
