'use strict';
// Live checking in text boxes on any site other than Google Docs: plain textareas and rich editors
// (contenteditable). Only boxes you click into or type in are checked; password and other single-line
// fields, read-only boxes, and code editors are left alone. This adapter feeds the engine in live.js.
(() => {
  const MAX_BOXES = 8;             // Boxes checked at once (the most recently used).
  const MAX_CHARS = 60000;         // Larger boxes are skipped.
  const CODE_EDITORS = '.CodeMirror, .cm-editor, .monaco-editor, .ace_editor, [data-doc-rephrase="off"]';
  const watched = [];              // Boxes in use, most recent last.

  // The box an event happened in: a textarea, or the outermost editable element of a rich editor.
  function boxOf(node) {
    let el = node && node.nodeType === 1 ? node : node && node.parentElement;
    if (!el) return null;
    if (el.tagName === 'TEXTAREA') return el.readOnly || el.disabled ? null : el;
    if (!el.isContentEditable) return null;
    while (el.parentElement && el.parentElement.isContentEditable) el = el.parentElement;
    return el;
  }
  function usable(el) {
    return el && el.isConnected && !el.closest(CODE_EDITORS) &&
      (el.tagName === 'TEXTAREA' ? el.value.length : (el.textContent || '').length) <= MAX_CHARS;
  }
  function visibleBox(el) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const left = r.left + el.clientLeft, top = r.top + el.clientTop;
    const box = {left: Math.max(0, left), top: Math.max(0, top),
      right: Math.min(innerWidth, left + (el.clientWidth || r.width)), bottom: Math.min(innerHeight, top + (el.clientHeight || r.height))};
    return box.right > box.left && box.bottom > box.top ? box : null;
  }
  // Collapses a list of client rects into one box per line.
  function lineBoxes(rects) {
    const out = [];
    for (const r of rects) {
      if (!r.width && !r.height) continue;
      const last = out[out.length - 1];
      if (last && Math.abs(last.bottom - r.bottom) < 2 && r.left >= last.left - 1) last.right = Math.max(last.right, r.right);
      else out.push({left: r.left, right: r.right, top: r.top, bottom: r.bottom});
    }
    return out;
  }

  // --- Textareas: measure with a hidden copy laid out the same way -------------------------------
  const COPY_STYLES = ['boxSizing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth',
    'borderBottomWidth', 'borderLeftWidth', 'borderTopStyle', 'borderRightStyle', 'borderBottomStyle', 'borderLeftStyle', 'fontFamily',
    'fontSize', 'fontWeight', 'fontStyle', 'fontVariant', 'fontStretch', 'fontKerning', 'fontFeatureSettings', 'letterSpacing',
    'wordSpacing', 'lineHeight', 'textIndent', 'textTransform', 'tabSize', 'direction', 'textAlign', 'wordBreak', 'overflowWrap', 'whiteSpace'];
  let copy = null, copyFor = null, copyKey = '';
  function copyOf(el) {
    if (!copy) {
      copy = document.createElement('div');
      copy.setAttribute('aria-hidden', 'true');
      copy.dataset.docRephraseUi = '';
      document.documentElement.appendChild(copy);
    }
    const r = el.getBoundingClientRect(), style = getComputedStyle(el);
    const key = [el.value, r.width, r.height, el.clientWidth, style.font, style.letterSpacing, style.padding].join('\u0000');
    if (copyFor !== el || copyKey !== key) {
      for (const name of COPY_STYLES) copy.style[name] = style[name];
      // The copy is as wide as the textarea's text area (without a scrollbar), and as tall as its text.
      const sides = parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
      Object.assign(copy.style, {position: 'fixed', visibility: 'hidden', pointerEvents: 'none', margin: '0', overflow: 'hidden',
        boxSizing: 'border-box', width: (el.clientWidth + sides) + 'px', height: 'auto', minHeight: r.height + 'px', zIndex: '-1',
        whiteSpace: style.whiteSpace === 'nowrap' ? 'pre' : 'pre-wrap', borderColor: 'transparent', left: '0', top: '0'});
      copy.textContent = el.value + '\u200b';
      copyFor = el;
      copyKey = key;
    }
    return {node: copy.firstChild, rect: r};
  }
  function textareaBoxes(el, from, to) {
    const {node, rect} = copyOf(el);
    const range = document.createRange();
    range.setStart(node, from);
    range.setEnd(node, to);
    const base = copy.getBoundingClientRect();
    const dx = rect.left - base.left - el.scrollLeft, dy = rect.top - base.top - el.scrollTop;
    return lineBoxes([...range.getClientRects()].map(r => ({left: r.left + dx, right: r.right + dx, top: r.top + dy, bottom: r.bottom + dy, width: r.width, height: r.height})));
  }
  function readTextarea(el) {
    const out = [];
    let at = 0;
    for (const line of el.value.split('\n')) {
      if (line.trim()) {
        const offset = at;
        out.push({text: line, box: el, offset, clip: () => visibleBox(el), boxes: (a, b) => textareaBoxes(el, offset + a, offset + b)});
      }
      at += line.length + 1;
    }
    return out;
  }

  // --- Rich editors: walk the text, starting a paragraph at each block or line break -------------
  function readEditable(root) {
    const out = [];
    const display = new Map();
    const isBlock = el => {
      if (!display.has(el)) display.set(el, getComputedStyle(el).display);
      return !/^(inline|contents|ruby)/.test(display.get(el));
    };
    let current = null, block = null;
    const finish = () => {
      if (current && current.text.trim()) out.push(current);
      current = null;
    };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {acceptNode(node) {
      if (node.nodeType === 3) return NodeFilter.FILTER_ACCEPT;
      if (node.getAttribute('contenteditable') === 'false' || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(node.tagName)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }});
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeType === 1) {
        if (node.tagName === 'BR') finish();
        continue;
      }
      let owner = node.parentElement;
      while (owner !== root && !isBlock(owner)) owner = owner.parentElement;
      if (owner !== block) { finish(); block = owner; }
      if (!current) current = {text: '', pieces: [], box: root};
      // Same length as the original, so offsets map straight back to the text nodes.
      current.pieces.push({node, start: current.text.length});
      current.text += node.data.replace(/[\n\r\t\u00a0\u202f]/g, ' ');
    }
    finish();
    for (const p of out) {
      p.clip = () => visibleBox(root);
      p.boxes = (a, b) => {
        const range = rangeOf(p, a, b);
        return range ? lineBoxes(range.getClientRects()) : [];
      };
    }
    return out;
  }
  // A DOM range over characters [a, b) of a rich-editor paragraph.
  function rangeOf(p, a, b) {
    const spot = (index, isEnd) => {
      for (const piece of p.pieces) {
        const end = piece.start + piece.node.data.length;
        if (isEnd ? index > piece.start && index <= end : index >= piece.start && index < end) return [piece.node, index - piece.start];
      }
      return null;
    };
    const from = spot(a, false), to = spot(b, true);
    if (!from || !to || !from[0].isConnected || !to[0].isConnected) return null;
    const range = document.createRange();
    range.setStart(from[0], from[1]);
    range.setEnd(to[0], to[1]);
    return range;
  }

  // --- Reading and accepting -------------------------------------------------------------------
  function read() {
    for (let i = watched.length - 1; i >= 0; i--) if (!usable(watched[i])) watched.splice(i, 1);
    const out = [];
    for (const el of watched) out.push(...(el.tagName === 'TEXTAREA' ? readTextarea(el) : readEditable(el)));
    return out;
  }
  async function apply(p, issue, where) {
    const el = p.box;
    el.focus({preventScroll: true});
    if (el.tagName === 'TEXTAREA') {
      const from = p.offset + where.start, to = p.offset + where.end;
      el.setSelectionRange(from, to);
      // insertText behaves like typing: the page sees an input event and Cmd+Z undoes it.
      if (!document.execCommand('insertText', false, issue.replacement)) {
        el.setRangeText(issue.replacement, from, to, 'end');
        el.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertReplacementText', data: issue.replacement}));
      }
      return '';
    }
    const range = rangeOf(p, where.start, where.end);
    if (!range) return 'That text changed. Wait a moment for the check to update.';
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const done = issue.replacement ? document.execCommand('insertText', false, issue.replacement) : document.execCommand('delete');
    return done ? '' : 'Could not change that text here. Click it and type the fix instead.';
  }

  function use(event) {
    if (!event.isTrusted) return;  // Only boxes the person is actually using.
    const el = boxOf(event.composedPath()[0] || event.target);
    if (!usable(el)) return;
    const at = watched.indexOf(el);
    if (at >= 0) watched.splice(at, 1);
    watched.push(el);
    if (watched.length > MAX_BOXES) watched.shift();
    listener.scan();
  }
  let listener = null, observer = null, poll = 0;
  function start(callbacks) {
    listener = callbacks;
    document.addEventListener('focusin', use, true);
    document.addEventListener('input', use, true);
    // Pages move boxes around (panels open, items expand): keep underlines in place.
    // Changes to this extension's own underlines and cards don't count.
    const ours = node => node.nodeType === 1 ? node.closest('[data-doc-rephrase-ui]') : node.parentElement && ours(node.parentElement);
    const mine = node => node.nodeType === 1 && node.hasAttribute('data-doc-rephrase-ui');
    observer = new MutationObserver(records => {
      if (watched.length && records.some(r => !ours(r.target) &&
        (r.type !== 'childList' || [...r.addedNodes, ...r.removedNodes].some(n => !mine(n))))) listener.render();
    });
    observer.observe(document.documentElement, {subtree: true, childList: true, attributes: true, attributeFilter: ['style', 'class']});
    poll = setInterval(() => { if (watched.length && !document.hidden) listener.scan(); }, 3000);
  }
  function stop() {
    document.removeEventListener('focusin', use, true);
    document.removeEventListener('input', use, true);
    if (observer) observer.disconnect();
    clearInterval(poll);
    if (copy) copy.remove();
  }

  DR_LIVE({read, apply, start, stop});
})();
