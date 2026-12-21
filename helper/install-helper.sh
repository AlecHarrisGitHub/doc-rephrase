#!/bin/bash
# Installs the Doc Rephrase helper and registers it with Google Chrome (macOS).
#
#   helper/install-helper.sh --op-ref "op://<vault>/<item>/credential" | "keychain:<service>" [--model …] [--check-model …]
#
# Usually run by ../install.sh. The helper reads your Anthropic API key from 1Password or the
# macOS Keychain. Only the reference is written to config.json, never the key itself.
set -euo pipefail

# Chrome derives the unpacked extension's ID from the public key in its manifest.
# (Shell tools only: /usr/bin/python3 would ask to install Apple's developer tools on some Macs.)
MANIFEST_KEY="$(sed -n 's/^ *"key": *"\([^"]*\)".*/\1/p' "$(dirname "$0")/../extension/manifest.json")"
EXTENSION_ID="$(printf '%s' "$MANIFEST_KEY" | base64 -D | shasum -a 256 | cut -c1-32 | tr '0-9a-f' 'a-p')"
HOST_NAME="com.rdwrs.doc_rephrase"
SRC="$(cd "$(dirname "$0")" && pwd)"
APP="$HOME/Library/Application Support/DocRephrase"
CHROME_HOSTS="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"

OP_REF=""; MODEL=""; CHECK_MODEL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --op-ref) OP_REF="$2"; shift 2 ;;
    --model) MODEL="$2"; shift 2 ;;
    --check-model) CHECK_MODEL="$2"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
if [ -n "$OP_REF" ] && [[ "$OP_REF" != op://* ]] && [[ "$OP_REF" != keychain:* ]]; then
  echo "--op-ref must start with op:// (1Password) or keychain: (macOS Keychain)" >&2; exit 2
fi

UV="$(command -v uv || true)"
for candidate in /opt/homebrew/bin/uv /usr/local/bin/uv "$HOME/.local/bin/uv"; do [ -z "$UV" ] && [ -x "$candidate" ] && UV="$candidate"; done
if [ -z "$UV" ]; then echo "uv is required: run ./install.sh, which installs it" >&2; exit 1; fi

mkdir -p "$APP" "$CHROME_HOSTS"
if [ ! -x "$APP/venv/bin/python" ]; then "$UV" venv --quiet --python 3.12 "$APP/venv"; fi
"$UV" pip install --quiet --python "$APP/venv/bin/python" "anthropic==1.15.0" "openai==3.74.1"
cp "$SRC/doc_rephrase_host.py" "$APP/doc_rephrase_host.py"

# A small app bundle is the process Chrome launches, so macOS names "Doc Rephrase Helper" when it asks
# to let the helper reach 1Password (once per Chrome session; the key is then cached in memory).
BUNDLE="$APP/Doc Rephrase Helper.app"
rm -rf "$BUNDLE" "$APP/doc-rephrase-host"
mkdir -p "$BUNDLE/Contents/MacOS"
if [ -d "$(xcode-select -p 2>/dev/null)" ] && xcrun --find clang >/dev/null 2>&1; then
  xcrun clang -O2 -Wall -o "$BUNDLE/Contents/MacOS/doc-rephrase-host" "$SRC/launcher.c"
  xcrun clang -O2 -Wall -o "$BUNDLE/Contents/MacOS/run-as-own" "$SRC/run-as-own.c"
else  # No developer tools: use the prebuilt copies of the same two small programs.
  cp "$SRC/bin/doc-rephrase-host" "$SRC/bin/run-as-own" "$BUNDLE/Contents/MacOS/"
fi
cat > "$BUNDLE/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.rdwrs.docrephrase.helper</string>
  <key>CFBundleName</key><string>Doc Rephrase Helper</string>
  <key>CFBundleExecutable</key><string>doc-rephrase-host</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>2.0.2</string>
  <key>LSUIElement</key><true/>
</dict></plist>
EOF
codesign --force --sign - --identifier com.rdwrs.docrephrase.helper "$BUNDLE"
HOST_EXE="$BUNDLE/Contents/MacOS/doc-rephrase-host"

# Merge settings into config.json (keeps an existing reference unless a new one is given).
"$APP/venv/bin/python" -I - "$APP/config.json" "$OP_REF" "$MODEL" "$CHECK_MODEL" <<'PY'
import json, sys
path, op_ref, model, check_model = sys.argv[1:5]
try:
    config = json.load(open(path))
except (FileNotFoundError, ValueError):
    config = {}
if op_ref: config['op_ref'] = op_ref
if model: config['model'] = model
if check_model: config['check_model'] = check_model
config.setdefault('model', 'claude-opus-5-5')
json.dump(config, open(path, 'w'), indent=2)
print('Helper config:', json.dumps(config))
PY

cat > "$CHROME_HOSTS/$HOST_NAME.json" <<EOF
{
  "name": "$HOST_NAME",
  "description": "Doc Rephrase helper: calls Claude with your Anthropic API key",
  "path": "$HOST_EXE",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXTENSION_ID/"]
}
EOF
echo "Registered $HOST_NAME for extension $EXTENSION_ID"
echo "Installed to: $APP"
