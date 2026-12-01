#!/usr/bin/env bash
# Bundle the Linux AppImage.
# linuxdeploy/patchelf corrupts the Bun-compiled sidecar (ldd then exits 1),
# so when the default Tauri pack fails we deploy GTK deps without the sidecar
# and pack the original sidecar in afterwards.
set -euo pipefail

export PATH="${HOME}/.cargo/bin:${PATH}"
export APPIMAGE_EXTRACT_AND_RUN="${APPIMAGE_EXTRACT_AND_RUN:-1}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if ! cargo tauri --version >/dev/null 2>&1; then
  echo "cargo tauri is required (install tauri-cli 2.x)" >&2
  exit 1
fi

APPDIR="$ROOT/src-tauri/target/release/bundle/appimage/Agent-Toolbox.AppDir"
OUT="$ROOT/src-tauri/target/release/bundle/appimage/Agent-Toolbox_0.1.0_amd64.AppImage"
SIDECAR="$ROOT/src-tauri/binaries/agent-toolbox-gateway-x86_64-unknown-linux-gnu"
CACHE="${HOME}/.cache/tauri"
LINUXDEPLOY="$CACHE/linuxdeploy-x86_64.AppImage"
PLUGIN="$CACHE/linuxdeploy-plugin-appimage.AppImage"

set +e
cargo tauri build --bundles appimage
tauri_exit=$?
set -e

if [[ "$tauri_exit" -eq 0 && -f "$OUT" ]]; then
  echo "AppImage: $OUT"
  exit 0
fi

if [[ ! -d "$APPDIR" ]]; then
  echo "Tauri bundle failed and AppDir is missing: $APPDIR" >&2
  exit 1
fi
if [[ ! -x "$SIDECAR" ]]; then
  echo "Missing sidecar $SIDECAR (run bun run desktop:sidecar first)" >&2
  exit 1
fi
if [[ ! -x "$LINUXDEPLOY" || ! -x "$PLUGIN" ]]; then
  echo "linuxdeploy tools not found in $CACHE" >&2
  exit 1
fi

echo "Default linuxdeploy pack failed; retrying without running patchelf on the Bun sidecar."
rm -f "$APPDIR/usr/bin/agent-toolbox-gateway"

ARCH=x86_64 APPIMAGE_EXTRACT_AND_RUN=1 "$LINUXDEPLOY" \
  --appimage-extract-and-run --verbosity 1 \
  --appdir "$APPDIR" --plugin gtk

cp -a "$SIDECAR" "$APPDIR/usr/bin/agent-toolbox-gateway"
chmod +x "$APPDIR/usr/bin/agent-toolbox-gateway"

rm -f "$OUT"
ARCH=x86_64 OUTPUT="$OUT" APPIMAGE_EXTRACT_AND_RUN=1 \
  "$PLUGIN" --appimage-extract-and-run --appdir "$APPDIR"

if [[ ! -f "$OUT" ]]; then
  echo "AppImage was not created: $OUT" >&2
  exit 1
fi
chmod +x "$OUT"
echo "AppImage: $OUT"
