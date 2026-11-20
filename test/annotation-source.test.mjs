import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopOffsets, restoreAnnotationSources } from '../src/annotation-source.mjs';

test('native offsets identify the selected occurrence across Chinese emphasis, blocks and emoji', () => {
  const markdown = '📌 **说明：**背景。\n\n- **目标：**第一次出现。\n- **目标：**第二次出现。';
  const before = '📌 说明：背景。目标：第一次出现。';
  const native = '📌 **说明：**背景。**目标：**第一次出现。**目标：**第二次出现。';
  const startOffset = native.lastIndexOf('目标');
  assert.deepEqual(desktopOffsets(markdown, before, '目标'), { startOffset, endOffset: startOffset + 2 });
  assert.deepEqual(desktopOffsets('A [link](https://example.org)\n\nB', 'A ', 'linkB'), { startOffset: 2, endOffset: 7 });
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
