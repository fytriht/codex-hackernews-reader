import assert from 'node:assert/strict';
import test from 'node:test';
import katex from 'katex';
import { readerMarkdown, restoreAnnotationSources } from '../src/annotation-source.mjs';
import { previewMarkdown } from '../src/ui/markdown.mjs';
import { buildApp } from '../scripts/build-reader.mjs';

function parse(markdown) {
  const formulas = [];
  readerMarkdown.render(markdown, { formulas });
  return formulas;
}

test('Chinese formulas keep backslashes, subscripts and matrix rows intact', () => {
  const fraction = String.raw`吞吐量=\frac{人工审核能力}{1-自动合并比例}`;
  const matrix = String.raw`\begin{matrix}a&b\\c&d\end{matrix}`;
  const markdown = String.raw`中文$x_i^2$与\(\sum_{i=1}^n x_i\)

\[ ${fraction} \]

$$
${matrix}
$$`;
  const formulas = parse(markdown);
  assert.deepEqual(formulas.map(({ displayMode }) => displayMode), [false, false, true, true]);
  assert.deepEqual(formulas.map(({ tex }) => tex.trim()), ['x_i^2', '\\sum_{i=1}^n x_i', fraction, matrix]);
  assert.match(katex.renderToString(formulas[2].tex, { strict: 'ignore' }), /<mfrac>.*人工审核能力.*自动合并比例/);
});

test('multiline display math keeps blank lines and subtraction inside the formula', () => {
  for (const source of ['$$\na\n- b\n\n+ c\n$$', '\\[\na\n- b\n\n+ c\n\\]']) {
    assert.deepEqual(parse('公式\n' + source + '\n结束'), [{ source, tex: '\na\n- b\n\n+ c\n', displayMode: true }]);
  }
});

test('code, prices, escaped dollars and ordinary brackets stay literal', () => {
  assert.deepEqual(parse('Pay $5 or $10. [a] \\$20.00 `$x$`\n\n```tex\n\\[x\\]\n```'), []);
  assert.deepEqual(parse('从 $5 到 $10，再看 $a+b$').map(({ tex }) => tex), ['a+b']);
});

test('streaming waits for real closing delimiters and matches historical messages', () => {
  for (const source of ['$x_i$', '$$x_i$$', '\\(x_i\\)', '\\[x_i\\]']) {
    for (let i = 1; i < source.length; i++) assert.deepEqual(parse(previewMarkdown(source.slice(0, i))), []);
    assert.equal(parse(source).length, 1);
    assert.deepEqual(parse(previewMarkdown(source)), parse(source));
  }
});

test('recovering a quote after math counts the Desktop text once', () => {
  const markdown = '前文\\[x^2\\]后文';
  const [note] = restoreAnnotationSources([{ quote: '后文' }], [{ messageId: 'msg', markdown }]);
  assert.deepEqual(note.source, { messageId: 'msg', startOffset: 7, endOffset: 9 });
});

test('reader embeds the math fonts without external font requests', async () => {
  const html = await buildApp('reader');
  assert.match(html, /url\(data:font\/woff2;base64,/);
  assert.doesNotMatch(html, /url\(fonts\/KaTeX/);
});
