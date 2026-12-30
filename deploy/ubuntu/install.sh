#!/usr/bin/env bash
# 一键安装（首次）：curl -fsSL https://raw.githubusercontent.com/davidmuller5273-boop/whatsapp-gpt-bot/main/deploy/ubuntu/install.sh | sudo bash
# 也可以提前传参：curl ... | sudo OPENAI_API_KEY=sk-xxx OWNER_PHONES=8613800138000 bash
set -Eeuo pipefail

APP_DIR="${APP_DIR:-/opt/whatsapp-gpt-bot}"
APP_USER="${APP_USER:-wagpt}"
SERVICE_NAME="${SERVICE_NAME:-whatsapp-gpt-bot}"
REPO_URL="${REPO_URL:-https://github.com/davidmuller5273-boop/whatsapp-gpt-bot.git}"
BRANCH="${BRANCH:-main}"
RAW_BASE="${RAW_BASE:-https://raw.githubusercontent.com/davidmuller5273-boop/whatsapp-gpt-bot/$BRANCH}"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "请用 root 权限运行（命令前加 sudo）"
  exit 1
fi

if [[ "${SKIP_APT:-0}" != "1" ]]; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git curl ca-certificates gnupg sqlite3 >/dev/null
fi

# 检查 Node.js >= 22.5（内置 node:sqlite，无需编译 native 插件）
need_node=0
if ! command -v node >/dev/null 2>&1; then
  need_node=1
else
  NODE_VER="$(node -v | sed 's/^v//')"
  NODE_MAJ="$(echo "$NODE_VER" | cut -d. -f1)"
  NODE_MIN="$(echo "$NODE_VER" | cut -d. -f2)"
  if [[ "$NODE_MAJ" -lt 22 ]] || [[ "$NODE_MAJ" -eq 22 && "$NODE_MIN" -lt 5 ]]; then
    need_node=1
  fi
fi

if [[ "$need_node" -eq 1 ]]; then
  echo "正在安装 Node.js 22 LTS ..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs >/dev/null
fi

echo "Node.js 版本：$(node -v)"

fetch_code() {
  local tmp
  tmp="$(mktemp -d)"
  git clone -q --depth 1 -b "$BRANCH" "$REPO_URL" "$tmp/repo"
  for required in package.json src/index.js deploy/ubuntu/setup.sh deploy/ubuntu/update-from-git.sh; do
    if [[ ! -f "$tmp/repo/$required" ]]; then
      echo "仓库内容不完整，缺少：$required"
      rm -rf "$tmp"
      exit 1
    fi
  done
  mkdir -p "$APP_DIR"
  find "$APP_DIR" -mindepth 1 -maxdepth 1 \
    ! -name '.env' ! -name 'node_modules' ! -name 'data' ! -name 'backups' \
    -exec rm -rf -- {} +
  cp -a "$tmp/repo"/. "$APP_DIR"/
  rm -rf "$APP_DIR/.git" "$tmp"
}

ask() {
  local __var="$1" __prompt="$2" __value=""
  if [[ -r /dev/tty ]]; then
    read -r -p "$__prompt" __value </dev/tty || true
  fi
  printf -v "$__var" '%s' "$__value"
}

if [[ ! -f "$APP_DIR/.env" ]]; then
  OPENAI_API_KEY="${OPENAI_API_KEY:-${AI_API_KEY:-}}"
  OPENAI_BASE_URL="${OPENAI_BASE_URL:-${AI_BASE_URL:-}}"
  OWNER_PHONES="${OWNER_PHONES:-}"
  WA_PAIRING_PHONE="${WA_PAIRING_PHONE:-}"

  while [[ -z "$OPENAI_API_KEY" ]]; do
    ask OPENAI_API_KEY "请输入 OpenAI API Key（或兼容中转站 Key）: "
    OPENAI_API_KEY="$(echo "$OPENAI_API_KEY" | tr -d '[:space:]')"
    if [[ -z "$OPENAI_API_KEY" && ! -r /dev/tty ]]; then
      echo "没有终端可输入，请通过 OPENAI_API_KEY=... 传参运行"
      exit 1
    fi
  done

  if [[ -z "$OPENAI_BASE_URL" && -r /dev/tty ]]; then
    ask OPENAI_BASE_URL "可选：OpenAI 兼容接口地址（官方直接回车留空）: "
    OPENAI_BASE_URL="$(echo "$OPENAI_BASE_URL" | tr -d '[:space:]')"
  fi

  while [[ -z "$OWNER_PHONES" ]]; do
    ask OWNER_PHONES "请输入创始人 WhatsApp 手机号（带区号，多个用英文逗号分隔，如 8613800138000）: "
    OWNER_PHONES="$(echo "$OWNER_PHONES" | tr -d '[:space:]' | tr '，' ',')"
    if [[ -z "$OWNER_PHONES" && ! -r /dev/tty ]]; then
      echo "没有终端可输入，请通过 OWNER_PHONES=... 传参运行"
      exit 1
    fi
  done

  if [[ -z "$WA_PAIRING_PHONE" && -r /dev/tty ]]; then
    ask WA_PAIRING_PHONE "可选：用 8 位配对码登录则输入机器人手机号（留空则用二维码扫码登录）: "
    WA_PAIRING_PHONE="$(echo "$WA_PAIRING_PHONE" | tr -d '[:space:]')"
  fi
fi

echo "正在下载程序到 $APP_DIR ..."
fetch_code

if [[ ! -f "$APP_DIR/.env" ]]; then
  umask 077
  cat >"$APP_DIR/.env" <<ENV
# WhatsApp GPT 机器人配置（不要外传）
OPENAI_API_KEY=$OPENAI_API_KEY
OPENAI_BASE_URL=$OPENAI_BASE_URL
OWNER_PHONES=$OWNER_PHONES
TRANSLATE_MODEL=gpt-5.4-mini
DEFAULT_CHAT_MODEL=gpt-5.5
ALLOWED_CHAT_MODELS=gpt-5.5,gpt-6.3-astra,gpt-6.2-sol,gpt-6.1-terra,gpt-6-luna,gpt-5.4-mini,gpt-4o-mini
TRANSCRIBE_MODEL=whisper-1
# 群翻译语音朗读（女声）。老的 .env 没有这些项也会使用下面的默认值
TTS_ENABLED=1
TTS_MODEL=x-ai/grok-voice-tts-1.0
TTS_VOICE=eve
# 可选：按语言指定音色，例如 TTS_VOICE_MAP=en=ara
TTS_VOICE_MAP=
DEFAULT_GROUP_LANGUAGES=tr,en,zh
STRANGER_DAILY_LIMIT_COUNT=2
STRANGER_DAILY_LIMIT_TOKENS=1000
BUTTON_MODE=interactive
WA_PAIRING_PHONE=$WA_PAIRING_PHONE
ENABLE_VOICE_RECOGNITION=1
ENABLE_IMAGE_RECOGNITION=1
DATA_DIR=$APP_DIR/data
TZ=Asia/Shanghai
LOG_LEVEL=info
ENV
  echo "已生成 $APP_DIR/.env"
fi

APP_DIR="$APP_DIR" APP_USER="$APP_USER" SERVICE_NAME="$SERVICE_NAME" bash "$APP_DIR/deploy/ubuntu/setup.sh"

sleep 3
echo
if systemctl is-active --quiet "$SERVICE_NAME"; then
  echo "✅ 安装完成，$SERVICE_NAME 正在运行。"
else
  echo "⚠️ 服务没有正常运行，最近日志："
  journalctl -u "$SERVICE_NAME" -n 30 --no-pager || true
fi
echo "查看登录二维码 / 配对码与实时日志：sudo journalctl -u $SERVICE_NAME -f"
echo "二维码文本文件：cat $APP_DIR/data/login-qr.txt"
echo "以后更新：curl -fsSL $RAW_BASE/deploy/ubuntu/update-from-git.sh | sudo bash"
