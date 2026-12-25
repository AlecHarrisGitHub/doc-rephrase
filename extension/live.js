'use strict';
// Live checking engine: underlines likely mistakes as you write, like a spelling and grammar checker.
// It asks the helper to check changed paragraphs and draws underlines in a layer over the page.
// Where the text lives is up to an adapter: live-docs.js (Google Docs) or live-web.js (text boxes on
// any other site). An adapter is
//   {read() -> [paragraph], apply(paragraph, issue, where) -> Promise<error string or ''>, start(onChange), zIndex}
// and each paragraph is {text, boxes(start, end) -> [{left, right, top, bottom}], clip() -> visible box or null}.
function DR_LIVE(adapter) {
  if (window.__docRephraseLive) return;
  window.__docRephraseLive = true;

  const CHECK_DELAY = 1500;      // Wait this long after typing stops before checking.
  const MIN_LENGTH = 15;         // Shorter paragraphs (headings, labels) are skipped.
  const MAX_BATCH = 20, MAX_BATCH_CHARS = 12000, MAX_PARAGRAPH = 4000, MAX_RESULTS = 500;
  // Mistakes get a red underline; wording and writing improvements get a yellow highlight.
  const COLORS = {spelling: '#d93a3a', grammar: '#d93a3a', punctuation: '#d93a3a', 'word choice': '#b7791f', clarity: '#b7791f'};
  const LABELS = {spelling: 'Spelling', grammar: 'Grammar', punctuation: 'Punctuation', 'word choice': 'Wording', clarity: 'Clearer writing'};
  const isWording = issue => issue.kind === 'word choice' || issue.kind === 'clarity';

  let enabled = false, stopped = false;
  let paragraphs = [];             // Paragraphs the adapter currently sees.
  let marks = [];                  // Drawn underlines with their screen boxes, for clicks.
  const results = new Map();       // Paragraph text -> issues array, or 'pending'.
  const ignored = new Set();       // Issues the user dismissed: text + original.
  let layer = null, cardHost = null, scanTimer = 0, checkTimer = 0, frame = 0, inFlight = false;
  let failures = 0, pausedUntil = 0;

  const issueKey = (text, issue) => text + '\u0000' + issue.original;

  // --- Drawing ---------------------------------------------------------------------------------
  function requestRender() {
    if (!frame && !stopped) frame = requestAnimationFrame(render);
  }
  function render() {
    frame = 0;
    if (!layer) {
      layer = document.createElement('div');
      layer.dataset.docRephraseUi = '';
      Object.assign(layer.style, {position: 'fixed', left: '0', top: '0', width: '0', height: '0', overflow: 'visible',
        pointerEvents: 'none', zIndex: String(adapter.zIndex || 2147482000)});
      document.documentElement.appendChild(layer);
    }
    marks = [];
    if (!enabled) { layer.replaceChildren(); return; }
    const drawn = document.createDocumentFragment();
    for (const p of paragraphs) {
      const issues = results.get(p.text);
      if (!Array.isArray(issues) || !issues.length) continue;
      let area;
      try { area = p.clip(); } catch (e) { area = null; }
      if (!area) continue;
      for (const issue of issues) {
        if (ignored.has(issueKey(p.text, issue))) continue;
        const where = DR_CORE.locateIssue(p.text, issue);
        if (!where) continue;
        for (const raw of p.boxes(where.markStart, where.markEnd)) {
          if (raw.bottom - 2 < area.top || raw.bottom - 2 > area.bottom) continue;
          const box = {left: Math.max(raw.left, area.left), right: Math.min(raw.right, area.right), top: raw.top, bottom: raw.bottom};
          if (box.right <= box.left) continue;
          const line = document.createElement('div');
          const width = Math.max(4, box.right - box.left) + 'px';
          if (isWording(issue)) {
            Object.assign(line.style, {position: 'absolute', left: box.left + 'px', top: box.top + 'px', width,
              height: Math.max(4, box.bottom - box.top) + 'px', borderRadius: '3px', background: 'rgba(250, 204, 21, 0.32)',
              boxShadow: 'inset 0 -2px 0 rgba(214, 158, 46, 0.9)', mixBlendMode: 'multiply'});
          } else {
            Object.assign(line.style, {position: 'absolute', left: box.left + 'px', top: (box.bottom - 3) + 'px', width,
              height: '2.5px', borderRadius: '2px', background: COLORS[issue.kind] || COLORS.grammar, opacity: '0.85'});
          }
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
    try { paragraphs = enabled ? adapter.read() : []; } catch (e) { paragraphs = []; console.debug('Doc Rephrase read failed:', e); }
    requestRender();
    if (enabled) scheduleCheck();
  }
  function scheduleScan() {
    if (!scanTimer && !stopped) scanTimer = setTimeout(scan, 120);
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
    cardHost.dataset.docRephraseUi = '';
    Object.assign(cardHost.style, {position: 'fixed', zIndex: '2147483000', left: '0', top: '0'});
    const root = cardHost.attachShadow({mode: 'closed'});
    root.innerHTML = `<style>
      .card{width:320px;box-sizing:border-box;background:#fff;color:#202c29;border:1px solid #dce3dc;border-radius:12px;box-shadow:0 8px 28px rgba(20,40,30,.18);
        padding:12px 14px;font:13px/1.45 system-ui,sans-serif;text-align:left}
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
    // Keep clicks and typing on the card away from the page, which would otherwise move the cursor or take the keys.
    for (const type of ['mousedown', 'mouseup', 'click', 'keydown', 'keypress', 'keyup', 'input', 'paste', 'copy', 'cut', 'focusin', 'beforeinput']) {
      cardHost.addEventListener(type, e => { if (!(type === 'keydown' && e.key === 'Escape')) e.stopPropagation(); });
    }
    document.documentElement.appendChild(cardHost);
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
  function toast(message) {
    const note = document.createElement('div');
    note.dataset.docRephraseUi = '';
    note.textContent = message;
    Object.assign(note.style, {position: 'fixed', bottom: '24px', left: '50%', transform: 'translateX(-50%)', zIndex: '2147483000',
      background: '#202c29', color: '#fff', padding: '9px 14px', borderRadius: '8px', font: '13px system-ui, sans-serif'});
    document.documentElement.appendChild(note);
    setTimeout(() => note.remove(), 4000);
  }

  async function applyIssue(mark) {
    hideCard();
    const {issue} = mark;
    try { paragraphs = adapter.read(); } catch (e) { paragraphs = []; }
    const p = paragraphs.find(x => x.text === mark.p.text);
    const where = p && DR_CORE.locateIssue(p.text, issue);
    if (!where) { toast('That text changed. Wait a moment for the check to update.'); return; }
    const error = await adapter.apply(p, issue, where);
    if (error) { toast(error); return; }
    // The paragraph's new text keeps the other suggestions, so it doesn't need checking again.
    const updated = p.text.slice(0, where.start) + issue.replacement + p.text.slice(where.end);
    const rest = (results.get(p.text) || []).filter(other => other !== issue && updated.includes(other.original));
    results.set(updated, rest);
    scheduleScan();
  }

  // --- Wiring ----------------------------------------------------------------------------------
  function stop() {
    stopped = true;
    if (adapter.stop) adapter.stop();
    hideCard();
    if (layer) layer.remove();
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
    adapter.start({scan: scheduleScan, render: requestRender});
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.live) return;
    enabled = changes.live.newValue !== false;
    if (!enabled) hideCard();
    scheduleScan();
  });
}
