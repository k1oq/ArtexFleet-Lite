# ArtexFleet Lite

轻量版 ARTEX 集群控制面：统一纳管多台 ARTEX 节点，支持本地上传多份资产清单并自动维持全集群满载循环运行。

---

## 环境要求

- **Node.js 24+**（使用内置 `node:sqlite`，无需额外装数据库）
- **npm 10+**

---

## 一键安装与启动（推荐先设登录密码）

### 1. 安装依赖并构建
```bash
npm install
npm --prefix web install
npm run build
```

### 2. 启动面板（Linux / macOS）
> **安全提醒**：如果部署在公网服务器（`FLEET_HOST=0.0.0.0`），**务必设置 `FLEET_ADMIN_PASSWORD`**，否则任何人知道端口都能直接进入面板。

```bash
export FLEET_HOST=0.0.0.0
export FLEET_PORT=9090
export FLEET_ADMIN_PASSWORD="换成一个强密码"

npm start
```

仅本机访问（默认绑定 `127.0.0.1:9090`）：
```bash
FLEET_ADMIN_PASSWORD="换成一个强密码" npm start
```

### 3. 启动面板（Windows PowerShell）
```powershell
$env:FLEET_HOST = "127.0.0.1"
$env:FLEET_PORT = "9090"
$env:FLEET_ADMIN_PASSWORD = "换成一个强密码"
npm start
```

### 4. Linux 后台常驻（systemd 示例）
创建 `/etc/systemd/system/artexfleet-lite.service`：
```ini
[Unit]
Description=ArtexFleet Lite Console
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/ArtexFleet-Lite
Environment=FLEET_HOST=0.0.0.0
Environment=FLEET_PORT=9090
Environment=FLEET_ADMIN_PASSWORD=换成一个强密码
ExecStart=/usr/bin/node /opt/ArtexFleet-Lite/dist/server/index.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```
启用并启动：
```bash
systemctl daemon-reload
systemctl enable --now artexfleet-lite
systemctl status artexfleet-lite
```

---

## 常用环境变量

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `FLEET_HOST` | `127.0.0.1` | 监听地址；对外访问设为 `0.0.0.0` |
| `FLEET_PORT` | `9090` | 监听端口 |
| `FLEET_ADMIN_PASSWORD` | 空（不鉴权） | 面板登录密码，**对外暴露时必设** |
| `FLEET_DATA_DIR` | `./data` | SQLite 数据、加密主密钥与上传附件存放目录 |
| `ASSET_HUB_URL` | 空（默认关闭） | 可选：自建团队互助去重中心地址（也可在面板「设置 → 通用」配置） |
| `ASSET_HUB_TOKEN` | 空 | 可选：自建团队互助去重中心实例 Token |

---

## 3 步快速上手

1. **接入节点**：打开面板 → 左侧点击 **节点** → 右上角 **添加节点**，填入已部署好的 ARTEX 地址和密码直连纳管，或填写 SSH 信息一键批量部署。
2. **配置模型**：左侧点击 **模型**，添加工作模型 / 网关或各平台自动验活模型，一键同步到所有 ARTEX 节点。
3. **上传资产并满载循环**：
   - 左侧点击 **派发** → 默认进入 **队列循环**；
   - 一次性拖拽上传多份 `.xlsx / .csv / .txt` 资产清单（单次缓冲队列上限 **100 份**，可随时追加）；
   - 保持 **空闲自动续发（满载循环）** 开启并点击分发：
     - 系统会立即 1:1 填满所有空闲机器；
     - 多余清单自动排队，后台每 20 秒检测一次，哪台机器跑完立即自动补下一份，**绝不会向正在运行或排队中的机器重复派发**。
4. **知识库与运维清理**：左侧点击 **设置**，可管理自定义知识库跨节点同步、节点磁盘自动防爆盘清理、超时自动结单与团队资产去重中心（默认均为空白干净状态，按需填入自己的配置即可）。

---

## 开发与校验

```bash
# 开发联调（后端 9090 + 前端 5173）
npm run dev

# 全量编译 + 单元测试 + 产物完整性校验
npm run verify:all
```
