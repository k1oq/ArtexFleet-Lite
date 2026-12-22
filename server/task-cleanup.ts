import type { ArtexClient } from './artex-client.js';
import { DEFAULT_DISK_AUTO_CLEANUP_CONFIG, type FleetDB } from './db.js';
import { computeCredentialTagKey, extractCredentialsAndKeys } from './phase3.js';
import { countFindingsFromReportMarkdown } from './reports.js';
import { SSHConnection, shellQuote } from './ssh.js';
import type {
  AggregatedCredentialItem,
  ArchivedActivityRecord,
  DiskAutoCleanupRunSummary,
  NodeDiskCleanupResult,
  NodeDiskHealthItem,
  NodePublic,
  SafeDeleteExecuteTaskResult,
  SafeDeletePreflightResponse,
  SafeDeleteRescuedCredential,
  SafeDeleteTaskPreflightItem,
  SafeDeleteTaskTarget,
  SystemDiskResponse,
} from './types.js';

const ACTIVE_PROTECTED_STATUSES = new Set([
  'running',
  'in_progress',
  'active',
  'created',
  'starting',
  'queued',
  'pending',
  'paused',
  'pausing',
]);

const SAFE_NUMERIC_TASK_ID_RE = /^[1-9]\d{0,9}$/;
const SAFE_DEPLOY_DIR_RE = /^\/[A-Za-z0-9._/-]{1,200}$/;

export function isTaskStatusDeletable(rawStatus: string): { deletable: boolean; reason?: string } {
  const st = String(rawStatus || '').trim().toLowerCase();
  if (!st) {
    return { deletable: false, reason: '任务状态未知，为防误删暂不允许清理' };
  }
  if (ACTIVE_PROTECTED_STATUSES.has(st)) {
    const label = st === 'paused' || st === 'pausing' ? '已暂停' : '运行/排队中';
    return { deletable: false, reason: `任务处于「${label}」状态，仅允许删除已完成/已停止/失败的旧任务` };
  }
  return { deletable: true };
}

export function maskCredentialSecret(secret: string): string {
  const s = (secret || '').trim();
  if (!s) return '';
  if (s.startsWith('{')) {
    try {
      const obj = JSON.parse(s) as Record<string, unknown>;
      const proj = typeof obj.project_id === 'string' ? obj.project_id : '';
      const mail = typeof obj.client_email === 'string' ? obj.client_email : '';
      if (proj || mail) return `GCP JSON (${proj || mail})`;
    } catch {
      // fall through
    }
  }
  if (s.includes('|')) {
    return s
      .split('|')
      .map((seg, idx) => {
        const t = seg.trim();
        if (idx === 0 && (/^https?:\/\//i.test(t) || /^(?:AKIA|ASIA)[0-9A-Z]{16}$/.test(t))) return t;
        if (t.length <= 10) return t;
        return `${t.slice(0, 4)}••••${t.slice(-4)}`;
      })
      .join('|');
  }
  if (s.length <= 12) return `${s.slice(0, 3)}••••${s.slice(-2)}`;
  return `${s.slice(0, 6)}••••••${s.slice(-4)}`;
}

export function sanitizeRemoteDeployDir(deployDir?: string): string {
  const clean = (deployDir || '/opt/artex').trim().replace(/\/+$/, '') || '/opt/artex';
  if (!SAFE_DEPLOY_DIR_RE.test(clean) || clean.includes('..')) {
    return '/opt/artex';
  }
  return clean;
}

export function buildRemoteTaskDiskScanScript(
  deployDir: string,
  taskId: string,
  explorationId?: string,
  extraConvIds: string[] = [],
): string {
  const safeDir = sanitizeRemoteDeployDir(deployDir);
  const safeTid = String(taskId).trim();
  const safeExp = explorationId && SAFE_NUMERIC_TASK_ID_RE.test(explorationId.trim()) ? explorationId.trim() : safeTid;
  if (!SAFE_NUMERIC_TASK_ID_RE.test(safeTid)) {
    throw new Error(`非法任务 ID: ${taskId}`);
  }
  const cleanExtraConvIds = Array.from(
    new Set((extraConvIds || []).map((c) => String(c).trim()).filter((c) => SAFE_NUMERIC_TASK_ID_RE.test(c))),
  );

  const pyScript = `
import hashlib, json, os, re, shutil, subprocess, sys

base_dir = ${JSON.stringify(safeDir)}
task_id = ${JSON.stringify(safeTid)}
exp_id = ${JSON.stringify(safeExp)}
extra_conv_ids = ${JSON.stringify(cleanExtraConvIds)}
task_dir = os.path.join(base_dir, "data", "tasks", task_id)
trans_dir = os.path.join(base_dir, "data", "transcripts")

SKIP_EXT = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg",
    ".pdf", ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar",
    ".woff", ".woff2", ".ttf", ".eot", ".otf",
    ".mp4", ".mp3", ".avi", ".mov", ".wav", ".mkv",
    ".bin", ".exe", ".dll", ".so", ".dylib", ".pyc", ".class",
    ".sqlite", ".sqlite3", ".db", ".pcap", ".cap",
    ".onnx", ".pt", ".pth", ".safetensors", ".pack", ".idx",
    ".parquet", ".arrow", ".h5", ".hdf5", ".tflite", ".deb", ".rpm",
    ".apk", ".iso", ".dmg", ".o", ".a", ".obj", ".jar", ".war"
}
SKIP_DIRS = {
    ".git", "node_modules", "__pycache__", ".next",
    ".venv", "venv", "site-packages", "dist-packages",
    ".ipynb_checkpoints", ".cargo", ".gradle", ".cache"
}

KEY_RE = re.compile(
    r"(?:"
    r"sk-proj-[A-Za-z0-9_-]{20,220}"
    r"|sk-svcacct-[A-Za-z0-9_-]{20,220}"
    r"|sk-admin-[A-Za-z0-9_-]{20,220}"
    r"|sk-ant-(?:api\\d{2}|oat\\d{2}|ort\\d{2})-[A-Za-z0-9_-]{20,220}"
    r"|sk-or-v1-[0-9a-fA-F]{64}"
    r"|AIzaSy[0-9A-Za-z_-]{33}"
    r"|AQ\\.Ab8[A-Za-z0-9._-]{20,200}"
    r"|ABSK[A-Za-z0-9+/=_-]{20,220}"
    r"|[A-Za-z0-9]{4,68}JQQJ99[A-Za-z0-9]{10,85}"
    r"|(?:AKIA|ASIA)[0-9A-Z]{16}"
    r"|gsk_[A-Za-z0-9]{40,120}"
    r"|xai-[A-Za-z0-9]{40,120}"
    r"|hf_[A-Za-z0-9]{30,80}"
    r"|sk-[A-Za-z0-9]{32,64}"
    r"|https?://[a-z0-9-]+\\.(?:openai\\.azure\\.com|cognitiveservices\\.azure\\.com|services\\.ai\\.azure\\.com)"
    r'|(?:\\\\)?"claudeAiOauth(?:\\\\)?"\\s*:\\s*\\{'
    r'|(?:\\\\)?"private_key(?:\\\\)?"\\s*:\\s*(?:\\\\)?"-----BEGIN PRIVATE KEY-----'
    r'|(?:OPENAI|ANTHROPIC|GEMINI|DEEPSEEK|DASHSCOPE|ZHIPU|OPENROUTER|AZURE_OPENAI|AWS_SECRET_ACCESS)_?(?:API_)?KEY\\s*[:=]\\s*[\\x27"]?[A-Za-z0-9._+/=-]{16,}'
    r")"
)
ZHIPU_RE = re.compile(r"(?<![0-9a-fA-F])[0-9a-f]{32}\\.[A-Za-z0-9]{16}(?![A-Za-z0-9])")
FAST_HINTS = (
    "sk-", "sk-ant-ort", "AIzaSy", "AQ.Ab8", "ABSK", "JQQJ99", "AKIA", "ASIA", "gsk_", "xai-", "hf_",
    "azure.com", "claudeAiOauth", "PRIVATE KEY", "_KEY", "API_KEY"
)
ZHIPU_HINTS = ("bigmodel", "zhipu", "glm-", "zhipuai")

disk_bytes = 0
files_scanned = 0
snippets = []
seen_tokens = set()
scanned_paths = set()
CHUNK_BYTES = 2 * 1024 * 1024
OVERLAP_BYTES = 8192
MAX_FILES = 20000
MAX_SCAN_FILE_BYTES = 200 * 1024 * 1024
MAX_REPO_SCAN_BYTES = 30 * 1024 * 1024
MAX_SNIPPETS = 400
MAX_PER_FILE = 30

def extract_block_matches(text, rel_label, has_more, file_cnt):
    if len(snippets) >= MAX_SNIPPETS or file_cnt >= MAX_PER_FILE:
        return file_cnt
    matches = []
    if any(h in text for h in FAST_HINTS):
        for m in KEY_RE.finditer(text):
            matches.append(m)
            if len(matches) >= MAX_PER_FILE * 4:
                break
    lower_text = text.lower() if len(matches) < MAX_PER_FILE * 4 else ""
    if lower_text and any(zh in lower_text for zh in ZHIPU_HINTS):
        for m in ZHIPU_RE.finditer(text):
            matches.append(m)
            if len(matches) >= MAX_PER_FILE * 4:
                break

    for m in matches:
        if len(snippets) >= MAX_SNIPPETS or file_cnt >= MAX_PER_FILE:
            break
        if has_more and m.end() > len(text) - 512:
            continue
        tok = m.group(0)
        if "BEGIN PRIVATE KEY" in tok:
            s_idx = text.rfind("{", max(0, m.start() - 2000), m.start())
            e_idx = text.find("}", m.end(), min(len(text), m.end() + 2600))
            ctx = text[s_idx:e_idx + 1] if (s_idx != -1 and e_idx != -1) else text[max(0, m.start() - 400):min(len(text), m.end() + 2000)]
            dedup_tok = "sa:" + hashlib.sha256(ctx.encode("utf-8", errors="ignore")).hexdigest()[:24]
        elif "claudeAiOauth" in tok:
            s_idx = text.rfind("{", max(0, m.start() - 200), m.start())
            em = re.search(r"\\}\\s*\\}", text[m.end():min(len(text), m.end() + 1400)])
            ctx = text[s_idx:m.end() + em.end()] if (s_idx != -1 and em is not None) else text[max(0, m.start() - 120):min(len(text), m.end() + 900)]
            dedup_tok = "oauth:" + hashlib.sha256(ctx.encode("utf-8", errors="ignore")).hexdigest()[:24]
        else:
            dedup_tok = tok[:80]
            ctx = text[max(0, m.start() - 220):min(len(text), m.end() + 260)]
        if dedup_tok in seen_tokens:
            continue
        seen_tokens.add(dedup_tok)
        snippets.append({"file": rel_label, "text": ctx})
        file_cnt += 1
    return file_cnt

def scan_file(fpath, rel_label):
    global disk_bytes, files_scanned
    norm_p = os.path.normpath(fpath)
    if norm_p in scanned_paths:
        return
    scanned_paths.add(norm_p)
    try:
        st = os.lstat(fpath)
    except OSError:
        return
    if os.path.islink(fpath):
        return
    disk_bytes += st.st_size
    if st.st_size == 0 or files_scanned >= MAX_FILES or len(snippets) >= MAX_SNIPPETS:
        return
    limit = MAX_REPO_SCAN_BYTES if ("/repos/" in rel_label or "/forks/" in rel_label) else MAX_SCAN_FILE_BYTES
    if st.st_size > limit:
        return
    _, ext = os.path.splitext(fpath.lower())
    if ext in SKIP_EXT:
        return
    files_scanned += 1
    try:
        with open(fpath, "rb") as f:
            head = f.read(512)
            if b"\\x00" in head:
                return
            f.seek(0)
            tail = b""
            file_cnt = 0
            while len(snippets) < MAX_SNIPPETS and file_cnt < MAX_PER_FILE:
                buf = f.read(CHUNK_BYTES)
                if not buf:
                    break
                block = tail + buf
                has_more = len(buf) == CHUNK_BYTES
                text = block.decode("utf-8", errors="ignore")
                file_cnt = extract_block_matches(text, rel_label, has_more, file_cnt)
                tail = block[-OVERLAP_BYTES:] if len(block) > OVERLAP_BYTES else block
    except OSError:
        return

conv_ids = list(extra_conv_ids)
seen_cids = set(conv_ids)
if sys.platform != "win32" and shutil.which("docker") and task_id.isdigit():
    try:
        pgc = subprocess.check_output("docker ps --format '{{.Names}}' | grep -i postgres | head -n 1", shell=True, text=True, timeout=5, stderr=subprocess.DEVNULL).strip()
        if pgc:
            raw_cids = subprocess.check_output(
                f'docker exec {pgc} psql -U artex -d artex -At -c "SELECT id FROM conversations WHERE task_id = {int(task_id)} ORDER BY id;"',
                shell=True, text=True, timeout=5, stderr=subprocess.DEVNULL
            ).strip()
            for line in raw_cids.splitlines():
                cid = line.strip()
                if cid.isdigit() and cid not in seen_cids:
                    seen_cids.add(cid)
                    conv_ids.append(cid)
    except Exception:
        pass

if os.path.isdir(task_dir):
    for root, dirs, files in os.walk(task_dir):
        dirs[:] = [dn for dn in sorted(dirs) if dn not in SKIP_DIRS]
        for fn in sorted(files):
            fp = os.path.join(root, fn)
            rel = os.path.relpath(fp, task_dir).replace("\\\\", "/")
            scan_file(fp, f"tasks/{task_id}/{rel}")

if os.path.isdir(trans_dir):
    prefixes = (f"exp{exp_id}-", f"exp{task_id}-")
    conv_names = {f"conv-{cid}.jsonl" for cid in conv_ids}
    try:
        for fn in sorted(os.listdir(trans_dir)):
            if any(fn.startswith(p) for p in prefixes) or fn in conv_names:
                fp = os.path.join(trans_dir, fn)
                if os.path.isfile(fp):
                    scan_file(fp, f"transcripts/{fn}")
    except OSError:
        pass

print(json.dumps({
    "disk_bytes": disk_bytes,
    "files_scanned": files_scanned,
    "snippets": snippets
}, ensure_ascii=False))
`.trim();

  const b64 = Buffer.from(pyScript, 'utf8').toString('base64');
  return `python3 -c ${shellQuote(`import base64; exec(base64.b64decode("${b64}").decode("utf-8"))`)}`;
}

export function parseRemoteTaskDiskScanOutput(
  stdout: string,
  ctx: {
    nodeId: string;
    nodeName: string;
    taskId: string;
    taskName: string;
    knownCredHashes: Set<string>;
    knownFullSecrets?: string[];
    notePrefix?: string;
  },
): {
  diskBytes: number;
  filesScanned: number;
  rescued: SafeDeleteRescuedCredential[];
} {
  const trimmed = (stdout || '').trim();
  const lastLine = trimmed.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{')) || '{}';
  const parsed = JSON.parse(lastLine) as {
    disk_bytes?: number;
    files_scanned?: number;
    snippets?: Array<{ file?: string; text?: string }>;
  };

  const snippets = Array.isArray(parsed.snippets) ? parsed.snippets : [];
  const syntheticActivities: ArchivedActivityRecord[] = [];
  const snippetFileBySeq = new Map<number, string>();

  snippets.forEach((sn, idx) => {
    const txt = String(sn?.text || '').trim();
    if (!txt) return;
    const seq = idx + 1;
    snippetFileBySeq.set(seq, String(sn?.file || ''));
    syntheticActivities.push({
      node_id: ctx.nodeId,
      task_id: ctx.taskId,
      seq,
      node_name: ctx.nodeName,
      session_key: 'disk_scan',
      intent_id: '',
      worker: 'disk_scan',
      main_seg: 0,
      ts: new Date().toISOString(),
      kind: 'tool_result',
      tool: 'disk_scan',
      is_error: false,
      summary: '',
      detail: txt,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      raw_json: '{}',
      archived_at: new Date().toISOString(),
    });
  });

  const extracted =
    syntheticActivities.length > 0 ? extractCredentialsAndKeys([], syntheticActivities, [], []) : [];
  extracted.sort((a, b) => (b.secret || '').length - (a.secret || '').length);

  const rescued: SafeDeleteRescuedCredential[] = [];
  const seenLocal = new Set<string>();
  const knownLongSecrets: string[] = [];
  const knownBareSecrets = new Set<string>();
  const knownAzurePairs = new Set<string>();
  const knownOauthTokens = new Set<string>();

  const registerKnownSecret = (raw: string): void => {
    const s = (raw || '').trim();
    if (!s) return;
    if (s.length >= 40) knownLongSecrets.push(s);
    if (/^relay\|https?:\/\/[^|]+\|([^|]{18,})/i.test(s)) {
      const bare = s.split('|')[2]?.trim() || '';
      if (bare.length >= 18) knownBareSecrets.add(bare);
    } else if (/^https?:\/\/[^|]+\|([^|]{16,})(?:\|.*)?$/i.test(s)) {
      const [ep = '', key = ''] = s.split('|');
      const normEp = ep.trim().toLowerCase().replace(/\/+$/, '');
      const cleanKey = key.trim();
      if (normEp && cleanKey) knownAzurePairs.add(`${normEp}|${cleanKey}`);
    } else if (!s.includes('|') && !s.startsWith('{') && s.length >= 18) {
      knownBareSecrets.add(s);
    }
    if (s.startsWith('{') && s.includes('claudeAiOauth')) {
      try {
        const obj = JSON.parse(s) as { claudeAiOauth?: { accessToken?: unknown; refreshToken?: unknown } };
        const oauth = obj?.claudeAiOauth;
        if (oauth && typeof oauth === 'object') {
          const at = typeof oauth.accessToken === 'string' ? oauth.accessToken.trim() : '';
          const rt = typeof oauth.refreshToken === 'string' ? oauth.refreshToken.trim() : '';
          if (at.length >= 20) knownOauthTokens.add(at);
          if (rt.length >= 20) knownOauthTokens.add(rt);
        }
      } catch {
        // ignore JSON parse failure
      }
    }
  };
  for (const s of ctx.knownFullSecrets || []) registerKnownSecret(s);

  const notePrefix = ctx.notePrefix || '删前本地扫盘发现';
  const isTruncatedOrDuplicateOfKnown = (item: { secret: string; kind?: string }): boolean => {
    const clean = (item.secret || '').trim();
    if (!clean) return false;
    if (item.kind === 'claude_oauth_json' || clean.startsWith('{')) {
      try {
        const obj = JSON.parse(clean) as { claudeAiOauth?: { accessToken?: unknown; refreshToken?: unknown } };
        const oauth = obj?.claudeAiOauth;
        if (oauth && typeof oauth === 'object') {
          const at = typeof oauth.accessToken === 'string' ? oauth.accessToken.trim() : '';
          const rt = typeof oauth.refreshToken === 'string' ? oauth.refreshToken.trim() : '';
          const hasFullRt = rt.length >= 60;
          const atKnown = at.length >= 20 && (knownOauthTokens.has(at) || knownLongSecrets.some((ks) => ks.includes(at)));
          const rtKnown = rt.length >= 20 && (knownOauthTokens.has(rt) || knownLongSecrets.some((ks) => ks.includes(rt)));
          if (rtKnown || (!hasFullRt && atKnown)) return true;
        }
      } catch {
        // ignore JSON parse failure
      }
      return false;
    }
    // Canonical variant dedupe: relay|<url>|<sk> <-> bare <sk>
    if (/^relay\|https?:\/\/[^|]+\|([^|]{18,})/i.test(clean)) {
      const bare = clean.split('|')[2]?.trim() || '';
      if (bare && knownBareSecrets.has(bare)) return true;
      return false;
    }
    // Canonical variant dedupe: Azure endpoint|key|api_version (ignore api_version drift)
    if (/^https?:\/\/[^|]+\|([^|]{16,})(?:\|.*)?$/i.test(clean)) {
      const [ep = '', key = ''] = clean.split('|');
      const normEp = ep.trim().toLowerCase().replace(/\/+$/, '');
      const cleanKey = key.trim();
      if (normEp && cleanKey && knownAzurePairs.has(`${normEp}|${cleanKey}`)) return true;
      return false;
    }
    if (clean.includes('|')) return false;
    if (knownBareSecrets.has(clean)) return true;
    if (clean.length < 18 || clean.length >= 155) return false;
    for (const ks of knownLongSecrets) {
      if (ks.length > clean.length + 6 && (ks.startsWith(clean) || ks.includes(clean))) {
        return true;
      }
    }
    return false;
  };
  for (const item of extracted) {
    if (!item.secret && !item.username) continue;
    const cleanSecret = (item.secret || '').trim();
    // Skip sandbox/Codex internal lowercase-hex sk-proj- tokens and incomplete AWS keys
    if (/^sk-proj-[0-9a-f]{20,}$/.test(cleanSecret)) continue;
    if (item.kind === 'aws_ak' || /^(?:AKIA|ASIA)[0-9A-Z]{16}(?:\||$)/.test(cleanSecret)) {
      const parts = cleanSecret.split('|').map((s) => s.trim());
      if (!parts[0] || !parts[1] || (parts[0].startsWith('ASIA') && !parts[3])) continue;
    }
    const h = computeCredentialTagKey(item);
    if (ctx.knownCredHashes.has(h) || seenLocal.has(h)) continue;
    if (isTruncatedOrDuplicateOfKnown(item)) continue;
    seenLocal.add(h);
    registerKnownSecret(cleanSecret);
    const firstSeq = item.sources?.[0]?.seq;
    const sourceFile = firstSeq ? snippetFileBySeq.get(firstSeq) : undefined;
    rescued.push({
      cred_hash: h,
      kind: item.kind,
      provider_group: item.provider_group,
      label: item.label,
      domain: item.domain,
      username: item.username,
      secret: item.secret,
      secret_masked: maskCredentialSecret(item.secret || item.username),
      note: sourceFile ? `${notePrefix} (${sourceFile})` : notePrefix,
      context_snippet: item.context_snippet,
      source_file: sourceFile,
      node_id: ctx.nodeId,
      node_name: ctx.nodeName,
      task_id: ctx.taskId,
      task_name: ctx.taskName,
    });
  }

  return {
    diskBytes: Number(parsed.disk_bytes || 0),
    filesScanned: Number(parsed.files_scanned || 0),
    rescued,
  };
}

export function buildNodeDiskHealthScript(
  deployDir: string,
  sessionExpireDays = 2,
  finishedTaskRetentionHours = 24,
  protectedTaskIds: string[] = [],
): string {
  const safeDir = sanitizeRemoteDeployDir(deployDir);
  const days = Math.max(1, Math.min(90, Math.floor(sessionExpireDays)));
  const retentionHours = Math.max(1, Math.min(720, Math.round(finishedTaskRetentionHours || 24)));
  const cleanProtected = Array.from(
    new Set((protectedTaskIds || []).map((id) => String(id).trim()).filter((id) => SAFE_NUMERIC_TASK_ID_RE.test(id))),
  );

  const pyScript = `
import json, os, re, shutil, subprocess, sys, time

base_dir = ${JSON.stringify(safeDir)}
expire_days = ${days}
retention_hours = ${retentionHours}
master_protected = set(${JSON.stringify(cleanProtected)})
ACTIVE_STATUSES = {"running", "in_progress", "active", "created", "starting", "queued", "pending", "paused", "pausing"}
now = time.time()
cutoff = now - expire_days * 86400
task_cutoff = now - retention_hours * 3600

def parse_size(raw):
    if not raw:
        return 0
    s = str(raw).strip().split()[0]
    m = re.match(r"^([0-9.]+)\\s*([KMGTPE]?i?B|B)?$", s, re.I)
    if not m:
        return 0
    val = float(m.group(1))
    unit = (m.group(2) or "B").upper()
    mult = {
        "B": 1, "KB": 1000, "KIB": 1024, "MB": 1000**2, "MIB": 1024**2,
        "GB": 1000**3, "GIB": 1024**3, "TB": 1000**4, "TIB": 1024**4
    }.get(unit, 1)
    return int(val * mult)

def du_bytes(path):
    if not os.path.exists(path):
        return 0
    try:
        out = subprocess.check_output(["du", "-sb", path], stderr=subprocess.DEVNULL, text=True, timeout=15)
        return int(out.split()[0])
    except Exception:
        total = 0
        try:
            for r, _, fs in os.walk(path):
                for fn in fs:
                    try:
                        total += os.lstat(os.path.join(r, fn)).st_size
                    except OSError:
                        pass
        except OSError:
            pass
        return total

def disk_stats_root():
    if hasattr(os, "statvfs"):
        st = os.statvfs("/")
        total_b = int(st.f_blocks * st.f_frsize)
        used_b = int((st.f_blocks - st.f_bfree) * st.f_frsize)
        avail_b = int(st.f_bavail * st.f_frsize)
    else:
        u = shutil.disk_usage("/")
        total_b, used_b, avail_b = int(u.total), int(u.used), int(u.free)
    denom = used_b + avail_b
    used_pct = round((used_b / denom) * 100, 1) if denom > 0 else 0.0
    return total_b, used_b, avail_b, used_pct

def latest_mtime(path):
    try:
        newest = os.path.getmtime(path)
    except OSError:
        return 0
    if os.path.isdir(path):
        try:
            for entry in os.scandir(path):
                try:
                    mt = entry.stat(follow_symlinks=False).st_mtime
                    if mt > newest:
                        newest = mt
                except OSError:
                    pass
        except OSError:
            pass
    return newest

def load_pg_tasks():
    pg_tasks = {}
    pg_active = set()
    if sys.platform == "win32" or not shutil.which("docker"):
        return False, pg_tasks, pg_active
    try:
        pgc = subprocess.check_output(
            "docker ps --format '{{.Names}}' | grep -i postgres | head -n 1",
            shell=True, text=True, timeout=8, stderr=subprocess.DEVNULL
        ).strip()
        if not pgc:
            return False, pg_tasks, pg_active
        queries = [
            'SELECT id, status, paused, queued, COALESCE(EXTRACT(EPOCH FROM COALESCE(completed_at, updated_at, created_at))::bigint, 0) FROM tasks;',
            'SELECT id, status, false, false, COALESCE(EXTRACT(EPOCH FROM COALESCE(updated_at, created_at))::bigint, 0) FROM tasks;',
        ]
        raw = None
        for q in queries:
            try:
                raw = subprocess.check_output(
                    ["docker", "exec", pgc, "psql", "-U", "artex", "-d", "artex", "-At", "-F", "|", "-c", q],
                    text=True, timeout=10, stderr=subprocess.DEVNULL
                )
                break
            except Exception:
                continue
        if raw is None:
            return False, pg_tasks, pg_active
        for line in raw.splitlines():
            parts = line.split("|")
            if len(parts) < 2:
                continue
            tid = parts[0].strip()
            if not tid.isdigit():
                continue
            st = parts[1].strip().lower()
            is_paused = len(parts) > 2 and parts[2].strip().lower() in ("t", "true", "1")
            is_queued = len(parts) > 3 and parts[3].strip().lower() in ("t", "true", "1")
            ts_val = 0
            if len(parts) > 4:
                try:
                    ts_val = int(float(parts[4].strip() or "0"))
                except ValueError:
                    ts_val = 0
            pg_tasks[tid] = {"status": st, "ts": ts_val}
            if st in ACTIVE_STATUSES or not st or is_paused or is_queued:
                pg_active.add(tid)
        return True, pg_tasks, pg_active
    except Exception:
        return False, pg_tasks, pg_active

total_b, used_b, avail_b, used_pct = disk_stats_root()

tasks_dir = os.path.join(base_dir, "data", "tasks")
sessions_dir = os.path.join(base_dir, "data", "sessions")
traffic_dir = os.path.join(base_dir, "data", "traffic")
trans_dir = os.path.join(base_dir, "data", "transcripts")

tasks_bytes = du_bytes(tasks_dir)
tasks_dir_count = 0
tasks_reclaimable_bytes = 0
tasks_reclaimable_count = 0
pg_ok, pg_tasks, pg_active = load_pg_tasks()
protected = master_protected | pg_active

if os.path.isdir(tasks_dir):
    try:
        for name in os.listdir(tasks_dir):
            fp = os.path.join(tasks_dir, name)
            if not os.path.isdir(fp) or os.path.islink(fp):
                continue
            tasks_dir_count += 1
            if not pg_ok or not name.isdigit() or name in protected:
                continue
            dir_mt = latest_mtime(fp)
            pg_ts = pg_tasks.get(name, {}).get("ts", 0)
            ref_ts = max(dir_mt, pg_ts)
            if ref_ts < task_cutoff and (now - dir_mt) >= 600:
                tasks_reclaimable_count += 1
                tasks_reclaimable_bytes += du_bytes(fp)
    except OSError:
        pass

sessions_bytes = du_bytes(sessions_dir)
sessions_old_bytes = 0
sessions_old_count = 0
if os.path.isdir(sessions_dir):
    try:
        for name in os.listdir(sessions_dir):
            if not (name.startswith("conv-") or name.startswith("fleet-f-")):
                continue
            fp = os.path.join(sessions_dir, name)
            try:
                if latest_mtime(fp) < cutoff:
                    sessions_old_count += 1
                    sessions_old_bytes += du_bytes(fp)
            except OSError:
                pass
    except OSError:
        pass

traffic_bytes = du_bytes(traffic_dir)
transcripts_bytes = du_bytes(trans_dir)

img_reclaim = 0
unused_vols = []
unused_vols_bytes = 0
try:
    df_out = subprocess.check_output(["docker", "system", "df", "--format", "{{json .}}"], stderr=subprocess.DEVNULL, text=True, timeout=15)
    for line in df_out.splitlines():
        line = line.strip()
        if not line:
            continue
        obj = json.loads(line)
        if obj.get("Type") == "Images":
            img_reclaim = parse_size(obj.get("Reclaimable", "0B"))
except Exception:
    pass

try:
    cids = subprocess.check_output(["docker", "ps", "-aq"], stderr=subprocess.DEVNULL, text=True, timeout=10).split()
    mounted = set()
    if cids:
        insp = subprocess.check_output(["docker", "inspect"] + cids, stderr=subprocess.DEVNULL, text=True, timeout=15)
        for cobj in json.loads(insp):
            for mnt in (cobj.get("Mounts") or []):
                if mnt.get("Type") == "volume" and mnt.get("Name"):
                    mounted.add(str(mnt["Name"]).strip())
    all_vols = subprocess.check_output(["docker", "volume", "ls", "-q"], stderr=subprocess.DEVNULL, text=True, timeout=10).split()
    for v in all_vols:
        v = v.strip()
        if v and v not in mounted:
            unused_vols.append(v)
            unused_vols_bytes += du_bytes(os.path.join("/var/lib/docker/volumes", v))
except Exception:
    pass

print(json.dumps({
    "disk_total_bytes": total_b,
    "disk_used_bytes": used_b,
    "disk_avail_bytes": avail_b,
    "disk_used_pct": used_pct,
    "tasks_bytes": tasks_bytes,
    "tasks_dir_count": tasks_dir_count,
    "tasks_reclaimable_bytes": tasks_reclaimable_bytes,
    "tasks_reclaimable_count": tasks_reclaimable_count,
    "sessions_bytes": sessions_bytes,
    "sessions_old_bytes": sessions_old_bytes,
    "sessions_old_count": sessions_old_count,
    "traffic_bytes": traffic_bytes,
    "transcripts_bytes": transcripts_bytes,
    "docker_images_reclaimable_bytes": img_reclaim,
    "docker_unused_volumes": unused_vols,
    "docker_unused_volumes_bytes": unused_vols_bytes
}, ensure_ascii=False))
`.trim();

  const b64 = Buffer.from(pyScript, 'utf8').toString('base64');
  return `python3 -c ${shellQuote(`import base64; exec(base64.b64decode("${b64}").decode("utf-8"))`)}`;
}

export function buildNodeDiskCleanupScript(
  deployDir: string,
  opts: {
    pruneDockerImages: boolean;
    pruneUnusedVolumes: boolean;
    pruneExpiredSessions: boolean;
    sessionExpireDays: number;
    pruneFinishedTasks?: boolean;
    finishedTaskRetentionHours?: number;
    highWatermarkPct?: number;
    protectedTaskIds?: string[];
  },
): string {
  const safeDir = sanitizeRemoteDeployDir(deployDir);
  const days = Math.max(1, Math.min(90, Math.floor(opts.sessionExpireDays || 2)));
  const pruneFinishedTasks = Boolean(opts.pruneFinishedTasks);
  const retentionHours = Math.max(1, Math.min(720, Math.round(opts.finishedTaskRetentionHours || 24)));
  const rawWatermark = Number(opts.highWatermarkPct ?? 0);
  const highWatermarkPct =
    Number.isFinite(rawWatermark) && rawWatermark > 0 ? Math.max(50, Math.min(95, Math.round(rawWatermark))) : 0;
  const cleanProtected = Array.from(
    new Set(
      (opts.protectedTaskIds || [])
        .map((id) => String(id).trim())
        .filter((id) => SAFE_NUMERIC_TASK_ID_RE.test(id)),
    ),
  );

  const pyScript = `
import json, os, shutil, subprocess, sys, time

base_dir = ${JSON.stringify(safeDir)}
prune_images = ${opts.pruneDockerImages ? 'True' : 'False'}
prune_vols = ${opts.pruneUnusedVolumes ? 'True' : 'False'}
prune_sessions = ${opts.pruneExpiredSessions ? 'True' : 'False'}
prune_finished_tasks = ${pruneFinishedTasks ? 'True' : 'False'}
expire_days = ${days}
retention_hours = ${retentionHours}
high_watermark_pct = ${highWatermarkPct}
master_protected = set(${JSON.stringify(cleanProtected)})
ACTIVE_STATUSES = {"running", "in_progress", "active", "created", "starting", "queued", "pending", "paused", "pausing"}

def disk_stats():
    if hasattr(os, "statvfs"):
        st = os.statvfs("/")
        used_b = int((st.f_blocks - st.f_bfree) * st.f_frsize)
        avail_b = int(st.f_bavail * st.f_frsize)
    else:
        u = shutil.disk_usage("/")
        used_b, avail_b = int(u.used), int(u.free)
    denom = used_b + avail_b
    pct = round((used_b / denom) * 100, 1) if denom > 0 else 0.0
    return used_b, avail_b, pct

def du_bytes(path):
    if not os.path.exists(path):
        return 0
    try:
        out = subprocess.check_output(["du", "-sb", path], stderr=subprocess.DEVNULL, text=True, timeout=15)
        return int(out.split()[0])
    except Exception:
        total = 0
        try:
            for r, _, fs in os.walk(path):
                for fn in fs:
                    try:
                        total += os.lstat(os.path.join(r, fn)).st_size
                    except OSError:
                        pass
        except OSError:
            pass
        return total

def latest_mtime(path):
    try:
        newest = os.path.getmtime(path)
    except OSError:
        return 0
    if os.path.isdir(path):
        try:
            for entry in os.scandir(path):
                try:
                    mt = entry.stat(follow_symlinks=False).st_mtime
                    if mt > newest:
                        newest = mt
                except OSError:
                    pass
        except OSError:
            pass
    return newest

def load_pg_tasks():
    pg_tasks = {}
    pg_active = set()
    if sys.platform == "win32" or not shutil.which("docker"):
        return False, pg_tasks, pg_active
    try:
        pgc = subprocess.check_output(
            "docker ps --format '{{.Names}}' | grep -i postgres | head -n 1",
            shell=True, text=True, timeout=8, stderr=subprocess.DEVNULL
        ).strip()
        if not pgc:
            return False, pg_tasks, pg_active
        queries = [
            'SELECT id, status, paused, queued, COALESCE(EXTRACT(EPOCH FROM COALESCE(completed_at, updated_at, created_at))::bigint, 0) FROM tasks;',
            'SELECT id, status, false, false, COALESCE(EXTRACT(EPOCH FROM COALESCE(updated_at, created_at))::bigint, 0) FROM tasks;',
        ]
        raw = None
        for q in queries:
            try:
                raw = subprocess.check_output(
                    ["docker", "exec", pgc, "psql", "-U", "artex", "-d", "artex", "-At", "-F", "|", "-c", q],
                    text=True, timeout=10, stderr=subprocess.DEVNULL
                )
                break
            except Exception:
                continue
        if raw is None:
            return False, pg_tasks, pg_active
        for line in raw.splitlines():
            parts = line.split("|")
            if len(parts) < 2:
                continue
            tid = parts[0].strip()
            if not tid.isdigit():
                continue
            st = parts[1].strip().lower()
            is_paused = len(parts) > 2 and parts[2].strip().lower() in ("t", "true", "1")
            is_queued = len(parts) > 3 and parts[3].strip().lower() in ("t", "true", "1")
            ts_val = 0
            if len(parts) > 4:
                try:
                    ts_val = int(float(parts[4].strip() or "0"))
                except ValueError:
                    ts_val = 0
            pg_tasks[tid] = {"status": st, "ts": ts_val}
            if st in ACTIVE_STATUSES or not st or is_paused or is_queued:
                pg_active.add(tid)
        return True, pg_tasks, pg_active
    except Exception:
        return False, pg_tasks, pg_active

before_used, before_avail, before_pct = disk_stats()
docker_images_pruned = False
removed_vols = []
removed_sessions = 0
removed_tasks = []
high_watermark_triggered = False

if prune_finished_tasks or high_watermark_pct >= 50:
    tasks_dir = os.path.join(base_dir, "data", "tasks")
    pg_ok, pg_tasks, pg_active = load_pg_tasks()
    protected = master_protected | pg_active
    now = time.time()
    task_cutoff = now - retention_hours * 3600
    remaining_candidates = []
    if pg_ok and os.path.isdir(tasks_dir):
        try:
            for name in sorted(os.listdir(tasks_dir)):
                if not name.isdigit() or name in protected:
                    continue
                fp = os.path.join(tasks_dir, name)
                if not os.path.isdir(fp) or os.path.islink(fp):
                    continue
                dir_mt = latest_mtime(fp)
                pg_ts = pg_tasks.get(name, {}).get("ts", 0)
                ref_ts = max(dir_mt, pg_ts)
                if prune_finished_tasks and ref_ts < task_cutoff and (now - dir_mt) >= 600:
                    shutil.rmtree(fp, ignore_errors=True)
                    removed_tasks.append(name)
                elif (now - dir_mt) >= 900:
                    remaining_candidates.append((name, fp, ref_ts))
        except OSError:
            pass

    if pg_ok and high_watermark_pct >= 50 and remaining_candidates:
        _, _, cur_pct = disk_stats()
        if cur_pct >= high_watermark_pct:
            target_pct = max(50, high_watermark_pct - 15)
            scored = []
            for name, fp, ref_ts in remaining_candidates:
                sz = du_bytes(fp)
                # Prefer evicting huge finished task dirs (>=200MB) first to drop watermark fast, then oldest
                scored.append((0 if sz >= 200 * 1024 * 1024 else 1, -sz if sz >= 200 * 1024 * 1024 else ref_ts, name, fp))
            scored.sort()
            for _, _, name, fp in scored:
                _, _, cur_pct = disk_stats()
                if cur_pct < target_pct:
                    break
                if os.path.isdir(fp):
                    shutil.rmtree(fp, ignore_errors=True)
                    removed_tasks.append(name)
                    high_watermark_triggered = True

if prune_images:
    try:
        subprocess.run(["docker", "image", "prune", "-a", "-f"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=90)
        subprocess.run(["docker", "builder", "prune", "-f"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=45)
        docker_images_pruned = True
    except Exception:
        pass

if prune_vols:
    try:
        cids = subprocess.check_output(["docker", "ps", "-aq"], stderr=subprocess.DEVNULL, text=True, timeout=10).split()
        mounted = set()
        if cids:
            insp = subprocess.check_output(["docker", "inspect"] + cids, stderr=subprocess.DEVNULL, text=True, timeout=15)
            for cobj in json.loads(insp):
                for mnt in (cobj.get("Mounts") or []):
                    if mnt.get("Type") == "volume" and mnt.get("Name"):
                        mounted.add(str(mnt["Name"]).strip())
        all_vols = subprocess.check_output(["docker", "volume", "ls", "-q"], stderr=subprocess.DEVNULL, text=True, timeout=10).split()
        for v in all_vols:
            v = v.strip()
            if v and v not in mounted:
                r = subprocess.run(["docker", "volume", "rm", v], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)
                if r.returncode == 0:
                    removed_vols.append(v)
    except Exception:
        pass

if prune_sessions:
    sessions_dir = os.path.join(base_dir, "data", "sessions")
    cutoff = time.time() - expire_days * 86400
    staging_cutoff = time.time() - min(expire_days * 86400, 7200)
    if os.path.isdir(sessions_dir):
        try:
            for name in os.listdir(sessions_dir):
                if not (name.startswith("conv-") or name.startswith("fleet-f-")):
                    continue
                fp = os.path.join(sessions_dir, name)
                c_ref = staging_cutoff if name.startswith("fleet-f-") else cutoff
                try:
                    if latest_mtime(fp) < c_ref:
                        if os.path.isdir(fp) and not os.path.islink(fp):
                            shutil.rmtree(fp, ignore_errors=True)
                            removed_sessions += 1
                        elif os.path.isfile(fp):
                            os.unlink(fp)
                            removed_sessions += 1
                except OSError:
                    pass
        except OSError:
            pass
    del_staging_dir = os.path.join(base_dir, "data", ".delete-staging")
    if os.path.isdir(del_staging_dir):
        del_cutoff = time.time() - 3600
        try:
            for name in os.listdir(del_staging_dir):
                fp = os.path.join(del_staging_dir, name)
                try:
                    if latest_mtime(fp) < del_cutoff:
                        shutil.rmtree(fp, ignore_errors=True)
                except OSError:
                    pass
        except OSError:
            pass

after_used, after_avail, after_pct = disk_stats()
reclaimed = max(0, after_avail - before_avail)

print(json.dumps({
    "before_used_pct": before_pct,
    "after_used_pct": after_pct,
    "before_avail_bytes": before_avail,
    "after_avail_bytes": after_avail,
    "reclaimed_bytes": reclaimed,
    "docker_images_pruned": docker_images_pruned,
    "docker_volumes_removed": removed_vols,
    "expired_sessions_removed": removed_sessions,
    "finished_tasks_removed": removed_tasks,
    "high_watermark_triggered": high_watermark_triggered
}, ensure_ascii=False))
`.trim();

  const b64 = Buffer.from(pyScript, 'utf8').toString('base64');
  return `python3 -c ${shellQuote(`import base64; exec(base64.b64decode("${b64}").decode("utf-8"))`)}`;
}

export type RemoteSshExecFn = (
  node: NodePublic,
  command: string,
  timeoutMs?: number,
) => Promise<{ code: number; stdout: string; stderr: string }>;

async function runWithConcurrency<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const current = items[idx++];
      await worker(current);
    }
  });
  await Promise.all(runners);
}

export class TaskCleanupManager {
  private readonly db: FleetDB;
  private readonly artexClient: ArtexClient;
  private execOnNodeFn: RemoteSshExecFn;
  private hasCustomExecRunner = false;
  private defaultGetActiveCredentialsFn?: (nodeId?: string, taskId?: string) => Promise<AggregatedCredentialItem[]>;
  private defaultAfterRescueSavedFn?: (nodeIds: string[]) => void;
  private readonly preDispatchLastCheckMs = new Map<string, number>();

  constructor(db: FleetDB, artexClient: ArtexClient, execOnNodeFn?: RemoteSshExecFn) {
    this.db = db;
    this.artexClient = artexClient;
    this.hasCustomExecRunner = Boolean(execOnNodeFn);
    this.execOnNodeFn = execOnNodeFn ?? ((node, cmd, timeoutMs) => this.defaultExecOnNode(node, cmd, timeoutMs));
  }

  setRemoteSshExecForTest(fn: RemoteSshExecFn): void {
    this.hasCustomExecRunner = true;
    this.execOnNodeFn = fn;
  }

  setDefaultCredentialHooks(hooks: {
    getActiveCredentials: (nodeId?: string, taskId?: string) => Promise<AggregatedCredentialItem[]>;
    afterRescueSaved?: (nodeIds: string[]) => void;
  }): void {
    this.defaultGetActiveCredentialsFn = hooks.getActiveCredentials;
    this.defaultAfterRescueSavedFn = hooks.afterRescueSaved;
  }

  private resolveGetActiveCredentials(): (nodeId?: string, taskId?: string) => Promise<AggregatedCredentialItem[]> {
    if (this.defaultGetActiveCredentialsFn) {
      return this.defaultGetActiveCredentialsFn;
    }
    return async (nodeId?: string, taskId?: string) => {
      const sessions = this.db.listSessionIndex({ nodeId, taskId });
      const activities = this.db.listCredentialCandidateActivities({ nodeId, taskId });
      const reports = this.db
        .listTaskReports({ nodeId })
        .filter((r) => (!taskId || r.task_id === taskId) && Boolean(r.markdown?.trim()));
      const findings: Array<Record<string, unknown>> = [];
      for (const snap of this.db.listSnapshots()) {
        if (nodeId && snap.node_id !== nodeId) continue;
        for (const f of snap.findings || []) {
          if (!f || typeof f !== 'object') continue;
          const rec = f as Record<string, unknown>;
          if (taskId && String(rec.task_id ?? '').trim() !== String(taskId)) continue;
          findings.push({ ...rec, _node_id: snap.node_id });
        }
      }
      return extractCredentialsAndKeys(sessions, activities, findings, reports);
    };
  }

  async safeAutoDeleteTasks(
    node: NodePublic,
    taskIds: string[],
  ): Promise<{ deletedTaskIds: string[]; preservedCount: number; rescuedCount: number }> {
    const uniqueIds = Array.from(
      new Set(taskIds.map((id) => String(id).trim()).filter((id) => SAFE_NUMERIC_TASK_ID_RE.test(id))),
    );
    if (uniqueIds.length === 0) {
      return { deletedTaskIds: [], preservedCount: 0, rescuedCount: 0 };
    }
    const getActiveCredentials = this.resolveGetActiveCredentials();
    const targets: SafeDeleteTaskTarget[] = uniqueIds.map((tid) => ({ node_id: node.id, task_id: tid }));
    const scanRemoteDisk = Boolean(this.db.getNodeSecrets(node.id)) || this.hasCustomExecRunner;

    const pre = await this.preflightSafeDelete({
      targets,
      scanRemoteDisk,
      getActiveCredentials,
    });
    const deletableItems = pre.items.filter((i) => i.deletable);
    if (deletableItems.length === 0) {
      return { deletedTaskIds: [], preservedCount: 0, rescuedCount: 0 };
    }
    const rescuedToSave = deletableItems.flatMap((i) => i.rescued_candidates || []);
    const delOut = await this.executeSafeDelete({
      targets: deletableItems.map((i) => ({ node_id: i.node_id, task_id: i.task_id })),
      rescuedCredentialsToSave: rescuedToSave,
      deleteRemoteTask: true,
      getActiveCredentials,
      afterRescueSaved: this.defaultAfterRescueSavedFn,
    });
    return {
      deletedTaskIds: delOut.results.filter((r) => r.ok).map((r) => r.task_id),
      preservedCount: delOut.totals.preserved,
      rescuedCount: delOut.totals.rescued,
    };
  }

  private selectFinishedTaskCandidates(
    sysDisk: SystemDiskResponse,
    protectedIds: Set<string>,
  ): Array<{ id: string; updatedMs: number; sizeBytes: number }> {
    const nowMs = Date.now();
    const graceMs = 10 * 60 * 1000;
    const out: Array<{ id: string; updatedMs: number; sizeBytes: number }> = [];
    for (const t of sysDisk.tasks || []) {
      const tid = String(t?.id ?? '').trim();
      if (!SAFE_NUMERIC_TASK_ID_RE.test(tid) || protectedIds.has(tid)) continue;
      if (!isTaskStatusDeletable(t.status).deletable) continue;
      const updatedMs = t.updated_at ? Date.parse(t.updated_at) : 0;
      if (!Number.isFinite(updatedMs) || updatedMs <= 0) continue;
      if (nowMs - updatedMs < graceMs) continue;
      const sizeBytes =
        Math.max(0, Number(t.workspace_bytes || 0)) +
        Math.max(0, Number(t.transcript_bytes || 0)) +
        Math.max(0, Number(t.noa_bytes || 0));
      out.push({ id: tid, updatedMs, sizeBytes });
    }
    out.sort((a, b) => a.updatedMs - b.updatedMs);
    return out;
  }

  async prepareNodeDiskBeforeDispatch(node: NodePublic): Promise<void> {
    try {
      const cfg = this.db.getFleetSettings().disk_auto_cleanup ?? DEFAULT_DISK_AUTO_CLEANUP_CONFIG;
      if (cfg.enabled === false || cfg.pre_dispatch_cleanup === false) {
        return;
      }
      const nowMs = Date.now();
      const prevCheck = this.preDispatchLastCheckMs.get(node.id) ?? 0;
      if (nowMs - prevCheck < 60_000) {
        return;
      }
      this.preDispatchLastCheckMs.set(node.id, nowMs);

      const sysDisk = await this.artexClient.getSystemDisk(node, { detail: true, timeoutMs: 8000 }).catch(() => null);
      if (!sysDisk) {
        return;
      }

      const protectedMap = this.collectMasterProtectedTaskIdsByNode();
      const protectedSet = new Set(protectedMap.get(node.id) || []);
      const candidates = this.selectFinishedTaskCandidates(sysDisk, protectedSet);

      const preWm = Number(cfg.pre_dispatch_watermark_pct ?? 50);
      const maxFinished = Math.max(0, Number(cfg.pre_dispatch_max_finished_tasks ?? 2));
      const critWm = Number(cfg.critical_gc_watermark_pct ?? 85);

      let toDelete: Array<{ id: string }> = [];
      if (preWm > 0 && sysDisk.used_pct >= preWm) {
        toDelete = candidates;
      } else if (candidates.length > maxFinished) {
        toDelete = candidates.slice(0, candidates.length - maxFinished);
      }

      let deletedCount = 0;
      let savedCreds = 0;
      if (toDelete.length > 0) {
        const delRes = await this.safeAutoDeleteTasks(
          node,
          toDelete.map((c) => c.id),
        );
        deletedCount = delRes.deletedTaskIds.length;
        savedCreds = delRes.preservedCount + delRes.rescuedCount;
      }

      let gcReclaimed = 0;
      if (critWm > 0 && sysDisk.used_pct >= critWm) {
        const postDisk =
          deletedCount > 0
            ? (await this.artexClient.getSystemDisk(node, { detail: false, timeoutMs: 5000 }).catch(() => null)) ?? sysDisk
            : sysDisk;
        if (postDisk.used_pct >= critWm) {
          const gcRes = await this.artexClient
            .runSystemDiskGC(
              node,
              {
                clean_os_tmp_older_than_sec: 3600,
                clean_staging_older_than_sec: 7200,
                trim_running_tasks: true,
                running_idle_age_sec: 1800,
              },
              25000,
            )
            .catch(() => null);
          gcReclaimed = gcRes?.reclaimed_bytes ?? 0;
        }
      }

      if (deletedCount > 0 || gcReclaimed > 0) {
        this.db.addLog({
          level: 'info',
          category: 'node',
          node_id: node.id,
          node_name: node.name,
          title: `派单前磁盘自动清场 (${sysDisk.used_pct}%)`,
          detail: `安全清理已结单任务 ${deletedCount} 个（删前打捞/沉淀凭据 ${savedCreds} 条）${
            gcReclaimed > 0 ? ` · 运行中瘦身释放 ${(gcReclaimed / (1024 * 1024)).toFixed(1)} MB` : ''
          }`,
        });
      }
    } catch {
      // Pre-dispatch cleanup is best-effort and must never fail or block task dispatch.
    }
  }

  private async defaultExecOnNode(
    node: NodePublic,
    command: string,
    timeoutMs = 30000,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const secrets = this.db.getNodeSecrets(node.id);
    if (!secrets) {
      throw new Error('节点 SSH 凭据缺失');
    }
    const conn = await SSHConnection.connect(node, secrets, 15000);
    try {
      return await conn.exec(command, {
        sudo: node.use_sudo,
        sudoPassword: secrets.sudo_password,
        timeoutMs,
      });
    } finally {
      conn.close();
    }
  }

  async preflightSafeDelete(opts: {
    targets: SafeDeleteTaskTarget[];
    scanRemoteDisk?: boolean;
    getActiveCredentials: (nodeId?: string, taskId?: string) => Promise<AggregatedCredentialItem[]>;
  }): Promise<SafeDeletePreflightResponse> {
    const scanDisk = opts.scanRemoteDisk !== false;
    const dedupTargets: SafeDeleteTaskTarget[] = [];
    const seen = new Set<string>();
    for (const t of opts.targets) {
      const nid = String(t?.node_id || '').trim();
      const tid = String(t?.task_id || '').trim();
      if (!nid || !tid) continue;
      const k = `${nid}::${tid}`;
      if (seen.has(k)) continue;
      seen.add(k);
      dedupTargets.push({ node_id: nid, task_id: tid });
    }

    // Build global known-credential hash set & known full secrets once (active + archived/dismissed + preserved + manual)
    const allActive = await opts.getActiveCredentials();
    const knownHashes = new Set<string>();
    const knownSecretSet = new Set<string>();
    const trackKnownSecret = (raw?: string) => {
      const clean = (raw || '').trim();
      if (clean.length >= 20) knownSecretSet.add(clean);
      if (clean.includes('|')) {
        for (const seg of clean.split('|')) {
          const p = seg.trim();
          if (p.length >= 20 && !/^https?:\/\//i.test(p)) knownSecretSet.add(p);
        }
      }
    };
    for (const c of allActive) {
      knownHashes.add(computeCredentialTagKey(c));
      trackKnownSecret(c.secret);
    }
    for (const h of this.db.getDismissedCredentialHashes()) knownHashes.add(h);
    for (const arch of this.db.listArchivedCredentials()) trackKnownSecret(arch.secret);
    for (const p of this.db.listPreservedCredentials()) {
      knownHashes.add(computeCredentialTagKey(p));
      trackKnownSecret(p.secret);
    }
    for (const m of this.db.listManualCredentials()) {
      knownHashes.add(computeCredentialTagKey(m));
      trackKnownSecret(m.secret);
    }
    const knownFullSecrets = Array.from(knownSecretSet);

    const results: SafeDeleteTaskPreflightItem[] = new Array(dedupTargets.length);

    await runWithConcurrency(
      dedupTargets.map((target, index) => ({ target, index })),
      3,
      async ({ target, index }) => {
        const node = this.db.getNode(target.node_id);
        const sess = this.db.listSessionIndex({ nodeId: target.node_id, taskId: target.task_id })[0];
        const nodeName = node?.name || sess?.node_name || target.node_id;
        let taskName = sess?.task_name || `Task #${target.task_id}`;
        let taskStatus = sess?.task_status || '';
        let explorationId: string | undefined;

        if (!node) {
          results[index] = {
            node_id: target.node_id,
            node_name: nodeName,
            task_id: target.task_id,
            task_name: taskName,
            task_status: taskStatus || 'unknown',
            deletable: false,
            blocked_reason: '节点不存在或已被移除',
            archived_activity_count: this.db.countArchivedActivities(target.node_id, target.task_id),
            existing_credentials_count: 0,
            has_task_report: Boolean(this.db.getTaskReport(target.node_id, target.task_id)?.markdown?.trim()),
            remote_disk_bytes: null,
            remote_scan_status: 'skipped',
            rescued_candidates: [],
          };
          return;
        }

        // Refresh live status + exploration_id + credentials + report before preflight decision
        const liveTask = await this.artexClient.getTask(node, target.task_id).catch(() => null);
        if (liveTask) {
          if (typeof liveTask.status === 'string' && liveTask.status.trim()) {
            taskStatus = liveTask.status.trim();
          }
          if (typeof liveTask.name === 'string' && liveTask.name.trim()) {
            taskName = liveTask.name.trim();
          }
          if (liveTask.exploration_id !== undefined && liveTask.exploration_id !== null) {
            explorationId = String(liveTask.exploration_id).trim();
          }
        }

        const guard = isTaskStatusDeletable(taskStatus);
        const archivedCount = this.db.countArchivedActivities(node.id, target.task_id);

        // Ensure latest task report is cached before deletion (tiny markdown, kept forever)
        let hasReport = Boolean(this.db.getTaskReport(node.id, target.task_id)?.markdown?.trim());
        if (guard.deletable && !hasReport) {
          const freshMd = await this.artexClient.getTaskReport(node, target.task_id).catch(() => '');
          if (freshMd && freshMd.trim()) {
            this.db.upsertTaskReport({
              node_id: node.id,
              task_id: target.task_id,
              node_name: node.name,
              task_name: taskName,
              task_status: taskStatus,
              findings_count: countFindingsFromReportMarkdown(freshMd),
              markdown: freshMd,
              fetched_at: new Date().toISOString(),
              error: '',
            });
            hasReport = true;
          }
        }

        // Pull task-scoped active credentials (also refreshes /api/tasks/:id/credentials) + live task findings
        const [taskCreds, liveFindingsRaw] = await Promise.all([
          opts.getActiveCredentials(node.id, target.task_id).catch(() => []),
          this.artexClient.listFindings(node).catch(() => []),
        ]);
        const taskLiveFindings = liveFindingsRaw
          .filter((f) => String(f?.task_id ?? '').trim() === String(target.task_id))
          .map((f) => ({ ...f, _node_id: node.id, _node_name: node.name }));
        const liveFindingCreds =
          taskLiveFindings.length > 0 ? extractCredentialsAndKeys([], [], taskLiveFindings, []) : [];
        const existingHashes = new Set<string>();
        for (const c of taskCreds) {
          if ((c.sources || []).some((s) => s.node_id === node.id && String(s.task_id) === String(target.task_id))) {
            existingHashes.add(computeCredentialTagKey(c));
          }
        }
        const dismissedHashes = this.db.getDismissedCredentialHashes();
        for (const fc of liveFindingCreds) {
          const h = computeCredentialTagKey(fc);
          if (!dismissedHashes.has(h)) existingHashes.add(h);
        }
        const existingCredsCount = existingHashes.size;

        let remoteDiskBytes: number | null = null;
        let remoteScanStatus: 'scanned' | 'skipped' | 'error' = 'skipped';
        let remoteScanError: string | undefined;
        let remoteFilesScanned: number | undefined;
        let rescuedCandidates: SafeDeleteRescuedCredential[] = [];

        if (guard.deletable && scanDisk) {
          if (!SAFE_NUMERIC_TASK_ID_RE.test(target.task_id)) {
            remoteScanStatus = 'skipped';
          } else {
            try {
              const cmd = buildRemoteTaskDiskScanScript(node.deploy_dir || '/opt/artex', target.task_id, explorationId);
              const execRes = await this.execOnNodeFn(node, cmd, 30000);
              if (execRes.code !== 0) {
                throw new Error(execRes.stderr.trim() || `SSH exit ${execRes.code}`);
              }
              const parsed = parseRemoteTaskDiskScanOutput(execRes.stdout, {
                nodeId: node.id,
                nodeName: node.name,
                taskId: target.task_id,
                taskName,
                knownCredHashes: knownHashes,
                knownFullSecrets,
              });
              remoteDiskBytes = parsed.diskBytes;
              remoteFilesScanned = parsed.filesScanned;
              rescuedCandidates = parsed.rescued;
              remoteScanStatus = 'scanned';
            } catch (err) {
              remoteScanStatus = 'error';
              remoteScanError = err instanceof Error ? err.message : String(err);
            }
          }
        }

        results[index] = {
          node_id: node.id,
          node_name: node.name,
          task_id: target.task_id,
          task_name: taskName,
          task_status: taskStatus || 'unknown',
          deletable: guard.deletable,
          ...(guard.reason ? { blocked_reason: guard.reason } : {}),
          archived_activity_count: archivedCount,
          existing_credentials_count: existingCredsCount,
          has_task_report: hasReport,
          remote_disk_bytes: remoteDiskBytes,
          remote_scan_status: remoteScanStatus,
          ...(remoteScanError ? { remote_scan_error: remoteScanError } : {}),
          ...(remoteFilesScanned !== undefined ? { remote_files_scanned: remoteFilesScanned } : {}),
          rescued_candidates: rescuedCandidates,
        };
      },
    );

    // Deduplicate rescued candidates globally across multi-task preflight
    const globalRescuedSeen = new Set<string>();
    for (const item of results) {
      item.rescued_candidates = item.rescued_candidates.filter((c) => {
        if (globalRescuedSeen.has(c.cred_hash)) return false;
        globalRescuedSeen.add(c.cred_hash);
        return true;
      });
    }

    return {
      items: results,
      summary: {
        total_tasks: results.length,
        deletable_tasks: results.filter((i) => i.deletable).length,
        blocked_tasks: results.filter((i) => !i.deletable).length,
        total_existing_credentials_to_preserve: results.reduce((a, i) => a + i.existing_credentials_count, 0),
        total_rescued_candidates: results.reduce((a, i) => a + i.rescued_candidates.length, 0),
        total_archived_activities: results.reduce((a, i) => a + i.archived_activity_count, 0),
        total_remote_disk_bytes: results.reduce((a, i) => a + (i.remote_disk_bytes || 0), 0),
      },
    };
  }

  async executeSafeDelete(opts: {
    targets: SafeDeleteTaskTarget[];
    rescuedCredentialsToSave?: SafeDeleteRescuedCredential[];
    deleteRemoteTask?: boolean;
    getActiveCredentials: (nodeId?: string, taskId?: string) => Promise<AggregatedCredentialItem[]>;
    afterRescueSaved?: (nodeIds: string[]) => void;
  }): Promise<{ results: SafeDeleteExecuteTaskResult[]; totals: { deleted: number; failed: number; preserved: number; rescued: number; activities_deleted: number } }> {
    const deleteRemote = opts.deleteRemoteTask !== false;
    const rescuedByTask = new Map<string, SafeDeleteRescuedCredential[]>();
    for (const rc of opts.rescuedCredentialsToSave || []) {
      const k = `${rc.node_id}::${rc.task_id}`;
      const arr = rescuedByTask.get(k) || [];
      arr.push(rc);
      rescuedByTask.set(k, arr);
    }

    const dedupTargets: SafeDeleteTaskTarget[] = [];
    const seen = new Set<string>();
    for (const t of opts.targets) {
      const nid = String(t?.node_id || '').trim();
      const tid = String(t?.task_id || '').trim();
      if (!nid || !tid) continue;
      const k = `${nid}::${tid}`;
      if (seen.has(k)) continue;
      seen.add(k);
      dedupTargets.push({ node_id: nid, task_id: tid });
    }

    const results: SafeDeleteExecuteTaskResult[] = new Array(dedupTargets.length);
    const touchedNodeIds = new Set<string>();

    await runWithConcurrency(
      dedupTargets.map((target, index) => ({ target, index })),
      3,
      async ({ target, index }) => {
        const node = this.db.getNode(target.node_id);
        const sess = this.db.listSessionIndex({ nodeId: target.node_id, taskId: target.task_id })[0];
        const nodeName = node?.name || sess?.node_name || target.node_id;
        let taskName = sess?.task_name || `Task #${target.task_id}`;
        let taskStatus = sess?.task_status || '';

        if (!node) {
          results[index] = {
            node_id: target.node_id,
            node_name: nodeName,
            task_id: target.task_id,
            task_name: taskName,
            ok: false,
            error: '节点不存在',
            preserved_credentials: 0,
            rescued_saved: 0,
            remote_deleted: false,
            local_activities_deleted: 0,
            local_session_deleted: false,
            report_kept: Boolean(this.db.getTaskReport(target.node_id, target.task_id)?.markdown?.trim()),
          };
          return;
        }

        let savedPreservedSoFar = 0;
        let savedRescuedSoFar = 0;
        try {
          // 1. Live status guard: NEVER delete a running or paused task
          const liveTask = await this.artexClient.getTask(node, target.task_id).catch(() => null);
          if (liveTask) {
            if (typeof liveTask.status === 'string' && liveTask.status.trim()) taskStatus = liveTask.status.trim();
            if (typeof liveTask.name === 'string' && liveTask.name.trim()) taskName = liveTask.name.trim();
          }
          const guard = isTaskStatusDeletable(taskStatus);
          if (!guard.deletable) {
            results[index] = {
              node_id: node.id,
              node_name: node.name,
              task_id: target.task_id,
              task_name: taskName,
              ok: false,
              error: guard.reason || '当前任务状态不允许删除',
              preserved_credentials: 0,
              rescued_saved: 0,
              remote_deleted: false,
              local_activities_deleted: 0,
              local_session_deleted: false,
              report_kept: Boolean(this.db.getTaskReport(node.id, target.task_id)?.markdown?.trim()),
            };
            return;
          }

          // 2. Cache task report if not yet saved
          let reportKept = Boolean(this.db.getTaskReport(node.id, target.task_id)?.markdown?.trim());
          if (!reportKept) {
            const freshMd = await this.artexClient.getTaskReport(node, target.task_id).catch(() => '');
            if (freshMd && freshMd.trim()) {
              this.db.upsertTaskReport({
                node_id: node.id,
                task_id: target.task_id,
                node_name: node.name,
                task_name: taskName,
                task_status: taskStatus,
                findings_count: countFindingsFromReportMarkdown(freshMd),
                markdown: freshMd,
                fetched_at: new Date().toISOString(),
                error: '',
              });
              reportKept = true;
            }
          }

          // 3. Freeze ALL active credentials belonging to this task (including live findings & cached report) into permanent preserved_credentials vault
          const [taskActiveCreds, liveFindingsRaw] = await Promise.all([
            opts.getActiveCredentials(node.id, target.task_id),
            this.artexClient.listFindings(node).catch(() => []),
          ]);
          const taskLiveFindings = liveFindingsRaw
            .filter((f) => String(f?.task_id ?? '').trim() === String(target.task_id))
            .map((f) => ({ ...f, _node_id: node.id, _node_name: node.name }));
          const liveFindingCreds =
            taskLiveFindings.length > 0 ? extractCredentialsAndKeys([], [], taskLiveFindings, []) : [];
          const dismissedHashes = this.db.getDismissedCredentialHashes();
          const matchingMap = new Map<string, AggregatedCredentialItem>();
          for (const c of taskActiveCreds) {
            if ((c.sources || []).some((s) => s.node_id === node.id && String(s.task_id) === String(target.task_id))) {
              matchingMap.set(computeCredentialTagKey(c), c);
            }
          }
          for (const fc of liveFindingCreds) {
            const h = computeCredentialTagKey(fc);
            if (!dismissedHashes.has(h) && !matchingMap.has(h)) {
              matchingMap.set(h, fc);
            }
          }
          const preservedCount = this.db.upsertPreservedCredentials(Array.from(matchingMap.values()));
          savedPreservedSoFar = preservedCount;

          // 4. Save any user-approved rescued missed credentials from preflight disk scan
          const rescuedItems = rescuedByTask.get(`${node.id}::${target.task_id}`) || [];
          const rescuedSaved =
            rescuedItems.length > 0
              ? this.db.upsertPreservedCredentials(
                  rescuedItems.map((rc) => ({
                    source: 'session_extract' as const,
                    kind: rc.kind,
                    provider_group: rc.provider_group,
                    label: rc.label,
                    domain: rc.domain,
                    username: rc.username,
                    secret: rc.secret,
                    note: rc.note || '删前本地扫盘补录凭据',
                    context_snippet: rc.context_snippet || rc.note || '',
                    sources: [
                      {
                        node_id: node.id,
                        node_name: node.name,
                        task_id: target.task_id,
                        task_name: taskName,
                      },
                    ],
                  })),
                )
              : 0;
          savedRescuedSoFar = rescuedSaved;
          if (rescuedSaved > 0) touchedNodeIds.add(node.id);

          // 5. Delete task on remote child ARTEX node (files + transcripts + traffic + findings + llm_records)
          let remoteDeleted = false;
          let remoteAlreadyGone = false;
          let remoteFilesDeleted = false;
          if (deleteRemote) {
            const delOut = await this.artexClient.deleteTask(node, target.task_id, {
              delete_assets: false,
              delete_traffic: true,
              delete_files: true,
              delete_findings: true,
              delete_llm_records: true,
            });
            remoteDeleted = true;
            remoteAlreadyGone = Boolean(delOut.already_gone);
            remoteFilesDeleted = Boolean(delOut.files_deleted);
          }

          // 6. Clean Master local session_index + archived_activities + snapshot entries (KEEP reports & preserved vault)
          const localPurge = this.db.purgeLocalTaskSessionData(node.id, target.task_id);

          this.db.addLog({
            level: 'info',
            category: 'session',
            node_id: node.id,
            node_name: node.name,
            title: `安全清理旧任务 #${target.task_id} (${taskName})`,
            detail: `永久沉淀凭据 ${preservedCount} 条 · 补录漏网凭据 ${rescuedSaved} 条 · 清理主控流水 ${localPurge.activitiesDeleted} 条 · 子机删除=${remoteDeleted ? (remoteAlreadyGone ? '已不存在' : '成功') : '跳过'}`,
          });

          results[index] = {
            node_id: node.id,
            node_name: node.name,
            task_id: target.task_id,
            task_name: taskName,
            ok: true,
            preserved_credentials: preservedCount,
            rescued_saved: rescuedSaved,
            remote_deleted: remoteDeleted,
            ...(remoteAlreadyGone ? { remote_already_gone: true } : {}),
            remote_files_deleted: remoteFilesDeleted,
            local_activities_deleted: localPurge.activitiesDeleted,
            local_session_deleted: localPurge.sessionDeleted,
            report_kept: reportKept,
          };
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const isDisconnect = /fetch failed|ECONNRESET|socket hang up|aborted|timeout|502|503|504/i.test(rawMsg);
          const rescueNote =
            savedRescuedSoFar > 0 || savedPreservedSoFar > 0
              ? `（已安全沉淀/补录 ${savedPreservedSoFar + savedRescuedSoFar} 条凭据至永久库，不会丢失）`
              : '';
          const friendlyErr = isDisconnect
            ? `子机删除任务时连接中断或超时（子机可能因运行中任务内存波动重启），旧任务未删除，请稍后重试${rescueNote}：${rawMsg}`
            : `${rawMsg}${rescueNote}`;
          results[index] = {
            node_id: node.id,
            node_name: node.name,
            task_id: target.task_id,
            task_name: taskName,
            ok: false,
            error: friendlyErr,
            preserved_credentials: savedPreservedSoFar,
            rescued_saved: savedRescuedSoFar,
            remote_deleted: false,
            local_activities_deleted: 0,
            local_session_deleted: false,
            report_kept: Boolean(this.db.getTaskReport(node.id, target.task_id)?.markdown?.trim()),
          };
        }
      },
    );

    if (touchedNodeIds.size > 0 && opts.afterRescueSaved) {
      opts.afterRescueSaved(Array.from(touchedNodeIds));
    }

    return {
      results,
      totals: {
        deleted: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok).length,
        preserved: results.reduce((a, r) => a + r.preserved_credentials, 0),
        rescued: results.reduce((a, r) => a + r.rescued_saved, 0),
        activities_deleted: results.reduce((a, r) => a + r.local_activities_deleted, 0),
      },
    };
  }

  private collectMasterProtectedTaskIdsByNode(): Map<string, string[]> {
    const byNode = new Map<string, Set<string>>();
    const add = (nodeId: string, taskId: unknown, rawStatus: unknown) => {
      const st = String(rawStatus || '').trim().toLowerCase();
      const tid = String(taskId ?? '').trim();
      if (!nodeId || !SAFE_NUMERIC_TASK_ID_RE.test(tid)) return;
      if (!st || ACTIVE_PROTECTED_STATUSES.has(st)) {
        const set = byNode.get(nodeId) ?? new Set<string>();
        set.add(tid);
        byNode.set(nodeId, set);
      }
    };
    try {
      for (const s of this.db.listSessionIndex()) {
        add(s.node_id, s.task_id, s.task_status);
      }
    } catch {
      // ignore
    }
    try {
      for (const snap of this.db.listSnapshots()) {
        for (const t of snap.tasks || []) {
          add(snap.node_id, t.id, t.status);
        }
      }
    } catch {
      // ignore
    }
    const out = new Map<string, string[]>();
    for (const [k, v] of byNode.entries()) {
      out.set(k, Array.from(v));
    }
    return out;
  }

  async inspectClusterDiskHealth(opts?: {
    nodeIds?: string[];
    sessionExpireDays?: number;
    finishedTaskRetentionHours?: number;
  }): Promise<NodeDiskHealthItem[]> {
    const allNodes = this.db.listNodes();
    const filterSet = opts?.nodeIds && opts.nodeIds.length > 0 ? new Set(opts.nodeIds) : null;
    const nodes = filterSet ? allNodes.filter((n) => filterSet.has(n.id)) : allNodes;
    const diskCfg = this.db.getFleetSettings().disk_auto_cleanup ?? DEFAULT_DISK_AUTO_CLEANUP_CONFIG;
    const expireDays = Math.max(1, Math.min(90, Math.floor(opts?.sessionExpireDays || diskCfg.session_expire_days || 2)));
    const retentionHours = Math.max(
      1,
      Math.min(720, Math.round(opts?.finishedTaskRetentionHours || diskCfg.finished_task_retention_hours || 24)),
    );
    const protectedByNode = this.collectMasterProtectedTaskIdsByNode();
    const items: NodeDiskHealthItem[] = new Array(nodes.length);

    await runWithConcurrency(
      nodes.map((node, index) => ({ node, index })),
      4,
      async ({ node, index }) => {
        const checkedAt = new Date().toISOString();
        try {
          const cmd = buildNodeDiskHealthScript(
            node.deploy_dir || '/opt/artex',
            expireDays,
            retentionHours,
            protectedByNode.get(node.id) || [],
          );
          const res = await this.execOnNodeFn(node, cmd, 30000);
          if (res.code !== 0) {
            throw new Error(res.stderr.trim() || `SSH exit ${res.code}`);
          }
          const lastLine = res.stdout.trim().split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{')) || '{}';
          const d = JSON.parse(lastLine) as Record<string, unknown>;
          const usedPct = Number(d.disk_used_pct || 0);
          const alertLevel: 'ok' | 'warn' | 'critical' = usedPct >= 85 ? 'critical' : usedPct >= 75 ? 'warn' : 'ok';
          items[index] = {
            node_id: node.id,
            node_name: node.name,
            host: node.host,
            status: node.status,
            ok: true,
            checked_at: checkedAt,
            disk_total_bytes: Number(d.disk_total_bytes || 0),
            disk_used_bytes: Number(d.disk_used_bytes || 0),
            disk_avail_bytes: Number(d.disk_avail_bytes || 0),
            disk_used_pct: usedPct,
            alert_level: alertLevel,
            tasks_bytes: Number(d.tasks_bytes || 0),
            tasks_dir_count: Number(d.tasks_dir_count || 0),
            tasks_reclaimable_bytes: Number(d.tasks_reclaimable_bytes || 0),
            tasks_reclaimable_count: Number(d.tasks_reclaimable_count || 0),
            sessions_bytes: Number(d.sessions_bytes || 0),
            sessions_old_bytes: Number(d.sessions_old_bytes || 0),
            sessions_old_count: Number(d.sessions_old_count || 0),
            traffic_bytes: Number(d.traffic_bytes || 0),
            transcripts_bytes: Number(d.transcripts_bytes || 0),
            docker_images_reclaimable_bytes: Number(d.docker_images_reclaimable_bytes || 0),
            docker_unused_volumes: Array.isArray(d.docker_unused_volumes)
              ? d.docker_unused_volumes.map((v) => String(v))
              : [],
            docker_unused_volumes_bytes: Number(d.docker_unused_volumes_bytes || 0),
          };
        } catch (err) {
          const httpFallback = await this.artexClient
            .getSystemDisk(node, { detail: true, timeoutMs: 12000 })
            .catch(() => null);
          if (httpFallback) {
            const usedPct = Number(httpFallback.used_pct || 0);
            const alertLevel: 'ok' | 'warn' | 'critical' = usedPct >= 85 ? 'critical' : usedPct >= 75 ? 'warn' : 'ok';
            const protectedSet = new Set(protectedByNode.get(node.id) || []);
            const cutoffMs = Date.now() - retentionHours * 3600 * 1000;
            const candidates = this.selectFinishedTaskCandidates(httpFallback, protectedSet);
            const reclaimable = candidates.filter((c) => c.updatedMs < cutoffMs);
            items[index] = {
              node_id: node.id,
              node_name: node.name,
              host: node.host,
              status: node.status,
              ok: true,
              checked_at: checkedAt,
              disk_total_bytes: httpFallback.total_bytes,
              disk_used_bytes: httpFallback.used_bytes,
              disk_avail_bytes: httpFallback.avail_bytes,
              disk_used_pct: usedPct,
              alert_level: alertLevel,
              tasks_bytes: (httpFallback.tasks || []).reduce((sum, t) => sum + Number(t.workspace_bytes || 0), 0),
              tasks_dir_count: (httpFallback.tasks || []).length,
              tasks_reclaimable_bytes: reclaimable.reduce((sum, c) => sum + c.sizeBytes, 0),
              tasks_reclaimable_count: reclaimable.length,
              sessions_bytes: httpFallback.staging_sessions_bytes || 0,
              sessions_old_bytes: httpFallback.staging_sessions_bytes || 0,
              sessions_old_count: 0,
              traffic_bytes: 0,
              transcripts_bytes: (httpFallback.tasks || []).reduce((sum, t) => sum + Number(t.transcript_bytes || 0), 0),
              docker_images_reclaimable_bytes: 0,
              docker_unused_volumes: [],
              docker_unused_volumes_bytes: 0,
            };
            return;
          }
          items[index] = {
            node_id: node.id,
            node_name: node.name,
            host: node.host,
            status: node.status,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            checked_at: checkedAt,
            disk_total_bytes: 0,
            disk_used_bytes: 0,
            disk_avail_bytes: 0,
            disk_used_pct: 0,
            alert_level: 'ok',
            tasks_bytes: 0,
            tasks_dir_count: 0,
            tasks_reclaimable_bytes: 0,
            tasks_reclaimable_count: 0,
            sessions_bytes: 0,
            sessions_old_bytes: 0,
            sessions_old_count: 0,
            traffic_bytes: 0,
            transcripts_bytes: 0,
            docker_images_reclaimable_bytes: 0,
            docker_unused_volumes: [],
            docker_unused_volumes_bytes: 0,
          };
        }
      },
    );

    items.sort((a, b) => b.disk_used_pct - a.disk_used_pct);
    return items;
  }

  async cleanupNodeDisks(opts: {
    nodeIds: string[];
    pruneDockerImages?: boolean;
    pruneUnusedVolumes?: boolean;
    pruneExpiredSessions?: boolean;
    sessionExpireDays?: number;
    pruneFinishedTasks?: boolean;
    finishedTaskRetentionHours?: number;
    highWatermarkPct?: number;
    criticalGcWatermarkPct?: number;
    quietLog?: boolean;
  }): Promise<NodeDiskCleanupResult[]> {
    const pruneDockerImages = opts.pruneDockerImages !== false;
    const pruneUnusedVolumes = opts.pruneUnusedVolumes !== false;
    const pruneExpiredSessions = Boolean(opts.pruneExpiredSessions);
    const sessionExpireDays = Math.max(1, Math.min(90, Math.floor(opts.sessionExpireDays || 2)));
    const pruneFinishedTasks = Boolean(opts.pruneFinishedTasks);
    const diskCfg = this.db.getFleetSettings().disk_auto_cleanup ?? DEFAULT_DISK_AUTO_CLEANUP_CONFIG;
    const finishedTaskRetentionHours = Math.max(
      1,
      Math.min(720, Math.round(opts.finishedTaskRetentionHours || diskCfg.finished_task_retention_hours || 8)),
    );
    const rawWm = Number(opts.highWatermarkPct ?? 0);
    const highWatermarkPct = Number.isFinite(rawWm) && rawWm > 0 ? Math.max(50, Math.min(95, Math.round(rawWm))) : 0;
    const rawCritWm = Number(opts.criticalGcWatermarkPct ?? diskCfg.critical_gc_watermark_pct ?? 85);
    const criticalGcWatermarkPct =
      Number.isFinite(rawCritWm) && rawCritWm > 0 ? Math.max(60, Math.min(98, Math.round(rawCritWm))) : 0;
    const protectedByNode = this.collectMasterProtectedTaskIdsByNode();

    const uniqueIds = Array.from(new Set((opts.nodeIds || []).map((id) => String(id).trim()).filter(Boolean)));
    const results: NodeDiskCleanupResult[] = new Array(uniqueIds.length);

    await runWithConcurrency(
      uniqueIds.map((nodeId, index) => ({ nodeId, index })),
      3,
      async ({ nodeId, index }) => {
        const node = this.db.getNode(nodeId);
        if (!node) {
          results[index] = {
            node_id: nodeId,
            node_name: nodeId,
            ok: false,
            error: '节点不存在',
            before_used_pct: 0,
            after_used_pct: 0,
            before_avail_bytes: 0,
            after_avail_bytes: 0,
            reclaimed_bytes: 0,
            docker_images_pruned: false,
            docker_volumes_removed: [],
            expired_sessions_removed: 0,
            finished_tasks_removed: [],
            high_watermark_triggered: false,
          };
          return;
        }
        const hasSsh = Boolean(this.db.getNodeSecrets(node.id)) || this.hasCustomExecRunner;
        try {
          const initialDisk = await this.artexClient
            .getSystemDisk(node, { detail: true, timeoutMs: 20000 })
            .catch(() => null);

          if (initialDisk) {
            const beforeUsedPct = initialDisk.used_pct;
            const beforeAvailBytes = initialDisk.avail_bytes;
            const protectedSet = new Set(protectedByNode.get(node.id) || []);
            const nowMs = Date.now();
            const cutoffMs = nowMs - finishedTaskRetentionHours * 3600 * 1000;
            const candidates = this.selectFinishedTaskCandidates(initialDisk, protectedSet);

            const removedTasks: string[] = [];
            const removedSet = new Set<string>();
            let highWatermarkTriggered = false;
            let runningGcTriggered = false;
            let gcReclaimedBytes = 0;

            if (pruneFinishedTasks) {
              const ttlIds = candidates.filter((c) => c.updatedMs < cutoffMs).map((c) => c.id);
              if (ttlIds.length > 0) {
                const delRes = await this.safeAutoDeleteTasks(node, ttlIds);
                for (const id of delRes.deletedTaskIds) {
                  removedTasks.push(id);
                  removedSet.add(id);
                }
              }
            }

            let curDisk =
              removedTasks.length > 0
                ? (await this.artexClient.getSystemDisk(node, { detail: false, timeoutMs: 10000 }).catch(() => null)) ??
                  initialDisk
                : initialDisk;

            const remaining = candidates.filter((c) => !removedSet.has(c.id));
            if (highWatermarkPct >= 50 && curDisk.used_pct >= highWatermarkPct && remaining.length > 0) {
              const targetPct = Math.max(50, highWatermarkPct - 15);
              remaining.sort((a, b) => {
                const aLarge = a.sizeBytes >= 200 * 1024 * 1024 ? 0 : 1;
                const bLarge = b.sizeBytes >= 200 * 1024 * 1024 ? 0 : 1;
                if (aLarge !== bLarge) return aLarge - bLarge;
                if (aLarge === 0 && a.sizeBytes !== b.sizeBytes) return b.sizeBytes - a.sizeBytes;
                return a.updatedMs - b.updatedMs;
              });
              for (const cand of remaining) {
                if (curDisk.used_pct < targetPct) break;
                const delOne = await this.safeAutoDeleteTasks(node, [cand.id]);
                if (delOne.deletedTaskIds.length > 0) {
                  removedTasks.push(...delOne.deletedTaskIds);
                  highWatermarkTriggered = true;
                  curDisk =
                    (await this.artexClient.getSystemDisk(node, { detail: false, timeoutMs: 10000 }).catch(() => null)) ??
                    curDisk;
                }
              }
            }

            const needRunningTrim = criticalGcWatermarkPct >= 50 && curDisk.used_pct >= criticalGcWatermarkPct;
            if (needRunningTrim || pruneExpiredSessions) {
              const gcRes = await this.artexClient
                .runSystemDiskGC(node, {
                  clean_os_tmp_older_than_sec: 3600,
                  clean_staging_older_than_sec: pruneExpiredSessions
                    ? Math.min(7200, sessionExpireDays * 86400)
                    : 7200,
                  trim_running_tasks: needRunningTrim,
                  running_idle_age_sec: 1800,
                })
                .catch(() => null);
              if (gcRes) {
                gcReclaimedBytes = Math.max(0, gcRes.reclaimed_bytes);
                if (needRunningTrim) {
                  runningGcTriggered = true;
                  highWatermarkTriggered = true;
                }
              }
            }

            let dockerImagesPruned = false;
            let dockerVolsRemoved: string[] = [];
            let expiredSessionsRemoved = 0;
            let sshReclaimed = 0;
            if (hasSsh && (pruneDockerImages || pruneUnusedVolumes || pruneExpiredSessions)) {
              const sshCmd = buildNodeDiskCleanupScript(node.deploy_dir || '/opt/artex', {
                pruneDockerImages,
                pruneUnusedVolumes,
                pruneExpiredSessions,
                sessionExpireDays,
                pruneFinishedTasks: false,
                finishedTaskRetentionHours,
                highWatermarkPct: 0,
                protectedTaskIds: protectedByNode.get(node.id) || [],
              });
              const sshRes = await this.execOnNodeFn(node, sshCmd, 120000).catch(() => null);
              if (sshRes && sshRes.code === 0) {
                const lastLine =
                  sshRes.stdout.trim().split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{')) || '{}';
                const sd = JSON.parse(lastLine) as Record<string, unknown>;
                dockerImagesPruned = Boolean(sd.docker_images_pruned);
                dockerVolsRemoved = Array.isArray(sd.docker_volumes_removed)
                  ? sd.docker_volumes_removed.map((v) => String(v))
                  : [];
                expiredSessionsRemoved = Number(sd.expired_sessions_removed || 0);
                sshReclaimed = Number(sd.reclaimed_bytes || 0);
              }
            }

            const finalDisk =
              (await this.artexClient.getSystemDisk(node, { detail: false, timeoutMs: 10000 }).catch(() => null)) ??
              curDisk;
            const availDelta = Math.max(0, finalDisk.avail_bytes - beforeAvailBytes);
            const out: NodeDiskCleanupResult = {
              node_id: node.id,
              node_name: node.name,
              ok: true,
              before_used_pct: beforeUsedPct,
              after_used_pct: finalDisk.used_pct,
              before_avail_bytes: beforeAvailBytes,
              after_avail_bytes: finalDisk.avail_bytes,
              reclaimed_bytes: Math.max(availDelta, gcReclaimedBytes + sshReclaimed),
              docker_images_pruned: dockerImagesPruned,
              docker_volumes_removed: dockerVolsRemoved,
              expired_sessions_removed: expiredSessionsRemoved,
              finished_tasks_removed: removedTasks,
              high_watermark_triggered: highWatermarkTriggered,
              running_gc_triggered: runningGcTriggered,
              via_http_api: true,
            };
            results[index] = out;

            if (!opts.quietLog) {
              const reclaimedMb = (out.reclaimed_bytes / (1024 * 1024)).toFixed(1);
              this.db.addLog({
                level: out.high_watermark_triggered ? 'warn' : 'info',
                category: 'node',
                node_id: node.id,
                node_name: node.name,
                title: `节点磁盘瘦身完成 (${out.before_used_pct}% → ${out.after_used_pct}%)`,
                detail: `释放约 ${reclaimedMb} MB · 安全删除旧任务=${out.finished_tasks_removed.length}${
                  out.running_gc_triggered ? ' (触发运行中包瘦身GC)' : out.high_watermark_triggered ? ' (触发高水位护栏)' : ''
                } · 镜像清理=${out.docker_images_pruned ? '是' : '否'} · 删除旧卷=${out.docker_volumes_removed.length} · 清理过期会话=${out.expired_sessions_removed}`,
              });
            }
            return;
          }

          if (!hasSsh) {
            throw new Error('节点暂不支持新版磁盘 HTTP 接口且未配置 SSH 凭据');
          }

          const cmd = buildNodeDiskCleanupScript(node.deploy_dir || '/opt/artex', {
            pruneDockerImages,
            pruneUnusedVolumes,
            pruneExpiredSessions,
            sessionExpireDays,
            pruneFinishedTasks,
            finishedTaskRetentionHours,
            highWatermarkPct,
            protectedTaskIds: protectedByNode.get(node.id) || [],
          });
          const res = await this.execOnNodeFn(node, cmd, 120000);
          if (res.code !== 0) {
            throw new Error(res.stderr.trim() || `SSH exit ${res.code}`);
          }
          const lastLine = res.stdout.trim().split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{')) || '{}';
          const d = JSON.parse(lastLine) as Record<string, unknown>;
          const out: NodeDiskCleanupResult = {
            node_id: node.id,
            node_name: node.name,
            ok: true,
            before_used_pct: Number(d.before_used_pct || 0),
            after_used_pct: Number(d.after_used_pct || 0),
            before_avail_bytes: Number(d.before_avail_bytes || 0),
            after_avail_bytes: Number(d.after_avail_bytes || 0),
            reclaimed_bytes: Number(d.reclaimed_bytes || 0),
            docker_images_pruned: Boolean(d.docker_images_pruned),
            docker_volumes_removed: Array.isArray(d.docker_volumes_removed)
              ? d.docker_volumes_removed.map((v) => String(v))
              : [],
            expired_sessions_removed: Number(d.expired_sessions_removed || 0),
            finished_tasks_removed: Array.isArray(d.finished_tasks_removed)
              ? d.finished_tasks_removed.map((v) => String(v))
              : [],
            high_watermark_triggered: Boolean(d.high_watermark_triggered),
            via_http_api: false,
          };
          results[index] = out;

          if (!opts.quietLog) {
            const reclaimedMb = (out.reclaimed_bytes / (1024 * 1024)).toFixed(1);
            this.db.addLog({
              level: out.high_watermark_triggered ? 'warn' : 'info',
              category: 'node',
              node_id: node.id,
              node_name: node.name,
              title: `节点磁盘瘦身完成 (${out.before_used_pct}% → ${out.after_used_pct}%)`,
              detail: `释放约 ${reclaimedMb} MB · 清理旧任务目录=${out.finished_tasks_removed.length}${
                out.high_watermark_triggered ? ' (触发高水位护栏)' : ''
              } · 镜像清理=${out.docker_images_pruned ? '是' : '否'} · 删除旧卷=${out.docker_volumes_removed.length} · 清理过期会话=${out.expired_sessions_removed}`,
            });
          }
        } catch (err) {
          results[index] = {
            node_id: node.id,
            node_name: node.name,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            before_used_pct: 0,
            after_used_pct: 0,
            before_avail_bytes: 0,
            after_avail_bytes: 0,
            reclaimed_bytes: 0,
            docker_images_pruned: false,
            docker_volumes_removed: [],
            expired_sessions_removed: 0,
            finished_tasks_removed: [],
            high_watermark_triggered: false,
          };
        }
      },
    );

    return results;
  }

  async runAutoDiskCleanup(opts?: {
    nodeIds?: string[];
    trigger?: 'scheduler' | 'manual';
  }): Promise<DiskAutoCleanupRunSummary> {
    const trigger = opts?.trigger ?? 'scheduler';
    const cfg = this.db.getFleetSettings().disk_auto_cleanup ?? DEFAULT_DISK_AUTO_CLEANUP_CONFIG;
    const allNodes = this.db.listNodes();
    const filterSet = opts?.nodeIds && opts.nodeIds.length > 0 ? new Set(opts.nodeIds) : null;
    const targetNodes = filterSet ? allNodes.filter((n) => filterSet.has(n.id)) : allNodes;
    const results =
      targetNodes.length > 0
        ? await this.cleanupNodeDisks({
            nodeIds: targetNodes.map((n) => n.id),
            pruneFinishedTasks: true,
            finishedTaskRetentionHours: cfg.finished_task_retention_hours,
            highWatermarkPct: cfg.high_watermark_pct,
            criticalGcWatermarkPct: cfg.critical_gc_watermark_pct ?? 85,
            pruneExpiredSessions: cfg.prune_expired_sessions,
            sessionExpireDays: cfg.session_expire_days,
            pruneDockerImages: cfg.prune_docker_cache,
            pruneUnusedVolumes: false,
            quietLog: true,
          })
        : [];

    const okResults = results.filter((r) => r.ok);
    const reclaimedBytes = okResults.reduce((sum, r) => sum + r.reclaimed_bytes, 0);
    const removedTasksCount = okResults.reduce((sum, r) => sum + r.finished_tasks_removed.length, 0);
    const removedSessionsCount = okResults.reduce((sum, r) => sum + r.expired_sessions_removed, 0);
    const runningGcCount = okResults.filter((r) => r.running_gc_triggered).length;
    const highWatermarkNodes = okResults
      .filter((r) => r.high_watermark_triggered)
      .map((r) => `${r.node_name}(${r.before_used_pct}%→${r.after_used_pct}%)`);
    const nodesCleaned = okResults.filter(
      (r) =>
        r.finished_tasks_removed.length > 0 ||
        r.expired_sessions_removed > 0 ||
        Boolean(r.running_gc_triggered) ||
        r.reclaimed_bytes >= 10 * 1024 * 1024,
    ).length;

    const summary: DiskAutoCleanupRunSummary = {
      ran_at: new Date().toISOString(),
      trigger,
      retention_hours: cfg.finished_task_retention_hours,
      high_watermark_pct: cfg.high_watermark_pct,
      nodes_total: targetNodes.length,
      nodes_ok: okResults.length,
      nodes_failed: results.length - okResults.length,
      nodes_cleaned: nodesCleaned,
      reclaimed_bytes: reclaimedBytes,
      finished_tasks_removed: removedTasksCount,
      expired_sessions_removed: removedSessionsCount,
      high_watermark_triggered_nodes: highWatermarkNodes,
      results,
    };

    if (
      trigger === 'manual' ||
      removedTasksCount > 0 ||
      removedSessionsCount > 0 ||
      runningGcCount > 0 ||
      reclaimedBytes >= 50 * 1024 * 1024 ||
      highWatermarkNodes.length > 0
    ) {
      const reclaimedMb = (reclaimedBytes / (1024 * 1024)).toFixed(1);
      this.db.addLog({
        level: highWatermarkNodes.length > 0 ? 'warn' : 'info',
        category: 'system',
        title: `${trigger === 'manual' ? '手动' : '定时'}磁盘自动清理完成 · 释放约 ${reclaimedMb} MB`,
        detail: `策略=已结单超 ${cfg.finished_task_retention_hours}h 自动清理${
          cfg.high_watermark_pct > 0 ? ` / 高水位≥${cfg.high_watermark_pct}%应急回收` : ''
        } · 节点成功 ${okResults.length}/${targetNodes.length} · 清理旧任务目录 ${removedTasksCount} 个 · 清理过期会话 ${removedSessionsCount} 个${
          highWatermarkNodes.length > 0 ? ` · 触发高水位: ${highWatermarkNodes.join(', ')}` : ''
        }`,
      });
    }

    return summary;
  }
}
