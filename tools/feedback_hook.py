#!/usr/bin/env python3
"""Claude Code UserPromptSubmit hook: surfaces new Doc Rephrase feedback so Claude fixes the checker.

The helper appends each ignored live suggestion to feedback.jsonl. This hook tells Claude about
entries added since the last review that carry a note from the user. After fixing them, Claude runs
`feedback_hook.py --mark-reviewed` so they are not raised again.

Only fires in sessions whose working directory is inside the Doc Rephrase project folder.
"""
import json
import os
import sys

APP = os.path.expanduser('~/Library/Application Support/DocRephrase')
FEEDBACK = os.path.join(APP, 'feedback.jsonl')
MARKER = os.path.join(APP, 'feedback.reviewed')  # Number of feedback lines already reviewed.
PROJECT = os.path.realpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
REPO = os.path.realpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))


def lines():
    try:
        with open(FEEDBACK, encoding='utf-8') as f:
            return f.read().splitlines()
    except FileNotFoundError:
        return []


def reviewed():
    try:
        with open(MARKER, encoding='utf-8') as f:
            return int(f.read().strip() or 0)
    except (FileNotFoundError, ValueError):
        return 0


def main():
    if '--mark-reviewed' in sys.argv:
        with open(MARKER, 'w', encoding='utf-8') as f:
            f.write(str(len(lines())))
        print('Marked %d feedback entries as reviewed.' % len(lines()))
        return
    try:
        event = json.load(sys.stdin)
    except ValueError:
        event = {}
    cwd = os.path.realpath(event.get('cwd') or os.getcwd())
    if not (cwd == PROJECT or cwd.startswith(PROJECT + os.sep)):
        return
    all_lines = lines()
    start = min(reviewed(), len(all_lines))
    entries = []
    for line in all_lines[start:]:
        try:
            entries.append(json.loads(line))
        except ValueError:
            pass
    noted = [e for e in entries if (e.get('note') or '').strip()]
    if not noted:
        return
    plain = len(entries) - len(noted)
    body = '\n'.join(json.dumps(e, ensure_ascii=False) for e in noted)
    context = (
        'Doc Rephrase feedback: the user left %d new note(s) on live suggestions they rejected '
        '(%d other ignore(s) without notes since the last review; those are in %s from line %d). '
        'Before or alongside answering the user\'s message, review these notes and fix the checker in %s '
        '(usually CHECK_SYSTEM / parse_check in helper/doc_rephrase_host.py, or locateIssue in extension/core.js), '
        'following the usual workflow: tests, install-helper.sh, version bump, commit and push. Never copy the '
        'document text from these entries into the public repo; write generic tests instead. When done (or if a '
        'note needs no change), run `python3 %s --mark-reviewed` and tell the user briefly what you changed.\n\n%s'
    ) % (len(noted), plain, FEEDBACK, start + 1, REPO, os.path.abspath(__file__), body)
    print(json.dumps({'hookSpecificOutput': {'hookEventName': 'UserPromptSubmit', 'additionalContext': context}}))


if __name__ == '__main__':
    main()
