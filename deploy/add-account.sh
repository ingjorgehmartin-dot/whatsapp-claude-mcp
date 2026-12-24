#!/usr/bin/env bash
# Adds another WhatsApp account to a server already set up with install-vm.sh.
# Each account gets its own service, data folder, secret key and address
# (https://<name>.<ip>.sslip.io); the existing accounts are not touched.
#   Usage (as root on the server):  add-account.sh <name>      e.g. add-account.sh socio
# Running it again for the same name just prints that account's links.
set -euo pipefail

NAME="${1:-}"
[[ "$NAME" =~ ^[a-z0-9][a-z0-9-]{0,19}$ ]] || { echo "Uso: add-account.sh <nombre>  (minúsculas, números o guiones, p. ej. socio)"; exit 1; }
[ "$(id -u)" = 0 ] || { echo "Ejecuta con sudo."; exit 1; }

APP_DIR=/opt/whatsapp-claude-mcp
[ -f "$APP_DIR/dist/http.js" ] || { echo "No encontré el conector en $APP_DIR. Primero instala con install-vm.sh."; exit 1; }
MAIN_DOMAIN="$(cat /etc/whatsapp-claude.domain 2>/dev/null || true)"
if [ -z "$MAIN_DOMAIN" ]; then
  MAIN_DOMAIN="$(grep -m1 -oE '^[^ {#]+\.sslip\.io' /etc/caddy/Caddyfile || true)"
fi
[ -n "$MAIN_DOMAIN" ] || MAIN_DOMAIN="$(curl -fsS https://api.ipify.org | tr . -).sslip.io"
DOMAIN="$NAME.$MAIN_DOMAIN"

SVC="whatsapp-claude-$NAME"
ENV_FILE="/etc/$SVC.env"
DATA_DIR="/var/lib/$SVC"

if [ -f "$ENV_FILE" ]; then
  echo "La cuenta \"$NAME\" ya existe."
  KEY="$(grep '^MCP_API_KEY=' "$ENV_FILE" | cut -d= -f2-)"
else
  # Next free port after the ones already in use by other accounts (main one is 3000).
  PORT=3001
  while grep -qs "^PORT=$PORT\$" /etc/whatsapp-claude*.env || { ss -ltn 2>/dev/null || true; } | grep -q ":$PORT "; do PORT=$((PORT+1)); done
  KEY="$(openssl rand -hex 24)"
  TZ_VALUE="$(grep -s '^TZ=' /etc/whatsapp-claude.env | cut -d= -f2- || true)"
  mkdir -p "$DATA_DIR" && chown wamcp:wamcp "$DATA_DIR" && chmod 700 "$DATA_DIR"
  cat > "$ENV_FILE" <<ENV
MCP_API_KEY=$KEY
TZ=${TZ_VALUE:-UTC}
WA_DATA_DIR=$DATA_DIR
PORT=$PORT
NODE_ENV=production
ENV
  chmod 600 "$ENV_FILE"

  cat > "/etc/systemd/system/$SVC.service" <<UNIT
[Unit]
Description=WhatsApp MCP connector for Claude ($NAME)
After=network-online.target
Wants=network-online.target

[Service]
User=wamcp
EnvironmentFile=$ENV_FILE
WorkingDirectory=$APP_DIR
ExecStart=/usr/bin/node $APP_DIR/dist/http.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

  mkdir -p /etc/caddy/accounts
  grep -q '^import /etc/caddy/accounts/\*' /etc/caddy/Caddyfile || printf '\nimport /etc/caddy/accounts/*.caddy\n' >> /etc/caddy/Caddyfile
  cat > "/etc/caddy/accounts/$NAME.caddy" <<CADDY
$DOMAIN {
    reverse_proxy 127.0.0.1:$PORT
}
CADDY

  systemctl daemon-reload
  systemctl enable -q --now "$SVC"
  caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1 || { echo "La configuración de Caddy quedó inválida; revisa /etc/caddy."; exit 1; }
  systemctl reload caddy
  echo "Cuenta \"$NAME\" creada. Esperando el certificado HTTPS…"
  for _ in $(seq 1 30); do curl -fsS --max-time 5 "https://$DOMAIN/health" >/dev/null 2>&1 && break; sleep 3; done
fi

cat <<INFO

==> Cuenta "$NAME"
1) Vincular WhatsApp (abrir en un navegador y escanear con el teléfono de esa cuenta):
     https://$DOMAIN/login?key=$KEY
2) En claude.ai de esa persona → Configuración → Conectores → Agregar conector personalizado:
     URL:   https://$DOMAIN/mcp
     Clave: $KEY   (tipo API key / Authorization: Bearer)
INFO
