#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${T3CODE_EXT_REPO:-https://github.com/0oWoodenDooro0/t3code-ext.git}"
INSTALL_DIR="${T3CODE_EXT_HOME:-$HOME/.local/share/t3code-ext}"
BIN_DIR="${T3CODE_EXT_BIN_DIR:-$HOME/.local/bin}"
CDP_PORT="${T3_CDP_PORT:-9222}"

INSTALL_EXTENSIONS=1
ENABLE_SYSTEMD=0
LOCAL_SOURCE=""

DEFAULT_EXTENSIONS=(
  "https://github.com/0oWoodenDooro0/t3ext-agy-monitor.git"
  "https://github.com/0oWoodenDooro0/t3ext-desk-pets.git"
)

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Install t3code-ext and its first-party extensions (t3ext-agy-monitor, t3ext-desk-pets).

Options:
  --dir <path>         Install directory (default: ~/.local/share/t3code-ext)
  --bin-dir <path>     CLI wrapper directory (default: ~/.local/bin)
  --local <path>       Install from an existing local t3code-ext checkout instead of cloning
  --no-extensions      Skip installing default first-party extensions
  --systemd            Install and enable systemd --user service (t3code-ext.service)
  --port <port>        CDP port for systemd service (default: 9222)
  -h, --help           Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir)
      INSTALL_DIR="$2"
      shift 2
      ;;
    --bin-dir)
      BIN_DIR="$2"
      shift 2
      ;;
    --local)
      LOCAL_SOURCE="$2"
      shift 2
      ;;
    --no-extensions)
      INSTALL_EXTENSIONS=0
      shift
      ;;
    --systemd)
      ENABLE_SYSTEMD=1
      shift
      ;;
    --port)
      CDP_PORT="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[t3code-ext] Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "[t3code-ext] Missing required command: $1" >&2
    exit 1
  fi
}

require_cmd node
require_cmd git

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [[ "$NODE_MAJOR" -lt 22 ]]; then
  echo "[t3code-ext] Node.js >= 22.0.0 is required (found $(node -v))" >&2
  exit 1
fi

if [[ -n "$LOCAL_SOURCE" ]]; then
  INSTALL_DIR="$(cd "$LOCAL_SOURCE" && pwd)"
  echo "[t3code-ext] Using local checkout: $INSTALL_DIR"
else
  mkdir -p "$(dirname "$INSTALL_DIR")"
  if [[ -d "$INSTALL_DIR/.git" ]]; then
    echo "[t3code-ext] Updating existing installation in $INSTALL_DIR..."
    git -C "$INSTALL_DIR" pull --ff-only
  else
    echo "[t3code-ext] Cloning $REPO_URL into $INSTALL_DIR..."
    git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
  fi
fi

mkdir -p "$BIN_DIR"
BIN_PATH="$BIN_DIR/t3code-ext"
cat > "$BIN_PATH" <<EOF
#!/usr/bin/env bash
exec "$(command -v node)" "$INSTALL_DIR/src/cli.mjs" "\$@"
EOF
chmod +x "$BIN_PATH"
echo "[t3code-ext] Installed CLI wrapper: $BIN_PATH"

if [[ "$INSTALL_EXTENSIONS" -eq 1 ]]; then
  for ext_url in "${DEFAULT_EXTENSIONS[@]}"; do
    echo "[t3code-ext] Installing extension: $ext_url"
    "$BIN_PATH" install "$ext_url"
  done
fi

if [[ "$ENABLE_SYSTEMD" -eq 1 ]]; then
  SYSTEMD_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  mkdir -p "$SYSTEMD_DIR"
  SERVICE_FILE="$SYSTEMD_DIR/t3code-ext.service"
  cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=t3code-ext Extension Host
After=default.target

[Service]
Type=simple
ExecStart=$BIN_PATH start --port $CDP_PORT
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now t3code-ext.service
  echo "[t3code-ext] Enabled systemd user service: $SERVICE_FILE"
fi

echo ""
echo "[t3code-ext] Installation complete!"
if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  echo "  Add $BIN_DIR to your PATH (e.g. export PATH=\"$BIN_DIR:\$PATH\")"
fi
echo "  Installed extensions:"
"$BIN_PATH" list || true
echo ""
echo "  Next step:"
echo "    1. Start T3 Code Desktop with CDP: /opt/t3code-bin/t3code --remote-debugging-port=$CDP_PORT"
echo "    2. Run: $BIN_PATH start --port $CDP_PORT"
