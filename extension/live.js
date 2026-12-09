'use strict';
// Live checking in Google Docs: underlines likely mistakes as you write, like a spelling and
// grammar checker. Docs draws text on a canvas, but with "annotated canvas" (requested by
// docs-annotate.js) it also keeps an invisible SVG copy of each line: an aria-label with the
// line's text, its font, and its position. This script reads those lines, asks the helper to
// check changed paragraphs, and draws underlines in a layer over the page.
(() => {
  if (window.__docRephraseLive) return;
  window.__docRephraseLive = true;

  const CHECK_DELAY = 1500;      // Wait this long after typing stops before checking.
  const MIN_LENGTH = 15;         // Shorter paragraphs (headings, labels) are skipped.
  const MAX_BATCH = 20, MAX_BATCH_CHARS = 12000, MAX_PARAGRAPH = 4000, MAX_RESULTS = 500;
  const COLORS = {spelling: '#d93a3a', grammar: '#d93a3a', punctuation: '#d93a3a', 'word choice': '#2f6fde', clarity: '#2f6fde'};
  const LABELS = {spelling: 'Spelling', grammar: 'Grammar', punctuation: 'Punctuation', 'word choice': 'Word choice', clarity: 'Clarity'};

  let enabled = false, stopped = false;
  let paragraphs = [];             // Visible paragraphs: {text, segs: [{rect, label, start}]}
  let marks = [];                  // Drawn underlines with their screen boxes, for clicks.
  const results = new Map();       // Paragraph text -> issues array, or 'pending'.
  const ignored = new Set();       // Issues the user dismissed: text + original.
  let layer = null, cardHost = null, scanTimer = 0, checkTimer = 0, frame = 0, inFlight = false;
  let failures = 0, pausedUntil = 0;

  const measure = document.createElement('canvas').getContext('2d');
  const issueKey = (text, issue) => text + '\u0000' + issue.original;

  // --- Reading Docs' annotated lines -----------------------------------------------------------
  function readParagraphs() {
    const out = [];
    for (const group of document.querySelectorAll('.kix-appview-editor svg g[role="paragraph"]')) {
      // Group the runs by line; each line is one or more runs (Docs starts a new run at bold, links, etc.).
      const lines = [];
      for (const rect of group.querySelectorAll('rect[aria-label]')) {
        const line = rect.getAttribute('transform') || '';
        const run = {rect, label: rect.getAttribute('aria-label') || '', x: +rect.getAttribute('x') || 0, y: +rect.getAttribute('y') || 0, width: +rect.getAttribute('width') || 0};
        if (lines.length && lines[lines.length - 1].line === line) lines[lines.length - 1].runs.push(run);
        else lines.push({line, runs: [run]});
      }
      const segs = [];
      let text = '';
      for (const {runs} of lines) {
        // A new line means Docs wrapped at a space, which the labels leave out.
        if (segs.length) text += ' ';
        measure.font = runs[0].rect.getAttribute('data-font-css') || '15px sans-serif';
        const joined = DR_CORE.joinRuns(runs, measure.measureText(' ').width);
        runs.forEach((run, i) => segs.push({rect: run.rect, label: run.label, start: text.length + joined.starts[i]}));
        text += joined.text;
      }
      if (text.trim()) out.push({text, segs});
    }
    return out;
  }

  // Screen x of the boundary before character i of a line.
  function xOf(seg, i) {
    const box = seg.rect.getBoundingClientRect();
    measure.font = seg.rect.getAttribute('data-font-css') || '15px sans-serif';
    const full = measure.measureText(seg.label).width || 1;
    return box.left + measure.measureText(seg.label.slice(0, i)).width / full * box.width;
  }
  // One box per line covered by characters [start, end) of a paragraph.
  function boxesFor(p, start, end) {
    const out = [];
    for (const seg of p.segs) {
      const a = Math.max(start, seg.start), b = Math.min(end, seg.start + seg.label.length);
      if (a >= b) continue;
      const box = seg.rect.getBoundingClientRect();
      out.push({left: xOf(seg, a - seg.start), right: xOf(seg, b - seg.start), top: box.top, bottom: box.bottom});
    }
    return out;
  }
  // Screen point at a character boundary: the start of a selection, or (isEnd) its end.
  function pointAt(p, index, isEnd) {
    for (const seg of p.segs) {
      const a = seg.start, b = seg.start + seg.label.length;
      if (isEnd ? index > a && index <= b : index >= a && index < b) {
        const box = seg.rect.getBoundingClientRect();
        return {x: xOf(seg, index - a), y: box.top + box.height / 2};
      }
    }
    return null;
  }

  // --- Drawing ---------------------------------------------------------------------------------
  function requestRender() {
    if (!frame) frame = requestAnimationFrame(render);
  }
  function render() {
    frame = 0;
    if (!layer) {
      layer = document.createElement('div');
      Object.assign(layer.style, {position: 'fixed', pointerEvents: 'none', overflow: 'hidden', zIndex: '5'});
      document.body.appendChild(layer);
    }
    const editor = document.querySelector('.kix-appview-editor');
    marks = [];
    if (!enabled || !editor) { layer.replaceChildren(); return; }
    const area = editor.getBoundingClientRect();
    Object.assign(layer.style, {left: area.left + 'px', top: area.top + 'px', width: area.width + 'px', height: area.height + 'px'});
    const drawn = document.createDocumentFragment();
    for (const p of paragraphs) {
      const issues = results.get(p.text);
      if (!Array.isArray(issues)) continue;
      for (const issue of issues) {
        if (ignored.has(issueKey(p.text, issue))) continue;
        const where = DR_CORE.locateIssue(p.text, issue);
        if (!where) continue;
        for (const box of boxesFor(p, where.markStart, where.markEnd)) {
          if (box.bottom < area.top || box.top > area.bottom) continue;
          const line = document.createElement('div');
          Object.assign(line.style, {position: 'absolute', left: (box.left - area.left) + 'px', top: (box.bottom - area.top - 3) + 'px',
            width: Math.max(4, box.right - box.left) + 'px', height: '2.5px', borderRadius: '2px',
            background: COLORS[issue.kind] || COLORS.grammar, opacity: '0.85'});
          drawn.appendChild(line);
          marks.push(Object.assign({p, issue}, box));
        }
      }
    }
    layer.replaceChildren(drawn);
  }

  // --- Checking --------------------------------------------------------------------------------
  function scan() {
    scanTimer = 0;
    if (stopped) return;
    paragraphs = enabled ? readParagraphs() : [];
    requestRender();
    if (enabled) scheduleCheck();
  }
  function scheduleScan() {
    if (!scanTimer) scanTimer = setTimeout(scan, 120);
  }
  function scheduleCheck(delay = CHECK_DELAY) {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(check, Math.max(delay, pausedUntil - Date.now()));
  }

  async function check() {
    if (!enabled || stopped || inFlight) return;
    const todo = [];
    let total = 0;
    for (const {text} of paragraphs) {
      if (results.has(text) || todo.includes(text) || text.length < MIN_LENGTH || text.length > MAX_PARAGRAPH || !/\p{L}{2}/u.test(text)) continue;
      if (todo.length >= MAX_BATCH || total + text.length > MAX_BATCH_CHARS) break;
      todo.push(text);
      total += text.length;
    }
    if (!todo.length) return;
    inFlight = true;
    todo.forEach(text => results.set(text, 'pending'));
    let more = false;
    try {
      const reply = await chrome.runtime.sendMessage({kind: 'live-check', paragraphs: todo});
      if (!reply || !reply.ok) throw new Error((reply && reply.error) || 'No reply');
      todo.forEach(text => results.set(text, []));
      for (const issue of reply.issues || []) {
        const list = results.get(todo[issue.paragraph]);
        if (Array.isArray(list)) list.push(issue);
      }
      failures = 0;
      more = true;
    } catch (e) {
      todo.forEach(text => results.delete(text));
      if (/context invalidated/i.test(String(e && e.message))) { stop(); return; }  // The extension was reloaded.
      failures++;
      pausedUntil = Date.now() + Math.min(300000, 15000 * 2 ** (failures - 1));  // Back off; don't hammer a failing helper.
      console.debug('Doc Rephrase live check paused:', e && e.message);
      more = true;
    } finally {
      inFlight = false;
    }
    while (results.size > MAX_RESULTS) results.delete(results.keys().next().value);
    requestRender();
    if (more) scheduleCheck(0);  // Visible paragraphs may still be waiting.
  }

  // --- Suggestion card -------------------------------------------------------------------------
  function hideCard() {
    if (cardHost) { cardHost.remove(); cardHost = null; }
  }
  function showCard(mark) {
    hideCard();
    const {issue} = mark;
    cardHost = document.createElement('div');
    Object.assign(cardHost.style, {position: 'fixed', zIndex: '2147483000', left: '0', top: '0'});
    const root = cardHost.attachShadow({mode: 'closed'});
    root.innerHTML = `<style>
      .card{width:320px;box-sizing:border-box;background:#fff;color:#202c29;border:1px solid #dce3dc;border-radius:12px;box-shadow:0 8px 28px rgba(20,40,30,.18);
        padding:12px 14px;font:13px/1.45 system-ui,sans-serif}
      .kind{font-size:10px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:var(--c)}
      .fix{display:block;width:100%;text-align:left;margin:8px 0 6px;padding:8px 10px;border-radius:8px;border:1px solid #cfe0d5;
        background:#eef6f0;font:15px/1.4 Georgia,serif;color:#14513e;cursor:pointer}
      .fix:hover{background:#e1efe5}
      s{color:#9a3b2a}
      .msg{color:#56635d;margin:0 0 10px}
      .row{display:flex;gap:8px} button.b{flex:1;padding:7px;border-radius:8px;border:1px solid #dce3dc;background:#fff;font:600 12px system-ui;cursor:pointer;color:#202c29}
      button.primary{background:#18664e;color:#fff;border-color:#18664e}
      .noteBox{display:none;margin-top:10px} .noteBox.open{display:block}
      textarea{box-sizing:border-box;width:100%;min-height:58px;resize:vertical;border:1px solid #dce3dc;border-radius:8px;padding:7px;font:13px/1.4 system-ui,sans-serif;color:#202c29}
      .noteBox .b{margin-top:6px;width:100%}
    </style>
    <div class="card" style="--c:${COLORS[issue.kind] || COLORS.grammar}">
      <div class="kind"></div>
      <button class="fix"><s></s> <b></b></button>
      <p class="msg"></p>
      <div class="row"><button class="b primary accept">Accept</button><button class="b ignore">Ignore</button><button class="b withNote">Ignore with note</button></div>
      <div class="noteBox"><textarea placeholder="What was wrong with this suggestion? (optional)" maxlength="2000"></textarea>
        <button class="b primary send">Ignore and send note</button></div>
    </div>`;
    root.querySelector('.kind').textContent = LABELS[issue.kind] || 'Suggestion';
    root.querySelector('s').textContent = issue.original;
    root.querySelector('b').textContent = '→ ' + (issue.replacement || '(remove)');
    root.querySelector('.msg').textContent = issue.message;
    const accept = () => applyIssue(mark);
    root.querySelector('.fix').onclick = accept;
    root.querySelector('.accept').onclick = accept;
    const reject = note => {
      ignored.add(issueKey(mark.p.text, issue));
      hideCard();
      requestRender();
      sendFeedback(mark.p.text, issue, note);
    };
    root.querySelector('.ignore').onclick = () => reject('');
    root.querySelector('.withNote').onclick = () => {
      root.querySelector('.noteBox').classList.add('open');
      root.querySelector('.row').style.display = 'none';
      root.querySelector('textarea').focus();
      placeCard(mark, root);
    };
    root.querySelector('.send').onclick = () => reject(root.querySelector('textarea').value);
    root.querySelector('textarea').addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) reject(e.target.value);
    });
    // Keep clicks and typing on the card away from Docs, which would otherwise move the cursor or take the keys.
    for (const type of ['mousedown', 'mouseup', 'click', 'keydown', 'keypress', 'keyup', 'input', 'paste', 'copy', 'cut']) {
      cardHost.addEventListener(type, e => { if (!(type === 'keydown' && e.key === 'Escape')) e.stopPropagation(); });
    }
    document.body.appendChild(cardHost);
    placeCard(mark, root);
  }
  function placeCard(mark, root) {
    const below = mark.bottom + 8, height = root.querySelector('.card').offsetHeight || 150;
    cardHost.style.left = Math.min(Math.max(8, mark.left), innerWidth - 336) + 'px';
    cardHost.style.top = (below + height > innerHeight ? Math.max(8, mark.top - height - 8) : below) + 'px';
  }
  // Ignored suggestions go to the helper's local feedback file so the checker can be improved later.
  function sendFeedback(paragraph, issue, note) {
    const feedback = {paragraph, original: issue.original, replacement: issue.replacement, kind: issue.kind, message: issue.message, note: note || ''};
    chrome.runtime.sendMessage({kind: 'live-feedback', feedback}).then(reply => {
      if (note && !(reply && reply.ok)) toast('Could not save your note: ' + ((reply && reply.error) || 'no reply'));
      else if (note) toast('Thanks. Your note was saved.');
    }, () => { if (note) toast('Could not save your note.'); });
  }

  // --- Accepting a suggestion: select the words like a click and shift-click, then paste --------
  function fire(type, point, shift) {
    const target = document.elementFromPoint(point.x, point.y);
    if (!target) return false;
    target.dispatchEvent(new MouseEvent(type, {bubbles: true, cancelable: true, view: window, clientX: point.x, clientY: point.y,
      button: 0, buttons: type === 'mousedown' ? 1 : 0, detail: 1, shiftKey: !!shift}));
    return true;
  }
  function selectionMatches(from, to) {
    const boxes = [...document.querySelectorAll('.kix-canvas-tile-selection rect')]
      .map(el => el.getBoundingClientRect()).filter(b => b.width > 0)
      .sort((a, b) => a.top - b.top || a.left - b.left);
    if (!boxes.length) return false;
    const first = boxes[0], last = boxes[boxes.length - 1];
    return Math.abs(first.left - from.x) < 4 && Math.abs(last.right - to.x) < 4 &&
      from.y >= first.top - 2 && from.y <= first.bottom + 2 && to.y >= last.top - 2 && to.y <= last.bottom + 2;
  }
  function paste(text) {
    const target = document.querySelector('iframe.docs-texteventtarget-iframe');
    const editable = target && target.contentDocument && target.contentDocument.querySelector('[contenteditable="true"]');
    if (!editable) return false;
    const data = new DataTransfer();
    data.setData('text/plain', text);
    editable.dispatchEvent(new ClipboardEvent('paste', {clipboardData: data, bubbles: true, cancelable: true}));
    return true;
  }
  function toast(message) {
    const note = document.createElement('div');
    note.textContent = message;
    Object.assign(note.style, {position: 'fixed', bottom: '24px', left: '50%', transform: 'translateX(-50%)', zIndex: '2147483000',
      background: '#202c29', color: '#fff', padding: '9px 14px', borderRadius: '8px', font: '13px system-ui, sans-serif'});
    document.body.appendChild(note);
    setTimeout(() => note.remove(), 4000);
  }

  async function applyIssue(mark) {
    hideCard();
    const {issue} = mark;
    paragraphs = readParagraphs();
    const p = paragraphs.find(x => x.text === mark.p.text);
    const where = p && DR_CORE.locateIssue(p.text, issue);
    const from = where && pointAt(p, where.start, false), to = where && pointAt(p, where.end, true);
    if (!from || !to) { toast('That text changed. Wait a moment for the check to update.'); return; }
    fire('mousedown', from); fire('mouseup', from);
    fire('mousedown', to, true); fire('mouseup', to, true);
    await new Promise(resolve => setTimeout(resolve, 60));
    if (!selectionMatches(from, to)) { toast('Could not select that text. Click it and type the fix instead.'); return; }
    if (!paste(issue.replacement)) { toast('Click into the document, then try again.'); return; }
    // The paragraph's new text keeps the other suggestions, so it doesn't need checking again.
    const updated = p.text.slice(0, where.start) + issue.replacement + p.text.slice(where.end);
    const rest = (results.get(p.text) || []).filter(other => other !== issue && updated.includes(other.original));
    results.set(updated, rest);
    scheduleScan();
  }

  // --- Wiring ----------------------------------------------------------------------------------
  function stop() {
    stopped = true;
    observer.disconnect();
    hideCard();
    if (layer) layer.remove();
  }
  const observer = new MutationObserver(scheduleScan);
  function watch() {
    const editor = document.querySelector('.kix-appview-editor');
    if (!editor) { setTimeout(watch, 1000); return; }
    observer.observe(editor, {subtree: true, childList: true, attributes: true, attributeFilter: ['aria-label', 'transform']});
    scheduleScan();
  }
  document.addEventListener('scroll', () => { hideCard(); requestRender(); }, true);
  addEventListener('resize', requestRender);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') hideCard(); }, true);
  document.addEventListener('mouseup', e => {
    if (!enabled || e.button !== 0 || e.shiftKey || e.detail > 1 || (cardHost && e.composedPath().includes(cardHost))) return;
    const hit = marks.find(m => e.clientX >= m.left - 1 && e.clientX <= m.right + 1 && e.clientY >= m.top && e.clientY <= m.bottom + 3);
    if (hit) setTimeout(() => showCard(hit), 0); else hideCard();
  }, true);

  chrome.storage.local.get('live').then(prefs => {
    enabled = prefs.live !== false;  // On unless turned off in the side panel.
    watch();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.live) return;
    enabled = changes.live.newValue !== false;
    if (!enabled) hideCard();
    scheduleScan();
  });
})();
