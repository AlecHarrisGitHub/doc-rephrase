#!/bin/bash
# Removes the Doc Rephrase helper and its Chrome registration. Your API key stays where it is.
set -euo pipefail
rm -f "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.rdwrs.doc_rephrase.json"
rm -rf "$HOME/Library/Application Support/DocRephrase"
echo "Removed the Doc Rephrase helper."
echo "To finish: remove the Doc Rephrase extension in chrome://extensions."
echo "Your key stays in the Keychain or 1Password. To delete a Keychain copy: security delete-generic-password -s \"Doc Rephrase Anthropic API key\""
