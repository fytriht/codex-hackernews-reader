import { annotationSource } from './annotation-source.mjs';
import { annotationAnchor, mountAnnotationMarkers } from './annotation-markers.mjs';

function messageKey({ prompt, annotations }) {
  return JSON.stringify([prompt, annotations.map(({ quote, comment, source }) => [
    quote, comment.trim() ? comment : '', source?.messageId, source?.startOffset, source?.endOffset,
  ])]);
}

export function mountFollowupComposer({ detail, messages, call, replyParts, setTooltip }) {
  const el = (id) => document.getElementById(id);
  const prompt = el('followup-prompt');
  const send = el('send-followup');
  const picker = el('annotation-picker');
  const count = el('annotation-count');
  const clear = el('clear-annotations');
  const panel = el('annotation-panel');
  const list = el('annotation-list');
  const tools = el('selection-tools');
  const add = el('annotate-selection');
  const editor = el('selection-editor');
  const comment = el('selection-comment');
  const remove = el('delete-annotation');
  const reopen = el('reopen-followup');
  const drafts = new Map();
  const markers = mountAnnotationMarkers({ messages, setTooltip, edit: editAnnotation, positionEditor: positionSelection });
  let current, draft, selection, selectionPointerId;

  function setPanel(open) {
    panel.hidden = !open;
    clear.hidden = !open;
    count.setAttribute('aria-expanded', String(open));
  }

  function dismissSelection(clear = false) {
    if (selection?.marker) markers.setEditing(selection.marker, false);
    tools.hidden = true;
    editor.hidden = true;
    add.hidden = false;
    comment.value = '';
    CSS.highlights?.delete('hn-annotation');
    if (clear && selection) window.getSelection()?.removeAllRanges();
    selection = undefined;
  }

  function dismiss() {
    dismissSelection(true);
    setPanel(false);
  }

  function render() {
    const annotations = draft?.annotations.length ?? 0;
    const busy = Boolean(draft?.busy);
    markers.update(draft?.annotations ?? [], busy);
    const ready = current?.threadId && current.turns.some((turn) => turn.kind === 'summary' && turn.status === 'completed')
      && current.turns.at(-1)?.status !== 'running' && !current.pending;
    picker.hidden = !annotations;
    count.querySelector('span').textContent = annotations + (annotations === 1 ? ' annotation' : ' annotations');
    if (!annotations) setPanel(false);
    prompt.disabled = !draft || busy;
    count.disabled = prompt.disabled;
    clear.disabled = prompt.disabled;
    send.disabled = prompt.disabled || !ready || draft.reopen || !(annotations || prompt.value.trim());
    send.hidden = Boolean(draft?.reopen) && !busy;
    send.setAttribute('aria-busy', String(busy));
    const sendHint = ready ? 'Send to Codex (Enter)' : 'Available when Codex finishes the summary.';
    setTooltip(send, busy || draft?.reopen ? '' : sendHint);
    el('followup-status').textContent = draft?.status ?? '';
    reopen.hidden = !draft?.reopen || busy;
    reopen.disabled = busy;
  }

  function update(view) {
    current = view;
    // The first run identifies this summary even before Codex assigns its thread ID.
    const firstRun = view?.turns[0];
    const key = firstRun && view.story.id + '/' + firstRun.id;
    let next = drafts.get(key);
    if (key && (!next || (next.threadId && view.threadId && next.threadId !== view.threadId))) {
      next = { prompt: '', annotations: [], attempts: new Map() };
      drafts.set(key, next);
    }
    if (next && view.threadId) next.threadId = view.threadId;
    if (draft !== next) {
      dismiss();
      draft = next;
      prompt.value = draft?.prompt ?? '';
      list.replaceChildren();
    }
    render();
  }

  function changed() {
    const attempt = draft.attempts.size ? draft.attempts.get(messageKey(draft)) : undefined;
    draft.reopen = Boolean(attempt?.delivered);
    draft.status = attempt?.notice ?? '';
    render();
  }

  prompt.addEventListener('input', () => {
    draft.prompt = prompt.value;
    changed();
  });

  function drawList() {
    list.replaceChildren();
    for (const [index, annotation] of draft.annotations.entries()) {
      const row = el('annotation-item').content.firstElementChild.cloneNode(true);
      row.querySelector('.annotation-jump').setAttribute('aria-label', `Go to annotation ${index + 1}: ${annotation.quote}`);
      row.querySelector('.annotation-quote').textContent = annotation.quote;
      row.querySelector('.annotation-note').hidden = !annotation.comment;
      row.querySelector('.annotation-comment').textContent = annotation.comment;
      list.append(row);
    }
  }

  function showPanel() {
    if (picker.hidden || count.disabled || !panel.hidden) return;
    drawList();
    setPanel(true);
  }

  picker.addEventListener('pointerenter', (event) => {
    if (event.pointerType !== 'touch') showPanel();
  });
  picker.addEventListener('pointerleave', (event) => {
    if (event.pointerType !== 'touch' && !picker.querySelector(':focus-visible')) setPanel(false);
  });
  picker.addEventListener('focusin', (event) => {
    if (event.target.matches(':focus-visible')) showPanel();
  });
  picker.addEventListener('focusout', (event) => {
    if (picker.contains(event.relatedTarget)) return;
    queueMicrotask(() => {
      if (!picker.contains(document.activeElement) && !picker.matches(':hover')) setPanel(false);
    });
  });
  count.addEventListener('click', (event) => {
    if (draft.annotations.length === 1) jumpTo(draft.annotations[0]);
    else if (event.pointerType === 'touch' && !panel.hidden) setPanel(false);
    else showPanel();
  });
  clear.addEventListener('click', () => {
    draft.annotations = [];
    list.replaceChildren();
    changed();
    prompt.focus({ preventScroll: true });
  });

  function jumpTo(annotation) {
    setPanel(false);
    if (!markers.reveal(annotation)) {
      el('followup-status').textContent = 'This passage is no longer available. Select it again or remove the annotation.';
    }
  }

  function removeAnnotation(annotation) {
    draft.annotations = draft.annotations.filter((item) => item !== annotation);
    changed();
  }

  list.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button || draft.busy) return;
    const row = button.closest('li');
    const index = [...list.children].indexOf(row);
    if (button.dataset.action === 'remove') {
      removeAnnotation(draft.annotations[index]);
      drawList();
      (list.children[index]?.querySelector('button') ?? (picker.hidden ? prompt : count)).focus();
      return;
    }
    jumpTo(draft.annotations[index]);
  });

  function positionSelection() {
    if (!selection) return;
    const { marker } = selection;
    if (marker && !marker.range) return dismissSelection();
    if (marker && selection.range !== marker.range) {
      selection.range = marker.range;
      if (CSS.highlights) CSS.highlights.set('hn-annotation', new Highlight(marker.range));
    }
    const bounds = detail.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return dismissSelection();
    const rects = [...(marker?.button ?? selection.range).getClientRects()].filter((rect) => rect.width && rect.height);
    const anchor = rects.find((rect) => rect.bottom > bounds.top && rect.top < bounds.bottom);
    if (!anchor && editor.hidden) return dismissSelection();
    if (anchor) selection.anchor = anchor;
    const rect = selection.anchor;
    if (!rect) return dismissSelection();
    const gap = 7;
    tools.style.setProperty('--selection-width', Math.max(0, bounds.width - gap * 2 - 2) + 'px');
    const { width, height } = tools.getBoundingClientRect();
    const x = rect.left + rect.width / 2 - width / 2;
    const below = marker?.range.getBoundingClientRect().bottom ?? rect.bottom;
    const top = bounds.top + (parseFloat(getComputedStyle(detail).scrollPaddingBlockStart) || 0);
    const y = rect.top - gap - height >= top ? rect.top - gap - height : below + gap;
    tools.style.left = Math.max(bounds.left + gap, Math.min(x, bounds.right - width - gap)) + 'px';
    tools.style.top = Math.max(bounds.top + gap, Math.min(y, bounds.bottom - height - gap)) + 'px';
  }

  function readSelection() {
    if (selectionPointerId !== undefined || !editor.hidden) return;
    const native = window.getSelection();
    if (!draft || draft.busy || !native?.rangeCount || native.isCollapsed) {
      if (document.activeElement !== add) dismissSelection();
      return;
    }
    const range = native.getRangeAt(0);
    const replyFor = (node) => (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement)?.closest('.turn:not(.followup) .assistant-message');
    const reply = replyFor(range.startContainer);
    const quote = native.toString();
    if (!reply || !messages.contains(reply) || replyFor(range.endContainer) !== reply || !quote.trim()) return dismissSelection();
    selection = { range: range.cloneRange(), quote, reply };
    tools.hidden = false;
    positionSelection();
  }
  document.addEventListener('selectionchange', readSelection);
  detail.addEventListener('scroll', positionSelection, { passive: true });
  const resize = new ResizeObserver(positionSelection);
  resize.observe(detail);
  resize.observe(tools);

  function captureSource() {
    if (!selection || selection.localAnchor) return;
    selection.localAnchor = annotationAnchor(selection.reply, selection.range);
    let part, clipped;
    for (const body of selection.reply.querySelectorAll('.reply-body')) {
      if (!selection.range.intersectsNode(body)) continue;
      // A native selection can end on the message wrapper just outside a reply body.
      const bounds = document.createRange();
      bounds.selectNodeContents(body);
      const range = selection.range.cloneRange();
      if (range.compareBoundaryPoints(Range.START_TO_START, bounds) < 0) range.setStart(body, 0);
      if (range.compareBoundaryPoints(Range.END_TO_END, bounds) > 0) range.setEnd(body, body.childNodes.length);
      if (!range.toString().trim()) continue;
      if (clipped) return;
      clipped = range;
      part = replyParts.get(body);
    }
    if (part) selection.source = annotationSource(part, clipped);
  }
  add.addEventListener('pointerdown', (event) => {
    captureSource();
    event.preventDefault();
  });
  add.addEventListener('click', () => {
    if (!selection) return;
    captureSource();
    openEditor();
  });

  function editAnnotation(marker) {
    if (draft.busy || !marker.range) return;
    dismiss();
    selection = { marker, range: marker.range };
    markers.setEditing(marker, true);
    comment.value = marker.annotation.comment;
    openEditor();
  }

  function openEditor() {
    if (CSS.highlights) CSS.highlights.set('hn-annotation', new Highlight(selection.range));
    tools.hidden = false;
    add.hidden = true;
    editor.hidden = false;
    remove.hidden = !selection.marker;
    positionSelection();
    comment.focus({ preventScroll: true });
  }

  function saveSelection() {
    if (!selection || !draft || draft.busy) return;
    const { marker } = selection;
    if (marker) {
      marker.annotation.comment = comment.value;
    } else {
      const annotation = { id: crypto.randomUUID(), quote: selection.quote, comment: comment.value, source: selection.source };
      markers.anchors.set(annotation, selection.localAnchor);
      draft.annotations = [...draft.annotations, annotation];
    }
    dismissSelection(true);
    setPanel(false);
    changed();
    if (document.activeElement !== prompt) (marker?.button ?? prompt).focus({ preventScroll: true });
  }
  remove.addEventListener('click', () => {
    const annotation = selection?.marker?.annotation;
    if (!annotation || draft.busy) return;
    dismiss();
    removeAnnotation(annotation);
    prompt.focus({ preventScroll: true });
  });
  el('save-annotation').addEventListener('click', saveSelection);
  prompt.addEventListener('focus', () => {
    if (editor.hidden) return;
    if (selection?.marker || comment.value.trim()) saveSelection();
    else dismissSelection(true);
  });
  comment.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      saveSelection();
    }
  });

  document.addEventListener('pointerdown', (event) => {
    if (event.isPrimary && event.button === 0 && messages.contains(event.target)) {
      selectionPointerId = event.pointerId;
    }
    const enteringPrompt = !editor.hidden && (event.target === prompt || (selection?.marker && send.contains(event.target)));
    if (!tools.contains(event.target) && !enteringPrompt) dismissSelection();
    if (!picker.contains(event.target)) setPanel(false);
  });
  window.addEventListener('pointerup', (event) => {
    if (event.pointerId !== selectionPointerId) return;
    selectionPointerId = undefined;
    readSelection();
  });
  window.addEventListener('pointercancel', (event) => {
    if (event.pointerId === selectionPointerId) selectionPointerId = undefined;
  });
  window.addEventListener('blur', () => { selectionPointerId = undefined; });
  document.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Tab' && !event.shiftKey && selection && !add.hidden && !tools.contains(document.activeElement)) {
      event.preventDefault();
      add.focus({ preventScroll: true });
    }
    if (event.key !== 'Escape') return;
    if (!tools.hidden) {
      const target = selection?.marker?.button ?? detail;
      dismissSelection(true);
      target.focus({ preventScroll: true });
    } else if (!panel.hidden) {
      if (picker.contains(document.activeElement)) count.focus({ preventScroll: true });
      setPanel(false);
    }
  });

  async function submit() {
    if (selection?.marker) saveSelection();
    const openOnly = Boolean(draft?.reopen);
    if (!draft || (openOnly ? reopen.disabled || reopen.hidden : send.disabled)) return;
    const sending = draft;
    const key = messageKey(sending);
    const attempt = sending.attempts.get(key) ?? { requestId: crypto.randomUUID() };
    sending.attempts.set(key, attempt);
    const target = { storyId: current.story.id, threadId: current.threadId };
    dismiss();
    sending.busy = true;
    sending.status = '';
    render();
    try {
      if (openOnly) {
        await call('open_hn_session', target);
        sending.reopen = false;
      } else {
        const result = await call('send_hn_followup', { ...target, requestId: attempt.requestId, deferOpen: true,
          prompt: sending.prompt, annotations: sending.annotations });
        attempt.delivered = true;
        sending.reopen = !result.opened;
        if (result.afterSend) {
          const opened = await call('open_hn_session', { ...target, afterSend: result.afterSend });
          sending.reopen = false;
          sending.status = opened.notice ?? '';
        } else {
          sending.status = result.notice ?? (result.opened ? '' : 'Message sent. Open the session to continue.');
        }
      }
      if (!sending.reopen) {
        sending.prompt = '';
        sending.annotations = [];
        sending.attempts.clear();
        if (draft === sending) prompt.value = '';
      }
    } catch (error) {
      sending.status = sending.reopen ? `Message sent. ${error.message}` : error.message;
    } finally {
      attempt.notice = sending.status;
      sending.busy = false;
      if (draft === sending) render();
    }
  }
  send.addEventListener('click', submit);
  reopen.addEventListener('click', submit);
  prompt.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat) submit();
  });
  return { update, dismiss };
}
