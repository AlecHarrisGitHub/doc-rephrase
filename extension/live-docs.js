'use strict';
// Live checking in Google Docs. Docs draws text on a canvas, but with "annotated canvas" (requested by
// docs-annotate.js) it also keeps an invisible SVG copy of each line: an aria-label with the line's
// text, its font, and its position. This adapter reads those lines for the engine in live.js.
(() => {
  const measure = document.createElement('canvas').getContext('2d');
  const editor = () => document.querySelector('.kix-appview-editor');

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
  function clip() {
    const el = editor();
    return el ? el.getBoundingClientRect() : null;
  }

  function read() {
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
      if (text.trim()) {
        const p = {text, segs, clip};
        p.boxes = (start, end) => boxesFor(p, start, end);
        out.push(p);
      }
    }
    return out;
  }

  // Accepting a suggestion: select the words like a click and shift-click, then paste.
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
  async function apply(p, issue, where) {
    const from = pointAt(p, where.start, false), to = pointAt(p, where.end, true);
    if (!from || !to) return 'That text changed. Wait a moment for the check to update.';
    fire('mousedown', from); fire('mouseup', from);
    fire('mousedown', to, true); fire('mouseup', to, true);
    await new Promise(resolve => setTimeout(resolve, 60));
    if (!selectionMatches(from, to)) return 'Could not select that text. Click it and type the fix instead.';
    if (!paste(issue.replacement)) return 'Click into the document, then try again.';
    return '';
  }

  let observer = null;
  function start({scan}) {
    observer = new MutationObserver(scan);
    const watch = () => {
      const el = editor();
      if (!el) { setTimeout(watch, 1000); return; }
      observer.observe(el, {subtree: true, childList: true, attributes: true, attributeFilter: ['aria-label', 'transform']});
      scan();
    };
    watch();
  }

  DR_LIVE({read, apply, start, stop: () => observer && observer.disconnect(), zIndex: 5});
})();
