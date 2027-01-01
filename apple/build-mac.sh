#!/usr/bin/env bash
set -euo pipefail

# Builds a standalone native macOS desktop app bundle (dist/OnlyUs.app)
# using Apple's Command Line Tools (swiftc + iconutil + codesign).
# Optional: pass a default server URL as $1, e.g.:
#   ./apple/build-mac.sh https://onlyus.example.com

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APPLE_DIR="$ROOT_DIR/apple"
DIST_DIR="$ROOT_DIR/dist"
APP_BUNDLE="$DIST_DIR/OnlyUs.app"
CONTENTS="$APP_BUNDLE/Contents"
MACOS_DIR="$CONTENTS/MacOS"
RES_DIR="$CONTENTS/Resources"
DEFAULT_URL="${1:-${ONLYUS_DEFAULT_URL:-}}"

mkdir -p "$MACOS_DIR" "$RES_DIR"

echo "==> Compiling native OnlyUs macOS binary..."
SDK_PATH="$(xcrun --show-sdk-path)"
ARCH="$(uname -m)"
swiftc \
  -O \
  -sdk "$SDK_PATH" \
  -target "${ARCH}-apple-macosx13.0" \
  -framework SwiftUI \
  -framework AppKit \
  -framework WebKit \
  -framework Combine \
  "$APPLE_DIR/Sources/ServerStore.swift" \
  "$APPLE_DIR/Sources/OnlyUsWebView.swift" \
  "$APPLE_DIR/Sources/OnlyUsApp.swift" \
  -o "$MACOS_DIR/OnlyUs"

echo "==> Copying Info.plist..."
cp "$APPLE_DIR/Info-macOS.plist" "$CONTENTS/Info.plist"
if [[ -n "$DEFAULT_URL" ]]; then
  /usr/libexec/PlistBuddy -c "Set :OnlyUsDefaultServerURL $DEFAULT_URL" "$CONTENTS/Info.plist"
fi

echo "==> Generating native macOS AppIcon.icns from web/client/icon-512.png..."
SRC_ICON="$ROOT_DIR/web/client/icon-512.png"
if [[ -f "$SRC_ICON" ]] && command -v sips >/dev/null && command -v python3 >/dev/null; then
  python3 - "$SRC_ICON" "$RES_DIR/AppIcon.icns" <<'PY'
import pathlib, shutil, struct, subprocess, sys, tempfile
src, dest = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
tmp = pathlib.Path(tempfile.mkdtemp())
try:
    chunks = []
    for code, sz in [(b"icp4",16),(b"icp5",32),(b"icp6",64),(b"ic07",128),(b"ic08",256),(b"ic09",512),(b"ic10",1024)]:
        out = tmp / f"{sz}.png"
        subprocess.run(["sips", "-s", "format", "png", "-z", str(sz), str(sz), str(src), "--out", str(out)], check=True, stdout=subprocess.DEVNULL)
        data = out.read_bytes()
        chunks.append(code + struct.pack(">I", len(data) + 8) + data)
    body = b"".join(chunks)
    dest.write_bytes(b"icns" + struct.pack(">I", len(body) + 8) + body)
finally:
    shutil.rmtree(tmp, ignore_errors=True)
PY
fi

echo "==> Ad-hoc code signing OnlyUs.app..."
codesign --force --deep --sign - "$APP_BUNDLE" >/dev/null 2>&1 || true

echo ""
echo "✓ Built native Mac app: $APP_BUNDLE"
echo "  Run with: open \"$APP_BUNDLE\""
echo "  Or drag OnlyUs.app into /Applications"
