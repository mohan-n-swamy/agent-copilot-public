#!/bin/bash
# =============================================================
# pack-extension.sh — build the self-hosted auto-update artifacts
#
# Produces deploy/extension-dist/:
#   agent-copilot.crx   — signed extension package (manual/stable URL)
#   agent-copilot-VERSION.crx — immutable auto-update target
#   updates.xml      — Chrome update manifest (Omaha format)
#   agent-copilot.zip   — manual-install fallback (Load unpacked / first install)
#
# Chrome on the fleet polls updates.xml (~every 5h, or chrome://extensions →
# Update) and silently upgrades to the version it advertises. No reinstall
# asks, no nudge dependency — see docs/extension-auto-update.md for the
# one-time client rollout (force-install policy).
#
# SIGNING KEY: deploy/credentials/extension-signing.pem — generated on first
# run, NEVER committed (credentials/ is gitignored). The extension ID derives
# from this key: lose the key = new ID = fleet reinstall. Back it up.
# =============================================================
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${EXT_SRC_DIR:-$REPO_ROOT/src/extension}"
KEY="${EXT_SIGNING_KEY:-$REPO_ROOT/deploy/credentials/extension-signing.pem}"
OUT="${EXT_OUT_DIR:-$REPO_ROOT/deploy/extension-dist}"
CHROME="${CHROME_BIN:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
BASE_URL="${EXT_BASE_URL:-http://localhost:3002/extension}"

[ -x "$CHROME" ] || { echo "!!! Chrome not found at $CHROME (set CHROME_BIN)"; exit 1; }
mkdir -p "$OUT"

VERSION=$(python3 -c "import json;print(json.load(open('$SRC/manifest.json'))['version'])")

# First run: let Chrome generate the signing key.
if [ ! -f "$KEY" ]; then
  echo "No signing key — generating one (FIRST RUN: extension ID is being minted)"
  "$CHROME" --no-message-box --pack-extension="$SRC" >/dev/null 2>&1 || true
  [ -f "$SRC.pem" ] || { echo "!!! Chrome did not produce a key"; exit 1; }
  mkdir -p "$(dirname "$KEY")"
  mv "$SRC.pem" "$KEY"
  chmod 600 "$KEY"
  echo "Key saved to $KEY — BACK THIS UP (ID stability depends on it)"
fi

# Pack with the stable key.
rm -f "$SRC.crx"
"$CHROME" --no-message-box --pack-extension="$SRC" --pack-extension-key="$KEY" >/dev/null 2>&1
[ -f "$SRC.crx" ] || { echo "!!! pack failed — no crx produced"; exit 1; }
mv "$SRC.crx" "$OUT/agent-copilot.crx"
# Chrome packs the crx mode 600 — nginx (non-root worker) then 403s it on the
# VPS after scp preserves perms. World-readable is correct: it's a public
# artifact, only the .pem is secret.
chmod 644 "$OUT/agent-copilot.crx"
cp "$OUT/agent-copilot.crx" "$OUT/agent-copilot-$VERSION.crx"
chmod 644 "$OUT/agent-copilot-$VERSION.crx"

# Extension ID = first 32 hex chars of SHA256(DER public key), mapped 0..f→a..p.
EXT_ID=$(openssl rsa -in "$KEY" -pubout -outform DER 2>/dev/null \
  | openssl dgst -sha256 -binary \
  | xxd -p -c 256 | cut -c1-32 | tr '0123456789abcdef' 'abcdefghijklmnop')

cat > "$OUT/updates.xml" <<XML
<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='$EXT_ID'>
    <updatecheck codebase='$BASE_URL/agent-copilot-$VERSION.crx' version='$VERSION' />
  </app>
</gupdate>
XML

# Manual-install fallback zip (first install on unmanaged machines).
rm -f "$OUT/agent-copilot.zip"
(cd "$SRC" && zip -qr "$OUT/agent-copilot.zip" . -x '*.DS_Store')

echo "SUCCESS · extension-pack id=$EXT_ID version=$VERSION → $OUT"
