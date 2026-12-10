// Checks the app's side of add-ons (app/addons.mjs) without the app: loading one from a folder, switching it off and
// on, one of its card's buttons run by the helper's Python, and forgetting it.  node test/addons.check.mjs
// With OPENSING_TEST_MARKET=owner/repo it also adds that marketplace and installs and removes its first add-on.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { python } from '../runtime-paths.mjs';
import { addons } from '../app/addons.mjs';

const root = path.join(import.meta.dirname, '..'), data = mkdtempSync(path.join(os.tmpdir(), 'opensing-addons-'));
const handlers = {}, asked = [];
const runPython = (args, input) => new Promise((done) => {
  const p = spawn(python, args, { cwd: root, env: { ...process.env, OPENSING_DATA: data, PYTHONIOENCODING: 'utf-8' } });
  let out = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { out += d; });
  p.on('exit', (code) => done({ ok: code === 0, text: out.trim().split('\n').filter(Boolean).at(-1) ?? '' }));
  p.stdin.end(input ?? '');
});
const example = path.join(root, 'examples/addons/hello');
let folder = example;
addons({ data, root, ipcMain: { handle: (name, fn) => { handlers[name] = fn; } }, mine: (e) => e === 'app', runPython, note: () => {},
  confirm: async (title) => { asked.push(title); return true; }, chooseFolder: async () => folder });
const ask = (name, ...args) => handlers[name]('app', ...args);
const state = () => JSON.parse(readFileSync(path.join(data, 'helper/addons.json'), 'utf8'));

try {
  // The helper's side (helper/addons.py --check), with OpenSing's own add-ons that it tries.
  const own = await runPython(['helper/addons.py', '--check', '--quick']); // --quick: without timing effects, which can fail on a busy computer
  assert.ok(own.ok, `helper/addons.py --check: ${own.text}`);
  assert.deepEqual(await handlers['addons-list']('a stranger'), null, 'only the app’s own window may ask');
  assert.deepEqual(await ask('addons-list'), { here: [], markets: [] });
  folder = root;
  assert.match((await ask('addons-folder')).text, /isn’t an add-on/, 'a folder without addon.json is refused');
  folder = example;
  assert.deepEqual(await ask('addons-folder'), { ok: true });
  const [hello] = (await ask('addons-list')).here;
  assert.deepEqual([hello.name, hello.title, hello.version, hello.folder, hello.off], ['hello', 'Hello', '1.0.0', example, false]);
  assert.deepEqual(await ask('addons-run', 'hello', 'save', { greeting: 'Ciao' }), { ok: true, text: 'Saved.' }, 'a card’s button, run by the helper');
  assert.equal(JSON.parse(readFileSync(path.join(data, 'helper/addon-settings/hello.json'), 'utf8')).greeting, 'Ciao');
  assert.deepEqual(await ask('addons-run', 'hello', 'save', { greeting: '' }), { ok: false, text: 'Type a greeting first.' }, 'its own words when it refuses');
  assert.equal((await ask('addons-run', 'hello', '--help', {})).ok, false, 'an action is a plain word');
  await ask('addons-switch', 'hello', false);
  assert.equal((await ask('addons-list')).here[0].off, true);
  assert.equal((await ask('addons-run', 'hello', 'save', { greeting: 'x' })).ok, false, 'switched off, it does nothing');
  await ask('addons-switch', 'hello', true);
  await ask('addons-remove', 'hello');
  assert.deepEqual(state().local, []);
  assert.ok(existsSync(path.join(example, 'addon.py')), 'forgetting a folder never deletes it');
  for (const bad of ['not a marketplace', 'http://example.com/addons.json', 'https://example.com/nothing-here.json']) {
    assert.equal((await ask('addons-market-add', bad)).ok, false, `${bad} is refused`);
  }
  assert.deepEqual(state().sources, []);

  const market = process.env.OPENSING_TEST_MARKET;
  if (market) {
    assert.deepEqual(await ask('addons-market-add', market), { ok: true });
    const offered = (await ask('addons-list')).markets[0].addons;
    const pick = offered.find((a) => a.name === process.env.OPENSING_TEST_ADDON) ?? offered[0];
    assert.equal((await ask('addons-install', 'someone/else', pick.name)).ok, false, 'only from a marketplace the host added');
    assert.deepEqual(await ask('addons-install', market, pick.name), { ok: true });
    assert.deepEqual(asked.length, 2, 'it asked before adding the marketplace and before installing');
    assert.ok(existsSync(path.join(data, 'helper/addons', pick.name, 'addon.py')));
    assert.deepEqual(state().installed[pick.name], { version: pick.version, source: market });
    assert.equal((await ask('addons-run', pick.name, 'no-such-button', {})).text, 'That add-on can’t do that'.replace('’', "'"), 'the helper loads it');
    await ask('addons-remove', pick.name);
    assert.ok(!existsSync(path.join(data, 'helper/addons', pick.name)) && !state().installed[pick.name]);
    console.log(`installed and removed ${pick.name} ${pick.version} from ${offered.length} offered`);
  }
  // The door for add-ons' ways in: whoever comes through it is from outside, whatever they claim and wherever the
  // connection was made from (here, this very computer).
  const http = await import('node:http');
  const { relay } = await import('../relay.mjs');
  const inner = http.createServer((req, res) => res.end(req.headers['cf-connecting-ip'])).listen(0, '127.0.0.1');
  await new Promise((ok) => inner.once('listening', ok));
  const [door, usual] = await Promise.all([relay({ host: '127.0.0.1', port: 0, inner: inner.address().port, as: 'outside' }), relay({ host: '127.0.0.1', port: 0, inner: inner.address().port })]);
  const seen = (server) => fetch(`http://127.0.0.1:${server.address().port}/`, { headers: { 'CF-Connecting-IP': '127.0.0.1' } }).then((r) => r.text());
  assert.deepEqual([await seen(door), await seen(usual)], ['outside', '127.0.0.1'], 'through the door, never this computer');
  const named = await fetch(`http://127.0.0.1:${door.address().port}/`, { headers: { 'X-OpenSing-Guest': '203.0.113.9 <b>' } }).then((r) => r.text());
  assert.equal(named, 'outside:203.0.113.9b', 'and the add-on may say which guest, to tell them apart');
  const got = (server, page) => fetch(`http://127.0.0.1:${server.address().port}${page}`).then((r) => r.status);
  assert.deepEqual([await got(door, '/admin'), await got(door, '/tv?preview'), await got(door, '/cast.html'), await got(door, '/'), await got(usual, '/admin')], [404, 404, 404, 200, 200], 'the host’s pages aren’t served through the door');
  for (const s of [door, usual, inner]) { s.closeAllConnections(); s.close(); }
  console.log('All add-on checks passed');
} finally {
  rmSync(data, { recursive: true, force: true });
}
