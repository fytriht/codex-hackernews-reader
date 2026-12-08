import assert from 'node:assert/strict';
import test from 'node:test';
import { onReaderReturn } from '../src/ui/reader-presence.mjs';

test('pull on first visibility and after five minutes away, once per return', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const doc = new EventTarget();
  const win = new EventTarget();
  doc.hidden = true;
  doc.hasFocus = () => false;
  let pulls = 0;
  const visible = (value) => {
    doc.hidden = !value;
    doc.dispatchEvent(new Event('visibilitychange'));
  };
  onReaderReturn(doc, win, () => pulls++);
  assert.equal(pulls, 0);
  visible(true);
  win.dispatchEvent(new Event('focus'));
  assert.equal(pulls, 1);
  t.mock.timers.tick(600_000);
  win.dispatchEvent(new Event('focus'));
  assert.equal(pulls, 1);
  win.dispatchEvent(new Event('blur'));
  t.mock.timers.tick(299_999);
  win.dispatchEvent(new Event('focus'));
  assert.equal(pulls, 1);
  win.dispatchEvent(new Event('blur'));
  t.mock.timers.tick(120_000);
  visible(false);
  t.mock.timers.tick(180_000);
  win.dispatchEvent(new Event('focus'));
  assert.equal(pulls, 1);
  visible(true);
  win.dispatchEvent(new Event('focus'));
  assert.equal(pulls, 2);
});
