// What's new after an update: which versions' notes (public/changes.json) the host hasn't seen yet.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// Whether version a (v1.2.3) is newer than b.
export const newer = (a, b) => {
  const [x, y] = [a, b].map((v) => v.replace(/^v/, '').split('.').map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};

// changes is { version: [lines] }, current this version, seen the last one the host said Got it to. Newest first;
// none is [].
export const unseen = (changes, current, seen) => Object.keys(changes)
  .filter((v) => !newer(v, current) && newer(v, seen))
  .sort((a, b) => (newer(a, b) ? -1 : 1))
  .map((version) => ({ version, lines: changes[version] }));

// The record of the last version the host said Got it to: a file with the version in it. null when there's none.
export const readSeen = (file) => { try { return readFileSync(file, 'utf8').trim() || null; } catch { return null; } };
export const writeSeen = (file, version) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, version); };

// What to count as seen when the app starts. With no record, a fresh install (no helper's Python yet) has seen this
// version, so it shows nothing and starts the record. One with the Python came from 0.2.5 or older, the releases with
// no record, and stays so until Got it: updating twice without it still shows both.
export const seenAtStart = (record, hasPython, current) => record ?? (hasPython ? '0.2.5' : current);
