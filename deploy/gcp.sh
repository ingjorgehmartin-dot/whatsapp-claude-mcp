#!/usr/bin/env bash
# One-command setup on Google Cloud. Paste in Google Cloud Shell (shell.cloud.google.com):
#   bash <(curl -fsSL https://raw.githubusercontent.com/ingjorgehmartin-dot/whatsapp-claude-mcp/main/deploy/gcp.sh)
# Creates an e2-micro VM (free tier) in us-central1 with a static IP, installs the connector
# with HTTPS and prints the links. Running it again just prints the links.
set -euo pipefail

VM=whatsapp-claude
REGION=us-central1
ZONE=us-central1-a
TAG=whatsapp-mcp
INSTALL_URL="https://raw.githubusercontent.com/ingjorgehmartin-dot/whatsapp-claude-mcp/main/deploy/install-vm.sh"

say() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
die() { printf '\n\033[1;31m✗ %s\033[0m\n' "$*"; exit 1; }

# ---------- project & billing ----------
PROJECT="$(gcloud config get-value project 2>/dev/null || true)"
if [ -z "$PROJECT" ] || [ "$PROJECT" = "(unset)" ]; then
  PROJECT="whatsapp-claude-$(head -c4 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  say "Creando proyecto $PROJECT"
  gcloud projects create "$PROJECT" --name="WhatsApp Claude" --quiet
fi
gcloud config set project "$PROJECT" --quiet >/dev/null 2>&1

if [ "$(gcloud billing projects describe "$PROJECT" --format='value(billingEnabled)' 2>/dev/null)" != "True" ]; then
  ACCOUNT="$(gcloud billing accounts list --filter=open=true --format='value(name)' --limit=1 2>/dev/null)"
  [ -n "$ACCOUNT" ] || die "Tu cuenta de Google Cloud no tiene facturación activa. Actívala en https://console.cloud.google.com/billing (piden tarjeta; la VM e2-micro es gratis) y vuelve a pegar el comando."
  say "Vinculando la facturación al proyecto"
  gcloud billing projects link "$PROJECT" --billing-account="$ACCOUNT" --quiet >/dev/null
fi

say "Activando Compute Engine (puede tardar 1-2 minutos)"
gcloud services enable compute.googleapis.com --quiet

# ---------- already exists? ----------
if gcloud compute instances describe "$VM" --zone "$ZONE" >/dev/null 2>&1; then
  say "El servidor ya existe"
  KEY="$(gcloud compute instances describe "$VM" --zone "$ZONE" --format='value(metadata.items.mcp-api-key)')"
  IP="$(gcloud compute instances describe "$VM" --zone "$ZONE" --format='value(networkInterfaces[0].accessConfigs[0].natIP)')"
else
  read -r -p "Tu zona horaria [America/Argentina/Buenos_Aires]: " TZ_IN </dev/tty || true
  TZ_IN="${TZ_IN:-America/Argentina/Buenos_Aires}"
  KEY="$(openssl rand -hex 24)"

  say "Abriendo puertos 80/443"
  gcloud compute firewall-rules describe allow-$TAG >/dev/null 2>&1 || \
    gcloud compute firewall-rules create allow-$TAG --allow=tcp:80,tcp:443 --target-tags=$TAG --quiet >/dev/null

  say "Reservando IP fija"
  gcloud compute addresses describe $VM-ip --region $REGION >/dev/null 2>&1 || \
    gcloud compute addresses create $VM-ip --region $REGION --network-tier=STANDARD --quiet >/dev/null
  IP="$(gcloud compute addresses describe $VM-ip --region $REGION --format='value(address)')"

  STARTUP="$(mktemp)"
  cat > "$STARTUP" <<STARTUP_EOF
#!/bin/bash
# Runs on every boot: installs or updates the connector.
md() { curl -fsS -H 'Metadata-Flavor: Google' "http://metadata.google.internal/computeMetadata/v1/instance/attributes/\$1"; }
export MCP_API_KEY="\$(md mcp-api-key)" TZ="\$(md tz)"
curl -fsSL "$INSTALL_URL" -o /root/install-vm.sh && bash /root/install-vm.sh > /var/log/whatsapp-claude-install.log 2>&1
STARTUP_EOF

  say "Creando el servidor (e2-micro gratuito, Debian 12)"
  gcloud compute instances create "$VM" \
    --zone="$ZONE" --machine-type=e2-micro \
    --image-family=debian-12 --image-project=debian-cloud \
    --boot-disk-size=30GB --boot-disk-type=pd-standard \
    --network-tier=STANDARD --address="$IP" --tags=$TAG \
    --metadata=mcp-api-key="$KEY",tz="$TZ_IN" \
    --metadata-from-file=startup-script="$STARTUP" \
    --quiet >/dev/null
  rm -f "$STARTUP"
fi

DOMAIN="${IP//./-}.sslip.io"

say "Esperando a que termine la instalación (5-10 minutos en esta máquina chica)…"
for i in $(seq 1 90); do
  if curl -fsS --max-time 5 "https://$DOMAIN/health" >/dev/null 2>&1; then OK=1; break; fi
  printf '.'; sleep 10
done
echo

INFO="$HOME/whatsapp-claude.txt"
cat > "$INFO" <<INFO_EOF
Servidor:            https://$DOMAIN
1) Vincular WhatsApp: https://$DOMAIN/login?key=$KEY
2) En claude.ai → Configuración → Conectores → Agregar conector personalizado:
     URL:   https://$DOMAIN/mcp
     Clave: $KEY   (tipo API key / Authorization: Bearer)
INFO_EOF

if [ "${OK:-0}" = 1 ]; then say "¡Listo! 🎉"; else
  say "El servidor sigue instalándose. Prueba los enlaces en unos minutos (o vuelve a pegar el comando para ver el estado)."
fi
cat "$INFO"
echo
echo "(Guardado en $INFO. Guarda la clave en un lugar seguro: con ella se puede leer y escribir tu WhatsApp.)"
