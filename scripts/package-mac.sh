#!/bin/sh
# Builds db-unkernal.app (the double-click helper) and zips it into dist/.
# Usage: scripts/package-mac.sh [https://your-site]
# With a site, the app opens that website; without one it opens its own built-in page.
set -eu
cd "$(dirname "$0")/.."
SITE=${1:-}
case "$SITE" in
  "" | https://* | http://127.0.0.1:* | http://localhost:*) ;;
  *) echo "the site must start with https://" >&2; exit 1 ;;
esac
case "$SITE" in *[!A-Za-z0-9.:/-]*) echo "unexpected characters in the site address" >&2; exit 1 ;; esac

./scripts/build-wasm.sh
(cd web && npm run build)
cargo build --release -p db-unkernal-bridge

APP=dist/db-unkernal.app
rm -rf dist && mkdir -p "$APP/Contents/MacOS"
cp target/release/db-unkernal-bridge "$APP/Contents/MacOS/bridge"
mkdir -p "$APP/Contents/Resources"
cp LICENSE web/public/third-party-notices.txt "$APP/Contents/Resources/"
VERSION=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)
cat >"$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>db-unkernal</string>
  <key>CFBundleIdentifier</key><string>io.github.rahul70-code.db-unkernal</string>
  <key>CFBundleExecutable</key><string>db-unkernal</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSUIElement</key><true/>
</dict></plist>
PLIST
cat >"$APP/Contents/MacOS/db-unkernal" <<LAUNCH
#!/bin/sh
exec "\$(dirname "\$0")/bridge" --remember-token ${SITE:+--site "$SITE"} "\$@"
LAUNCH
chmod +x "$APP/Contents/MacOS/db-unkernal"
# An ad-hoc signature, not a developer identity: macOS still warns about downloaded copies.
codesign --force --deep --sign - "$APP"
ditto -c -k --keepParent "$APP" dist/db-unkernal-macos-arm64.zip
echo "built dist/db-unkernal-macos-arm64.zip ${SITE:+(opens $SITE)}"
