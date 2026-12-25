// Reader's DOM includes layout whitespace and typeset formulas. Keep these
// coordinates local to the draft, separate from the offsets sent to Desktop.
export function annotationAnchor(reply, range) {
  const prefix = document.createRange();
  prefix.selectNodeContents(reply);
  prefix.setEnd(range.startContainer, range.startOffset);
  return { runId: reply.dataset.runId, start: prefix.toString().length, text: range.toString() };
}

// A story switch or a streaming Markdown update can replace the original nodes.
function restoreRange(reply, { start, text }) {
  if (!reply || !text) return;
  const walker = document.createTreeWalker(reply, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let offset = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const end = offset + node.length;
    if (offset <= start && start < end) range.setStart(node, start - offset);
    if (start + text.length <= end) {
      range.setEnd(node, start + text.length - offset);
      if (range.toString() === text) return range;
      return;
    }
    offset = end;
  }
}

const size = 25;

// Several selections can end at the same word. Keep all their buttons reachable.
export function markerPoint(x, y, width, placed) {
  const gap = size + 2;
  const inset = Math.min(size, width) / 2;
  const center = Math.max(inset, Math.min(x, width - inset));
  for (let top = y; ; top += gap) {
    for (let dx = 0; dx <= width; dx += gap) {
      for (const left of [center + dx, center - dx]) {
        if (left < inset || left > width - inset) continue;
        if (!placed.some((p) => Math.abs(p.left - left) < gap && Math.abs(p.top - top) < gap)) return { left, top };
      }
    }
  }
}

function horizontalScroller(range) {
  const scroller = range.startContainer.parentElement?.closest('table, pre, .reply-formula.display');
  if (scroller && scroller.scrollWidth > scroller.clientWidth) return scroller;
}

export function mountAnnotationMarkers({ messages, setTooltip, edit, positionEditor }) {
  const layer = document.getElementById('annotation-markers');
  const anchors = new WeakMap();
  const markers = new Map();
  let previous;

  function layout() {
    if (!markers.size) return;
    const bounds = layer.getBoundingClientRect();
    if (bounds.width < size) return;
    const placed = [];
    for (const { button, range } of markers.values()) {
      const clip = range && horizontalScroller(range)?.getBoundingClientRect();
      const rects = Array.from(range?.getClientRects() ?? []).filter((rect) =>
        rect.width && rect.height && (!clip || (rect.right > clip.left && rect.left < clip.right)));
      button.hidden = !rects.length;
      if (button.hidden) continue;
      const x = Math.min(clip?.right ?? bounds.right, Math.max(...rects.map((rect) => rect.right))) - bounds.left;
      const y = rects[0].top - bounds.top - size / 2;
      const point = markerPoint(x, y, bounds.width, placed);
      placed.push(point);
      button.style.left = point.left + 'px';
      button.style.top = point.top + 'px';
    }
    positionEditor();
  }

  function restore() {
    if (!markers.size) return;
    const replies = new Map([...messages.querySelectorAll('.assistant-message')].map((reply) => [reply.dataset.runId, reply]));
    const ranges = [];
    for (const [annotation, marker] of markers) {
      const anchor = anchors.get(annotation);
      marker.range = restoreRange(replies.get(anchor.runId), anchor);
      if (marker.range) ranges.push(marker.range);
    }
    if (CSS.highlights) CSS.highlights.set('hn-saved-annotations', new Highlight(...ranges));
    layout();
  }

  function setEditing({ button, annotation }, editing) {
    button.setAttribute('aria-expanded', String(editing));
    setTooltip(button, editing ? '' : annotation.comment || button.getAttribute('aria-label'));
  }

  function update(annotations, busy) {
    if (previous !== annotations) {
      previous = annotations;
      markers.clear();
      layer.replaceChildren();
      for (const [index, annotation] of annotations.entries()) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'annotation-marker';
        button.textContent = index + 1;
        button.setAttribute('aria-label', 'Edit annotation ' + (index + 1));
        button.setAttribute('aria-controls', 'selection-editor');
        const marker = { button, annotation };
        setEditing(marker, false);
        button.addEventListener('click', () => edit(marker));
        markers.set(annotation, marker);
        layer.append(button);
      }
      if (markers.size) restore();
      else CSS.highlights?.delete('hn-saved-annotations');
    }
    for (const { button } of markers.values()) button.disabled = busy;
  }

  function reveal(annotation) {
    const marker = markers.get(annotation);
    if (!marker?.range) return false;
    const scroller = horizontalScroller(marker.range);
    if (scroller) {
      const rect = marker.range.getClientRects()[0];
      if (!rect) return false;
      const bounds = scroller.getBoundingClientRect();
      if (rect.left < bounds.left || rect.right > bounds.right) {
        scroller.scrollLeft += rect.left - bounds.left - (bounds.width - rect.width) / 2;
        layout();
      }
    }
    if (marker.button.hidden) return false;
    marker.button.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    edit(marker);
    return true;
  }

  new MutationObserver(restore).observe(messages, { childList: true, subtree: true, characterData: true });
  new ResizeObserver(layout).observe(layer);
  messages.addEventListener('scroll', layout, { capture: true, passive: true });
  return { anchors, update, reveal, setEditing };
}
