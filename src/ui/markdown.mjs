import DOMPurify from 'dompurify';
import katex from 'katex';
import remend from 'remend';
import { readerMarkdown } from '../annotation-source.mjs';

export function previewMarkdown(text) {
  return remend(text, { linkMode: 'text-only', katex: false, inlineKatex: false });
}

export function renderMarkdown(body, markdown) {
  const formulas = [];
  const fragment = DOMPurify.sanitize(readerMarkdown.render(markdown, { formulas }), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ['a', 'p', 'br', 'strong', 'em', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
    ALLOWED_ATTR: ['href'],
    FORBID_ATTR: ['data-tooltip'],
  });
  // Only typeset parsed tokens. Raw HTML still goes through the narrow allowlist above.
  for (const marker of fragment.querySelectorAll('code[data-formula]')) {
    const formula = formulas[Number(marker.dataset.formula)];
    if (!formula || marker.textContent !== formula.source) continue;
    const span = document.createElement('span');
    span.className = formula.displayMode ? 'reply-formula display' : 'reply-formula';
    span.dataset.source = formula.source;
    try {
      katex.render(formula.tex, span, { displayMode: formula.displayMode, trust: false, strict: 'ignore', maxSize: 20 });
      marker.replaceWith(span);
    } catch {
      marker.replaceWith(formula.source);
    }
  }
  for (const link of fragment.querySelectorAll('a')) {
    if (!/^https?:\/\//i.test(link.getAttribute('href') ?? '')) link.removeAttribute('href');
    else { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
  }
  // Keep unchanged blocks in place while the last paragraph grows.
  const previous = [...body.childNodes];
  const blocks = [...fragment.childNodes];
  for (const [index, block] of blocks.entries()) {
    if (!previous[index]) body.append(block);
    else if (!previous[index].isEqualNode(block)) previous[index].replaceWith(block);
  }
  for (const leftover of previous.slice(blocks.length)) leftover.remove();
}
