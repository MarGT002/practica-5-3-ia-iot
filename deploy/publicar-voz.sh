#!/usr/bin/env bash
# Práctica 5.3 · Publica en la EC2 (Ubuntu) el servicio auxiliar de IA y la página de voz:
#   https://appt1.deguel.site/voice/...   servicio FastAPI auxiliar (uvicorn en 127.0.0.1:8001, detrás de Caddy)
#   https://appt1.deguel.site/voz/        página web de la práctica 5.3
#
#  - Instala ffmpeg y python3-venv (apt) si faltan.
#  - Descarga o actualiza el repositorio en ~/practica-5-3-ia-iot.
#  - Crea el entorno virtual backend/.venv e instala requirements.txt.
#  - Crea backend/.env a partir de .env.example SOLO si no existe (permisos 600). Las claves las pones tú.
#  - Crea/actualiza el servicio systemd «excavadora-voz» y lo reinicia.
#  - Copia la página (frontend/) a /var/www/voz.
#  - Respalda el Caddyfile y AGREGA solo los bloques que falten (no borra ni cambia tus líneas);
#    valida la configuración nueva ANTES de aplicarla.
#
# Uso (en la EC2):  bash ~/practica-5-3-ia-iot/deploy/publicar-voz.sh
#   (la primera vez:  git clone https://github.com/MarGT002/practica-5-3-ia-iot.git ~/practica-5-3-ia-iot)
# Para actualizar:  el mismo comando.
# Deshacer Caddy:   sudo cp /etc/caddy/Caddyfile.antes-voz /etc/caddy/Caddyfile && sudo systemctl reload caddy
# Apagar servicio:  sudo systemctl disable --now excavadora-voz

SITE="appt1.deguel.site"
REPO_URL="https://github.com/MarGT002/practica-5-3-ia-iot.git"
REPO="$HOME/practica-5-3-ia-iot"
CADDYFILE="/etc/caddy/Caddyfile"
SERVICE="excavadora-voz"
PORT=8001

paso() { printf '\n\033[1;35m==> %s\033[0m\n' "$1"; }
falla() { printf '\n\033[1;31mERROR: %s\033[0m\n' "$1"; exit 1; }
aviso() { printf '\033[1;33m%s\033[0m\n' "$1"; }

paso "1/7 Paquetes del sistema (ffmpeg, python3-venv)"
NEED=""
command -v ffmpeg >/dev/null 2>&1 || NEED="$NEED ffmpeg"
python3 -c "import ensurepip" >/dev/null 2>&1 || NEED="$NEED python3-venv"
if [ -n "$NEED" ]; then
  sudo apt-get update -y && sudo apt-get install -y $NEED || falla "No pude instalar:$NEED"
else
  echo "Ya instalados."
fi

paso "2/7 Descargando o actualizando el repositorio"
if [ -d "$REPO/.git" ]; then
  git -C "$REPO" pull --ff-only || falla "No pude actualizar el repositorio (¿hay cambios locales en la EC2?)"
else
  git clone "$REPO_URL" "$REPO" || falla "No pude descargar el repositorio"
fi

paso "3/7 Entorno virtual e instalación de dependencias"
cd "$REPO/backend" || falla "No encuentro $REPO/backend"
[ -x .venv/bin/python ] || python3 -m venv .venv || falla "No pude crear el entorno virtual"
.venv/bin/pip install --upgrade pip >/dev/null && .venv/bin/pip install -r requirements.txt || falla "No pude instalar requirements.txt"

paso "4/7 Archivo de configuración backend/.env"
if [ ! -f .env ]; then
  cp .env.example .env && chmod 600 .env || falla "No pude crear .env"
  aviso "Se creó backend/.env desde el ejemplo. FALTA poner tus claves:"
  aviso "   nano $REPO/backend/.env      (GROQ_API_KEY=...  y/o  GEMINI_API_KEY=...)"
  aviso "   luego:  sudo systemctl restart $SERVICE"
else
  chmod 600 .env
  echo ".env ya existe: no se modifica."
fi
grep -q '^GROQ_API_KEY=.\+' .env || grep -q '^GEMINI_API_KEY=.\+' .env || aviso "Aviso: .env no tiene ninguna clave de IA todavía (el servicio arranca, pero /voice/health dirá «Sin clave»)."

paso "5/7 Servicio systemd «$SERVICE» (uvicorn en 127.0.0.1:$PORT)"
UNIT="/etc/systemd/system/$SERVICE.service"
sudo tee "$UNIT" >/dev/null <<EOF
[Unit]
Description=Excavadora IoT - servicio auxiliar de voz con IA (Practica 5.3)
After=network-online.target
Wants=network-online.target

[Service]
User=$USER
WorkingDirectory=$REPO/backend
ExecStart=$REPO/backend/.venv/bin/uvicorn main:app --host 127.0.0.1 --port $PORT --proxy-headers --workers 1
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable "$SERVICE" >/dev/null 2>&1 && sudo systemctl restart "$SERVICE" \
  || falla "No pude iniciar el servicio. Revisa:  sudo journalctl -u $SERVICE -n 50"
sleep 2
curl -s "http://127.0.0.1:$PORT/voice/health" | grep -q '"ok":true' \
  || falla "El servicio no responde en 127.0.0.1:$PORT. Revisa:  sudo journalctl -u $SERVICE -n 50"
echo "Servicio en línea."

paso "6/7 Copiando la página a /var/www/voz"
sudo mkdir -p /var/www/voz || falla "No pude crear /var/www/voz"
sudo rm -rf /var/www/voz/*
sudo cp -r "$REPO/frontend/." /var/www/voz/ || falla "No pude copiar la página"
id caddy >/dev/null 2>&1 && sudo chown -R caddy:caddy /var/www/voz
sudo chmod -R a+rX /var/www/voz

paso "7/7 Caddy: bloques /voice/ y /voz/ (solo se agregan los que falten)"
[ -f "$CADDYFILE" ] || falla "No existe $CADDYFILE"
TMP_OLD="$(mktemp)"; TMP_NEW="$(mktemp)"
sudo cat "$CADDYFILE" > "$TMP_OLD" || falla "No pude leer $CADDYFILE"
python3 - "$TMP_OLD" "$TMP_NEW" "$SITE" "$PORT" <<'PY'
import re, sys
src, out, site, port = sys.argv[1:5]
s = open(src, encoding="utf-8").read()

VOICE = f"""
	# ---- Práctica 5.3: servicio auxiliar de IA en /voice/ (agregado) ----
	handle /voice/* {{
		request_body {{
			max_size 3MB
		}}
		reverse_proxy 127.0.0.1:{port}
	}}
	# ---- fin del bloque agregado ----
"""
VOZ = """
	# ---- Práctica 5.3: página de voz en /voz/ (agregado) ----
	redir /voz /voz/ 308
	handle_path /voz/* {
		root * /var/www/voz
		file_server
		header {
			Permissions-Policy "microphone=(self), camera=(), geolocation=()"
			Referrer-Policy "no-referrer"
			X-Content-Type-Options "nosniff"
			Cache-Control "no-cache"
		}
	}
	# ---- fin del bloque agregado ----
"""
blocks = [("Práctica 5.3: servicio auxiliar de IA", VOICE), ("Práctica 5.3: página de voz", VOZ)]
missing = [(k, b) for k, b in blocks if k not in s]
if not missing:
    sys.exit(3)
m = re.search(r"^[^\n#]*" + re.escape(site) + r"[^\n]*\{[ \t]*$", s, re.M)
if not m:
    sys.exit(2)
open(out, "w", encoding="utf-8").write(s[:m.end()] + "".join(b for _, b in missing) + s[m.end():])
print("Bloques que se agregan:", ", ".join(k for k, _ in missing))
PY
RC=$?
if [ $RC -eq 3 ]; then
  echo "El Caddyfile ya tenía los bloques: solo se actualizaron los archivos."
  sudo systemctl reload caddy
elif [ $RC -eq 0 ]; then
  sudo caddy validate --config "$TMP_NEW" --adapter caddyfile \
    || falla "La configuración nueva no es válida. NO se cambió nada. Mándale este mensaje a Claude."
  sudo cp "$CADDYFILE" "$CADDYFILE.antes-voz" || falla "No pude respaldar el Caddyfile"
  echo "Respaldo: $CADDYFILE.antes-voz"
  sudo cp "$TMP_NEW" "$CADDYFILE" && sudo systemctl reload caddy || {
    sudo cp "$CADDYFILE.antes-voz" "$CADDYFILE"; sudo systemctl reload caddy
    falla "No se pudo recargar Caddy; se restauró el respaldo."
  }
elif [ $RC -eq 2 ]; then
  falla "No encontré el bloque de $SITE en el Caddyfile (no se cambió nada)"
else
  falla "No pude preparar el Caddyfile nuevo (no se cambió nada)"
fi
rm -f "$TMP_NEW" "$TMP_OLD"

echo
sleep 2
for p in voz/ voz/js/app.js voice/health; do
  printf '%-20s -> ' "/$p"; curl -s -o /dev/null -w '%{http_code}\n' "https://$SITE/$p"
done
printf '%-20s -> ' "API /health"; curl -s "https://$SITE/health"; echo
echo
echo "Listo (esperado: 200 en todas). Proveedores configurados:"
curl -s "https://$SITE/voice/health"; echo
echo
echo "  Página:   https://$SITE/voz/"
echo "  Swagger:  https://$SITE/voice/docs"
