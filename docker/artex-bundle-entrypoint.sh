#!/usr/bin/env bash
set -euo pipefail

cd /app

export DSH_HOME=/app
export ARTEX_HOME=/app
export ARTEX_KB_DIR=/app/redteam
export ARTEX_GATE="${ARTEX_GATE:-off}"
export PATH="/app/data/tools:/opt/artex-venv/python313/bin:/opt/node20/bin:${PATH}"
export NODE_PATH="/opt/node20/lib/node_modules"
export NO_UPDATE_NOTIFIER="1"
export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD="1"
export PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="/usr/bin/chromium"

mkdir -p /app/data/tools

# Seed bundled CLI tools into persistent /app/data/tools without overwriting user files
if [ -d /app/bundle-data/tools ]; then
  cp -rn /app/bundle-data/tools/. /app/data/tools/ 2>/dev/null || true
fi

# Seed deploy-defaults.json on first boot if absent
if [ -f /app/bundle-data/deploy-defaults.json ] && [ ! -f /app/data/deploy-defaults.json ]; then
  cp -f /app/bundle-data/deploy-defaults.json /app/data/deploy-defaults.json
fi

# Expose image Python pentest venv under /app/data/tools/python313 for ARTEX autobind
if [ -d /opt/artex-venv/python313 ] && [ ! -e /app/data/tools/python313 ]; then
  ln -s /opt/artex-venv/python313 /app/data/tools/python313
fi

# Point nuclei directly at mounted offline nuclei-templates and disable update checks
if [ -d /app/nuclei-templates ]; then
  ln -sfn /app/nuclei-templates /root/nuclei-templates
  mkdir -p /root/.config/nuclei
  cat > /root/.config/nuclei/config.yaml <<'EOF'
templates:
  - /app/nuclei-templates
update-check: false
disable-update-check: true
EOF
fi

# Ensure executable permissions on copied tool binaries and expose them in /usr/local/bin
# so both ARTEX workers and subshells resolve ProjectDiscovery Go CLIs cleanly (preventing python httpx shadowing).
if [ -f /opt/artex-venv/python313/bin/httpx ] && [ ! -L /opt/artex-venv/python313/bin/httpx ]; then
  mv -f /opt/artex-venv/python313/bin/httpx /opt/artex-venv/python313/bin/py-httpx 2>/dev/null || true
fi
if [ -d /app/data/tools ]; then
  find /app/data/tools -maxdepth 1 -type f ! -name '*.*' -exec chmod +x {} + 2>/dev/null || true
  find /app/data/tools -type f \( -name '*.py' -o -name '*.sh' \) -exec chmod +x {} + 2>/dev/null || true
  [ -d /app/data/tools/mihomo ] && find /app/data/tools/mihomo -type f -exec chmod +x {} + 2>/dev/null || true
  [ -d /app/data/tools/peass ] && find /app/data/tools/peass -type f -exec chmod +x {} + 2>/dev/null || true
  for bin in httpx nuclei ffuf katana subfinder dnsx naabu gospider ksubdomain gogo fscan chisel frpc frps suo5 ligolo-agent ligolo-proxy; do
    if [ -x "/app/data/tools/$bin" ]; then
      ln -sfn "/app/data/tools/$bin" "/usr/local/bin/$bin" 2>/dev/null || true
    fi
  done
  if [ -x /app/data/tools/httpx ]; then
    ln -sfn /app/data/tools/httpx /usr/local/bin/pd-httpx 2>/dev/null || true
  fi
fi

if [ -f /app/skills/ai-platform-fast-audit/wordlists/api.txt ]; then
  mkdir -p /opt/wordlists
  ln -sfn /app/skills/ai-platform-fast-audit/wordlists/api.txt /opt/wordlists/api.txt 2>/dev/null || true
elif [ -f /app/skills/api-security/wordlists/api.txt ]; then
  mkdir -p /opt/wordlists
  ln -sfn /app/skills/api-security/wordlists/api.txt /opt/wordlists/api.txt 2>/dev/null || true
elif [ -f /app/skills/api-recon/wordlists/api.txt ]; then
  mkdir -p /opt/wordlists
  ln -sfn /app/skills/api-recon/wordlists/api.txt /opt/wordlists/api.txt 2>/dev/null || true
fi
if [ -f /app/skills/ai-platform-fast-audit/scripts/artex-ai-fastcheck.py ]; then
  mkdir -p /app/data/tools
  sed -i 's/\r$//' /app/skills/ai-platform-fast-audit/scripts/artex-ai-fastcheck.py 2>/dev/null || true
  chmod +x /app/skills/ai-platform-fast-audit/scripts/artex-ai-fastcheck.py 2>/dev/null || true
  ln -sfn /app/skills/ai-platform-fast-audit/scripts/artex-ai-fastcheck.py /app/data/tools/artex-ai-fastcheck 2>/dev/null || true
  ln -sfn /app/data/tools/artex-ai-fastcheck /usr/local/bin/artex-ai-fastcheck 2>/dev/null || true
fi

# Ensure root-friendly Chromium launch options for @playwright/mcp inside container
if [ -f /app/data/browser-mcp-proxy.json ]; then
  python3 - /app/data/browser-mcp-proxy.json <<'PY' 2>/dev/null || true
import json
import sys

p = sys.argv[1]
with open(p, "r", encoding="utf-8") as fh:
    d = json.load(fh)
lo = d.setdefault("browser", {}).setdefault("launchOptions", {})
args = list(lo.get("args") or [])
changed = False
for flag in ("--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"):
    if flag not in args:
        args.append(flag)
        changed = True
if changed:
    lo["args"] = args
    with open(p, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(d, fh, ensure_ascii=False, indent=2)
PY
fi

# Configure playwright-cli global defaults (system Chromium + sandbox-safe + no-proxy + 180s idle timeout)
mkdir -p /root/.playwright
if [ ! -f /root/.playwright/cli.config.json ]; then
  cat > /root/.playwright/cli.config.json <<'EOF'
{
  "browser": {
    "browserName": "chromium",
    "isolated": true,
    "launchOptions": {
      "executablePath": "/usr/bin/chromium",
      "headless": true,
      "chromiumSandbox": false,
      "args": [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--no-proxy-server",
        "--disable-background-networking",
        "--disable-renderer-backgrounding"
      ]
    },
    "contextOptions": {
      "ignoreHTTPSErrors": true,
      "viewport": { "width": 1280, "height": 720 }
    }
  },
  "timeouts": {
    "action": 10000,
    "navigation": 30000,
    "idle": 180000
  }
}
EOF
fi

PW_CLI_PKG="/opt/node20/lib/node_modules/@playwright/cli/package.json"
PW_CLI_JS=""
if [ -f "$PW_CLI_PKG" ]; then
  PW_CLI_JS=$(python3 - "$PW_CLI_PKG" <<'PY' 2>/dev/null || true
import json, os, sys
pkg = sys.argv[1]
d = os.path.dirname(pkg)
with open(pkg, "r", encoding="utf-8") as fh:
    data = json.load(fh)
b = data.get("bin")
rel = ""
if isinstance(b, str):
    rel = b
elif isinstance(b, dict):
    rel = b.get("playwright-cli") or next((v for v in b.values() if isinstance(v, str)), "")
if rel:
    p = os.path.realpath(os.path.join(d, rel))
    if os.path.isfile(p):
        print(p)
PY
)
fi
if [ -n "$PW_CLI_JS" ] && [ -f "$PW_CLI_JS" ] && [ -x /opt/node20/bin/node ]; then
  cat > /app/data/tools/playwright-cli <<EOF
#!/usr/bin/env bash
set -euo pipefail
export HOME="\${HOME:-/root}"
export NO_UPDATE_NOTIFIER=1
export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
export PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="\${PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH:-/usr/bin/chromium}"
export PLAYWRIGHT_MCP_IDLE_TIMEOUT="\${PLAYWRIGHT_MCP_IDLE_TIMEOUT:-180000}"
export NODE_PATH="\${NODE_PATH:-/opt/node20/lib/node_modules}"
if [ -z "\${PLAYWRIGHT_MCP_PROXY_SERVER:-}" ]; then
  unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy NODE_USE_ENV_PROXY
fi
exec /opt/node20/bin/node "${PW_CLI_JS}" "\$@"
EOF
  chmod 0755 /app/data/tools/playwright-cli
  ln -sfn /app/data/tools/playwright-cli /usr/local/bin/playwright-cli
  ln -sfn /app/data/tools/playwright-cli /opt/node20/bin/playwright-cli
fi

# Install and start orphan/memory-guard Chromium reaper (protects 6.8G container from zombie browsers)
cat > /app/data/tools/artex-chromium-reaper.sh <<'EOF'
#!/usr/bin/env bash
set -u

LOG_FILE="/tmp/artex-chromium-reaper.log"

get_mem_pct() {
  local cur="" lim=""
  if [ -r /sys/fs/cgroup/memory.current ] && [ -r /sys/fs/cgroup/memory.max ]; then
    cur=$(cat /sys/fs/cgroup/memory.current 2>/dev/null || true)
    lim=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || true)
  elif [ -r /sys/fs/cgroup/memory/memory.usage_in_bytes ] && [ -r /sys/fs/cgroup/memory/memory.limit_in_bytes ]; then
    cur=$(cat /sys/fs/cgroup/memory/memory.usage_in_bytes 2>/dev/null || true)
    lim=$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || true)
  fi
  case "$cur:$lim" in
    ""|*:*max*|*:0) echo 0; return ;;
  esac
  if [[ "$cur" =~ ^[0-9]+$ ]] && [[ "$lim" =~ ^[0-9]+$ ]] && [ "$lim" -gt 0 ] && [ "$lim" -lt 1099511627776 ]; then
    echo $(( cur * 100 / lim ))
  else
    echo 0
  fi
}

log_reap() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >> "$LOG_FILE"
  if [ -f "$LOG_FILE" ] && [ "$(wc -c < "$LOG_FILE" 2>/dev/null || echo 0)" -gt 524288 ]; then
    tail -n 200 "$LOG_FILE" > "${LOG_FILE}.tmp" && mv -f "${LOG_FILE}.tmp" "$LOG_FILE" || true
  fi
}

kill_pid_graceful() {
  local pid="$1" reason="$2"
  kill -TERM "$pid" 2>/dev/null || return 0
  sleep 2
  if kill -0 "$pid" 2>/dev/null; then
    kill -KILL "$pid" 2>/dev/null || true
  fi
  log_reap "REAPED pid=${pid} (${reason})"
}

while true; do
  mem_pct=$(get_mem_pct)
  max_age=600
  if [ "$mem_pct" -ge 88 ]; then
    max_age=0
  elif [ "$mem_pct" -ge 82 ]; then
    max_age=60
  fi

  while read -r pid etimes comm args; do
    [ -z "${pid:-}" ] && continue
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    [[ "$etimes" =~ ^[0-9]+$ ]] || continue

    is_target=0
    case "$comm" in
      *chrom*|*Chromium*) is_target=1 ;;
    esac
    if [ "$is_target" -eq 0 ]; then
      case "$args" in
        *"/usr/bin/chromium"*|*"/usr/lib/chromium"*|*"playwright-core/lib/tools/cli-client"*|*"@playwright/cli"*|*"playwright/driver"*|*"run-driver"*)
          is_target=1
          ;;
      esac
    fi
    if [ "$is_target" -eq 1 ]; then
      if [ "$max_age" -eq 0 ] || [ "$etimes" -ge "$max_age" ]; then
        kill_pid_graceful "$pid" "age=${etimes}s,mem=${mem_pct}%,limit=${max_age}s,comm=${comm}"
      fi
    fi
  done < <(ps -eo pid=,etimes=,comm=,args= 2>/dev/null || true)

  find /tmp -maxdepth 1 \( -name 'playwright_chromiumdev_profile-*' -o -name 'playwright-artifacts-*' \) -mmin +30 -exec rm -rf {} + 2>/dev/null || true
  sleep 60
done
EOF
chmod 0755 /app/data/tools/artex-chromium-reaper.sh

REAPER_PID_FILE="/tmp/artex-chromium-reaper.pid"
REAPER_RUNNING=0
if [ -f "$REAPER_PID_FILE" ]; then
  OLD_PID=$(cat "$REAPER_PID_FILE" 2>/dev/null || true)
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    REAPER_RUNNING=1
  fi
fi
if [ "$REAPER_RUNNING" -eq 0 ]; then
  nohup /app/data/tools/artex-chromium-reaper.sh </dev/null >/dev/null 2>&1 &
  echo $! > "$REAPER_PID_FILE"
fi

exec /app/start.sh -addr "${ARTEX_LISTEN_ADDR:-0.0.0.0:8787}" "$@"
