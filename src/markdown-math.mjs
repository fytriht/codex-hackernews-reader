// Match before Markdown consumes backslash escapes or interprets TeX subscripts.
function mathInline(state, silent) {
  const { src, pos, posMax } = state;
  const pair = src.slice(pos, pos + 2);
  let close;
  if (pair === '\\[') close = '\\]';
  else if (pair === '\\(') close = '\\)';
  else if (pair === '$$') close = '$$';
  else if (src[pos] === '$' && src[pos - 1] !== '$' && !/\s/.test(src[pos + 1])) close = '$';
  else return false;

  const start = pos + close.length;
  for (let i = start; i < posMax; i++) {
    if (src.startsWith(close, i) && i + close.length <= posMax) {
      if (close === '$' && (/\s/.test(src[i - 1]) || /[\d$]/.test(src[i + 1]))) return false;
      if (!src.slice(start, i).trim()) return false;
      state.pos = i + close.length;
      if (!silent) {
        const token = state.push('math', '', 0);
        token.content = src.slice(pos, state.pos);
        token.markup = close;
      }
      return true;
    }
    if (src[i] === '\\') i++;
    else if (src[i] === '`' || (close === '$' && src[i] === '\n')) return false;
  }
  return false;
}

// Standalone delimiters protect blank lines and leading minus signs from block rules.
function mathBlock(state, start, end, silent) {
  if (state.sCount[start] - state.blkIndent >= 4) return false;
  const line = (i) => state.src.slice(state.bMarks[i] + state.tShift[i], state.eMarks[i]).trimEnd();
  const open = line(start);
  if (open !== '$$' && open !== '\\[') return false;
  const close = open === '$$' ? '$$' : '\\]';
  for (let i = start + 1; i < end; i++) {
    if (state.sCount[i] < state.blkIndent && !state.isEmpty(i)) return false;
    const text = line(i);
    if (text === close) {
      const content = state.getLines(start + 1, i, state.blkIndent, false);
      if (!content.trim()) return false;
      if (silent) return true;
      const token = state.push('math_block', '', 0);
      token.map = [start, i + 1];
      token.content = open + '\n' + content + '\n' + close;
      token.markup = close;
      state.line = i + 1;
      return true;
    }
    if (text.includes(close) || text.startsWith('```') || text.startsWith('~~~')) return false;
  }
  return false;
}

export function markdownMath(md) {
  md.block.ruler.before('fence', 'math_block', mathBlock, { alt: ['paragraph'] });
  md.inline.ruler.before('escape', 'math', mathInline);
  md.renderer.rules.math_block = md.renderer.rules.math = (tokens, index, options, env) => {
    const { content, markup } = tokens[index];
    const source = md.utils.escapeHtml(content);
    if (!env.formulas) return source;
    const id = env.formulas.push({
      source: content,
      tex: content.slice(markup.length, -markup.length),
      displayMode: markup === '$$' || markup === '\\]',
    }) - 1;
    return `<code data-formula="${id}">${source}</code>`;
  };
}
