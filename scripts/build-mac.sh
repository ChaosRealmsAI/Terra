#!/bin/bash
# Build a locally signed desktop app and a data-free archive.
set -euo pipefail
cd "$(dirname "$0")/.."
app="src-tauri/target/release/bundle/macos/Terra.app"
if /usr/bin/pgrep -f "^$PWD/$app/Contents/MacOS/terra($| )" >/dev/null; then
  echo 'Close the copy of Terra opened from the build directory first.' >&2
  exit 1
fi
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-5}"
cargo tauri build --bundles app
/usr/bin/codesign --force --deep --sign - "$app"
/usr/bin/codesign --verify --deep --strict "$app"
mkdir -p release
arch="$(/usr/bin/uname -m)"
zip="release/Terra-macOS-$arch${TERRA_BUILD_SUFFIX:-}.zip"
/usr/bin/ditto -c -k --sequesterRsrc --keepParent "$app" "$zip"
/usr/bin/unzip -tq "$zip"
if [[ -n "${TERRA_BUILD_SUFFIX:-}" ]]; then
  (cd release && /usr/bin/shasum -a 256 "${zip##*/}") >"$zip.sha256"
else
  /usr/bin/shasum -a 256 "$zip" >"$zip.sha256"
fi
du -sh "$app" "$zip"
