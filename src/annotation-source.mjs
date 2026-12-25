import { markdownMath } from './markdown-math.mjs';
import MarkdownIt from 'markdown-it';
import { cjkFriendly } from '@mdit/plugin-cjk-friendly';

const desktopMarkdown = new MarkdownIt({ html: true, linkify: true });
export const readerMarkdown = new MarkdownIt({ html: true, linkify: true }).use(cjkFriendly).use(markdownMath);
// A <br> separates visible lines but contributes no text to Desktop's offsets.
// markdown-it's default trailing newline would merge into the next DOM text node.
readerMarkdown.renderer.rules.hardbreak = () => '<br>';

function isHardBreak(token) {
  return token.type === 'hardbreak' || (token.type === 'html_inline' && /^<br\s*\/?>$/i.test(token.content));
}

// Desktop counts UTF-16 characters in the rendered assistant message. Its block
// layout contributes no characters, and its Markdown emphasis rules differ from Reader's CJK rules.
export function desktopText(markdown) {
  let text = '';
  for (const block of desktopMarkdown.parse(markdown, {})) {
    // A rich block can add Desktop-specific controls to the text offset.
    // Offsets beyond it cannot be recovered from this plain-text prefix.
    if (['fence', 'code_block', 'html_block'].includes(block.type)) break;
    // Table headers and cells are ordinary inline runs in row order.
    for (const token of block.children ?? []) {
      if (isHardBreak(token)) continue;
      if (token.type === 'html_inline' || token.type === 'image') return text;
      if (token.type === 'text' || token.type === 'code_inline') text += token.content;
      else if (token.type === 'softbreak') text += '\n';
    }
  }
  return text;
}

export function desktopOffsets(markdown, before, selected) {
  if (!selected) return;
  const reference = desktopText(markdown);
  const text = before + selected;
  let offset = 0;
  let startOffset;
  for (let i = 0; i < text.length; i++) {
    // e.g. Desktop retains the ** around some Chinese labels that Reader styles as bold.
    while (reference[offset] !== text[i] && (reference[offset] === '*' || reference[offset] === '_')) offset++;
    if (reference[offset] !== text[i]) return;
    if (i === before.length) startOffset = offset;
    offset++;
  }
  return { startOffset, endOffset: offset };
}

// Browser selections include paragraph breaks. Desktop offsets count only message
// text. Keep both coordinates so a saved quote can be recovered without a DOM Range.
function indexSummary({ messageId, markdown }) {
  let flat = '';
  let searchable = '';
  const offsets = [];
  function append(text) {
    for (const word of text.matchAll(/\S+/gu)) {
      if (searchable) {
        searchable += ' ';
        offsets.push(flat.length + word.index);
      }
      searchable += word[0];
      for (let i = 0; i < word[0].length; i++) offsets.push(flat.length + word.index + i);
    }
    flat += text;
  }

  for (const block of readerMarkdown.parse(markdown, {})) {
    let text = '';
    if (block.type === 'html_block') return;
    if (block.type === 'math_block') text = desktopText(block.content);
    if (block.type === 'code_block' || block.type === 'fence') text = block.content;
    for (const inline of block.children ?? []) {
      if (isHardBreak(inline)) {
        // Like a cell boundary, a line break separates words only in the search text.
        append(text);
        text = '';
        continue;
      }
      if (inline.type === 'html_inline') return;
      if (inline.type === 'math') text += desktopText(inline.content);
      else if (inline.type === 'text' || inline.type === 'code_inline') text += inline.content;
      else if (inline.type === 'softbreak') text += '\n';
    }
    append(text);
  }
  return { messageId, markdown, flat, searchable, offsets };
}

export function restoreAnnotationSources(annotations, messages) {
  const summaries = messages.map(indexSummary);
  if (summaries.some((summary) => !summary)) return annotations;
  return annotations.map((annotation) => {
    if (annotation.source) return annotation;
    const quote = annotation.quote.trim().replace(/\s+/gu, ' ');
    if (!quote) return annotation;
    let source;
    for (const { messageId, markdown, flat, searchable, offsets } of summaries) {
      const index = searchable.indexOf(quote);
      if (index === -1) continue;
      if (source || searchable.indexOf(quote, index + 1) !== -1) return annotation;
      const start = offsets[index];
      const end = offsets[index + quote.length - 1] + 1;
      const range = desktopOffsets(markdown, flat.slice(0, start), flat.slice(start, end));
      if (!range) return annotation;
      source = { messageId, ...range };
    }
    return source ? { ...annotation, source } : annotation;
  });
}
