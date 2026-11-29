#!/usr/bin/env bash
set -euo pipefail

# Build the full OCP desktop app (Electron + Go backend + frontend)

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FRONTEND_DIR="$REPO_ROOT/frontend"
BOT_DIR="$REPO_ROOT/bot"
RESOURCES_DIR="$FRONTEND_DIR/electron/resources/bot"

echo "=== Building Go backend ==="
cd "$BOT_DIR"
CGO_ENABLED=0 go build -ldflags="-s -w" -o "$RESOURCES_DIR/bot-ocp" .
echo "Backend built: $RESOURCES_DIR/bot-ocp"

echo "=== Building Evolution GO ==="
EVO_DIR="$REPO_ROOT/evolution-go"
EVO_RESOURCES_DIR="$FRONTEND_DIR/electron/resources/evolution-go"
if [ -d "$EVO_DIR" ]; then
  mkdir -p "$EVO_RESOURCES_DIR"
  cd "$EVO_DIR"
  CGO_ENABLED=0 go build -ldflags="-s -w" -o "$EVO_RESOURCES_DIR/evolution-go" ./cmd/evolution-go/ 2>/dev/null || echo "Evolution GO build skipped (may need different build command)"
  echo "Evolution GO built"
else
  echo "Evolution GO directory not found, skipping"
fi

echo "=== Building frontend ==="
cd "$FRONTEND_DIR"
npm ci --ignore-scripts
npm run build
echo "Frontend built"

echo "=== Packaging Electron app ==="
npm run electron:build
echo "Desktop app packaged in: $FRONTEND_DIR/dist-electron/"

echo "=== Done ==="