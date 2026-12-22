# Artex Probe Service

独立、轻量、**纯内存零落盘**的多厂商 AI API 凭据实时验活微服务。  
与 ArtexFleet 主控共用同一份核心验活策略引擎：改一次策略、2 秒热重启，双方立即同步生效，且完全不依赖 ArtexFleet 主控数据库或 ARTEX 子机。

---

## 核心特性

- **零第三方运行时依赖**：仅使用 Node.js 22+/24+ 原生模块，内存占用 ~30MB。
- **零落盘、零明文日志**：所有待验活 Key 仅在本次请求内存中流转，绝不写入数据库、磁盘文件或系统日志（日志仅记录聚合条数与耗时）。
- **自动识别 10+ 厂商**：
  - OpenAI（`sk-proj-...` / `sk-svcacct-...` / `sk-admin-...` 含赠金审计）
  - Anthropic Claude（`sk-ant-...`）
  - Google AI Studio / Gemini（`AIza...`）
  - Google Vertex AI（完整 Service Account JSON 或 `AQ.Ab8...` Express Key）
  - Azure OpenAI & Azure Claude（`https://<resource>|key[|apiVersion]`）
  - AWS Bedrock（`ABSK...|region` 或 `AKIA...|SECRET|region`）
  - OpenRouter（`sk-or-v1-...`）
  - xAI（`xai-...`）：零消费 `/v1/api-key` + `/v1/models`（含 `grok-imagine-video`）+ `grok-4.7` / `grok-4.5` 对话余额实测
  - 智谱 Zhipu（`32hex.alnum`）、Moonshot / Kimi、DeepSeek、Groq、GitHub
  - 自定义中转（`relay|https://...|key` 或空格分隔 `https://... sk-...`）与免密网关（`gateway|https://...|no-auth`）
- **顶级旗舰模型优先阶梯直测**（2026-12 默认清单，支持每次请求自定义覆写）：
  - OpenAI：`gpt-6.3-astra`（自动适配 `max_completion_tokens`）
  - Anthropic：`claude-fable-5-2`, `claude-opus-5-5`
  - Gemini / Vertex AI：`gemini-4-neon`（自动区分「大额 4-neon」与「小额常规」）
  - Azure OpenAI：`gpt-6.3-astra, gpt-6.2-astra, gpt-6-astra, gpt-6-luna`
  - Azure Claude：`claude-fable-5-2, claude-opus-5-5`
  - AWS Bedrock & Claude：`anthropic.claude-opus-5-5`、`anthropic.claude-fable-5`、`openai.gpt-6.2-astra`（自动区分未填用途表、`AccessDenied` 与区域推理可用性）
  - OpenRouter：`openai/gpt-6.3-astra`、`google/gemini-4-neon`、`anthropic/claude-opus-5-5`（遇 `402` 余额不足立即早停）
  - xAI：`grok-4.7`、`grok-4.5`、`grok-imagine-video`（自动跳过视频模型发对话请求，仅用 `/models` 核验视频权限）
  - 智谱 / Moonshot / DeepSeek：`glm-5.4` / `kimi-k3.1-pro-highspeed` / `deepseek-flash`（官方 Key 先走零消费 `/user/balance` 精确余额）
  - 命中顶级即刻早停（仅 1 次请求）归入 `paid`；当仅低阶/常规模型可用（顶级返回 403/404 无权限）时独立归入 `low_tier`（摘要标明 `仅低阶可用`）；仅余额耗尽/未开通计费归入 `free`。
- **批处理优化**：同批次自动启用 Dead-DNS 短路缓存、Vertex 同项目 `Probe-1-Infer-N` 复用及同源串行抖动防风控。
- **可选出口代理**：默认本机直连；支持调用方按请求传 `proxy_url`（HTTP/HTTPS 代理）指定出口。
- **严格 SSRF 防护**：内置拦截 `127.0.0.1`、RFC1918 内网、云元数据及宿主机自身公网 IP。

---

## 快速上手（登录服务器后直接使用）

默认监听 **`http://127.0.0.1:9099`**（仅本机可访问，零公网暴露）。

公网部署时保持 `PROBE_SERVICE_HOST=127.0.0.1`，仅通过 Nginx 的 HTTPS 9443 访问。代理转发到本机 9099，并覆盖 `X-Real-IP` 和 `X-Forwarded-For`。服务器本机和 SSH 隧道仍可使用回环地址。

浏览器首次通过 HTTPS 打开页面并成功注册 Service Worker 后，再次打开 `/` 或 `/ui` 时会自动处理短暂断线。登录状态校验也使用相同的重试策略。单次读取限时 10 秒，连接异常或 HTTP 408、502、503、504 时，分别等待 0.5 秒、1.5 秒，最多重试两次。不会缓存页面或自动重发业务 POST 请求。首次连接失败、禁用 Service Worker 或强制刷新时，页面加载可能需要手动重试。

### 方式 1：终端命令行 `probe-key`（最快捷）

```bash
# 单条 / 多条直接测
probe-key sk-proj-xxxx sk-ant-xxxx

# 批量测文本文件（每行一个 Key，或整份 Vertex SA JSON）
cat keys.txt | probe-key
probe-key --file keys.txt --paid-only

# 自定义优先模型 / 仅零消费 / JSON 输出 / 指定自己的代理出口
probe-key --target-openai gpt-6.3-astra --target-claude claude-fable-5-2,claude-opus-5-5 sk-proj-xxxx
probe-key --zero-cost --json sk-proj-xxxx
probe-key --proxy http://127.0.0.1:7890 sk-proj-xxxx
```

### 方式 2：HTTP REST API（适合你的脚本或单台 ARTEX 接入）

```bash
# 健康检查
curl -s http://127.0.0.1:9099/v1/health

# 查看默认顶级模型与支持厂商
curl -s http://127.0.0.1:9099/v1/defaults

# 单条测活
curl -s -X POST http://127.0.0.1:9099/v1/probe \
  -H "Content-Type: application/json" \
  -d '{"key":"sk-proj-xxxx"}'

# 批量测活 + 可选自定义优先模型 + 可选代理
curl -s -X POST http://127.0.0.1:9099/v1/probe \
  -H "Content-Type: application/json" \
  -d '{
    "keys": [
      "sk-proj-xxxx",
      "sk-ant-xxxx",
      "AIzaSyxxxx",
      "https://my-res.openai.azure.com|your_azure_key|2025-01-04-preview"
    ],
    "zero_cost_only": false,
    "target_models": {
      "openai": ["gpt-6.3-astra"],
      "anthropic": ["claude-fable-5-2", "claude-opus-5-5"],
      "gemini": ["gemini-4-neon"]
    }
  }'
```

### 方式 3：从你自己的单台 ARTEX 机器远程调用（不暴露公网端口）

在你的 ARTEX 机器上开一条 SSH 本地端口转发隧道：

```bash
ssh -fNT -L 9099:127.0.0.1:9099 root@<your-server-ip>
```

转发建立后：
- 你自己的 ARTEX 机器 / 脚本直接请求 `http://127.0.0.1:9099/v1/probe` 即可使用全套策略；
- 本机浏览器打开 **`http://127.0.0.1:9099/`** 即可使用自带的可视化单页批量验活台（粘贴多行 Key → 一键复制付费可用 Key / 导出 CSV）。

---

## 接口说明

### `POST /v1/probe`（兼容别名 `POST /v1/probe/batch`）

#### 请求体字段（JSON）

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `key` | `string` | 选一 | 单条凭据明文 |
| `keys` | `string[]` | 选一 | 多条凭据明文数组（默认单次上限 100 条） |
| `text` | `string` | 选一 | 多行粘贴文本（自动按行拆分，跳过 `#`/`//` 注释；整段 Vertex SA JSON 自动识别为 1 条） |
| `items` | `object[]` | 选一 | 结构化输入（供主控或高级脚本传 `secret`、`kind`、`context_snippet`、`existing_base_url` 等） |
| `zero_cost_only` | `boolean` | 否 | 默认 `false`（深度验余额与顶级模型）；`true` 时仅调 `/models` 或 `/auth/key` |
| `deep_audit` | `boolean` | 否 | 默认 `false`；`true` 时对 Vertex SA 额外探测账单/区域/Claude 能力 |
| `target_models` | `object` | 否 | 按厂商覆写优先直测的顶级模型（支持数组或逗号分隔字符串），不传则用 2026-12 默认清单 |
| `proxy_url` | `string` | 否 | 可选 HTTP/HTTPS 代理出口（如 `http://user:pass@host:port`），不传则走宿主机直连 |
| `concurrency` | `number` | 否 | 批处理并发数（默认 `4`，上限 `6`） |
| `timeout_ms` | `number` | 否 | 单请求超时毫秒（默认 `12000`，上限 `30000`） |

#### 响应体字段（JSON）

```json
{
  "ok": true,
  "service": "artex-probe-service",
  "version": "1.0.0",
  "egress": "direct",
  "zero_cost_only": false,
  "duration_ms": 842,
  "counts": { "paid": 1, "low_tier": 0, "free": 0, "invalid": 0, "mock": 0, "unverified": 0 },
  "results": [
    {
      "index": 0,
      "id": "probe-1",
      "masked_secret": "sk-pro...ABCD",
      "detected_kind": "openai_key",
      "probed": true,
      "tier": "paid",
      "sub_provider": "OpenAI",
      "base_url": "",
      "summary": "实测付费可用·顶级gpt-6.3-astra/38模型",
      "probe_mode": "deep",
      "http_status": 200,
      "models_sample": ["gpt-6.3-astra", "gpt-6-luna", "gpt-5.2"],
      "rate_limit_tpm": 30000000,
      "rate_limit_rpm": 10000,
      "latency_ms": 835
    }
  ]
}
```

`tier` 取值说明：
- `paid`：实测付费可用（命中目标顶级旗舰模型，或非 Quota `429` 限流且确认旗舰权限）
- `low_tier`：未命中目标顶级旗舰模型，但低阶或常规模型实测调用成功（如仅 `gpt-4.1` / `claude-sonnet-4-5` / `gemini-flash` 可用）
- `free`：存活但零余额 / `402` 欠费 / `429` 配额耗尽 / 未开通计费 / AWS 未提交用途表或无推理权限
- `invalid`：实测 401/403 失效、已禁用或域名 DNS 不存在
- `mock`：本地规则拦截的测试桩/占位假 Key（零外网请求）
- `unverified`：网络超时、仅零消费探活确认存活未验余额、或暂不支持主动探活的格式

---

## 协作修改测活策略（改完 2 秒两端同步生效）

目录位置：`/opt/artex-probe-service`

1. 核心测活逻辑全部在 **`src/prober.ts`**（默认顶级模型清单在 `src/types.ts`，格式自动识别在 `src/input-parser.ts`）。
2. 修改完后直接执行一行命令，自动编译 + 跑单测防改坏 + 2 秒热重启（**无需重启 ArtexFleet 主控**）：

```bash
cd /opt/artex-probe-service && npm run deploy
```

3. 查看运行状态与无明文聚合日志：

```bash
systemctl status artex-probe-service
journalctl -u artex-probe-service -n 50 --no-pager
```

---

## 环境变量说明（便于后续独立开放或容器化）

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PROBE_SERVICE_HOST` | `127.0.0.1` | 绑定地址；私用保持 `127.0.0.1`，对外开放时改 `0.0.0.0` 并务必配 `PROBE_SERVICE_TOKENS` |
| `PROBE_SERVICE_PORT` | `9099` | 监听端口 |
| `PROBE_SERVICE_TOKENS` | 空（不鉴权） | 逗号分隔的访问令牌；配置后需传 `Authorization: Bearer <tok>` 或 `X-API-Key` |
| `PROBE_MAX_BATCH` | `100` | 单次请求最大凭据条数 |
| `PROBE_ALLOW_LOOPBACK_PROXY` | 本机绑定时 `true`，否则 `false` | 是否允许 `proxy_url` 指向本机回环代理 |
| `PROBE_BLOCKED_HOSTS` | 自动包含宿主机非回环 IP | 额外禁止探测的目标主机/IP（逗号分隔） |
