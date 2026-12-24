# WhatsApp para Claude (conector MCP)

Conecta tu WhatsApp (personal o la app **WhatsApp Business**) a Claude: **Claude Duet y la app de Claude en el celular**, claude.ai, Claude Desktop o Claude Code.
Funciona como un **dispositivo vinculado** más, igual que WhatsApp Web: tu teléfono sigue siendo el principal.

Hay dos formas de usarlo:

- **Modo nube (recomendado, necesario para Duet/celular):** corre 24/7 en un servidor y lo agregas en claude.ai como *conector personalizado*. Ver [Modo nube](#modo-nube-claude-duet-y-celular).
- **Modo local:** corre en tu computadora y solo lo ve Claude Desktop / Claude Code. Ver [Modo local](#modo-local-claude-desktop--claude-code).

## Qué puede hacer Claude

| Herramienta | Para qué |
|---|---|
| `recent_activity` | "Ponme al día", "¿qué me perdí hoy?", "¿qué pendientes salieron en los grupos?" |
| `list_chats` | Ver chats activos, sin leer, solo grupos… |
| `read_chat` | Leer una conversación por nombre, número o rango de fechas |
| `search_messages` | Buscar en todos tus chats (sin importar acentos): direcciones, horarios, montos… |
| `find_contact` | Encontrar el número/ID de alguien |
| `group_info` | Participantes y descripción de un grupo |
| `send_message` | Enviar un mensaje o responder citando uno (Claude te pide confirmación antes) |
| `load_older_messages` | Pedirle al teléfono mensajes más viejos de un chat |
| `whatsapp_status` | Ver si está conectado y cuántos mensajes tiene guardados |

Las llaves de la sesión y una base SQLite con tus mensajes se guardan **solo en tu servidor o tu computadora** (carpeta `/data` o `~/.whatsapp-claude/`). Claude solo ve lo que lee cuando se lo pides.

## Modo nube (Claude Duet y celular)

Necesitas un lugar donde un programa Node.js pueda correr **siempre encendido**, con disco persistente y HTTPS.

> **¿Sirve mi hosting de GoDaddy?** Un **VPS** de GoDaddy sí (ver opción B). Un hosting **compartido / cPanel** (el típico para páginas web) no: duerme o reinicia las apps Node y no mantiene la conexión con WhatsApp.

### Paso 1. Genera tu clave secreta

Es la contraseña que Claude usará para hablar con tu servidor. Genera una larga y guárdala:

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

### Paso 2, opción O: Oracle Cloud gratis, con un solo comando (desde el celular)

Oracle "Always Free" es gratis de verdad, IP incluida. El script crea la clave secreta por ti, así que **puedes saltarte el paso 1**.

1. Entra a <https://cloud.oracle.com> con tu cuenta. Arriba a la derecha toca el ícono **`>_` (Cloud Shell)** y espera a que abra la terminal. En el celular conviene poner el navegador en "versión para computadora".
2. Pega esto y pulsa Enter:
   ```bash
   bash <(curl -fsSL https://raw.githubusercontent.com/ingjorgehmartin-dot/whatsapp-claude-mcp/main/deploy/oci.sh)
   ```
3. Cuando lo pida, escribe tu zona horaria (o Enter para Buenos Aires).
4. Crea la red y el servidor y espera la instalación (5-10 minutos). Al final te muestra **dos enlaces y tu clave**: el de *Vincular WhatsApp* (paso 3) y la *URL del conector* (paso 4). Quedan guardados en `~/whatsapp-claude.txt`, y si vuelves a pegar el comando te los muestra de nuevo.

Si dice que **no hay cupo** ("Out of capacity", pasa seguido en el plan gratis), vuelve a pegar el comando más tarde: reutiliza lo que ya creó.

### Paso 2, opción G: Google Cloud con un solo comando (desde el celular)

La máquina e2-micro es gratis; Google cobra ~3.65 USD/mes por la IP pública (las cuentas nuevas traen crédito de prueba). El script crea la clave secreta por ti, así que **puedes saltarte el paso 1**.

1. Abre <https://shell.cloud.google.com> en el navegador (sirve el del celular) e inicia sesión con tu cuenta de Google. Si nunca usaste Google Cloud, primero activa la facturación en <https://console.cloud.google.com/billing> (pide tarjeta).
2. Pega esto y pulsa Enter:
   ```bash
   bash <(curl -fsSL https://raw.githubusercontent.com/ingjorgehmartin-dot/whatsapp-claude-mcp/main/deploy/gcp.sh)
   ```
3. Cuando lo pida, escribe tu zona horaria (o Enter para Buenos Aires). Si aparece "Authorize Cloud Shell", acepta.
4. Espera 5-10 minutos. Al final te muestra **dos enlaces y tu clave**: el de *Vincular WhatsApp* (paso 3) y la *URL del conector* (paso 4). Quedan guardados en Cloud Shell en `~/whatsapp-claude.txt`, y si vuelves a pegar el comando te los muestra de nuevo.

El servidor se actualiza solo con la última versión del repo cada vez que se reinicia.

> Sirve igual en cualquier otro servidor Debian/Ubuntu (Oracle Cloud gratis, un VPS…): entra por SSH y corre
> `curl -fsSL https://raw.githubusercontent.com/ingjorgehmartin-dot/whatsapp-claude-mcp/main/deploy/install-vm.sh | sudo MCP_API_KEY=TU_CLAVE TZ=America/Argentina/Buenos_Aires bash`
> (en Oracle, abre también los puertos 80 y 443 en la *Security List* de la red).

### Paso 2, opción A: Railway (~5 USD/mes, lo más fácil)

1. Crea una cuenta en <https://railway.com>.
2. **New Project → Deploy from GitHub repo** → elige `whatsapp-claude-mcp` (la primera vez te pide conectar tu GitHub). Railway detecta el `Dockerfile` y lo construye solo.
   (Alternativa por terminal: `npm i -g @railway/cli`, `railway login`, `railway init`, `railway up` desde esta carpeta.)
3. En el panel de Railway, en tu servicio:
   - **Variables:** `MCP_API_KEY` = tu clave del paso 1, y `TZ` = tu zona horaria (p. ej. `America/Mexico_City`, `America/Bogota`, `America/Argentina/Buenos_Aires`).
   - **Volume:** agrega un volumen montado en **`/data`** (sin esto, perderías la sesión en cada reinicio).
   - **Networking → Generate Domain:** te da una dirección como `https://whatsapp-xxxx.up.railway.app`.
4. Deja **1 sola réplica** (nunca dos copias: WhatsApp cerraría una).

### Paso 2, opción B: un VPS (GoDaddy VPS, Hetzner, DigitalOcean…)

Con Docker instalado en el VPS y un dominio/subdominio apuntando a su IP:

```bash
git clone <tu-repo> whatsapp-mcp && cd whatsapp-mcp     # o sube la carpeta por SFTP
docker build -t whatsapp-mcp .
docker run -d --name whatsapp-mcp --restart unless-stopped \
  -e MCP_API_KEY=TU_CLAVE -e TZ=America/Mexico_City \
  -v whatsapp-data:/data -p 127.0.0.1:3000:3000 whatsapp-mcp
```

Y pon HTTPS delante con [Caddy](https://caddyserver.com) (obtiene el certificado solo). En `/etc/caddy/Caddyfile`:

```
whatsapp.tudominio.com {
    reverse_proxy 127.0.0.1:3000
}
```

Sin Docker también funciona: `npm install`, luego `MCP_API_KEY=... TZ=... WA_DATA_DIR=/ruta/datos node dist/http.js` con `pm2` o `systemd` para que no se apague.

### Paso 3. Vincula tu WhatsApp

Abre en la compu (o en otro dispositivo):

```
https://TU-DIRECCION/login?key=TU_CLAVE
```

Toca **Mostrar código QR** y escanéalo desde WhatsApp Business → Configuración → Dispositivos vinculados → Vincular un dispositivo.
Si solo tienes el celular, usa la opción **código por número**: te muestra 8 letras que escribes en *Vincular con el número de teléfono*.
La página se actualiza sola y te avisa cuando termina de bajar tu historial.

### Paso 4. Agrégalo a Claude (una sola vez)

1. En <https://claude.ai> → **Configuración → Conectores → Agregar conector personalizado**.
2. **URL:** `https://TU-DIRECCION/mcp`
3. **Método de inicio de sesión:** clave de API (API key), enviada en el encabezado `Authorization` (como `Bearer`). Pega tu clave.
4. Listo: aparece en Claude Duet, la app de Claude del celular, claude.ai y Claude Desktop.

Prueba en Duet: *"Revisa mi WhatsApp y dime qué pendientes tengo para este fin de semana"*.

### Sumar otra cuenta de WhatsApp al mismo servidor

Cada cuenta extra (por ejemplo la de un socio) tiene su propio servicio, sus datos, su clave y su dirección (`https://socio.<tu-ip>.sslip.io`). Las demás no se tocan. Desde la Cloud Shell de Oracle con la que creaste el servidor:

```bash
ssh -o StrictHostKeyChecking=accept-new ubuntu@TU-IP "curl -fsSL https://raw.githubusercontent.com/ingjorgehmartin-dot/whatsapp-claude-mcp/main/deploy/add-account.sh | sudo bash -s socio"
```

Muestra el enlace de vinculación y los datos del conector para esa cuenta. Si lo corres de nuevo con el mismo nombre, te vuelve a mostrar los datos.

## Modo local (Claude Desktop / Claude Code)

1. **Instala Node.js 20 o superior** desde <https://nodejs.org> (versión LTS).
2. **Descarga esta carpeta** y ábrela en una terminal (Mac: Terminal; Windows: PowerShell):
   ```bash
   cd ruta/a/whatsapp-mcp
   npm install
   ```
3. **Vincula tu WhatsApp**:
   ```bash
   npm run login
   ```
   En el teléfono: WhatsApp Business → **Configuración → Dispositivos vinculados → Vincular un dispositivo** y escanea el QR que aparece en la terminal.
   Si prefieres un código en vez de QR: `npm run login -- --phone 5215512345678` (tu número con código de país, sin +).
   Deja la terminal abierta hasta que diga **"Listo"**: está descargando tu historial.
4. **Conéctalo a Claude**:
   ```bash
   npm run config
   ```
   Te muestra el bloque exacto para pegar en `claude_desktop_config.json` (y el comando para Claude Code).
   En Claude Desktop también llegas a ese archivo por **Configuración → Desarrollador → Editar configuración**.
5. **Reinicia Claude Desktop** por completo. Debes ver "whatsapp" en el menú de herramientas/conectores.

Prueba: *"Ponme al día de mi WhatsApp de hoy"* o *"¿A qué hora quedamos el sábado en el grupo de fútbol?"*

## Bueno saber

- **Usa un solo modo a la vez.** Si tienes el modo nube, no corras también el local con la misma sesión (WhatsApp deja solo una copia activa). Puedes vincular ambos por separado: cada uno aparece como un dispositivo distinto.
- En **modo local** solo recibe mensajes mientras Claude Desktop está abierto; al abrirlo, WhatsApp le entrega lo pendiente. Si pasó mucho tiempo, pídele a Claude `load_older_messages` para un chat.
- **Cuida tu clave** (`MCP_API_KEY`): quien la tenga puede leer y mandar mensajes desde tu WhatsApp. Si se filtra, cámbiala en las variables del servidor y en el conector de Claude.
- **Notas de voz, fotos y documentos** aparecen como `[nota de voz 12s]`, `[foto] pie de foto`, etc. (todavía no se transcriben ni descargan).
- **Riesgo**: es una conexión no oficial (protocolo de WhatsApp Web, librería Baileys). Para uso personal normal es estable, pero WhatsApp podría cerrar la sesión o, si detecta abuso (envíos masivos, spam), bloquear el número. No lo uses para mensajes en masa.
- **Desvincular**: en el teléfono, Dispositivos vinculados → cierra la sesión "Mac OS / Desktop". Para borrar todo, elimina la carpeta `~/.whatsapp-claude` (local) o el volumen `/data` (nube).
- Si la sesión se cierra, vuelve a vincular (`/login` en nube, `npm run login` en local).
- Logs de diagnóstico: variable `WA_LOG_LEVEL=info`.
