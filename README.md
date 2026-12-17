# Gh-Proxy

参考项目：[MegaSuite/ghproxy-page](https://github.com/MegaSuite/ghproxy-page) / [hunshcn/gh-proxy](https://github.com/hunshcn/gh-proxy)

支持 **Cloudflare Workers** 与 **Linux VPS（Node.js 22 原生运行）** 双模式部署的 GitHub 文件 / Release / Raw / `git clone` 加速代理。

> 特性：
> - 修复 GitHub 识别 `zh-CN` 请求头拒绝访问的问题
> - 对 `git clone` 保留原始 `git/*` User-Agent，避免影响克隆
> - VPS 模式内置 `server.mjs`，直接托管仓库本地静态首页，零额外回源延迟并支持大文件流式传输

---

## 方案一：Cloudflare Workers 部署

1. 打开 [Cloudflare Workers](https://workers.cloudflare.com/)，点击 **Create a Worker**。
2. 复制本仓库的 [Worker.js](https://raw.githubusercontent.com/yootor/Gh-Proxy/main/Worker.js) 粘贴到代码编辑器中，点击 **Save and deploy**。
3. 可按需修改 `Worker.js` 顶部参数：
   - `Config.hideIndex`：防扫描首页开关，默认 `1`（访问首页或非法路径返回伪装 `nginx 404`，不影响正常 GitHub 代理加速）；改为 `0` 可恢复显示静态首页。
   - `ASSET_URL`：静态首页地址（仅用于 Cloudflare Workers 模式且 `hideIndex: 0` 时）。
   - `PREFIX`：路由前缀，根路径为 `'/'`；如果绑定子路径如 `example.com/gh/*`，请改为 `'/gh/'`（前后斜杠不可省略）。
   - `whiteList`：路径白名单，例如 `['/username/']`，留空表示全部放行。

---

## 方案二：VPS 原生部署（Debian / Ubuntu + Node.js 22 + systemd + Caddy）

无需 Docker，常驻内存约 30–50 MB，适合部署在 Google Cloud / 任意 Linux VPS 上。

### 1. 安装 Node.js 22 LTS 与 Caddy

```bash
sudo apt update && sudo apt install -y curl git debian-keyring debian-archive-keyring apt-transport-https

# 安装 Node.js 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs

# 安装 Caddy（自动签发 HTTPS 证书）
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy
```

### 2. 拉取代码（无需安装任何第三方 npm 依赖）

```bash
sudo useradd -m -s /bin/bash deploy
sudo mkdir -p /opt/apps && sudo chown -R deploy:deploy /opt/apps
sudo -u deploy git clone https://github.com/yootor/Gh-Proxy.git /opt/apps/gh-proxy
```

### 3. 配置 systemd 守护进程

```bash
sudo tee /etc/systemd/system/gh-proxy.service > /dev/null <<'EOF'
[Unit]
Description=Gh-Proxy (Node.js 22)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=deploy
WorkingDirectory=/opt/apps/gh-proxy
Environment=HOST=127.0.0.1
Environment=PORT=3001
ExecStart=/usr/bin/node /opt/apps/gh-proxy/server.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now gh-proxy
```

### 4. 配置 Caddy 反向代理

在 `/etc/caddy/Caddyfile` 中添加：

```caddyfile
gh.example.com {
	header X-Robots-Tag "noindex, nofollow"
	reverse_proxy 127.0.0.1:3001 {
		flush_interval -1
	}
}
```

重载 Caddy：

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

### 5. GitHub Actions 自动更新（可选）

在仓库 **Settings → Secrets and variables → Actions** 中添加 `GCP_HOST`、`GCP_USER`（如 `deploy`）、`GCP_SSH_KEY`，并在仓库中新建 `.github/workflows/deploy.yml`：

```yaml
name: Auto Deploy Gh-Proxy

on:
  push:
    branches: ["main"]
  workflow_dispatch:

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: appleboy/ssh-action@v1.2.0
        with:
          host: ${{ secrets.GCP_HOST }}
          username: ${{ secrets.GCP_USER }}
          key: ${{ secrets.GCP_SSH_KEY }}
          script: |
            set -e
            cd /opt/apps/gh-proxy
            git fetch origin
            git reset --hard origin/main
            sudo /usr/bin/systemctl restart gh-proxy
```
