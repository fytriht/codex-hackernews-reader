import { desktopOffsets, desktopText } from '../annotation-source.mjs';

export function annotationSource({ body, messageId, markdown }, range) {
  if (!messageId || range.collapsed) return;
  const walker = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  let previousFormula;
  let before = '';
  let selected = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (range.comparePoint(node, 0) > 0) break;
    // Count the original Markdown once, never KaTeX's parallel HTML and MathML trees.
    const formula = node.parentElement.closest('.reply-formula');
    if (formula) {
      if (range.intersectsNode(formula)) return;
      if (formula !== previousFormula) before += desktopText(formula.dataset.source);
      previousFormula = formula;
      continue;
    }
    // markdown-it inserts layout newlines between sibling block elements.
    if (node.data === '\n' && (node.parentNode === body || node.parentElement.matches('ul,ol,li,blockquote,table,thead,tbody,tr'))) continue;
    if (range.intersectsNode(node)) {
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : node.length;
      before += node.data.slice(0, start);
      selected += node.data.slice(start, end);
    } else if (!selected) {
      before += node.data;
    }
    if (node === range.endContainer) break;
  }
  const offsets = desktopOffsets(markdown, before, selected);
  if (offsets) return { messageId, ...offsets };
}
