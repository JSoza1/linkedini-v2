#!/usr/bin/env bash
# ==============================================================================
# Entrypoint de linkedini-v2 para contenedores Docker / Dokploy.
#
# - Si ENABLE_VNC=true: levanta pantalla virtual Xvfb (:99), gestor liviano
#   Fluxbox, servidor x11vnc (solo en 127.0.0.1:5900 y SIEMPRE con contraseña)
#   y proxy web noVNC en el puerto interno 6080.
# - Si ENABLE_VNC=false (default): no arranca ningún proceso gráfico (0 MB RAM).
# ==============================================================================
set -euo pipefail

# Asegurar que las carpetas montadas existan antes de iniciar Node
mkdir -p "${DATA_DIR:-/app/.data}" "${PRIVATE_DIR:-/app/private}"

VNC_PIDS=()

cleanup_vnc() {
  for process_id in "${VNC_PIDS[@]:-}"; do
    if kill -0 "$process_id" 2>/dev/null; then
      kill "$process_id" 2>/dev/null || true
    fi
  done
}
trap cleanup_vnc EXIT

if [ "${ENABLE_VNC:-false}" = "true" ]; then
  echo "[Entrypoint] ENABLE_VNC=true -> iniciando entorno gráfico virtual (Xvfb + x11vnc + noVNC)..."

  export DISPLAY=":99"
  RESOLUTION="${VNC_RESOLUTION:-1366x768x24}"
  VNC_PASS_FILE="/tmp/.vncpasswd"

  # Seguridad: nunca iniciar VNC sin contraseña. Si no se definió VNC_PASSWORD, generar una temporal.
  EFFECTIVE_VNC_PASSWORD="${VNC_PASSWORD:-}"
  if [ -z "$EFFECTIVE_VNC_PASSWORD" ]; then
    EFFECTIVE_VNC_PASSWORD="$(openssl rand -hex 8)"
    echo "[Entrypoint] AVISO: VNC_PASSWORD no definida. Se generó contraseña temporal para esta sesión: ${EFFECTIVE_VNC_PASSWORD}"
  fi

  x11vnc -storepasswd "$EFFECTIVE_VNC_PASSWORD" "$VNC_PASS_FILE" >/dev/null
  chmod 600 "$VNC_PASS_FILE"

  # 1. Pantalla virtual X11
  Xvfb "$DISPLAY" -screen 0 "$RESOLUTION" -nolisten tcp -ac >/tmp/xvfb.log 2>&1 &
  VNC_PIDS+=("$!")

  # Esperar a que el socket X11 esté listo
  for _ in $(seq 1 20); do
    if [ -S "/tmp/.X11-unix/X99" ]; then
      break
    fi
    sleep 0.25
  done

  # 2. Gestor de ventanas mínimo para que Chromium se muestre maximizado y usable
  fluxbox >/tmp/fluxbox.log 2>&1 &
  VNC_PIDS+=("$!")

  # 3. Servidor VNC escuchando SOLO en localhost interno del contenedor (acceso únicamente vía noVNC)
  x11vnc \
    -display "$DISPLAY" \
    -rfbauth "$VNC_PASS_FILE" \
    -listen 127.0.0.1 \
    -rfbport 5900 \
    -forever \
    -shared \
    -noxdamage \
    -quiet >/tmp/x11vnc.log 2>&1 &
  VNC_PIDS+=("$!")

  # 4. Proxy WebSocket noVNC en puerto interno 6080
  websockify --web /usr/share/novnc 6080 127.0.0.1:5900 >/tmp/novnc.log 2>&1 &
  VNC_PIDS+=("$!")

  echo "[Entrypoint] noVNC activo en puerto interno 6080 (/vnc.html). Accedé mediante túnel SSH seguro."
else
  echo "[Entrypoint] ENABLE_VNC=false -> modo ahorro de RAM (sin procesos gráficos X11/noVNC)."
fi

# Ejecutar el agente Linkedini en modo daemon (respeta APPLY_MODE y HEADLESS del entorno)
exec node dist/main.js daemon
