import assert from 'node:assert/strict';
import test from 'node:test';

const clampKey = (v) => (Number.isFinite(Number(v)) ? Math.max(-12, Math.min(12, Math.round(Number(v) * 2) / 2)) : 0);

test('clampKey clamps semitone offsets to [-12, 12] in 0.5 steps', () => {
  assert.equal(clampKey(0), 0);
  assert.equal(clampKey(0.5), 0.5);
  assert.equal(clampKey(-1.5), -1.5);
  assert.equal(clampKey(5), 5);
  assert.equal(clampKey(-7), -7);
  assert.equal(clampKey(20), 12);
  assert.equal(clampKey(-99), -12);
  assert.equal(clampKey(2.6), 2.5);
  assert.equal(clampKey('bad'), 0);
});
