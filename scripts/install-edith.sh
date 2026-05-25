#!/bin/bash
# EDITH Browser Bridge — one-time installer (macOS / Linux)
#
# What this does:
#   1. Builds the server binary (dist/edith-bridge)
#   2. Generates the native messaging manifest with the binary path
#   3. Symlinks the manifest into Chrome / Brave NativeMessagingHosts
#
# After this runs, loading the extension in Chrome is the only step needed.
# Chrome will auto-spawn the server binary whenever the extension activates.
#
# Usage:
#   bash scripts/install-edith.sh              # auto-detect browser
#   bash scripts/install-edith.sh --chrome
#   bash scripts/install-edith.sh --brave
#   bash scripts/install-edith.sh --both       # Chrome + Brave
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BINARY_PATH="$ROOT/dist/edith-bridge"
TEMPLATE="$ROOT/native-messaging/com.edith.bridge.json"
GENERATED_DIR="$ROOT/native-messaging/.generated"
GENERATED_MANIFEST="$GENERATED_DIR/com.edith.bridge.json"
EXTENSION_DIR="$ROOT/extension/dist"
PLATFORM="$(uname -s)"   # Darwin | Linux

# ── Helpers ───────────────────────────────────────────────────────────────────
nm_dir_for() {
  case "$PLATFORM:$1" in
    Darwin:chrome)   echo "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts" ;;
    Darwin:brave)    echo "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts" ;;
    Darwin:edge)     echo "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts" ;;
    Linux:chrome)    echo "$HOME/.config/google-chrome/NativeMessagingHosts" ;;
    Linux:brave)     echo "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts" ;;
    *) return 1 ;;
  esac
}

browser_installed() {
  case "$PLATFORM:$1" in
    Darwin:chrome) [[ -d "/Applications/Google Chrome.app" ]]  && echo 1 || echo 0 ;;
    Darwin:brave)  [[ -d "/Applications/Brave Browser.app" ]]  && echo 1 || echo 0 ;;
    Darwin:edge)   [[ -d "/Applications/Microsoft Edge.app" ]] && echo 1 || echo 0 ;;
    Linux:chrome)  command -v google-chrome >/dev/null 2>&1 && echo 1 || echo 0 ;;
    Linux:brave)   command -v brave-browser >/dev/null 2>&1 && echo 1 || echo 0 ;;
    *) echo 0 ;;
  esac
}

# ── Parse flags ───────────────────────────────────────────────────────────────
BROWSER=""
for arg in "$@"; do
  case "$arg" in
    --chrome) BROWSER="chrome" ;;
    --brave)  BROWSER="brave"  ;;
    --edge)   BROWSER="edge"   ;;
    --both)   BROWSER="both"   ;;
    *) echo "Unknown flag: $arg — use --chrome, --brave, --edge, or --both" >&2; exit 1 ;;
  esac
done

# Auto-detect if not specified
if [[ -z "$BROWSER" ]]; then
  CHROME=$(browser_installed chrome)
  BRAVE=$(browser_installed brave)
  if   [[ "$CHROME" == "1" && "$BRAVE" == "1" ]]; then BROWSER="both"
  elif [[ "$CHROME" == "1" ]]; then BROWSER="chrome"
  elif [[ "$BRAVE"  == "1" ]]; then BROWSER="brave"
  else
    echo "ERROR: No supported browser found. Install Chrome or Brave first." >&2
    exit 1
  fi
  echo "==> Auto-detected browser: $BROWSER"
fi

# ── Step 1: Build server binary ───────────────────────────────────────────────
echo ""
echo "==> Building server binary..."
mkdir -p "$ROOT/dist"

if ! command -v bun >/dev/null 2>&1; then
  echo "ERROR: bun not found." >&2
  echo "       Install from https://bun.sh then re-run." >&2
  exit 1
fi

bun install --cwd "$ROOT"
bun build --compile "$ROOT/server/index.ts" \
  --outfile "$BINARY_PATH" \
  --target bun
chmod +x "$BINARY_PATH"
echo "    ✓ Binary: $BINARY_PATH"

# ── Step 2: Generate manifest ─────────────────────────────────────────────────
echo ""
echo "==> Generating native messaging manifest..."
mkdir -p "$GENERATED_DIR"
ESCAPED="$(printf '%s' "$BINARY_PATH" | sed 's/[&|\\]/\\&/g')"
sed "s|__SERVER_PATH__|$ESCAPED|g" "$TEMPLATE" > "$GENERATED_MANIFEST"
echo "    ✓ Manifest: $GENERATED_MANIFEST"

# ── Step 3: Register for each browser ────────────────────────────────────────
echo ""
echo "==> Installing native messaging manifest..."

install_for() {
  local target="$1"
  local dir
  dir="$(nm_dir_for "$target" 2>/dev/null || true)"
  if [[ -z "$dir" ]]; then
    echo "    SKIP $target (not supported on this platform)"
    return
  fi
  mkdir -p "$dir"
  ln -sfn "$GENERATED_MANIFEST" "$dir/com.edith.bridge.json"
  echo "    ✓ $target → $dir/com.edith.bridge.json"
}

case "$BROWSER" in
  chrome) install_for chrome ;;
  brave)  install_for brave  ;;
  edge)   install_for edge   ;;
  both)   install_for chrome; install_for brave ;;
esac

# ── Step 4: Extension install instructions ────────────────────────────────────
echo ""
if [[ ! -d "$EXTENSION_DIR" ]]; then
  echo "==> Extension not built yet. Build it first:"
  echo "      bash scripts/build.sh"
  echo ""
fi

echo "==> Last step — load the extension in your browser:"
echo ""
case "$BROWSER" in
  chrome|both)
    echo "    Chrome:"
    echo "      1. Open  chrome://extensions"
    echo "      2. Enable Developer mode  (top-right toggle)"
    echo "      3. Click 'Load unpacked' → select:"
    echo "         $EXTENSION_DIR"
    echo ""
    ;;
esac
case "$BROWSER" in
  brave|both)
    echo "    Brave:"
    echo "      1. Open  brave://extensions"
    echo "      2. Enable Developer mode"
    echo "      3. Click 'Load unpacked' → select:"
    echo "         $EXTENSION_DIR"
    echo ""
    ;;
esac

echo "==> Done."
echo ""
echo "    After loading the extension the bridge starts automatically."
echo "    No 'bun run server' needed."
echo ""
echo "    Swagger UI : http://localhost:3000/swagger"
echo "    Health     : curl http://localhost:3000/health"
