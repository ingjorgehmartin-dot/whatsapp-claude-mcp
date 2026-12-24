#!/usr/bin/env bash
# Installs (or updates) the WhatsApp MCP connector on a Debian/Ubuntu server, with automatic HTTPS.
# Run as root. Settings come from environment variables:
#   MCP_API_KEY  (required) secret key Claude uses to talk to the server
#   TZ           time zone, e.g. America/Argentina/Buenos_Aires (default UTC)
#   DOMAIN       optional; if empty uses <ip>.sslip.io, which needs no DNS setup
#   REPO_URL     optional; defaults to the public GitHub repo
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/ingjorgehmartin-dot/whatsapp-claude-mcp.git}"
APP_DIR=/opt/whatsapp-claude-mcp
DATA_DIR=/var/lib/whatsapp-claude
TZ_VALUE="${TZ:-UTC}"
: "${MCP_API_KEY:?Falta MCP_API_KEY}"
export DEBIAN_FRONTEND=noninteractive

log() { echo "==> $*"; }

# 1 GB machines need swap to compile.
if [ "$(awk '/MemTotal/{print $2}' /proc/meminfo)" -lt 2000000 ] && ! swapon --show | grep -q .; then
  log "Creando swap de 1 GB"
  fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

log "Instalando paquetes base"
apt-get update -qq
apt-get install -y -qq curl git ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https build-essential python3 >/dev/null

if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  log "Instalando Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi

if ! command -v caddy >/dev/null; then
  log "Instalando Caddy (HTTPS automático)"
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq && apt-get install -y -qq caddy >/dev/null
fi

log "Descargando / actualizando el conector"
id wamcp >/dev/null 2>&1 || useradd --system --home "$DATA_DIR" --shell /usr/sbin/nologin wamcp
mkdir -p "$DATA_DIR" && chown wamcp:wamcp "$DATA_DIR" && chmod 700 "$DATA_DIR"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" fetch -q --depth 1 origin main && git -C "$APP_DIR" reset -q --hard origin/main
else
  git clone -q --depth 1 "$REPO_URL" "$APP_DIR"
fi
cd "$APP_DIR"
npm ci --no-audit --no-fund --loglevel=error
npm prune --omit=dev --no-audit --no-fund --loglevel=error

cat > /etc/whatsapp-claude.env <<ENV
MCP_API_KEY=$MCP_API_KEY
TZ=$TZ_VALUE
WA_DATA_DIR=$DATA_DIR
PORT=3000
NODE_ENV=production
ENV
chmod 600 /etc/whatsapp-claude.env

cat > /etc/systemd/system/whatsapp-claude.service <<UNIT
[Unit]
Description=WhatsApp MCP connector for Claude
After=network-online.target
Wants=network-online.target

[Service]
User=wamcp
EnvironmentFile=/etc/whatsapp-claude.env
WorkingDirectory=$APP_DIR
ExecStart=/usr/bin/node $APP_DIR/dist/http.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

if [ -z "${DOMAIN:-}" ]; then
  IP="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip 2>/dev/null || curl -fsS https://api.ipify.org)"
  DOMAIN="${IP//./-}.sslip.io"
fi

mkdir -p /etc/caddy/accounts   # extra accounts added with add-account.sh live here
cat > /etc/caddy/Caddyfile <<CADDY
$DOMAIN {
    reverse_proxy 127.0.0.1:3000
}

import /etc/caddy/accounts/*.caddy
CADDY

# Oracle Cloud Ubuntu images block 80/443 in iptables by default.
if command -v iptables >/dev/null && iptables -S INPUT 2>/dev/null | grep -q -- '-j REJECT'; then
  for p in 80 443; do
    iptables -C INPUT -p tcp --dport $p -j ACCEPT 2>/dev/null || iptables -I INPUT 5 -p tcp --dport $p -j ACCEPT
  done
  command -v netfilter-persistent >/dev/null && netfilter-persistent save >/dev/null 2>&1 || true
fi

systemctl daemon-reload
systemctl enable -q whatsapp-claude caddy
systemctl restart whatsapp-claude
for u in /etc/systemd/system/whatsapp-claude-*.service; do [ -e "$u" ] && systemctl restart "$(basename "$u")"; done
systemctl reload caddy 2>/dev/null || systemctl restart caddy
echo "$DOMAIN" > /etc/whatsapp-claude.domain

log "Listo."
echo "  Vincular WhatsApp:   https://$DOMAIN/login?key=$MCP_API_KEY"
echo "  URL del conector:    https://$DOMAIN/mcp"
