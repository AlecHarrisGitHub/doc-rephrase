#!/bin/bash
# Doc Rephrase installer for macOS + Google Chrome.
#
#   ./install.sh                                   # asks for your Anthropic or OpenAI API key and keeps it in the macOS Keychain
#   ./install.sh --op-ref "op://Vault/Item/credential"   # reads the key from 1Password instead
#   ./install.sh --new-key                         # replace the key saved in the Keychain
#   Optional: --model claude-opus-5-5
#
# Running it again is safe: it keeps your saved key and settings and updates the helper.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
APP="$HOME/Library/Application Support/DocRephrase"
KEYCHAIN_SERVICE="Doc Rephrase API key"
OP_REF=""; MODEL=""; NEW_KEY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --op-ref) OP_REF="$2"; shift 2 ;;
    --model) MODEL="$2"; shift 2 ;;
    --new-key) NEW_KEY=1; shift ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
bold() { printf '\n\033[1m%s\033[0m\n' "$1"; }

[ "$(uname)" = Darwin ] || { echo "Doc Rephrase currently supports macOS only." >&2; exit 1; }
[ -d "/Applications/Google Chrome.app" ] || echo "Warning: Google Chrome not found in /Applications." >&2

# Keep an existing install's key source unless told otherwise.
if [ -z "$OP_REF" ] && [ -f "$APP/config.json" ]; then
  OP_REF="$(sed -n 's/^ *"op_ref": *"\([^"]*\)".*/\1/p' "$APP/config.json")"
fi
[ -z "$OP_REF" ] && OP_REF="keychain:$KEYCHAIN_SERVICE"

bold "1/4  Tools"
need() { command -v "$1" >/dev/null || [ -x "/opt/homebrew/bin/$1" ] || [ -x "/usr/local/bin/$1" ] || [ -x "$HOME/.local/bin/$1" ]; }
if ! need uv; then
  echo "Installing uv (a small Python manager) into ~/.local/bin..."
  curl -LsSf https://astral.sh/uv/install.sh | env UV_NO_MODIFY_PATH=1 sh >/dev/null
fi
if [[ "$OP_REF" == op://* ]] && ! need op; then
  command -v brew >/dev/null || [ -x /opt/homebrew/bin/brew ] || { echo "Install the 1Password CLI (https://developer.1password.com/docs/cli/get-started/), then run this again." >&2; exit 1; }
  "$(command -v brew || echo /opt/homebrew/bin/brew)" install --cask 1password-cli
fi
echo "Tools are ready."

bold "2/4  Your API key (Anthropic or OpenAI)"
provider_of() { case "$1" in sk-ant-*) echo anthropic ;; sk-*) echo openai ;; *) echo unknown ;; esac; }
key_works() {  # Checks a key with its provider without putting it on a command line.
  local code headers url
  if [ "$(provider_of "$1")" = anthropic ]; then
    headers="$(printf 'header = "x-api-key: %s"\nheader = "anthropic-version: 2023-06-01"\n' "$1")"; url=https://api.anthropic.com/v1/models
  else
    headers="$(printf 'header = "Authorization: Bearer %s"\n' "$1")"; url=https://api.openai.com/v1/models
  fi
  code="$(printf '%s\n' "$headers" | curl -s -o /dev/null -w '%{http_code}' -K - "$url" || true)"
  [ "$code" = 200 ]
}
if [[ "$OP_REF" == keychain:* ]]; then
  SERVICE="${OP_REF#keychain:}"
  if [ "$NEW_KEY" = 0 ] && security find-generic-password -s "$SERVICE" >/dev/null 2>&1; then
    echo "Using the key already saved in your Keychain. (Run ./install.sh --new-key to replace it.)"
  else
    KEY=""
    for attempt in 1 2 3; do
      KEY="$(osascript -e 'text returned of (display dialog "Paste your Anthropic or OpenAI API key (it starts with sk-). It is saved in your Mac'"'"'s Keychain and only sent to that provider." default answer "" with hidden answer with title "Doc Rephrase" buttons {"Cancel", "Save"} default button "Save")' 2>/dev/null || true)"
      KEY="$(printf '%s' "$KEY" | tr -d '[:space:]')"
      [ -z "$KEY" ] && { echo "No key entered." >&2; exit 1; }
      if [[ "$KEY" =~ ^sk-[A-Za-z0-9_-]+$ ]] && key_works "$KEY"; then break; fi
      echo "Neither Anthropic nor OpenAI accepted that key. Try again." >&2; KEY=""
    done
    [ -n "$KEY" ] || exit 1
    # security -i reads the command from stdin, so the key never appears in a process list.
    # -T /usr/bin/security lets the helper read it later without a Keychain prompt.
    security delete-generic-password -s "$SERVICE" >/dev/null 2>&1 || true
    printf 'add-generic-password -a "%s" -s "%s" -T /usr/bin/security -w "%s"\n' "$USER" "$SERVICE" "$KEY" | security -i >/dev/null
    unset KEY
    echo "Saved your key in the macOS Keychain as \"$SERVICE\"."
  fi
  PREFIX="$(security find-generic-password -s "$SERVICE" -w 2>/dev/null | cut -c1-7)"
else
  [[ "$OP_REF" == op://* ]] || { echo "--op-ref must start with op://" >&2; exit 2; }
  OP="$(command -v op || echo /opt/homebrew/bin/op)"
  echo "Checking that 1Password can provide the key (approve the 1Password prompt if one appears)..."
  ERR="$(mktemp)"
  if ! "$OP" read --no-newline "$OP_REF" >/dev/null 2>"$ERR"; then
    echo "1Password could not read that reference:" >&2; tail -1 "$ERR" >&2; rm -f "$ERR"
    echo "Unlock 1Password and turn on Settings > Developer > \"Integrate with 1Password CLI\", then run this again." >&2
    exit 1
  fi
  rm -f "$ERR"
  PREFIX="$("$OP" read --no-newline "$OP_REF" 2>/dev/null | cut -c1-7)"
  echo "OK: the key stays in 1Password; only the reference is saved."
fi

# Pick models that match the key, unless --model was given or the current ones already match.
PROVIDER="$(provider_of "$PREFIX")"; unset PREFIX
CURRENT="$( [ -f "$APP/config.json" ] && sed -n 's/^ *"model": *"\([^"]*\)".*/\1/p' "$APP/config.json" || true)"
CHECK_MODEL=""
if [ -z "$MODEL" ]; then
  if [ "$PROVIDER" = openai ] && [[ "$CURRENT" != gpt-* ]]; then MODEL=gpt-6.3-astra; CHECK_MODEL=gpt-6.1-terra
  elif [ "$PROVIDER" = anthropic ] && [[ "$CURRENT" != claude-* ]]; then MODEL=claude-opus-5-5; CHECK_MODEL=claude-opus-5-5
  fi
fi
case "$PROVIDER" in anthropic) echo "Key type: Anthropic (Claude)." ;; openai) echo "Key type: OpenAI." ;; esac

bold "3/4  Helper"
ARGS=(--op-ref "$OP_REF"); [ -n "$MODEL" ] && ARGS+=(--model "$MODEL"); [ -n "$CHECK_MODEL" ] && ARGS+=(--check-model "$CHECK_MODEL")
"$ROOT/helper/install-helper.sh" "${ARGS[@]}"

bold "4/4  Chrome extension"
cat <<EOF2
Last step, in Chrome (once):
   1. On the page that just opened (chrome://extensions), turn on "Developer mode" (top right).
   2. Click "Load unpacked" and choose this folder (also open in Finder):
      $ROOT/extension
(Already loaded? Nothing to do: it updates itself the next time you use it.)

Then, in any Google Doc: highlight text and press Option+Shift+R.
EOF2
open -a "Google Chrome" "chrome://extensions" 2>/dev/null || true
open "$ROOT/extension" 2>/dev/null || true
