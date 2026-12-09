import assert from 'node:assert/strict';
import test from 'node:test';

const YT_URL = /(?:https?:\/\/)?(?:(?:www|m|music)\.)?(?:youtube\.com\/(?:watch\?(?:[^#\s]*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([\w-]{11})/i;
const youtubeId = (text) => YT_URL.exec(String(text ?? '').trim())?.[1] ?? null;
const clampKey = (v) => (Number.isFinite(Number(v)) ? Math.max(-12, Math.min(12, Math.round(Number(v) * 2) / 2)) : 0);

test('youtubeId extracts 11-char IDs from common YouTube URL formats', () => {
  assert.equal(youtubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(youtubeId('https://youtu.be/dQw4w9WgXcQ?t=42'), 'dQw4w9WgXcQ');
  assert.equal(youtubeId('https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=abc'), 'dQw4w9WgXcQ');
  assert.equal(youtubeId('https://www.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(youtubeId('https://www.youtube.com/live/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(youtubeId('never gonna give you up'), null);
});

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
