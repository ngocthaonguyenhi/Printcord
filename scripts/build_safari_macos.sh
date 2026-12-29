#!/usr/bin/env bash
# Build and ad-hoc sign the native macOS Safari Web Extension .app bundle on macOS.
#
# Usage (on macOS with Xcode or Xcode Command Line Tools):
#   bash scripts/build_safari_macos.sh          # compiles & signs dist/latest/safari/Message Exporter for Discord.app
#   bash scripts/build_safari_macos.sh --xcode  # alternatively generates a full Xcode project via xcrun
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "Note: Native Apple Mach-O compilation & codesign require macOS."
  echo "Generating organized dist/latest/{chromium,firefox,safari} via scripts/package.sh..."
  bash scripts/package.sh
  exit 0
fi

if [ "${1:-}" = "--xcode" ] && xcrun --find safari-web-extension-converter >/dev/null 2>&1; then
  mkdir -p dist/safari-xcode
  xcrun safari-web-extension-converter "$ROOT" \
    --project-location "$ROOT/dist/safari-xcode" \
    --app-name "Message Exporter for Discord" \
    --bundle-identifier "local.exporter.discord-message-exporter" \
    --swift \
    --macos-only \
    --no-open \
    --force
  echo "Xcode project generated at dist/safari-xcode/"
fi

bash scripts/package.sh
echo ""
echo "Ready! Open 'dist/latest/safari/Message Exporter for Discord.app' once, then enable it in:"
echo "  Safari -> Settings -> Extensions -> Message Exporter for Discord"
echo "(If unsigned, enable Safari -> Settings -> Developer -> Allow unsigned extensions)"
