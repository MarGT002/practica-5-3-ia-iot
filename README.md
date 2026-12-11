# Práctica 5.3 · Control por voz con IA · Excavadora IoT

Aplicación web independiente que captura una orden de voz en español, la manda a un **servicio auxiliar de IA** (Groq o Gemini, a elegir) y recibe una **propuesta JSON**. El usuario la **confirma** y solo entonces se envía por las APIs REST existentes; el resultado se observa por **WSS**.

- **Sitio (GitHub Pages):** https://margt002.github.io/practica-5-3-ia-iot/
- **Sitio propio (EC2 + Caddy):** https://appt1.deguel.site/voz/
- **Servicio auxiliar (Swagger):** https://appt1.deguel.site/voice/docs

Autor: **Mario García Terrazas** · Instituto Tecnológico de Pachuca · 2026

> `ALLOW_HARDWARE` está en `true`: con el ESP8266 en línea, el envío real mueve el carrito físico. Con `false` se vuelve al modo de la práctica, que no deja habilitar el envío si el ESP está en línea.

---

## Gemelo digital 3D (práctica 5.4)

La columna lateral muestra el modelo 3D articulado de la excavadora 970. Usa los mismos módulos `twin/` y el mismo `models/excavadora_970.glb` que CONTROL:

- **Modo local:** las órdenes simuladas mueven el modelo (DEMO).
- **Envío real:** solo los eventos WSS válidos lo mueven (REAL).
- **Pérdida de WSS:** el modelo se detiene y la pose se marca como desconocida.

La documentación completa está en el README de CONTROL, rama `practica-5-4-gemelo-digital`.

## 1. Arquitectura

```
 Navegador (frontend/)                          EC2 · Caddy (HTTPS)
 ┌──────────────────────────┐   multipart        ┌───────────────────────────────┐
 │ audio-manager.js  (mic)  │ ─────────────────▶ │ /voice/*  → uvicorn :8001     │
 │ ai-client.js             │  audio ≤2 MB ≤8 s  │  backend/main.py (FastAPI)    │
 │                          │ ◀───────────────── │   ├ valida token (/auth/me)   │
 │ command-controller.js    │  propuesta JSON    │   ├ lee catálogo real         │
 │  (valida + confirma)     │                    │   ├ providers.py → Groq/Gemini│
 │ command-adapter.js ──────┼── POST REST ─────▶ │   └ schemas.py (valida JSON)  │
 │ api-client.js            │                    │ /vehiculos/… → API :8000      │
 │ ws-client.js  ◀──────────┼── WSS eventos ──── │ /ws/vehiculos/{id}            │
 └──────────────────────────┘                    └───────────────────────────────┘
```

Flujo: **voz → IA (propone) → validación (servidor y navegador) → confirmación explícita → REST existente → WSS**.

- La IA **solo propone**. El servicio auxiliar **no envía movimientos**; no se modificó ninguna de las 21 APIs.
- Las claves de IA están **solo** en `backend/.env` de la EC2. El navegador nunca las ve.
- El audio **no se guarda**: se procesa en memoria y se descarta.

### Estados del controlador

| Estado | Significado |
|---|---|
| `DESARMADO` | Reposo. Por defecto en **modo local** (las órdenes confirmadas solo se simulan). |
| `GRABANDO` | Capturando audio (máx. 8 s, se detiene solo). |
| `INTERPRETANDO` | Esperando la propuesta de la IA. |
| `PROPUESTA` | Propuesta válida esperando **Confirmar** o **Descartar** (caduca a los 15 s). |
| `CONFIRMADO` | Se envió (o simuló) la orden; los movimientos son pulsos y llevan `DETENER` al cumplirse `duracion_ms`. |
| `ERROR` | Fallo de IA, 429, tiempo agotado, JSON inválido, WSS o REST: se invalida todo y se **desarma**. Rearme manual; nunca se reenvía nada automáticamente. |

Reglas de seguridad:

- **DETENER** (botón, Espacio o Escape) es directo, sin IA. Invalida la propuesta, ignora respuestas tardías y deshabilita el envío real.
- Un «detente / alto» dicho por voz se ejecuta **sin pedir confirmación**, porque detener nunca es peligroso.
- Cada propuesta necesita su propia confirmación. Un solo movimiento activo a la vez.
- Ocultar la página cancela la grabación y la propuesta y detiene el pulso.

## 2. Estructura

```
practica-5-3-ia-iot/
├── index.html                  redirige a ./frontend/ (GitHub Pages «main / root»)
├── frontend/
│   ├── index.html
│   ├── css/styles.css          disposición propia (+ ecosistema*.css = estilo de CONTROL)
│   ├── img/favicon.svg
│   └── js/
│       ├── app.js              orquestación y DOM
│       ├── audio-manager.js    getUserMedia + MediaRecorder + onda (sin DOM)
│       ├── ai-client.js        POST /voice/interpret (sin DOM)
│       ├── command-controller.js  estados, validación, confirmación, pulsos (sin DOM ni red)
│       ├── api-client.js       las APIs REST existentes
│       ├── command-adapter.js  nombre de comando → POST /vehiculos/{id}/movimientos
│       ├── ws-client.js        WSS con reintentos
│       ├── config.js           configuración (sin secretos)
│       ├── ui.js               utilidades de interfaz (textContent, nunca innerHTML)
│       └── site-session.js, theme*.js   sesión compartida del sitio y tema
├── backend/
│   ├── main.py                 FastAPI: GET /voice/health, POST /voice/interpret
│   ├── providers.py            adaptadores GroqProvider y GeminiProvider
│   ├── schemas.py              contrato JSON, reglas de rechazo, prompt
│   ├── requirements.txt
│   ├── .env.example
│   └── tests/                  pytest (proveedor falso)
├── tests/                      node --test (controlador y cliente de IA)
└── deploy/publicar-voz.sh      despliegue en la EC2
```

## 3. Contrato de la IA

La IA debe responder exactamente:

```json
{ "valido": true, "transcripcion": "avanza", "codigo": "AVANZAR", "duracion_ms": 800 }
```

El servidor lo valida con Pydantic (`extra=forbid`, tipos estrictos) y después aplica sus propias reglas. Rechaza, aunque la IA diga `valido: true`:

- negaciones: «no avances», «nunca»…
- varias órdenes: «avanza y luego gira»…
- silencio, texto vacío o conversación de más de 25 palabras;
- códigos fuera del catálogo **real** de la unidad (el invitado solo recibe los comandos que permite su reserva);
- `duracion_ms` fuera de 500–1000 ms.

Si la IA devuelve algo que no es JSON válido, el servicio responde **502** y la página pasa a `ERROR` y se desarma.

Respuesta de `POST /voice/interpret`:

```json
{ "valido": true, "transcripcion": "avanza", "codigo": "AVANZAR", "duracion_ms": 800, "motivo": null,
  "proveedor": "groq", "modelo": "…", "entrada": "audio", "latencia_ms": 640 }
```

Límites del servicio:

| Límite | Valor |
|---|---|
| Autenticación | `Authorization: Bearer <token>` de la API principal, validado con `GET /auth/me` |
| Tamaño máximo | 2 MB (413) |
| Duración máxima | 8 s (413) |
| Formatos | webm, ogg, mp4/m4a, mpeg, wav (415 si no) |
| Tiempo de la IA | 20 s (504) |
| Uso por usuario | 10 por minuto, 300 por día (429) |

## 4. Frases y códigos reales

Catálogo real de la unidad (`GET /vehiculos/{id}/comandos`). La pestaña **Frases** de la página muestra solo los que existen en la unidad elegida.

| Di algo como | Código | Efecto |
|---|---|---|
| «avanza» | `AVANZAR` | pulso |
| «retrocede», «reversa» | `RETROCEDER` | pulso |
| «gira a la izquierda» | `GIRAR_IZQUIERDA` | pulso |
| «gira a la derecha» | `GIRAR_DERECHA` | pulso |
| «gira la cabina a la izquierda» | `ABRIR_PALA` | pulso · rota solo la cabina |
| «gira la cabina a la derecha» | `CERRAR_PALA` | pulso · rota solo la cabina |
| «sube el brazo» | `SUBIR_BRAZO` | pulso |
| «baja el brazo» | `BAJAR_BRAZO` | pulso |
| «prende las luces» | `LUCES` | un toque |
| «toca la bocina», «pita» | `BOCINA` | un toque |
| «enciende el motor» | `ENCENDER` | un toque |
| «modo demostración» | `DEMO` | un toque |
| «detente», «alto» | `DETENER` | inmediato, sin confirmación |

> `ABRIR_PALA` / `CERRAR_PALA` conservan su nombre del catálogo (códigos 7/8), pero en esta excavadora giran la cabina. La interfaz los muestra como «Cabina izquierda / derecha».

## 5. Tutorial: claves gratuitas de IA

Ninguno de los dos requiere tarjeta. Los límites del plan gratuito cambian con el tiempo: **revisa la página de límites de cada consola** antes de presentar. Este proyecto no promete cuotas ilimitadas; cuando un proveedor responde 429, la página lo muestra, se desarma y **no** reintenta ni pasa a un plan de pago.

### Groq (proveedor principal)

1. Entra a https://console.groq.com e inicia sesión.
2. Ve a **API Keys** → **Create API Key** y copia la clave (solo se muestra una vez).
3. Revisa en **Settings → Limits** los modelos disponibles en tu plan.
4. En `backend/.env`:
   ```
   GROQ_API_KEY=tu_clave
   GROQ_STT_MODEL=whisper-large-v3-turbo
   GROQ_CHAT_MODEL=openai/gpt-oss-120b
   ```
   El modelo `llama-3.3-70b-versatile` fue retirado por Groq el 16/08/2026; su reemplazo recomendado es `openai/gpt-oss-120b`.
   Groq transcribe con Whisper (`audio.transcriptions.create`, idioma `es`) y luego interpreta con un modelo de chat en modo JSON (`response_format={"type":"json_object"}`, `temperature=0`). Si el modelo de chat ya no existe en tu cuenta, cambia `GROQ_CHAT_MODEL` por uno que sí aparezca en la consola.

### Google Gemini

1. Entra a https://aistudio.google.com e inicia sesión con tu cuenta de Google.
2. **Get API key** → **Create API key**.
3. En `backend/.env`:
   ```
   GEMINI_API_KEY=tu_clave
   GEMINI_MODEL=gemini-2.5-flash
   ```
   Gemini recibe el audio directamente (`types.Part.from_bytes` + `generate_content`, `response_mime_type="application/json"`). Gemini no acepta WebM, así que el servidor lo convierte a WAV 16 kHz mono con **ffmpeg**.

> **Privacidad:** en el plan gratuito de Gemini, Google puede usar los datos enviados para mejorar sus productos. La página avisa que la voz se envía al proveedor elegido; no grabes datos personales ni a otras personas.

## 6. Instalación y ejecución

### Local (desarrollo)

Requisitos: Python 3.11+, ffmpeg, Node 18+ (solo para las pruebas).

```bash
cd backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt
cp .env.example .env          # pon tus claves
uvicorn main:app --host 127.0.0.1 --port 8001
```

- Swagger: http://127.0.0.1:8001/voice/docs. Pulsa **Authorize** con el token de `POST /auth/login` de la API principal. Prueba `POST /voice/interpret` con `proveedor=groq`, `id_vehiculo` y `texto="avanza"`, o con un archivo de audio.
- Página: sirve la raíz del repositorio en el puerto 5500 (`python3 -m http.server 5500`) y abre `http://127.0.0.1:5500/frontend/?api=http://127.0.0.1:8000&voz=http://127.0.0.1:8001`. Los parámetros `api` y `voz` solo aceptan `localhost` o `127.0.0.1`.

### EC2 (producción, HTTPS)

```bash
git clone https://github.com/MarGT002/practica-5-3-ia-iot.git ~/practica-5-3-ia-iot   # solo la primera vez
bash ~/practica-5-3-ia-iot/deploy/publicar-voz.sh
nano ~/practica-5-3-ia-iot/backend/.env       # pon GROQ_API_KEY y/o GEMINI_API_KEY
sudo systemctl restart excavadora-voz
```

El script:

1. Instala ffmpeg y venv.
2. Crea el entorno e instala dependencias.
3. Crea `.env` (permisos 600) solo si no existe.
4. Registra el servicio systemd `excavadora-voz`, con uvicorn en **127.0.0.1:8001**, sin exponerlo a internet.
5. Copia la página a `/var/www/voz`.
6. Agrega a Caddy `handle /voice/*` (reverse proxy) y `/voz/`. Valida la configuración antes de aplicarla y deja el respaldo `Caddyfile.antes-voz`.

Para ver los registros: `sudo journalctl -u excavadora-voz -f`

### GitHub Pages

Repositorio → **Settings → Pages** → **Deploy from a branch** → `main` / `(root)`. La raíz redirige a `frontend/`. El servicio auxiliar permite el origen `https://margt002.github.io` en `CORS_ORIGINS`.

## 7. Pruebas

```bash
npm test     # node --test (controlador, cliente IA) + pytest (servicio auxiliar)
```

- **Navegador** (`tests/*.test.mjs`): estados, caducidad de la propuesta, confirmación por id, pulsos con `DETENER`, respuestas tardías ignoradas, fallos que desarman, contrato del cliente de IA.
- **Servicio** (`backend/tests`): con un proveedor falso (sin gastar cuota) se prueban:
  - autenticación (401);
  - MIME no permitido (415), tamaño (413) y duración (413);
  - audio vacío (422);
  - negación, varias órdenes, código fuera del catálogo y duración inválida;
  - JSON inválido (502) y tiempo agotado (504);
  - límite por usuario (429).

Pruebas funcionales realizadas en local contra la API principal real y un proveedor **falso**:

- texto y micrófono simulado de Chromium;
- confirmación en modo local y en envío real (HTTP 201 + evento WSS);
- rechazo de «no avances»;
- JSON inválido → `ERROR` y desarme, con DETENER de seguridad;
- 429 → `ERROR`;
- sin desplazamiento de página en 1366×768 y 390×780.

> Las llamadas reales a Groq y Gemini requieren tus claves y se prueban después de configurarlas en la EC2.

## 8. Checklist de seguridad

- [x] Claves de IA solo en `backend/.env` (ignorado por git). `.env.example` sin valores.
- [x] Uvicorn escucha en 127.0.0.1; solo Caddy (HTTPS) lo expone en `/voice/`.
- [x] Cada petición requiere el token de la API principal; el catálogo se lee con ese mismo token (respeta los roles e invitados).
- [x] Límites de tamaño, duración, formato, tiempo de IA y uso por usuario.
- [x] El audio no se guarda; el micrófono se libera al terminar.
- [x] La IA solo propone: doble validación (servidor y navegador) y confirmación explícita.
- [x] Modo local por defecto; envío real solo con armado explícito y con API, WSS y unidad verificados.
- [x] DETENER directo sin IA; los fallos desarman; nunca se reenvía automáticamente.
- [x] Sin `innerHTML` con datos remotos; CSP estricta en la página.
- [x] Con `ALLOW_HARDWARE: false` no se arma si el ESP8266 está en línea (actualmente en `true` para usar el carrito real).

## 9. Limitaciones

- La precisión depende del micrófono, del ruido y del modelo; frases muy cortas o con acento fuerte pueden transcribirse mal. Por eso siempre se confirma.
- La latencia incluye la subida del audio, la transcripción y la interpretación: es mayor que la de un botón. No sirve para control continuo, solo para órdenes puntuales.
- Las cuotas gratuitas son limitadas y pueden cambiar.
- Safari/iOS graba en `audio/mp4`; el servidor lo acepta, pero Gemini lo recibe convertido.
- «Aceptado por HTTP» no significa que el vehículo se movió: no hay retroalimentación física.

## 10. Integración futura con CONTROL

CONTROL no se modificó en esta práctica. Para integrarlo después:

1. Copiar `audio-manager.js`, `ai-client.js` y `command-controller.js`. No dependen del DOM; el controlador solo necesita un `sink` con `send(nombre)`.
2. En CONTROL, crear un adaptador `sink` que use su propio servicio de comandos (igual que `command-adapter.js`) y agregar una fuente «Voz» junto a Palancas, Gestos y Teléfono.
3. Reutilizar el mismo servicio auxiliar `/voice/interpret` (mismo dominio, mismo token). No se necesitan cambios en las 21 APIs.
4. Mantener las mismas reglas: modo local por defecto, confirmación, DETENER directo y desarme ante fallos.
