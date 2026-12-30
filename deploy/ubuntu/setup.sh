#!/usr/bin/env bash
# 在 $APP_DIR 中安装 npm 依赖并写入 systemd 服务（由 install.sh / update-from-git.sh 调用）
set -Eeuo pipefail

APP_DIR="${APP_DIR:-/opt/whatsapp-gpt-bot}"
APP_USER="${APP_USER:-wagpt}"
SERVICE_NAME="${SERVICE_NAME:-whatsapp-gpt-bot}"
NODE_BIN="$(command -v node)"

if [[ -z "$NODE_BIN" ]]; then
  echo "找不到 node 可执行文件，请先安装 Node.js >= 22.5"
  exit 1
fi

# 翻译语音朗读需要 ffmpeg 把 TTS 音频转成 WhatsApp 语音条（OGG/Opus）；缺失时自动安装
if ! command -v ffmpeg >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1 && [[ "$(id -u)" -eq 0 ]]; then
    echo "正在安装 ffmpeg（用于生成语音朗读）..."
    apt-get update -qq || true
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg >/dev/null || echo "⚠️ ffmpeg 安装失败，语音朗读将以普通音频发送"
  else
    echo "⚠️ 未找到 ffmpeg，语音朗读将以普通音频发送"
  fi
fi

cd "$APP_DIR"

if ! id "$APP_USER" >/dev/null 2>&1; then
  useradd --system --home "$APP_DIR" --shell /usr/sbin/nologin "$APP_USER"
fi

mkdir -p "$APP_DIR/data" "$APP_DIR/backups"

umask 022
if [[ -f "$APP_DIR/package-lock.json" ]]; then
  npm ci --omit=dev --no-audit --no-fund >/dev/null
else
  npm install --omit=dev --no-audit --no-fund >/dev/null
fi

cat >"/etc/systemd/system/$SERVICE_NAME.service" <<UNIT
[Unit]
Description=WhatsApp GPT Translation & Chat Bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
EnvironmentFile=$APP_DIR/.env
Environment=TZ=Asia/Shanghai
Environment=DATA_DIR=$APP_DIR/data
ExecStart=$NODE_BIN $APP_DIR/src/index.js
Restart=always
RestartSec=10
User=$APP_USER
Group=$APP_USER
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=full
ReadWritePaths=$APP_DIR/data $APP_DIR/backups

[Install]
WantedBy=multi-user.target
UNIT

chown -R root:root "$APP_DIR"
# 确保服务用户 $APP_USER 对代码和 node_modules 有读与进入权限，避免 203/EXEC
chmod -R u+rwX,go+rX,go-w "$APP_DIR"
chown -R "$APP_USER:$APP_USER" "$APP_DIR/data" "$APP_DIR/backups"
chown "$APP_USER:$APP_USER" "$APP_DIR/.env"
chmod 600 "$APP_DIR/.env"

systemctl daemon-reload
systemctl enable "$SERVICE_NAME" >/dev/null 2>&1
systemctl restart "$SERVICE_NAME"
