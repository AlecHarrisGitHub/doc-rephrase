# Doc Rephrase

Highlight text in any Google Doc, press **Option + Shift + R**, and Claude (or an OpenAI model, if you use an OpenAI key) suggests a better way to say it, using the rest of your document as context. As you write, Doc Rephrase also underlines likely spelling and grammar mistakes; click one to see the fix and accept it. You review and edit the suggestion in Chrome's side panel, then replace the original or copy it. Nothing changes in your doc until you click **Replace original passage**, and **Cmd + Z** undoes it.

Your Anthropic or OpenAI API key stays in the **macOS Keychain** (or in **1Password**, if you prefer). It is never pasted into Google, saved in the extension, or written to a file. Nothing is added to your documents, so collaborators see no difference.

## Requirements

- macOS with Google Chrome
- An API key from Anthropic ([platform.claude.com](https://platform.claude.com) → **Manage → API keys**) or OpenAI ([platform.openai.com/api-keys](https://platform.openai.com/api-keys))

## Install (about 2 minutes, once per Mac)

1. **Get the code and run the installer.** In Terminal (or ask Claude Code to do it):
   ```bash
   mkdir -p ~/doc-rephrase && curl -fsSL https://github.com/AlecHarrisGitHub/doc-rephrase/archive/refs/heads/main.tar.gz | tar xz --strip-components=1 -C ~/doc-rephrase && ~/doc-rephrase/install.sh
   ```
   A dialog asks for your API key; paste it and click **Save**. The installer checks the key with Anthropic or OpenAI (it tells them apart by the key), saves it in your Keychain, and installs everything else it needs (no Homebrew or developer tools required).
2. **Load the Chrome extension.** The installer opens `chrome://extensions` and the folder in Finder: turn on **Developer mode** (top right), click **Load unpacked**, and choose `~/doc-rephrase/extension`.

Keep the `~/doc-rephrase` folder: Chrome loads the extension from it.

**Using 1Password instead?** Store the key in a 1Password item, turn on **Settings → Developer → Integrate with 1Password CLI** in the 1Password app, and run `./install.sh --op-ref "op://<vault>/<item name>/credential"`.

That's it. It works in every Google Doc you can edit.

## Use

- Highlight a passage and press **Option + Shift + R**. The side panel opens and writes a suggestion. The panel shows your current shortcut; you can change it at `chrome://extensions/shortcuts`.
- Or click the Doc Rephrase toolbar button: the panel opens and shows your selection without writing anything until you click **Suggest a rewrite**.
- Pick a **tone** and an **effort** level. Low is fastest; High and Max think longer and cost more.
- Edit the suggestion if you like, then **Replace original passage**, **Copy text**, or **Try again**.

### Live checking

While you write in a Google Doc, or in a text box on any other site, Doc Rephrase marks likely mistakes with a red underline (spelling, grammar, punctuation) and highlights suggested wording and writing improvements in yellow. This works in web apps like Slack and WhatsApp Web too, but not in desktop apps. Click an underline to see the suggested fix, then **Accept** (or click the fix) to replace the words, or **Ignore**. Paragraphs are checked a moment after you stop typing, and only paragraphs that changed are checked again. On other sites, only boxes you click into or type in are checked (not single-line fields, passwords, or code editors), and their text goes to the model the same way. Turn it off with **Underline mistakes as I write** in the side panel.

If a suggestion is wrong, click **Ignore with note** and say why. Every ignored suggestion, with your note if you wrote one, is added to `~/Library/Application Support/DocRephrase/feedback.jsonl` on your Mac. That file is meant for improving the checker: ask Claude Code to read it and fix the patterns it shows. It is never uploaded or committed.

`tools/feedback_hook.py` is a Claude Code `UserPromptSubmit` hook. With it installed, Claude sees new notes every time you send it a message from this project folder, fixes the checker, and marks them reviewed.

The helper reads the key from the Keychain (or the 1Password app) in the background; there are no popups to click. With 1Password, if it ever asks you to approve access for the 1Password CLI, approve it once. The key is then kept in memory until you quit Chrome (at most 12 hours).

## How it works

```
Google Doc ◀── Chrome extension ──▶ local helper ──▶ Claude or OpenAI API
(reads the selection,  (side panel,   (reads the key with
 writes the rewrite)    relays)        `op read`; holds it in memory)
```

- **`extension/live.js`**: live checking. Docs draws text on a canvas, so the extension asks Docs for its "annotated canvas" (an invisible copy of each line's text and position, the same thing Chrome's reading mode uses) and draws underlines over the page.
- **`extension/`**: reads the highlighted text the same way Docs' Copy does, then puts your previous clipboard text back. It reads the document's current text for context and, when you click Replace, hands the new text to Docs as a paste. It only runs on `docs.google.com`, and only when you press the shortcut or use the panel.
- **`helper/`**: a small macOS app plus a Python program that Chrome starts (native messaging). It reads the key from the Keychain or 1Password, calls Claude (default `claude-opus-5-5`) or, with an OpenAI key, OpenAI (`gpt-6.3-astra` for rewrites, `gpt-6.1-terra` for live checks), with prompt caching for the document context,, and validates the response.

## Privacy

When you ask for a rewrite, the selected passage and the document's text (up to 200,000 characters around the selection) go from your Mac directly to Anthropic's API, under your own API key and that account's data terms. Images and comments are not sent. Nothing passes through any other server.

With live checking on, the paragraphs on screen in a Google Doc are sent to Anthropic's API a moment after they change (only the paragraphs themselves, not the whole document). Turn it off in the side panel if you'd rather only send text when you ask for a rewrite.

Ignored suggestions are saved only on your Mac, in `feedback.jsonl` next to the helper. Each entry holds the paragraph, the suggestion and your note. Delete the file whenever you like.

The extension asks Chrome for clipboard access only so it can put your clipboard back after reading the selection. Only plain text is restored; if you had copied an image or formatted text, the plain text of your Docs selection replaces it.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| Connection: *helper is not installed* | Run `./install.sh` again, then quit and reopen Chrome. |
| Another error mentioning 1Password | Unlock 1Password, check **Settings → Developer → Integrate with 1Password CLI**, and test with `op read "op://…"` in Terminal. The helper writes 1Password's exact error (never the key) to `~/Library/Logs/DocRephrase/helper.log`. |
| No underlines appear | Make sure **Underline mistakes as I write** is on in the side panel, then reload the doc. The first check after Chrome starts may wait for your 1Password approval. |
| *Highlight some text in the document first* | Click into the document, highlight words, then press the shortcut again. |
| *The highlighted text changed* | Highlight the original passage again before clicking Replace, or use **Copy text**. |
| *…includes an image, drawing, equation, or footnote* | Highlight only the words next to it. |
| *Anthropic rejected the API key* / *model not found* | Run `./install.sh --new-key` (or fix the key in your 1Password item), or switch models (see Settings). |
| The shortcut does nothing | Set one at `chrome://extensions/shortcuts`, or open the panel from the toolbar button and click **Suggest a rewrite**. |

## Settings

Change the model with `helper/install-helper.sh --model claude-sonnet-5-5`, then restart Chrome. Live checking uses the same model at low effort unless you pick another one with `--check-model` (for example `--check-model claude-haiku-5-5`, which is faster and much cheaper). The helper's config is at `~/Library/Application Support/DocRephrase/config.json`. It holds only the key's location (Keychain item or `op://` reference) and the model names. Models starting with `claude` go to Anthropic; any other model name goes to OpenAI.

## Limits

- Selections up to 10,000 characters, including several paragraphs.
- The new text takes the formatting where your selection starts. Mixed formatting and links inside the replaced words aren't kept.
- Rewrites work in Google Docs only (not Sheets or Slides); underlines also work in text boxes on other sites. Chrome on macOS.
- Live checking looks at the paragraphs Docs has drawn on screen. A paragraph that continues onto the next page is checked as two parts.

## Update

Run the install command again (or `git pull` and `./install.sh` in a git checkout). It keeps your saved key. The extension reloads itself the next time you open its panel.

## Develop

```bash
node --test tests/*.test.cjs                       # extension tests (Node 20+)
"$HOME/Library/Application Support/DocRephrase/venv/bin/python" -m unittest tests/test_host.py   # helper tests
```

When you change the extension, bump `version` in `extension/manifest.json` so installed copies reload.

## Uninstall

`./uninstall.sh`, then remove the extension in `chrome://extensions`. Your key stays in the Keychain or 1Password.

## License

MIT. See [LICENSE](LICENSE).
