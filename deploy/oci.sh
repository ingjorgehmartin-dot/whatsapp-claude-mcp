#!/usr/bin/env bash
# One-command setup on Oracle Cloud (Always Free). Paste in OCI Cloud Shell (console → ">_" icon):
#   bash <(curl -fsSL https://raw.githubusercontent.com/ingjorgehmartin-dot/whatsapp-claude-mcp/main/deploy/oci.sh)
# Optional argument: time zone (default America/Argentina/Buenos_Aires).
# Creates a network + an Always Free VM (ARM A1, falls back to AMD micro), installs the connector
# with automatic HTTPS and prints the links. Running it again just prints the links.
set -uo pipefail

NAME=whatsapp-claude
INSTALL_URL="https://raw.githubusercontent.com/ingjorgehmartin-dot/whatsapp-claude-mcp/main/deploy/install-vm.sh"
INFO="$HOME/whatsapp-claude.txt"

LOG="$HOME/whatsapp-claude-install.log"
exec > >(tee -a "$LOG") 2>&1   # keep a copy of everything for troubleshooting
DONE=0
trap 'rc=$?; if [ "$DONE" = 0 ] && [ $rc != 0 ]; then printf "\n\033[1;31m✗ El script se detuvo (código %s, línea %s). Mándale a Claude el final de %s\033[0m\n" "$rc" "${LINENO:-?}" "$LOG"; fi' EXIT

say() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
die() { printf '\n\033[1;31m✗ %s\033[0m\n' "$*"; DONE=1; exit 1; }
q() { oci "$@" 2>/dev/null; }

C="${OCI_TENANCY:-}"
[ -n "$C" ] || C="$(q iam compartment list --all --compartment-id-in-subtree true --query 'data[0]."compartment-id"' --raw-output)"
[ -n "$C" ] || die "No pude detectar tu cuenta (tenancy). ¿Estás en la Cloud Shell de Oracle?"

# Always Free resources only exist in the home region: use it whatever region the console shows.
HOME_REGION="$(q iam region-subscription list --tenancy-id "$C" | jq -r '[.data[] | select(."is-home-region")][0]."region-name" // empty')"
if [ -n "$HOME_REGION" ]; then export OCI_CLI_REGION="$HOME_REGION"; say "Usando tu región de inicio: $HOME_REGION"; fi

print_info() {
  local ip="$1" key="$2" domain="${1//./-}.sslip.io"
  cat > "$INFO" <<INFO_EOF
Servidor:            https://$domain
1) Vincular WhatsApp: https://$domain/login?key=$key
2) En claude.ai → Configuración → Conectores → Agregar conector personalizado:
     URL:   https://$domain/mcp
     Clave: $key   (tipo API key / Authorization: Bearer)
INFO_EOF
  say "Esperando a que el servidor termine de instalarse (5-10 minutos)…"
  local ok=0
  for _ in $(seq 1 90); do
    if curl -fsS --max-time 5 "https://$domain/health" >/dev/null 2>&1; then ok=1; break; fi
    printf '.'; sleep 10
  done
  echo
  if [ $ok = 1 ]; then say "¡Listo! 🎉"; else say "Todavía se está instalando. Prueba los enlaces en unos minutos (o vuelve a pegar el comando)."; fi
  cat "$INFO"
  echo
  echo "(Guardado en $INFO. Cuida la clave: con ella se puede leer y escribir tu WhatsApp.)"
}

# ---------- already exists? ----------
EXISTING="$(q compute instance list --compartment-id "$C" --display-name "$NAME" --lifecycle-state RUNNING --query 'data[0].id' --raw-output)"
if [ -n "$EXISTING" ]; then
  say "El servidor ya existe"
  KEY="$(q compute instance get --instance-id "$EXISTING" --query 'data.metadata.mcp_api_key' --raw-output)"
  IP="$(q compute instance list-vnics --instance-id "$EXISTING" --query 'data[0]."public-ip"' --raw-output)"
  print_info "$IP" "$KEY"; DONE=1; exit 0
fi

TZ_IN="${1:-America/Argentina/Buenos_Aires}"
say "Zona horaria: $TZ_IN (para otra, pásala al final del comando, p. ej. ... oci.sh) America/Santiago)"
KEY="$(openssl rand -hex 24)"

# ---------- network ----------
say "Creando la red"
VCN="$(q network vcn list --compartment-id "$C" --display-name "$NAME-vcn" --lifecycle-state AVAILABLE --query 'data[0].id' --raw-output)"
if [ -z "$VCN" ]; then
  VCN="$(oci network vcn create --compartment-id "$C" --cidr-blocks '["10.0.0.0/16"]' --display-name "$NAME-vcn" --dns-label wavcn \
        --wait-for-state AVAILABLE --query data.id --raw-output)" || die "No se pudo crear la red."
fi
IGW="$(q network internet-gateway list --compartment-id "$C" --vcn-id "$VCN" --query 'data[0].id' --raw-output)"
if [ -z "$IGW" ]; then
  IGW="$(oci network internet-gateway create --compartment-id "$C" --vcn-id "$VCN" --is-enabled true --display-name "$NAME-igw" \
        --wait-for-state AVAILABLE --query data.id --raw-output)" || die "No se pudo crear el gateway."
fi
RT="$(q network vcn get --vcn-id "$VCN" --query 'data."default-route-table-id"' --raw-output)"
oci network route-table update --rt-id "$RT" --force \
  --route-rules "[{\"destination\":\"0.0.0.0/0\",\"destinationType\":\"CIDR_BLOCK\",\"networkEntityId\":\"$IGW\"}]" >/dev/null || die "No se pudo configurar la ruta."
SL="$(q network vcn get --vcn-id "$VCN" --query 'data."default-security-list-id"' --raw-output)"
rule() { echo "{\"protocol\":\"6\",\"source\":\"0.0.0.0/0\",\"tcpOptions\":{\"destinationPortRange\":{\"min\":$1,\"max\":$1}}}"; }
oci network security-list update --security-list-id "$SL" --force \
  --ingress-security-rules "[$(rule 22),$(rule 80),$(rule 443)]" >/dev/null || die "No se pudieron abrir los puertos."
SUB="$(q network subnet list --compartment-id "$C" --vcn-id "$VCN" --query 'data[0].id' --raw-output)"
if [ -z "$SUB" ]; then
  SUB="$(oci network subnet create --compartment-id "$C" --vcn-id "$VCN" --cidr-block 10.0.0.0/24 --display-name "$NAME-subnet" --dns-label wasub \
        --wait-for-state AVAILABLE --query data.id --raw-output)" || die "No se pudo crear la subred."
fi

# ---------- VM ----------
[ -f "$HOME/.ssh/id_rsa.pub" ] || ssh-keygen -q -t rsa -b 4096 -N '' -f "$HOME/.ssh/id_rsa"
USER_DATA="$(base64 -w0 <<UD
#!/bin/bash
export MCP_API_KEY='$KEY' TZ='$TZ_IN'
curl -fsSL '$INSTALL_URL' -o /root/install-vm.sh && bash /root/install-vm.sh > /var/log/whatsapp-claude-install.log 2>&1
UD
)"
META="$(jq -cn --arg ud "$USER_DATA" --arg ssh "$(cat "$HOME/.ssh/id_rsa.pub")" --arg key "$KEY" \
        '{user_data:$ud, ssh_authorized_keys:$ssh, mcp_api_key:$key}')"

image_for() {  # $1 = shape
  q compute image list --compartment-id "$C" --operating-system "Canonical Ubuntu" --operating-system-version "24.04" --shape "$1" \
     --sort-by TIMECREATED --sort-order DESC --all \
  | jq -r '[.data[] | select(."display-name" | test("Minimal") | not)][0].id // empty'
}

ADS="$(q iam availability-domain list --compartment-id "$C" --query 'data[].name' --raw-output | jq -r '.[]')"
INSTANCE=""
LAST_MSG=""
launch_once() {  # $1 shape, $2 shape-config or "" ; sets INSTANCE on success, LAST_MSG on failure
  local img; img="$(image_for "$1")"
  [ -n "$img" ] || { LAST_MSG="sin imagen para $1"; return 1; }
  for ad in $ADS; do
    local args=(compute instance launch --compartment-id "$C" --availability-domain "$ad" --shape "$1" --image-id "$img"
                --subnet-id "$SUB" --assign-public-ip true --display-name "$NAME" --metadata "$META"
                --boot-volume-size-in-gbs 50 --wait-for-state RUNNING --query data.id --raw-output)
    [ -n "$2" ] && args+=(--shape-config "$2")
    local out; out="$(oci "${args[@]}" 2>&1)"
    if [[ "$out" == *ocid1.instance* ]]; then INSTANCE="$(echo "$out" | grep -o 'ocid1\.instance[^" ]*' | tail -1)"; return 0; fi
    LAST_MSG="$(echo "$out" | grep -o '"message": "[^"]*"' | head -1 | cut -d'"' -f4)"
    [ -n "$LAST_MSG" ] || LAST_MSG="$(echo "$out" | tail -1)"
  done
  return 1
}

# Free capacity comes and goes, so keep trying until we get a machine.
# Leave this tab open; Ctrl+C stops it, and running the command again resumes.
say "Creando el servidor Always Free. Si Oracle no tiene cupo, reintento solo cada pocos minutos (deja esta pestaña abierta)."
attempt=0; wait_s=60; START_TS=$(date +%s); MAX_S=$((6*3600))
while :; do
  attempt=$((attempt+1))
  for spec in "VM.Standard.A1.Flex|{\"ocpus\":1,\"memoryInGBs\":6}" "VM.Standard.E2.1.Micro|"; do
    shape="${spec%%|*}"; cfg="${spec#*|}"
    if launch_once "$shape" "$cfg"; then break 2; fi
    printf '  [%s] intento %d, %s: %s\n' "$(date +%H:%M)" "$attempt" "$shape" "$LAST_MSG"
    if [[ "$LAST_MSG" == *"Too many requests"* ]]; then wait_s=$(( wait_s < 300 ? wait_s*2 : 300 )); fi
    sleep 20   # space out calls to stay under the API rate limit
  done
  if [ $(( $(date +%s) - START_TS )) -gt $MAX_S ]; then
    die "Pasaron 6 horas sin cupo. Prueba más tarde, o pasa la cuenta a Pay As You Go (sigue gratis dentro de Always Free y suele destrabar el cupo)."
  fi
  sleep $(( wait_s + RANDOM % 30 ))
  [[ "$LAST_MSG" == *"Too many requests"* ]] || wait_s=60
done
say "¡Conseguí servidor! ($shape)"

IP=""
for _ in $(seq 1 12); do
  IP="$(q compute instance list-vnics --instance-id "$INSTANCE" --query 'data[0]."public-ip"' --raw-output)"
  [ -n "$IP" ] && break; sleep 5
done
[ -n "$IP" ] || die "El servidor no recibió IP pública."
print_info "$IP" "$KEY"
DONE=1
