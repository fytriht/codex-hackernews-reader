import assert from 'node:assert/strict';
import test from 'node:test';
import { markerPoint } from '../src/ui/annotation-markers.mjs';

test('markers follow the selected line and stay inside the reading column', () => {
  assert.deepEqual(markerPoint(135, 48, 700, []), { left: 135, top: 48 });
  assert.equal(markerPoint(-5, 48, 320, []).left, 12.5);
  assert.equal(markerPoint(340, 48, 320, []).left, 307.5);
});

test('repeated and adjacent selections have separate click targets even on narrow screens', () => {
  const placed = [];
  for (const [x, y] of [[98, 40], [98, 40], [99, 40], [97, 41], [99, 42], [94, 65]]) {
    const point = markerPoint(x, y, 100, placed);
    assert.ok(point.left >= 12.5 && point.left <= 87.5);
    for (const previous of placed) {
      assert.ok(Math.abs(point.left - previous.left) >= 25 || Math.abs(point.top - previous.top) >= 25);
    }
    placed.push(point);
  }
});
