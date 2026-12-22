import { cloneDefaultProbeTargetModels } from './types.js';
import { fetchRead } from './browser-retry.js';

export function renderProbeTesterHtml(opts?: { authRequired?: boolean }): string {
  const authRequired = Boolean(opts?.authRequired);
  const defaults = cloneDefaultProbeTargetModels();
  const defaultsJson = JSON.stringify(defaults);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Artex Probe Service · 多厂商 AI 凭据测活台</title>
  <style>
    :root { --bg:#0f172a; --card:#1e293b; --line:#334155; --ink:#f1f5f9; --muted:#94a3b8; --brand:#3b82f6; --ok:#22c55e; --warn:#f59e0b; --err:#ef4444; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--ink); line-height:1.55; }
    .wrap { max-width: 1160px; margin: 0 auto; padding: 20px 16px 56px; }
    .topbar { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px; margin-bottom:6px; }
    h1 { font-size: 20px; margin: 0; display:flex; align-items:center; gap:10px; }
    .sub { font-size: 12px; color: var(--muted); margin-bottom: 14px; }
    .card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px; margin-bottom: 14px; }
    textarea, input { width: 100%; background: #0b1220; color: var(--ink); border: 1px solid var(--line); border-radius: 8px; padding: 10px; font-family: ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size: 12px; }
    textarea { min-height: 150px; resize: vertical; }
    .row { display:flex; flex-wrap:wrap; gap:10px; align-items:center; margin-top: 10px; }
    .grid { display:grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap:10px; margin-top:10px; }
    label.chk { display:inline-flex; align-items:center; gap:6px; font-size:12px; color:var(--ink); cursor:pointer; }
    label.chk input { width:auto; }
    .btn { background: var(--brand); color: #fff; border: none; border-radius: 8px; padding: 8px 16px; font-size: 13px; font-weight: 600; cursor: pointer; }
    .btn:disabled { opacity:.5; cursor:not-allowed; }
    .btn.sec { background: #334155; color: var(--ink); font-weight: 500; }
    .btn.sm { padding: 5px 11px; font-size: 12px; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; margin-top: 8px; }
    th, td { text-align: left; padding: 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; font-size: 11px; }
    .mono { font-family: ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; }
    .badge { display:inline-block; padding: 2px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; }
    .b-paid { background: rgba(34,197,94,.18); color: #86efac; }
    .b-low_tier { background: rgba(6,182,212,.18); color: #67e8f9; }
    .b-free { background: rgba(245,158,11,.18); color: #fcd34d; }
    .b-invalid { background: rgba(239,68,68,.18); color: #fca5a5; }
    .b-mock { background: rgba(148,163,184,.18); color: #cbd5e1; }
    .b-unverified { background: rgba(59,130,246,.18); color: #93c5fd; }
    details summary { cursor:pointer; font-size:12px; color:var(--muted); user-select:none; }
    details summary:hover { color:var(--ink); }
    .fld label { display:block; font-size:11px; color:var(--muted); margin-bottom:4px; }
    .fld input { padding:7px 9px; font-size:11.5px; }
    .stats { font-size:12px; color:var(--muted); }
    .doc-grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(310px, 1fr)); gap:12px; margin-top:10px; font-size:12px; }
    .doc-box { background:#0b1220; border:1px solid var(--line); border-radius:8px; padding:11px 12px; }
    .doc-box h3 { margin:0 0 6px; font-size:12.5px; color:#93c5fd; }
    .doc-box ul { margin:0; padding-left:16px; color:#cbd5e1; }
    .doc-box li { margin-bottom:4px; }
    .doc-box code { background:#1e293b; padding:1px 5px; border-radius:4px; font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:11px; color:#e2e8f0; }
    .doc-box pre { margin:6px 0 0; padding:8px; background:#111c32; border-radius:6px; overflow-x:auto; font-size:11px; color:#cbd5e1; font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <h1>⚡ Artex Probe Service <span class="badge b-unverified">零落盘 · 纯内存无状态</span></h1>
      <div style="display:flex;gap:8px;align-items:center">
        ${authRequired ? '<button class="btn sec sm" id="logoutBtn" type="button" style="display:none">退出登录</button>' : ''}
        <button class="btn sec sm" id="toggleDocsBtn" type="button">📖 使用说明与参数手册</button>
      </div>
    </div>
    <div class="sub">自动识别 OpenAI / Anthropic / Gemini / Vertex AI (SA JSON &amp; Express) / Azure OpenAI &amp; Claude / AWS Bedrock (ABSK &amp; AK|SK) / OpenRouter / 智谱 / Moonshot / DeepSeek / 自定义中转；所有 Key 仅在本次请求内存中流转，绝不落盘、绝不记录明文日志。</div>

    ${
      authRequired
        ? `<div class="card" id="authGate" style="max-width:460px;margin:28px auto">
      <div style="font-size:15px;font-weight:600;margin-bottom:6px">🔐 访问验证</div>
      <div class="stats" style="margin-bottom:12px">已启用访问令牌保护 · 验证成功后 30 天内自动保持登录，可随时撤销</div>
      <div class="fld">
        <label for="apiToken">访问令牌 / 密码</label>
        <input id="apiToken" type="password" placeholder="请输入访问令牌 / 密码" autocomplete="current-password" />
      </div>
      <div class="row" style="justify-content:space-between;margin-top:12px">
        <label class="chk"><input type="checkbox" id="rememberToken" checked /> 30 天内免密登录</label>
        <button class="btn" id="unlockBtn" type="button">验证并进入</button>
      </div>
      <div id="authMsg" class="stats" style="margin-top:10px;color:#fca5a5"></div>
    </div>`
        : ''
    }

    <div id="appMain"${authRequired ? ' style="display:none"' : ''}>

    <div class="card" id="docsCard" style="display:none">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px">
        <strong style="font-size:13px">📖 使用说明与参数手册</strong>
        <button class="btn sec sm" id="closeDocsBtn" type="button">收起</button>
      </div>
      <div class="doc-grid">
        <div class="doc-box">
          <h3>1. 两个开关有什么用？（默认都不勾最适合日常）</h3>
          <ul>
            <li><strong>默认（都不勾）</strong>：零消耗查 <code>/models</code> 剔除 401 死 Key + 发 1 条极小对话（4~16 tokens）实测真余额与顶级模型权限；Vertex SA 不扫 GCP 管理面，兼顾准确与低调。</li>
            <li><strong>仅零消费探活</strong>：禁止发任何对话推理请求，只调免费只读接口（<code>/models</code>、OpenRouter <code>/auth/key</code>、DeepSeek <code>/user/balance</code>、xAI <code>/v1/api-key</code>、Bedrock <code>/foundation-models</code>）。适合大批量 0 消耗初筛死 Key，但 OpenAI/Claude/Gemini/xAI 无法区分真余额与零余额（标为 <code>待核验</code>）。</li>
            <li><strong>深度审计 (Vertex)</strong>：仅对 Vertex SA JSON 生效，额外查 GCP 结算账单、币种、是否疑似试用、注册地/区域、项目创建月、RPM 及 Vertex Claude 权限；适合筛出好货准备交货前单条深查。</li>
          </ul>
        </div>
        <div class="doc-box">
          <h3>2. 顶级优先模型怎么测？（不会全模型重测！）</h3>
          <ul>
            <li>采用<strong>由高到低早停（Top-Down Early-Exit）</strong>，正常只发 <strong>1 次</strong>对话请求（高级模型可用，低级模型理论也可用）。</li>
            <li><strong>填写顶级模型（默认推荐）</strong>：优先直测你填的顶级模型（如 <code>gpt-6.3-astra</code> / <code>claude-fable-5-2</code> / <code>gemini-4-neon</code> / <code>grok-4.7</code> / <code>deepseek-flash</code>），命中直接标 <code>顶级可用</code>；若返回 403/404 无权限，才降级测 1 次常规模型并明确标为 <code>常规付费(无顶级)</code>。</li>
            <li><strong>留空不填</strong>：自动从 <code>/models</code> 返回列表中挑最高级对话模型测 1 次，403/404 时最多降级 1 次，不做顶级对比标签。</li>
            <li>注：DeepSeek 官方 Key 优先调免费 <code>/user/balance</code> 直接拿精确余额，余额接口不可用或中转网关时才落到 <code>deepseek-flash</code>（即 DeepSeek-V4.1-Flash）对话实测；xAI 官方 Key 先调零消费 <code>/v1/api-key</code> 查禁用/封禁与 <code>/v1/models</code>（含 <code>grok-imagine-video</code> 权限），深度验余额只对对话模型（<code>grok-4.7</code> / <code>grok-4.5</code>）发极小请求。</li>
          </ul>
        </div>
        <div class="doc-box">
          <h3>3. 支持粘贴的凭据格式（一行一条，自动识别）</h3>
          <pre>sk-proj-xxxx                         # OpenAI 官方
sk-ant-xxxx                          # Anthropic Claude
xai-xxxx                             # xAI (Grok)
AIzaSyxxxx                           # Google AI Studio (Gemini)
AQ.Ab8xxxx                           # Vertex Express / Google AI Studio Key
{"type":"service_account",...}       # Vertex SA JSON（可整段粘贴）
ABSKxxxx|us-east-1                   # AWS Bedrock ABSK
AKIAxxxx|SecretKey|us-east-1         # AWS IAM AK|SK
https://res.openai.azure.com|key|2025-01-04-preview
https://res.services.ai.azure.com/anthropic/v1/messages|key
relay|https://relay.example.com/v1|sk-xxxx
gateway|https://gw.example.com/v1|no-auth</pre>
        </div>
        <div class="doc-box">
          <h3>4. 出口代理、状态说明 &amp; 终端快捷命令</h3>
          <ul>
            <li><strong>proxy_url（可选）</strong>：留空走宿主机直连；填写 <code>http://user:pass@host:port</code> 可走你自己的代理出口。</li>
            <li><strong>状态分级</strong>：<code>付费可用</code>（区分顶级/常规）、<code>零余/受限</code>（402/429 欠费或未开通计费）、<code>已失效</code>（401/403 禁用/DNS无效）、<code>假Key</code>（本地拦截占位符）、<code>待核验</code>（超时或仅零消费探活）。</li>
            <li><strong>终端命令行 / API</strong>（登录服务器后直接用）：</li>
          </ul>
          <pre>probe-key sk-proj-xxxx
cat keys.txt | probe-key --paid-only
curl -s -X POST http://127.0.0.1:9099/v1/probe \\
  -H "Content-Type: application/json" \\
  -d '{"keys":["sk-proj-xxxx"]}'</pre>
        </div>
      </div>
    </div>

    <div class="card">
      <textarea id="keysInput" placeholder="每行粘贴一个凭据（或直接粘贴整段 Vertex Service Account JSON）：&#10;sk-proj-...&#10;sk-ant-...&#10;AIza...&#10;ABSK...|us-east-1&#10;https://my-res.openai.azure.com|api_key|2025-01-04-preview&#10;relay|https://relay.example.com/v1|sk-..."></textarea>

      <div class="row">
        <label class="chk" title="禁止发对话推理请求，只调免费的 /models、/auth/key、/user/balance 等只读接口，适合大批量 0 消耗剔除 401 死 Key"><input type="checkbox" id="zeroCost" /> 仅零消费探活 (/models / /auth/key)</label>
        <label class="chk" title="仅针对 Vertex AI SA JSON：额外查 GCP 账单/币种/疑似试用/注册地区域/RPM/Claude 能力；日常批量建议关闭"><input type="checkbox" id="deepAudit" /> 深度审计 (Vertex 账单/区域/Claude)</label>
      </div>

      <div class="row">
        <div style="flex:1;min-width:300px"><input id="proxyUrl" placeholder="可选出口代理 proxy_url（公网调用需填本服务端可直连的公网代理，例如 http://user:pass@代理公网IP:端口；留空走服务端直连）" style="padding:7px 9px" /></div>
      </div>

      <details style="margin-top:10px">
        <summary>🎯 自定义各厂商优先验活顶级模型（默认 2026-12 顶级模型 · 留空则按列表由高到低早停）</summary>
        <div id="targetsGrid" class="grid"></div>
      </details>

      <div class="row" style="justify-content:space-between">
        <div class="row" style="margin-top:0">
          <button class="btn" id="runBtn">开始批量验活</button>
          <button class="btn sec" id="copyPaidBtn" disabled>复制付费可用 Key</button>
          <button class="btn sec" id="exportCsvBtn" disabled>导出 CSV</button>
          <button class="btn sec" id="clearBtn">清空</button>
        </div>
        <div id="stats" class="stats">就绪</div>
      </div>
    </div>

    <div class="card" id="resultCard" style="display:none">
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>状态</th>
            <th>厂商</th>
            <th>凭据 (脱敏)</th>
            <th>实测结论</th>
            <th>TPM / RPM</th>
            <th>顶级模型样本</th>
            <th>耗时</th>
          </tr>
        </thead>
        <tbody id="tbody"></tbody>
      </table>
    </div>
    </div>
  </div>

  <script>
    ${fetchRead.toString()}
    if (location.protocol === 'https:' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('/navigation-retry.js').catch(() => {});
    }
    const AUTH_REQUIRED = ${authRequired ? 'true' : 'false'};
    const AUTH_STORAGE_KEY = 'artex_probe_auth_v1';
    const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
    let activeToken = '';
    const DEFAULTS = ${defaultsJson};
    const LABELS = {
      openai:'OpenAI', anthropic:'Anthropic (Claude)', gemini:'Google AI Studio (Gemini)', vertex:'Google Vertex AI',
      azure_openai:'Azure OpenAI', azure_claude:'Azure Claude', aws_bedrock:'AWS Bedrock', aws_claude:'AWS Claude',
      openrouter:'OpenRouter', zhipu:'智谱 Zhipu', moonshot:'Moonshot (Kimi)', deepseek:'DeepSeek (默认 V4.1 Flash)', xai:'xAI (Grok)'
    };
    const grid = document.getElementById('targetsGrid');
    for (const [k, label] of Object.entries(LABELS)) {
      const div = document.createElement('div');
      div.className = 'fld';
      div.innerHTML = '<label>' + label + '</label><input data-target="' + k + '" value="' + (DEFAULTS[k] || []).join(', ') + '" />';
      grid.appendChild(div);
    }

    const docsCard = document.getElementById('docsCard');
    document.getElementById('toggleDocsBtn').addEventListener('click', () => {
      docsCard.style.display = docsCard.style.display === 'none' ? 'block' : 'none';
    });
    document.getElementById('closeDocsBtn').addEventListener('click', () => {
      docsCard.style.display = 'none';
    });

    let lastRawInputs = [];
    let lastResults = [];

    function saveStoredToken(tok) {
      try {
        localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({ token: tok, expiresAt: Date.now() + TOKEN_TTL_MS }));
      } catch {}
    }
    function clearStoredToken() {
      try { localStorage.removeItem(AUTH_STORAGE_KEY); } catch {}
    }
    function readStoredToken() {
      try {
        const raw = localStorage.getItem(AUTH_STORAGE_KEY);
        if (!raw) return '';
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.token === 'string' && parsed.token && Number(parsed.expiresAt) > Date.now()) {
          return parsed.token;
        }
      } catch {}
      clearStoredToken();
      return '';
    }
    function showUnlocked(tok, remember) {
      activeToken = tok;
      if (remember) saveStoredToken(tok);
      const gate = document.getElementById('authGate');
      const main = document.getElementById('appMain');
      const outBtn = document.getElementById('logoutBtn');
      const msgEl = document.getElementById('authMsg');
      if (gate) gate.style.display = 'none';
      if (main) main.style.display = 'block';
      if (outBtn) outBtn.style.display = 'inline-block';
      if (msgEl) msgEl.textContent = '';
    }
    function showAuthGate(msg) {
      activeToken = '';
      const gate = document.getElementById('authGate');
      const main = document.getElementById('appMain');
      const outBtn = document.getElementById('logoutBtn');
      const msgEl = document.getElementById('authMsg');
      if (gate) gate.style.display = 'block';
      if (main) main.style.display = 'none';
      if (outBtn) outBtn.style.display = 'none';
      if (msgEl) msgEl.textContent = msg || '';
    }
    async function verifyAndEnter(tok, remember, isAuto) {
      const msgEl = document.getElementById('authMsg');
      const unlockBtn = document.getElementById('unlockBtn');
      if (unlockBtn && unlockBtn.disabled) return;
      if (unlockBtn) unlockBtn.disabled = true;
      if (msgEl) msgEl.textContent = isAuto ? '正在校验已保存令牌...' : '验证中...';
      try {
        const res = await fetchRead(new Request('/v1/auth/verify', {
          headers: { 'Authorization': 'Bearer ' + tok },
          redirect: 'error',
        }), attempt => {
          if (msgEl) msgEl.textContent = '连接异常，正在重试（' + attempt + '/2）…';
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok) {
          showUnlocked(tok, remember);
          return;
        }
        if (res.status === 401) {
          clearStoredToken();
          showAuthGate(isAuto ? '保存的令牌已失效或已更换，请重新输入' : (data.error || '令牌无效'));
        } else {
          showAuthGate('验证服务暂时不可用（HTTP ' + res.status + '），请稍后重试');
        }
      } catch (err) {
        if (isAuto) {
          showAuthGate('连接服务失败，请稍后重试');
        } else if (msgEl) {
          msgEl.textContent = '请求失败：' + (err.message || err);
        }
      } finally {
        if (unlockBtn) unlockBtn.disabled = false;
      }
    }

    if (AUTH_REQUIRED) {
      const unlockBtn = document.getElementById('unlockBtn');
      const tokenInput = document.getElementById('apiToken');
      const rememberEl = document.getElementById('rememberToken');
      const logoutBtn = document.getElementById('logoutBtn');
      if (unlockBtn && tokenInput) {
        const triggerUnlock = () => {
          const val = tokenInput.value.trim();
          const msgEl = document.getElementById('authMsg');
          if (!val) {
            if (msgEl) msgEl.textContent = '请输入访问令牌 / 密码';
            return;
          }
          verifyAndEnter(val, Boolean(rememberEl && rememberEl.checked), false);
        };
        unlockBtn.addEventListener('click', triggerUnlock);
        tokenInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            triggerUnlock();
          }
        });
      }
      if (logoutBtn) {
        logoutBtn.addEventListener('click', () => {
          clearStoredToken();
          if (tokenInput) tokenInput.value = '';
          showAuthGate('已退出登录');
        });
      }
      const saved = readStoredToken();
      if (saved) {
        verifyAndEnter(saved, true, true);
      } else {
        showAuthGate('');
      }
    }

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }
    function fmtNum(n) {
      if (!n) return '-';
      if (n >= 1e6) return (n/1e6).toFixed(1)+'M';
      if (n >= 1e3) return Math.round(n/1e3)+'K';
      return String(n);
    }

    document.getElementById('runBtn').addEventListener('click', async () => {
      const text = document.getElementById('keysInput').value.trim();
      if (!text) return;
      const runBtn = document.getElementById('runBtn');
      const stats = document.getElementById('stats');
      runBtn.disabled = true;
      stats.textContent = '测活中...';

      const target_models = {};
      document.querySelectorAll('input[data-target]').forEach(el => {
        target_models[el.dataset.target] = el.value;
      });
      const headers = { 'Content-Type': 'application/json' };
      if (AUTH_REQUIRED && activeToken) {
        headers['Authorization'] = 'Bearer ' + activeToken;
        const rememberEl = document.getElementById('rememberToken');
        if (rememberEl && rememberEl.checked) saveStoredToken(activeToken);
      }

      const rawLines = text.startsWith('{') && text.endsWith('}') && /"private_key"/i.test(text)
        ? [text]
        : text.split(/\\r?\\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#') && !l.startsWith('//'));
      lastRawInputs = rawLines;

      const startedAt = Date.now();
      try {
        const res = await fetch('/v1/probe', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            text,
            zero_cost_only: document.getElementById('zeroCost').checked,
            deep_audit: document.getElementById('deepAudit').checked,
            proxy_url: document.getElementById('proxyUrl').value.trim() || undefined,
            target_models,
          }),
        });
        const rawBody = await res.text();
        let data = null;
        if (rawBody && rawBody.trim()) {
          try {
            data = JSON.parse(rawBody);
          } catch {}
        }
        if (AUTH_REQUIRED && res.status === 401) {
          clearStoredToken();
          showAuthGate('令牌已失效或已被撤销，请重新输入');
          return;
        }
        if (!data || typeof data !== 'object') {
          const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
          const snippet = String(rawBody || '').replace(/<[^>]+>/g, ' ').replace(/\\s+/g, ' ').trim().slice(0, 120);
          const detail = snippet || '响应体为空（常见原因：本地代理/网关超时断开或服务端正在重启，建议对本服务直连后重试）';
          throw new Error('HTTP ' + res.status + ' (' + elapsedSec + 's) · ' + detail);
        }
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        lastResults = data.results || [];
        renderTable(lastResults);
        const c = data.counts || {};
        stats.textContent = '完成 ' + lastResults.length + ' 条 (' + data.duration_ms + 'ms) · 付费 ' + (c.paid||0) + ' · 仅低阶 ' + (c.low_tier||0) + ' · 免费/零余 ' + (c.free||0) + ' · 失效 ' + (c.invalid||0) + ' · 待核验 ' + (c.unverified||0);
        document.getElementById('copyPaidBtn').disabled = !lastResults.some(r => r.tier === 'paid');
        document.getElementById('exportCsvBtn').disabled = lastResults.length === 0;
      } catch (err) {
        stats.textContent = '失败：' + (err.message || err);
      } finally {
        runBtn.disabled = false;
      }
    });

    function renderTable(results) {
      const card = document.getElementById('resultCard');
      const tbody = document.getElementById('tbody');
      card.style.display = results.length ? 'block' : 'none';
      const tierLabel = { paid:'付费可用', low_tier:'仅低阶可用', free:'零余/受限', invalid:'已失效', mock:'假Key', unverified:'待核验' };
      tbody.innerHTML = results.map((r, i) => {
        const lim = (r.rate_limit_tpm || r.rate_limit_rpm) ? ('TPM ' + fmtNum(r.rate_limit_tpm) + ' / RPM ' + fmtNum(r.rate_limit_rpm)) : '-';
        const mods = (r.models_sample || []).slice(0, 4).join(', ') || '-';
        const bonus = r.credits_bonus_status === 'confirmed_bonus' ? ' [赠金风险]' : '';
        return '<tr>' +
          '<td>' + (i + 1) + '</td>' +
          '<td><span class="badge b-' + esc(r.tier) + '">' + esc(tierLabel[r.tier] || r.tier) + '</span></td>' +
          '<td>' + esc(r.sub_provider || r.detected_kind) + '</td>' +
          '<td class="mono">' + esc(r.masked_secret) + '</td>' +
          '<td>' + esc((r.summary || r.error || '-') + bonus) + '</td>' +
          '<td class="mono">' + esc(lim) + '</td>' +
          '<td class="mono" style="max-width:220px;word-break:break-all">' + esc(mods) + '</td>' +
          '<td class="mono">' + esc(r.latency_ms) + 'ms</td>' +
        '</tr>';
      }).join('');
    }

    document.getElementById('copyPaidBtn').addEventListener('click', async () => {
      const paidLines = lastResults.map((r, idx) => r.tier === 'paid' ? lastRawInputs[idx] : null).filter(Boolean);
      if (!paidLines.length) return;
      await navigator.clipboard.writeText(paidLines.join('\\n'));
      document.getElementById('stats').textContent = '已复制 ' + paidLines.length + ' 条付费可用原始 Key 到剪贴板';
    });

    document.getElementById('exportCsvBtn').addEventListener('click', () => {
      const rows = [['index','tier','provider','masked_secret','summary','tpm','rpm','models','latency_ms']];
      for (const r of lastResults) {
        rows.push([r.index+1, r.tier, r.sub_provider, r.masked_secret, r.summary, r.rate_limit_tpm||'', r.rate_limit_rpm||'', (r.models_sample||[]).slice(0,6).join('|'), r.latency_ms]);
      }
      const csv = rows.map(row => row.map(v => '"' + String(v ?? '').replace(/"/g, '""') + '"').join(',')).join('\\n');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      a.download = 'probe-results.csv';
      a.click();
    });

    document.getElementById('clearBtn').addEventListener('click', () => {
      document.getElementById('keysInput').value = '';
      lastResults = [];
      lastRawInputs = [];
      document.getElementById('resultCard').style.display = 'none';
      document.getElementById('copyPaidBtn').disabled = true;
      document.getElementById('exportCsvBtn').disabled = true;
      document.getElementById('stats').textContent = '已清空';
    });
  </script>
</body>
</html>`;
}
