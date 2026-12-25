import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopOffsets, desktopText, readerMarkdown, restoreAnnotationSources } from '../src/annotation-source.mjs';

test('native offsets identify the selected occurrence across Chinese emphasis, blocks and emoji', () => {
  const markdown = '📌 **说明：**背景。\n\n- **目标：**第一次出现。\n- **目标：**第二次出现。';
  const before = '📌 说明：背景。目标：第一次出现。';
  const native = '📌 **说明：**背景。**目标：**第一次出现。**目标：**第二次出现。';
  const startOffset = native.lastIndexOf('目标');
  assert.deepEqual(desktopOffsets(markdown, before, '目标'), { startOffset, endOffset: startOffset + 2 });
  assert.deepEqual(desktopOffsets('A [link](https://example.org)\n\nB', 'A ', 'linkB'), { startOffset: 2, endOffset: 7 });
});

test('table cells contribute their inline text in reading order, without layout characters', () => {
  const markdown = [
    '📌 [原文](https://example.org)  \n讨论',
    '| 组件 | 作用 |\n|---|---|\n| **框架** | `工具` |\n| 推理服务（Inference API） | 运行模型 |',
    '表格后的正文',
  ].join('\n\n');
  const before = '📌 原文讨论组件作用框架工具';
  const quote = '推理服务（Inference API）';
  const desktop = before + quote + '运行模型表格后的正文';
  assert.equal(desktopText(markdown), desktop);
  assert.match(readerMarkdown.render(markdown), /<br>讨论/);
  assert.deepEqual(desktopOffsets(markdown, before, quote), {
    startOffset: before.length, endOffset: before.length + quote.length,
  });
  const notes = [{ quote }, { quote: `工具\n${quote}\t运行模型` }, { quote: '表格后的正文' }, { quote: '原文\n讨论' }];
  const recovered = restoreAnnotationSources(notes, [{ messageId: 'msg', markdown }]);
  for (const [i, { quote }] of notes.entries()) {
    const text = quote.replace(/[\n\t]/g, '');
    const startOffset = desktop.indexOf(text);
    assert.deepEqual(recovered[i].source, { messageId: 'msg', startOffset, endOffset: startOffset + text.length });
  }
});

test('soft line breaks count as text while a table cell’s inline br only separates search terms', () => {
  const markdown = 'A\nB\n\n| C |\n|---|\n| D<br />E |';
  assert.equal(desktopText(markdown), 'A\nBCDE');
  const [note] = restoreAnnotationSources([{ quote: 'D\nE' }], [{ messageId: 'msg', markdown }]);
  assert.deepEqual(note.source, { messageId: 'msg', startOffset: 4, endOffset: 6 });
});

test('a range distinguishes repeated table cells but quote-only recovery stays ambiguous', () => {
  const markdown = '| A | B |\n|---|---|\n| same | same |';
  assert.deepEqual(desktopOffsets(markdown, 'ABsame', 'same'), { startOffset: 6, endOffset: 10 });
  const note = { quote: 'same' };
  assert.deepEqual(restoreAnnotationSources([note], [{ messageId: 'msg', markdown }]), [note]);
});

test('unmappable selections do not get speculative Desktop offsets', () => {
  assert.equal(desktopOffsets('Original text', 'Changed ', 'text'), undefined);
  assert.equal(desktopOffsets('Intro\n\n```js\nlet a;\n```\n\nNext', 'Introlet a;\n', 'Next'), undefined);
});

test('missing sources are restored across Chinese emphasis, links and paragraph boundaries', () => {
  const markdown = '- **自主性目标：**委员会发布了公告。\n\n访问。 [原文转载](https://example.org/)\n\n他的解决办法是在两台开门机上安装控制板。';
  const desktop = '**自主性目标：**委员会发布了公告。访问。 原文转载他的解决办法是在两台开门机上安装控制板。';
  const annotations = [{ quote: '目标：委员', comment: 'test3' }, { quote: '访问。 原文转载\n\n他的解决办法是在两台开门机', comment: 'test' }];
  const recovered = restoreAnnotationSources(annotations, [{ messageId: 'msg_original', markdown }]);
  for (const [i, text] of ['目标：**委员', '访问。 原文转载他的解决办法是在两台开门机'].entries()) {
    const startOffset = desktop.indexOf(text);
    assert.deepEqual(recovered[i], { ...annotations[i], source: { messageId: 'msg_original', startOffset, endOffset: startOffset + text.length } });
  }
});

test('recovery preserves an explicit range and never guesses between duplicate occurrences or messages', () => {
  const note = { quote: 'aa', comment: '' };
  const messages = [{ messageId: 'first', markdown: 'aaa' }, { messageId: 'second', markdown: 'first' }];
  assert.deepEqual(restoreAnnotationSources([note], messages), [note]);
  assert.deepEqual(restoreAnnotationSources([note], messages.map((m) => ({ ...m, markdown: 'aa' }))), [note]);
  const explicit = { ...note, source: { messageId: 'first', startOffset: 1, endOffset: 3 } };
  assert.deepEqual(restoreAnnotationSources([explicit], messages), [explicit]);
});
