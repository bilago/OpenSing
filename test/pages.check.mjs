// Tests admin, TV and phone together in headless Chrome, against a copy of the app on port 8798, so a running
// OpenSing isn't touched. Run: npm run pages. Windows only for now (Chrome's path and taskkill).
// It needs the song library saved in helper/work/state-before-admin-2026-11-30 (not in git: it holds songs).
// Screenshots go to helper/.tmp/pages-shots.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, rmSync, cpSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAIN = path.resolve(fileURLToPath(import.meta.url), '../..');
const tmp = path.join(MAIN, 'helper/.tmp');
const root = path.join(tmp, 'pages-app'), shots = path.join(tmp, 'pages-shots');
rmSync(root, { recursive: true, force: true });
for (const f of ['src', 'public', 'migrations', 'wrangler.jsonc', 'package.json']) cpSync(path.join(MAIN, f), path.join(root, f), { recursive: true });
writeFileSync(path.join(root, '.dev.vars'), `HOST_KEY=${randomBytes(16).toString('hex')}
`);
process.chdir(root);
mkdirSync(shots, { recursive: true });
const stateDir = path.join(tmp, 'pages-state'), profile = path.join(tmp, 'pages-chrome');
const BASE = 'http://127.0.0.1:8798';
const KEY = readFileSync('.dev.vars', 'utf8').match(/^HOST_KEY=(.+)$/m)[1].trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kill = (p) => {
  if (process.platform !== 'win32') return p.kill();
  try { execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* gone */ }
};
for (const d of [stateDir, profile]) rmSync(d, { recursive: true, force: true });
cpSync(path.join(MAIN, 'helper/work/state-before-admin-2026-11-30'), stateDir, { recursive: true });

const dev = spawn(process.execPath, [path.join(MAIN, 'node_modules/wrangler/bin/wrangler.js'), 'dev', '--var', 'BREAK_SECONDS:20', '--ip', '127.0.0.1', '--port', '8798', '--inspector-port', '9240', '--persist-to', stateDir], { stdio: 'ignore' });
const chrome = spawn(process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless=new', '--mute-audio', '--remote-debugging-port=9333', `--user-data-dir=${profile}`, '--no-first-run', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', 'about:blank'], { stdio: 'ignore' });

const problems = [];
async function page(url, width, height, mobile = false) {
  const t = await (await fetch(`http://127.0.0.1:9333/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' })).json();
  return attach(t.webSocketDebuggerUrl, url, width, height, mobile);
}
async function attach(wsUrl, url, width, height, mobile) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r) => { ws.onopen = r; });
  let id = 0;
  const waiting = {};
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id) { waiting[m.id]?.(m); delete waiting[m.id]; }
    if (m.method === 'Runtime.exceptionThrown') problems.push(`${url}: ${m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text}`);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') problems.push(`${url}: ${m.params.args.map((a) => a.value).join(' ')}`);
  };
  const cdp = (method, params = {}) => new Promise((r) => { waiting[++id] = r; ws.send(JSON.stringify({ id, method, params })); });
  await cdp('Runtime.enable');
  await cdp('Page.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
  if (url) await cdp('Page.navigate', { url });
  const p = {
    cdp,
    async js(expression) {
      const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.result.exceptionDetails) throw new Error(`${expression}: ${r.result.exceptionDetails.exception?.description}`);
      return r.result.result.value;
    },
    async until(expression, ms = 10000) {
      for (let i = 0; i < ms / 100; i++) {
        try { if (await p.js(expression)) return; } catch { /* loading */ }
        await sleep(100);
      }
      throw new Error(`timed out: ${expression}`);
    },
    async click(find) { // a real click, which counts as a user action
      const b = await p.js(`(() => { const e = ${find}; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      for (const type of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, ...b, button: 'left', clickCount: 1 });
    },
    async type(sel, text) {
      await cdp('Page.bringToFront');
      const before = await p.js(`document.querySelector('${sel}').focus(); document.querySelector('${sel}').value`);
      await cdp('Input.insertText', { text });
      // Headless Chrome on a Mac sometimes drops typing for a page that isn't focused: then put the text in directly.
      if (await p.js(`document.querySelector('${sel}').value`) === before) {
        await p.js(`(() => { const e = document.querySelector('${sel}'); e.value += ${JSON.stringify(text)}; e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      }
    },
    async shot(name) {
      await cdp('Page.bringToFront');
      const r = await cdp('Page.captureScreenshot', { format: 'png' });
      writeFileSync(path.join(shots, `${name}.png`), Buffer.from(r.result.data, 'base64'));
    },
    text: (idName) => p.js(`document.getElementById('${idName}').textContent`),
    overflow: () => p.js(`document.documentElement.scrollWidth - document.documentElement.clientWidth`),
  };
  return p;
}
const SITE_SONGS = [
  { id: 'siteSong001', title: 'Total Eclipse of the Fridge', artist: 'Bonnie Tyrant', duration: 421 },
  { id: 'siteSong002', title: 'Wannabe Asleep by Ten', artist: 'The Spice Rack', duration: 173 },
  { id: 'siteSong003', title: 'Sweet Caroline’s Lasagne', artist: 'Neil Dishwasher', duration: 203 },
  { id: 'siteSong004', title: 'Don’t Stop Me Now, I’m Microwaving', artist: 'The Queues', duration: 209 },
];
const SITE_QR = 'https://www.youtube.com/watch?v=oHg5SJYRHA0';
const SITE_LINES = ['I opened up the fridge at three a.m.', 'and all I found was a banana', 'so sing it louder, sing it with your friends', 'we’re never going home again'];
const tab = (p, name) => p.click(`document.getElementById('tab-${name}')`);
const btn = (label) => `[...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.textContent).startsWith(${JSON.stringify(label)}))`;

let failed = false;
try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${BASE}/api/songs`, { headers: { Authorization: `Bearer ${KEY}` } })).ok && (await fetch('http://127.0.0.1:9333/json/version')).ok) break; } catch { /* starting */ }
    if (i > 60) throw new Error('did not start');
    await sleep(500);
  }
  const respect = (await (await fetch(`${BASE}/api/songs`, { headers: { Authorization: `Bearer ${KEY}` } })).json()).find((s) => s.title === 'Respect');
  // A stand-in helper, so nothing is really made.
  const helper = new WebSocket(`${BASE.replace('http', 'ws')}/api/party`);
  await new Promise((r) => { helper.onopen = r; });
  helper.send(JSON.stringify({ type: 'hello', role: 'helper', key: KEY, busy: null, search: 'on',
    request: [{ name: 'extras.note', label: 'A note for the host', placeholder: 'Anything to say?' }], colours: [{ name: 'Hot pink', c: '#ff4fa3', deep: '#3a0a22', pale: '#ffe6f2' }],
    queue: [{ id: 'hello', label: 'Vote' }], hostButtons: [{ id: 'hello', label: 'Star' }],
    host: [{ id: 'hello', title: 'Announce', note: 'Tell everyone something.', fields: [{ name: 'say', label: 'What to say' }], actions: [{ name: 'go', label: 'Announce', primary: true }] },
      ...['two', 'three', 'four'].map((id) => ({ id, title: `Card ${id}`, note: 'Another add-on’s card, to crowd the page.', fields: [{ name: 'a', label: 'A' }], actions: [{ name: 'on', label: 'Switch on', primary: true }, { name: 'off', label: 'Switch off' }] }))],
    guest: [{ id: 'vote', title: 'Cheer', note: 'Cheer for whoever is singing.', fields: [{ name: 'for', label: 'Who for', placeholder: 'A name' }], actions: [{ name: 'cheer', label: 'Cheer', primary: true }] },
      ...['two', 'three'].map((id) => ({ id, title: `More ${id}`, note: 'Another add-on’s card.', fields: [], actions: [{ name: 'go', label: 'Go', primary: true }] }))],
    addons: { hello: { title: 'Hello', version: '1.0.0', error: '', look: true, note: 'An example.', adds: ['the effect Tremolo', 'XYZ files (.xyz)'],
      fields: [{ name: 'greeting', label: 'Greeting' }, { name: 'mode', label: 'Mode', kind: 'choice', options: ['one', { value: 'two', label: 'Two' }] },
        { name: 'loud', label: 'Loud', kind: 'switch' }, { name: 'speed', label: 'Speed', kind: 'slider', min: 1, max: 12 }, { name: 'byhand', label: 'By hand', advanced: true }],
      guide: 'https://example.com/guide', steps: ['First this.', 'Then that.'], actions: [{ name: 'save', label: 'Save', primary: true }, { name: 'manual', label: 'Do it by hand', advanced: true }], status: { text: 'It says: <b>Hello</b>', values: { mode: 'two', speed: 5 } } },
      // One being built, loaded from a folder: the helper sends its own log lines and how long each part last took.
      'banana-welcome': { title: 'Banana welcome', version: '1.0.0', error: '', adds: [], log: ['20:01:02 Peeled <b>one</b>', '20:01:03 queue_changed failed: TypeError()'],
        took: { singer_joined: 0.002, queue_changed: 0.013 } } } }));
  helper.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === 'files') helper.send(JSON.stringify({ type: 'files', rid: m.rid, q: m.q, items: m.q === 'zombie' ? [{ id: 'fAbCdEfGhIj', title: 'Zombie', artist: 'The Cranberries', duration: 306 }] : m.q === 'the' ? SITE_SONGS : [] }));
    if (m.type === 'job') helper.send(JSON.stringify({ type: 'progress', id: m.id, step: 'Removing the lead vocal' }));
    if (m.type === 'search') helper.send(JSON.stringify({ type: 'results', rid: m.rid, items: [...(m.q === 'respect' ? [respect] : []), { id: 'aaaaaaaaaaa', title: 'A New Song With Quite A Long Name', artist: 'Somebody', duration: 201 }, { id: 'bbbbbbbbbbb', title: 'Another', artist: 'Singer', duration: 99 }] }));
  };

  const admin = await page(`${BASE}/admin#key=${KEY}&join=127.0.0.1:8798`, 1440, 900);
  // The cast tab follows the TV: a retry that worked from another tab replaces an old error, and a stop brings the button back.
  const cast = await page(`${BASE}/cast#key=${KEY}&join=127.0.0.1:8798`, 900, 600);
  await cast.until(`!document.getElementById('go').hidden`);
  const tvCast = new WebSocket(`${BASE.replace('http', 'ws')}/api/party`);
  await new Promise((r) => { tvCast.onopen = r; });
  tvCast.send(JSON.stringify({ type: 'hello', role: 'screen', key: KEY, cast: true }));
  await cast.until(`document.getElementById('go').hidden && document.getElementById('status').textContent.startsWith('The TV is showing')`);
  tvCast.close();
  await cast.until(`!document.getElementById('go').hidden && document.getElementById('status').textContent.startsWith('The cast stopped')`);
  await cast.cdp('Page.close');
  await admin.until(`document.querySelectorAll('#songs li').length === 5`);
  assert.equal(await admin.js('location.hash'), '', 'the key leaves the address');
  // The saved party may still have a current song. Finish it.
  if (!(await admin.js(`document.getElementById('next').disabled`))) await admin.click(`document.getElementById('next')`);
  await admin.until(`document.getElementById('singer').textContent === 'Nobody is singing'`);
  assert.equal(await admin.js(`document.getElementById('tvState').getAttribute('aria-label')`), 'No TV open');
  await admin.shot('admin-empty');
  // Lyrics timing moves a step at a time, with minus and plus.
  await admin.click(`document.querySelector('[data-step="sync"][data-by="1"]')`);
  await admin.until(`document.getElementById('syncOut').textContent === '+25 ms'`);
  await admin.shot('admin-steps');
  await admin.click(`document.querySelector('[data-step="sync"][data-by="-1"]')`);
  await admin.until(`document.getElementById('syncOut').textContent === '0 ms' && document.querySelector('[data-step="screenDelay"][data-by="-1"]').disabled`);
  // Settings open from the gear in place of the tabs, and Escape goes back.
  await admin.click(`document.getElementById('gear')`);
  await admin.until(`!document.getElementById('settingsPanel').hidden && document.getElementById('livePanel').hidden`);
  assert.match(await admin.text('version'), /^OpenSing \d+\.\d+\.\d+$/);
  await admin.shot('admin-settings');
  // The three cards on the first row are the same height, at every width. The secret stays hidden until the version
  // has been clicked 16 times. Add-ons have their own section at the end.
  const cardTops = () => admin.js(`[...document.querySelectorAll('#settingsPanel .card:not([hidden])')].map((c) => { const r = c.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.height)]; })`);
  assert.equal(await admin.js(`document.getElementById('secretHide').hidden`), true, 'the secret is hidden');
  const rowText = await admin.js(`document.querySelector('#addonList details.addon').textContent`);
  for (const part of ['Hello', '1.0.0', 'An example.', 'It adds: the effect Tremolo, XYZ files (.xyz).', 'It says: <b>Hello</b>']) assert.ok(rowText.includes(part), `the add-on the helper loaded has a row in the Add-ons tab, drawn from what it says, as text: ${part}`);
  await admin.js(`for (let i = 0; i < 16; i++) document.getElementById('version').click(); 1`);
  await admin.until(`!document.getElementById('secretHide').hidden`);
  assert.equal(await admin.text('tickle'), 'Fine, fine! Look in Add-ons.');
  assert.ok(await admin.js(`document.querySelectorAll('.banana').length`) > 0, 'bananas rain');
  await sleep(1200);
  await admin.shot('admin-bananas');
  for (const [w, h] of [[2560, 1300], [1269, 800], [1440, 900]]) {
    await admin.cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await sleep(300);
    const [making, folder, phone] = await cardTops();
    assert.ok(making[1] === folder[1] && folder[1] === phone[1] && making[2] === folder[2], `the cards line up in one row at ${w}px: ${JSON.stringify([making, folder, phone])}`);
    await admin.shot(`admin-settings-${w}`);
  }
  // Hide it again locks the secret for the whole party; the later checks need it unlocked, so it's unlocked again.
  await admin.js(`document.getElementById('secretHide').click(); 1`); // it is in the Add-ons tab
  await admin.until(`document.getElementById('secretHide').hidden`);
  await admin.js(`for (let i = 0; i < 16; i++) document.getElementById('version').click(); 1`);
  await admin.until(`!document.getElementById('secretHide').hidden`);
  await admin.js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); 1`);
  await admin.until(`document.getElementById('settingsPanel').hidden && !document.getElementById('livePanel').hidden`);

  // Add song searches the music folder as you type, once one is chosen.
  await admin.click(`document.getElementById('openFind')`);
  await admin.until(`document.getElementById('find').open && document.querySelector('#files li')?.textContent.includes('Choose the folder with your music')`);
  const host = new WebSocket(`${BASE.replace('http', 'ws')}/api/party`);
  await new Promise((r) => { host.onopen = r; });
  host.send(JSON.stringify({ type: 'hello', role: 'admin', key: KEY }));
  host.send(JSON.stringify({ type: 'set', folder: 'C:/Music' }));
  await admin.type('#q', 'zombie');
  await admin.until(`document.querySelectorAll('#files li').length === 1 && document.querySelector('#files li').textContent.includes('The Cranberries')`);
  await admin.shot('admin-music-folder');
  // The picture for the site's first card (site/img/folder.jpg): the same window with the secret locked, and made-up songs.
  host.send(JSON.stringify({ type: 'set', banana: false }));
  await admin.until(`document.getElementById('bananaState').hidden`);
  await admin.js(`document.getElementById('q').value = 'the'; document.getElementById('q').dispatchEvent(new Event('input')); 1`);
  await admin.until(`document.querySelectorAll('#files li').length === 4`);
  await sleep(4000); // the falling bananas have gone
  await admin.shot('site-folder');
  host.send(JSON.stringify({ type: 'set', banana: true }));
  await admin.until(`!document.getElementById('bananaState').hidden`);
  host.send(JSON.stringify({ type: 'set', folder: '' }));
  host.close();
  await admin.js(`document.getElementById('q').value = ''; document.getElementById('q').dispatchEvent(new Event('input')); document.getElementById('find').close(); 1`);

  // Open the TV from admin. It gets the key without it being in the address.
  await admin.click(`document.getElementById('controlsBtn')`); // the windows the host can open are in the Controls menu
  await admin.until(`document.getElementById('controlsMenu').matches(':popover-open')`);
  await admin.shot('admin-controls');
  await admin.click(`document.getElementById('openTv')`);
  await admin.until(`!document.getElementById('controlsMenu').matches(':popover-open')`); // and it closes after the choice
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    target = (await (await fetch('http://127.0.0.1:9333/json')).json()).find((t) => t.url === `${BASE}/tv`);
    await sleep(100);
  }
  assert.ok(target, 'the TV window opened');
  const tv = await attach(target.webSocketDebuggerUrl, '', 1920, 1080, false);
  // The TV needs no click. The sound turned on with the first click in admin, and plays from admin.
  await admin.until(`document.getElementById('tvState').getAttribute('aria-label') === 'TV open'`);
  assert.equal(await tv.js(`document.getElementById('unlock').hidden`), true, 'the TV has the key');
  assert.equal(await admin.js(`document.getElementById('soundState').getAttribute('aria-label')`), 'Sound on, from this computer');
  assert.equal(await admin.js(`document.getElementById('soundHere').hidden`), true);
  await sleep(500);
  await tv.shot('tv-empty');

  // A guest scans the TV's QR code, which carries the session's code, then joins and adds a song.
  await admin.until(`!!document.getElementById('code').textContent`);
  const CODE = await admin.js(`document.getElementById('code').textContent`);
  assert.equal(await tv.js(`document.getElementById('joinCode').textContent`), `Code ${CODE}`, 'the TV shows the code');
  // A wrong code says so and goes back to the join screen. The song list isn't loaded until the phone is let in,
  // so its error can't hide the reason.
  const stranger = await page(`${BASE}/#code=WRONG1`, 390, 844, true);
  await stranger.until(`document.getElementById('name')`);
  await stranger.type('#name', 'Zed');
  await stranger.click(btn('Join the party'));
  await stranger.until(`document.getElementById('status').textContent.includes('isn’t right')`);
  await sleep(1500);
  assert.match(await stranger.js(`document.getElementById('status').textContent`), /isn’t right/, 'the reason stays');
  assert.equal(await stranger.js(`document.getElementById('join').hidden`), false, 'back on the join screen');
  // The pages share storage, admin's host key included, so remove only what this phone saved.
  await stranger.js(`for (const k of ['name', 'code', 'colour']) localStorage.removeItem(k)`);
  const phone = await page(`${BASE}/#code=${CODE}`, 390, 844, true);
  await phone.until(`document.getElementById('name')`);
  await sleep(300);
  await phone.cdp('Page.bringToFront');
  await phone.type('#name', 'Ann');
  // Choosing a colour changes the page straight away.
  const look = () => phone.js(`getComputedStyle(document.documentElement).getPropertyValue('--gel').trim()`);
  await phone.click(`document.querySelector('#join [aria-label="Pink"]')`);
  assert.equal(await look(), '#f28bc0');
  await phone.shot('phone-join');
  await phone.click(`document.querySelector('#join [aria-label="Coral"]')`);
  assert.equal(await look(), '#ff8463');
  assert.equal(await phone.js(`document.getElementById('code').value`), CODE, 'scanning fills in the code');
  assert.equal(await phone.js('location.hash'), '', 'and takes it out of the address');
  await phone.click(btn('Join the party'));
  await phone.until(`document.querySelectorAll('#songs li').length === 5`);
  await phone.shot('phone-songs');
  await phone.click(btn('Add: Respect'));
  // Their own name and colour are already filled in, so it only takes one more tap. The keyboard stays closed.
  const sheet = () => phone.js(`(() => { const f = document.getElementById('askForm').elements; return [document.getElementById('ask').open, f.who.value, f.colour.value, document.activeElement.id].join(); })()`);
  assert.equal(await sheet(), 'true,Ann,0,askGo');
  await phone.shot('phone-ask');
  await phone.click(`document.getElementById('askGo')`);
  await admin.until(`document.querySelectorAll('#queue button').length === 3`); // Top, Remove, and the stand-in add-on's Star

  // The host adds songs for people without phones, by typing part of a name.
  await admin.cdp('Page.bringToFront');
  const key = async (key, code, windowsVirtualKeyCode, modifiers) => {
    const text = key === 'Enter' ? '\r' : undefined;
    await admin.cdp('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode, modifiers, text });
    await admin.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode, modifiers });
  };
  for (const [who, song, search] of [['Nonna', 'Un nuovo bacio', 'bacio dalessio'], ['Marco', 'Bohemian Rhapsody', 'bohemian']]) {
    await key(...(who === 'Nonna' ? ['k', 'KeyK', 75, 2] : ['/', 'Slash', 191, 0])); // both shortcuts
    await admin.until(`document.getElementById('find').open && document.activeElement.id === 'q'`);
    assert.equal(await admin.js(`document.getElementById('q').value`), '', 'the search starts empty');
    assert.equal(await admin.text('hits'), 'Type to search your saved songs.');
    await admin.cdp('Input.insertText', { text: search });
    assert.equal(await admin.js(`document.querySelectorAll('#hits li button').length`), 1, `search finds ${song}`);
    assert.equal(await admin.js(`document.querySelectorAll('#songs li').length`), 5, 'the list behind it stays');
    assert.equal(await admin.text('go'), `Search externally for “${search}”`);
    if (who === 'Nonna') await admin.click(`document.querySelector('#hits button')`);
    else await key('Enter', 'Enter', 13, 0); // Enter chooses the first song
    await admin.until(`document.getElementById('ask').open && document.activeElement.id === 'askName'`);
    await admin.cdp('Input.insertText', { text: who });
    await key('Enter', 'Enter', 13, 0);
    await admin.until(`!document.getElementById('find').open && !document.getElementById('ask').open && document.getElementById('queue').textContent.includes('${who}')`);
  }
  await tab(admin, 'live');
  // The Sound tab: where the song plays, and the microphones, off until the host turns them on.
  await tab(admin, 'voice');
  assert.ok(await admin.js(`!!document.querySelector('#voicePanel #out [data-out="tv"]') && !!document.getElementById('voiceAdvice').textContent`), 'the Sound tab');
  await admin.js(`document.getElementById('micsMix').hidden = false; document.querySelector('#micRow1 details').open = true; 1`);
  await admin.shot('admin-voice');
  await admin.js(`document.getElementById('micsMix').hidden = true; 1`);
  await tab(admin, 'live');
  // Drag Marco's card up one place.
  await admin.js(`document.getElementById('queue').scrollIntoView({ block: 'center' })`);
  const row = (i) => admin.js(`(() => { const b = document.querySelectorAll('#queue li')[${i}].getBoundingClientRect(); return { x: b.x + 200, y: b.y + b.height / 2, top: b.y }; })()`);
  assert.ok((await admin.js(`document.querySelectorAll('#queue li')[2].textContent`)).includes('Marco'));
  const [from, to] = [await row(2), await row(1)];
  await admin.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', clickCount: 1 });
  for (let y = from.y; y > to.top + 5; y -= 10) await admin.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y, button: 'left', buttons: 1 });
  await admin.shot('admin-drag');
  await admin.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: from.x, y: to.top + 5, button: 'left', clickCount: 1 });
  await admin.until(`document.querySelectorAll('#queue li')[1].textContent.includes('Marco') && !document.querySelector('#queue .dragging')`);
  await sleep(300);
  assert.ok((await admin.js(`document.querySelectorAll('#queue li')[1].textContent`)).includes('Marco'), 'the server kept the dragged order');
  // The keyboard moves it too, and focus follows the card.
  await admin.js(`document.querySelectorAll('#queue li')[1].focus()`);
  const altKey = (k, code) => ['rawKeyDown', 'keyUp'].reduce((p, type) => p.then(() => admin.cdp('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: code, modifiers: 1 })), Promise.resolve());
  await altKey('ArrowDown', 40);
  await admin.until(`document.querySelectorAll('#queue li')[2].textContent.includes('Marco') && document.activeElement.textContent.includes('Marco')`);
  await altKey('ArrowUp', 38);
  await admin.until(`document.querySelectorAll('#queue li')[1].textContent.includes('Marco') && document.activeElement.textContent.includes('Marco')`);

  // Play, pause, resume, restart.
  await admin.click(`document.getElementById('play')`);
  await tv.until(`document.getElementById('singer').textContent === 'Ann'`);
  await admin.until(`document.getElementById('phase').textContent === 'Playing'`, 15000);
  assert.equal(await admin.js(`document.getElementById('bvoxBox').hidden`), true, 'an older song has no backing vocals slider');
  await sleep(1500);
  const clock = async () => Number((await admin.text('clock')).match(/^(\d+):(\d+)/)?.slice(1).reduce((a, b) => a * 60 + +b, 0));
  const t1 = await clock();
  await sleep(3000);
  assert.ok((await clock()) - t1 >= 2, 'the clock moves');
  await admin.click(`document.getElementById('play')`);
  await admin.until(`document.getElementById('phase').textContent === 'Paused'`);
  await tv.until(`document.getElementById('count').textContent === 'Paused'`);
  const t2 = await clock();
  await sleep(1500);
  assert.equal(await clock(), t2, 'the clock stops when paused');
  await admin.click(`document.getElementById('play')`);
  await admin.until(`document.getElementById('phase').textContent === 'Playing'`);
  await tv.until(`document.querySelector('#lyrics .current .w')`, 30000);
  await sleep(2500);
  await tv.shot('tv-singing');
  // The admin preview is the TV page, silent, showing the same singer and lyrics.
  await admin.cdp('Page.bringToFront');
  const pv = `document.querySelector('#screen iframe').contentDocument`;
  await admin.until(`${pv}.getElementById('singer').textContent === 'Ann' && ${pv}.querySelector('#lyrics .current .w')`, 15000);
  assert.equal(await admin.js(`${pv}.getElementById('full').checkVisibility()`), false, 'the preview has no buttons');
  assert.equal(await admin.js(`document.getElementById('tvState').getAttribute('aria-label')`), 'TV open', 'the preview is not counted as a TV');
  await admin.shot('admin-playing');
  await admin.click(`document.getElementById('zoom')`);
  await sleep(400);
  const big = await admin.js(`(() => { const r = document.getElementById('screen').getBoundingClientRect(); return { w: r.width, inside: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight }; })()`);
  assert.ok(big.w > 1000 && big.inside, `the preview expands: ${JSON.stringify(big)}`);
  const shut = await admin.js(`(() => { const s = document.getElementById('screen').getBoundingClientRect(), b = document.getElementById('zoom').getBoundingClientRect(); return { right: Math.abs(s.right - b.right), below: b.top - s.bottom, onScreen: b.bottom <= innerHeight }; })()`);
  assert.ok(shut.right < 8 && shut.below > 0 && shut.onScreen, `Close preview is under its bottom right: ${JSON.stringify(shut)}`);
  await admin.shot('admin-zoom');
  await admin.cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await admin.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await admin.until(`!document.body.classList.contains('zoom')`);
  assert.equal(await tv.overflow(), 0);
  // Two quick clicks must end up playing.
  await admin.js(`document.getElementById('play').click()`);
  await tv.until(`document.getElementById('count').textContent === 'Paused'`);
  await admin.until(`document.getElementById('play').textContent === 'Play'`);
  await admin.js(`document.getElementById('play').click()`);
  await admin.until(`document.getElementById('phase').textContent === 'Playing'`);
  await admin.click(`document.getElementById('restart')`);
  await admin.until(`document.getElementById('phase').textContent === 'Getting ready'`);
  await admin.until(`document.getElementById('phase').textContent === 'Playing'`, 15000);
  assert.ok((await clock()) <= 2, 'starts again from the beginning');

  // Settings, requests and songs to make.
  await admin.js(`(() => { const r = document.getElementById('volume'); r.value = 60; r.oninput(); })()`);
  await tab(admin, 'live');
  await admin.click(btn('Ask me first'));
  await phone.click(`document.getElementById('tabAdd')`);
  await phone.until(`!document.getElementById('viewAdd').hidden`);
  await phone.click(btn('Add: I Want It That Way'));
  await phone.until(`document.getElementById('askGo').textContent === 'Ask the host'`); // the setting may still be on its way
  await phone.click(`document.getElementById('askGo')`);
  await admin.until(`document.querySelectorAll('#pending li').length === 1`);
  await phone.until(`document.getElementById('queue').textContent.includes('Waiting for the host')`);
  await phone.shot('phone-queue');
  await sleep(1600);
  // Nothing saved matches, so the external search is the main choice. Its messages appear in the search window.
  await admin.cdp('Page.bringToFront');
  await admin.click(`document.getElementById('openFind')`);
  await admin.until(`document.activeElement.id === 'q'`);
  await admin.cdp('Input.insertText', { text: 'new song' });
  assert.equal(await admin.text('hits'), 'No saved songs match.');
  assert.equal(await admin.js(`document.getElementById('go').className`), 'primary');
  await admin.shot('admin-none');
  await admin.click(`document.getElementById('go')`);
  await admin.until(`document.querySelectorAll('#results li').length === 2`);
  assert.equal(await admin.text('foundTitle'), 'Found externally');
  await admin.shot('admin-banana-tree');
  await admin.click(btn('Save for later: A New'));
  await admin.until(`document.getElementById('status').closest('dialog')?.id === 'find' && document.getElementById('status').textContent.includes('will be made')`);
  await admin.click(btn('Save for later: Another'));
  await admin.until(`document.querySelectorAll('#makingNow li, #wishes li:not(.note)').length === 2`);
  // Changing the search clears the external results. Space types a space here, and doesn't pause the song.
  await admin.type('#q', 's');
  await admin.until(`document.getElementById('found').hidden && !document.querySelector('#results li')`);
  await admin.click(`document.getElementById('closeFind')`);
  await admin.until(`!document.getElementById('find').open && !document.getElementById('status').closest('dialog')`);
  // The Making box shows the song being made, its step and how long it's taken, and opens to show the rest.
  await admin.until(`!document.getElementById('making').hidden && document.getElementById('makingNow').textContent.includes('Removing the lead vocal')`);
  await admin.until(`/^0:[0-9][0-9]$/.test(document.querySelector('#makingNow .run span').textContent)`);
  assert.equal(await admin.text('makingMore'), '1 more');
  await admin.shot('admin-busy');
  await admin.click(`document.getElementById('makingMore')`);
  await admin.until(`!document.getElementById('makingAll').hidden && document.querySelectorAll('#wishes li').length === 1`);
  await admin.shot('admin-making');
  await admin.click(`document.getElementById('makingMore')`);
  assert.equal(await admin.overflow(), 0);
  await admin.click(btn('Accept: Ann'));
  await admin.until(`document.querySelectorAll('#queue li').length === 3 && !document.querySelectorAll('#pending li').length`);

  assert.equal(await tv.js(`document.getElementById('guide').getBoundingClientRect().width`), 0, 'no duet colours in a solo song');
  // During a song, the TV shows its title at the bottom right and nothing about the next songs.
  assert.equal(await tv.js(`document.getElementById('warm').hidden`), true, 'no next songs during a song');
  const title = await tv.js(`(() => { const s = document.getElementById('song'), r = document.createRange(); r.selectNodeContents(s); const b = r.getBoundingClientRect(); return { text: s.textContent, right: innerWidth - b.right, bottom: innerHeight - b.bottom, left: b.left, top: b.top }; })()`);
  assert.equal(title.text, 'Respect, Aretha Franklin');
  assert.ok(title.right < 80 && title.bottom < 60 && title.left > 960 && title.top > 900, `title is bottom right: ${JSON.stringify(title)}`);
  assert.equal(await tv.text('singer'), 'Ann');
  const box = await tv.js(`(() => { const a = document.getElementById('singer').getBoundingClientRect(), b = document.getElementById('song').getBoundingClientRect(), l = document.getElementById('stage').getBoundingClientRect(); return { above: b.top - a.bottom, right: innerWidth - a.right, clear: a.top - l.bottom }; })()`);
  assert.ok(box.above > 8 && box.right < 90 && box.clear >= 0, `name box: ${JSON.stringify(box)}`);
  // The small OpenSing box is at the bottom left. While singing, the corner has only Join above the QR code, and both
  // stay above the second lyric line.
  const brand = await tv.js(`(() => { const r = (q) => document.querySelector(q).getBoundingClientRect(), l = r('#logo'), n = r('#singer'); return { text: document.getElementById('logo').textContent, left: l.left, bottom: innerHeight - l.bottom, smaller: n.height - l.height, clear: l.top - r('#stage').bottom }; })()`);
  assert.ok(brand.text === 'OpenSing' && brand.left < 80 && brand.bottom < 60 && brand.smaller > 20 && brand.clear >= 0, `OpenSing box: ${JSON.stringify(brand)}`);
  const join = await tv.js(`(() => { const r = (q) => document.querySelector(q).getBoundingClientRect(), j = r('#join'), q = r('#qr'); return { above: q.top - r('#join strong').bottom, address: document.getElementById('joinAt').checkVisibility() || document.getElementById('joinCode').checkVisibility(), second: r('#lyrics > :nth-child(2)').top - j.bottom, right: innerWidth - j.right, left: j.left, first: Math.max(...[...document.querySelectorAll('#lyrics > :first-child > *')].map((w) => w.getBoundingClientRect().right)) }; })()`);
  assert.ok(join.above > 0 && !join.address && join.second >= 0 && join.right > 0 && join.first < join.left, `Join while singing: ${JSON.stringify(join)}`);
  // The longest name allowed stays on the screen.
  await tv.js(`document.getElementById('singer').textContent = 'W'.repeat(24)`);
  assert.ok(await tv.js(`document.getElementById('singer').getBoundingClientRect().left >= 0`), 'a long name fits');
  await tv.js(`document.getElementById('singer').textContent = 'Ann'`);

  // Automatic start off: the holding screen waits for the host.
  await admin.click(`document.getElementById('auto')`);
  await admin.until(`!document.getElementById('auto').checked`);
  // The break between songs: 30 second steps, shown in words.
  assert.equal(await admin.text('gapOut'), '1 min');
  await admin.click(`document.getElementById('gapUp')`);
  await admin.until(`document.getElementById('gapOut').textContent === '1½ min'`);
  await admin.shot('admin-break-setting');
  await admin.click(`document.getElementById('gapDown')`);
  await admin.until(`document.getElementById('gapOut').textContent === '1 min'`);
  await sleep(300);
  await admin.click(`document.getElementById('next')`);
  await tv.until(`document.getElementById('label').textContent === 'Up next' && document.getElementById('now').textContent === 'Marco'`);
  assert.equal(await tv.text('clock'), '');
  assert.deepEqual(await tv.js(`[...document.querySelectorAll('#warm b')].map((b) => b.textContent)`), ['Nonna', 'Ann']);
  assert.equal(await tv.text('song') + await tv.text('singer'), '', 'the name and title are not repeated in the corner');
  await admin.until(`document.getElementById('play').textContent === 'Start now'`);
  assert.equal(await admin.js(`document.getElementById('restart').disabled`), true);
  await phone.until(`document.getElementById('queue').textContent.includes('Up next')`);

  // Turning it on starts the countdown on the TV and in admin.
  await admin.click(`document.getElementById('auto')`);
  await tv.until(`/^Starts in 0:(1\\d|20)$/.test(document.getElementById('clock').textContent)`);
  await admin.until(`/^Starts in 0:(1\\d|20)$/.test(document.getElementById('clock').textContent)`);
  await sleep(2500);
  await tv.shot('tv-break');
  // Between songs, "Join" and the address share a line and a size below a bigger QR code, even with the longest address.
  // They stay clear of the warm-up names, the text on the left and the bigger OpenSing box at the top right.
  for (const address of ['127.0.0.1:8798', '192.168.188.188:8787']) {
    const big = await tv.js(`(() => { const at = document.getElementById('joinAt'), was = at.textContent; at.textContent = '${address}'; const r = (q) => document.querySelector(q).getBoundingClientRect(), size = (q) => getComputedStyle(document.querySelector(q)).fontSize, j = r('#join'), q = r('#qr'), s = r('#join strong'), a = r('#joinAt'), l = r('#logo'), o = { width: q.width, offCentre: Math.abs((s.left + a.right) / 2 - (q.left + q.right) / 2), below: s.top - q.bottom, line: Math.abs(s.top - a.top) + Math.abs(s.bottom - a.bottom), gap: a.left - s.right, sameSize: size('#join strong') === size('#joinAt'), warm: r('#warm').top - j.bottom, text: j.left - r('#now').right, right: innerWidth - j.right, logoTop: l.top, logoRight: innerWidth - l.right, logoHeight: l.height, logoClear: j.top - l.bottom }; at.textContent = was; return o; })()`);
    assert.ok(big.width > 400 && big.offCentre < 2 && big.below > 0 && big.line < 1 && big.gap > 5 && big.sameSize && big.warm > 0 && big.text > 0 && big.right > 0, `Join between songs: ${JSON.stringify(big)}`);
    assert.ok(big.logoTop > 0 && big.logoTop < 80 && big.logoHeight > 60, `OpenSing between songs: ${JSON.stringify(big)}`);
  }
  // It's at the top left, and stays clear of the text below it, even with a long name and title.
  const left = await tv.js(`(() => { const now = document.getElementById('now'), after = document.getElementById('after'), was = [now.textContent, after.textContent], r = (q) => document.querySelector(q).getBoundingClientRect(), gap = () => r('#label').top - r('#logo').bottom; const o = { left: r('#logo').left, short: gap() }; now.textContent = 'W'.repeat(24); after.textContent = 'A song title that is really quite long (Remastered 2011), An Artist With A Long Name'; o.long = gap(); o.bottom = r('#warm').top - r('#clock').bottom; [now.textContent, after.textContent] = was; return o; })()`);
  assert.ok(left.left > 0 && left.left < 80 && left.short > 10 && left.long > 10 && left.bottom > 0, `OpenSing at the top left: ${JSON.stringify(left)}`);
  console.log('logo and text:', JSON.stringify(left));
  await admin.shot('admin-break');
  // Skipping someone who isn't there gives the next singer a full break.
  await admin.click(`document.getElementById('next')`);
  await tv.until(`document.getElementById('now').textContent === 'Nonna'`);
  await tv.until(`/^Starts in 0:(19|20)$/.test(document.getElementById('clock').textContent)`);
  // Left alone, the song starts by itself.
  await tv.until(`document.getElementById('singer').textContent === 'Nonna'`, 25000);
  assert.equal(await tv.js(`document.getElementById('warm').hidden`), true);
  await admin.until(`document.getElementById('phase').textContent === 'Playing'`, 20000);

  // Each duet singer has a volume. Compare the real volume with the line being sung.
  await admin.until(`!document.getElementById('duet').hidden && document.getElementById('solo').hidden`);
  await admin.js(`(() => { const real = AudioParam.prototype.setTargetAtTime; window.gains = new Set(); AudioParam.prototype.setTargetAtTime = function (...a) { window.gains.add(this); return real.apply(this, a); }; })()`);
  await admin.js(`for (const [id, v] of [['lead1', 80], ['lead2', 0]]) { const r = document.getElementById(id); r.value = v; r.oninput(); }`);
  await admin.until(`document.getElementById('lead1Out').textContent === '80%' && document.getElementById('lead2Out').textContent === '0%'`);
  await admin.until(`window.gains.size === 5`);
  // The countdown bar shrinks smoothly, with the seconds in the middle and "Sing in" above it.
  const bar = () => tv.js(`(() => { const r = (q) => document.querySelector(q).getBoundingClientRect(), b = r('#count'), g = r('#guide .box'), f = (q) => { const c = getComputedStyle(document.querySelector(q)); return [c.fontFamily, c.fontSize, c.fontWeight].join(); }, t = document.createRange(), i = document.querySelector('#count i'); t.selectNodeContents(document.getElementById('countText')); const n = t.getBoundingClientRect(); return { text: document.getElementById('countText').textContent, full: new DOMMatrix(getComputedStyle(i).transform).a, colour: getComputedStyle(i).backgroundColor, row: Math.max(Math.abs(b.top - g.top), Math.abs(b.bottom - g.bottom)), font: f('#countText') === f('#guide .box'), inside: n.left > b.left && n.right < b.right && n.top >= b.top && n.bottom <= b.bottom, where: [b.left, b.top, b.width, b.height].map(Math.round).join(), centred: Math.abs((n.left + n.right) / 2 - (b.left + b.right) / 2), middle: Math.abs((b.left + b.right) / 2 - innerWidth / 2), top: r('#count').top, clear: Math.min(...[...document.querySelectorAll('#lyrics .w')].map((w) => w.getBoundingClientRect().top)) - b.bottom, qr: r('#join').left - b.right, guide: b.left - r('#guide').right }; })()`);
  const bar1 = await bar();
  await sleep(1000);
  const bar2 = await bar();
  assert.ok(/^Sing in \d+$/.test(bar1.text) && bar1.row < 1 && bar1.font && bar1.inside && bar1.centred < 2 && bar1.middle < 2, `countdown: ${JSON.stringify(bar1)}`);
  assert.ok(bar1.top > 0 && bar1.clear > 0 && bar1.qr > 20 && bar1.guide > 20, `countdown has room: ${JSON.stringify(bar1)}`);
  assert.ok(bar1.full <= 1 && bar2.full < bar1.full - 0.01 && bar2.full > 0, `the bar shrinks: ${bar1.full} to ${bar2.full}`);
  await tv.shot('tv-count');
  await tv.until(`document.querySelector('#lyrics .current .w')`, 60000);
  await sleep(1200);
  // The duet colours are at the top left, clear of the countdown and the lyrics, and match the lyrics.
  const guide = await tv.js(`(() => { const r = (q) => document.querySelector(q).getBoundingClientRect(), g = document.getElementById('guide'), c = r('#guide'), range = document.createRange(); range.selectNodeContents(document.getElementById('count')); const boxes = [...g.children], count = document.getElementById('count').textContent; return { width: c.width, text: boxes.map((b) => b.textContent), colours: new Set(boxes.map((b) => getComputedStyle(b).backgroundColor)).size, first: getComputedStyle(boxes[0]).backgroundColor === getComputedStyle(document.querySelector('#lyrics > [data-part="0"]')).color, count, left: c.left, gap: range.getBoundingClientRect().left - c.right, below: r('#lyrics > :first-child > *').top - c.bottom, top: c.top }; })()`);
  assert.ok(guide.width > 0 && guide.text.join() === '1,2,Together' && guide.colours === 3 && guide.first, `duet colours: ${JSON.stringify(guide)}`);
  assert.ok(guide.left > 0 && guide.left < 80 && guide.gap > 20 && guide.below > 0 && guide.top > 0 && !guide.count.includes('Duet'), `duet guide: ${JSON.stringify(guide)}`);
  await tv.shot('tv-duet');
  // The picture for the site's last card (site/img/tv.jpg): this screen part-way through the ad's own song. The words go
  // on a copy of the lyrics, placed after the real ones, so the page carries on untouched.
  await tv.js(`(() => {
    const real = document.getElementById('lyrics'), copy = real.cloneNode(true), lines = ${JSON.stringify(SITE_LINES)};
    // Built the way the page builds a line (showLines and light): the first line is half sung by singer 1, then
    // singer 2 has a line, then two together.
    const PART = ['var(--gel)', 'var(--gel2)', 'var(--both)'], who = [0, 1, 2, 2], sung = 5.5; // words of the first line
    [...copy.children].forEach((row, n) => {
      if (n >= lines.length) return row.remove();
      row.className = n ? 'next' : 'current';
      row.dataset.part = who[n];
      row.style.setProperty('--part', PART[who[n]]);
      row.replaceChildren(...lines[n].split(' ').flatMap((w, k) => {
        const word = Object.assign(document.createElement('span'), { className: 'w', textContent: w });
        if (!n) {
          const p = Math.max(0, Math.min(1, sung - k));
          const fill = Object.assign(document.createElement('span'), { className: 'fill' }), lit = Object.assign(document.createElement('span'), { className: 'lit', textContent: w });
          fill.style.transform = 'scaleX(' + p + ')';
          lit.style.clipPath = 'inset(0 ' + (100 - p * 100) + '% 0 0)';
          word.append(fill, lit);
        }
        return [word, ' '];
      }));
    });
    document.head.append(Object.assign(document.createElement('style'), { id: 'siteStyle', textContent: '#count { visibility: hidden !important; } #bar { transform: scaleX(.38) !important; }' }));
    real.after(copy);
    real.style.display = 'none';
    window.siteShot = { singer: document.getElementById('singer').textContent, song: document.getElementById('song').textContent };
    document.getElementById('singer').textContent = 'Auntie Rosa & Kev';
    document.getElementById('song').textContent = 'Total Eclipse of the Fridge, Bonnie Tyrant';
    document.getElementById('full').style.visibility = 'hidden';
    return 1;
  })()`);
  // On the site, the QR code is the owner's joke (2026-12-03), not a party's address.
  await tv.js(`import('/uqr.js').then((m) => { const qr = document.getElementById('qr'); window.siteShot.qr = qr.innerHTML; qr.innerHTML = m.renderSVG('${SITE_QR}', { border: 4, whiteColor: 'none' }); return 1; })`);
  await tv.shot('site-tv');
  await tv.js(`(() => {
    const [real, copy] = document.querySelectorAll('#lyrics');
    copy.remove();
    document.getElementById('siteStyle').remove();
    document.getElementById('qr').innerHTML = window.siteShot.qr;
    real.style.display = '';
    document.getElementById('singer').textContent = window.siteShot.singer;
    document.getElementById('song').textContent = window.siteShot.song;
    document.getElementById('full').style.visibility = '';
    return 1;
  })()`);
  await admin.shot('admin-duet');
  // The song's first lines are sung by one singer, and the other sings later. Skip ahead by speeding up nothing: just listen.
  const heard = {};
  for (let i = 0; i < 1100 && Object.keys(heard).length < 2; i++) {
    const now = await tv.js(`(() => { const rows = [...document.querySelectorAll('#lyrics .current')]; const lit = rows.filter((r) => [...r.querySelectorAll('.lit')].some((x) => { const p = 100 - parseFloat(x.style.clipPath.split(' ')[1] ?? '100'); return p > 20 && p < 80; })); return rows.length === 1 && lit.length === 1 ? { part: lit[0].dataset.part } : null; })()`);
    if (now && (now.part === '0' || now.part === '1')) {
      (heard[now.part] ??= []).push(await admin.js(`[...window.gains].map((g) => g.value)`));
    }
    await sleep(100);
  }
  console.log('volumes heard, as [main, backing vocals, lead] by singer:', JSON.stringify(Object.fromEntries(Object.entries(heard).map(([k, v]) => [k, v.at(-1).map((x) => +x.toFixed(3))]))));
  const lead = (part) => heard[part].at(-1)[2]; // set in this order: volume, backing vocals, lead
  if (heard[0]) assert.ok(Math.abs(lead(0) - 0.8) < 0.05, `singer 1 at 80%: ${lead(0)}`);
  if (heard[1]) assert.ok(lead(1) < 0.05, `singer 2 muted: ${lead(1)}`);
  assert.equal(Object.keys(heard).length, 2, 'heard both singers alone');
  // The guide stays for the whole song, so it's still there after 30 seconds.
  await admin.until(`(([m, s]) => m * 60 + s > 32)(document.getElementById('clock').textContent.split(' ')[0].split(':').map(Number))`, 40000);
  assert.ok(await tv.js(`document.getElementById('guide').getBoundingClientRect().width > 0`), 'the guide is still there');
  // It also counts down after a long break, in the colour of whoever sings next. Here that's the second singer.
  await tv.js(`(() => { const real = window.fetch; window.fetch = async (u, o) => { const r = await real(u, o); if (!String(u).endsWith('lyrics.json')) return r; const d = await r.json(), end = d.lines[0].e; d.lines = d.lines.filter((l, i) => !i || (l.t > end + 12 && l.who === 1)); window.cut = d.lines.length; return new Response(JSON.stringify(d)); }; })()`);
  await admin.click(`document.getElementById('restart')`);
  await tv.until(`window.cut > 1 && !document.getElementById('count').hidden`, 20000);
  await tv.until(`document.getElementById('count').hidden`, 60000); // the first line is being sung
  assert.equal(await tv.js(`getComputedStyle(document.getElementById('count')).display`), 'none', 'no empty box is left on screen');
  await tv.until(`!document.getElementById('count').hidden`, 20000);
  const gap = await bar();
  const second = await tv.js(`(() => { const s = document.querySelectorAll('#guide .box'); return getComputedStyle(s[1]).backgroundColor; })()`);
  assert.ok(Number(gap.text.replace('Sing in ', '')) > 8 && gap.row < 1 && gap.inside && gap.full > 0.8 && gap.colour === second && gap.clear > 0, `countdown after a break: ${JSON.stringify(gap)}`);
  console.log('after a break:', gap.text, 'seconds, bar at', gap.full.toFixed(2));
  await sleep(1500);
  await tv.shot('tv-gap');
  // Paused is in exactly the same box.
  await admin.click(`document.getElementById('play')`);
  await tv.until(`document.getElementById('count').textContent === 'Paused'`);
  const paused = await bar();
  assert.ok(paused.where === gap.where && paused.full === 1 && paused.font && paused.centred < 2, `paused: ${JSON.stringify(paused)} and ${gap.where}`);
  await tv.shot('tv-paused');
  await admin.click(`document.getElementById('play')`);
  await tv.until(`document.getElementById('count').textContent !== 'Paused'`);

  // Reloading admin stops the sound until the next click there. The settings stay.
  await admin.cdp('Page.reload');
  await admin.until(`document.getElementById('phase').textContent.startsWith('The sound is off') && document.getElementById('volume').value === '60' && document.getElementById('lead1').value === '80'`);
  assert.equal(await admin.js(`document.getElementById('soundState').getAttribute('aria-label')`), 'Sound off');
  await admin.shot('admin-sound-off');
  await admin.click(`document.getElementById('soundHere')`);
  await admin.until(`document.getElementById('phase').textContent === 'Playing'`, 20000);
  // Reloading the TV needs no click. It shows the song again by itself.
  await tv.cdp('Page.reload');
  await tv.until(`document.getElementById('singer').textContent === 'Nonna' && !document.getElementById('start')`, 15000);
  // Any number of TVs can show the party.
  const tv2 = await page(`${BASE}/tv#key=${KEY}`, 1280, 720);
  await admin.until(`document.getElementById('tvState').getAttribute('aria-label') === '2 TVs open'`);
  await tv2.until(`document.getElementById('singer').textContent === 'Nonna'`, 15000);
  await tv2.cdp('Page.close');
  await admin.until(`document.getElementById('tvState').getAttribute('aria-label') === 'TV open'`);
  // Another admin window can take the sound, and this one can take it back.
  const admin2 = await page(`${BASE}/admin#key=${KEY}`, 1280, 800);
  await admin2.cdp('Page.bringToFront');
  await admin2.until(`!document.getElementById('soundHere').hidden && document.getElementById('soundHere').textContent === 'Turn on the sound'`);
  await admin2.click(`document.getElementById('soundHere')`);
  await admin.until(`document.getElementById('soundState').getAttribute('aria-label') === 'Sound is in another admin window' && document.getElementById('soundHere').textContent === 'Play the sound here'`);
  await admin2.until(`document.getElementById('phase').textContent === 'Playing'`, 20000);
  await admin2.cdp('Page.close');
  await admin.cdp('Page.bringToFront');
  await admin.click(`document.getElementById('soundHere')`);
  await admin.until(`document.getElementById('phase').textContent === 'Playing' && document.getElementById('soundState').getAttribute('aria-label') === 'Sound on, from this computer'`, 20000);

  // Adding from the list also asks for a name. Cancel adds nothing, and spaces aren't a name.
  await admin.cdp('Page.bringToFront');
  assert.equal(await admin.js(`document.getElementById('name')`), null, 'the old name box is gone');
  await admin.until(`document.querySelectorAll('#songs li').length === 5`);
  const queued = await admin.js(`document.querySelectorAll('#queue li').length`);
  await tab(admin, 'songs');
  const asking = `document.getElementById('ask').open`, addNow = `document.querySelector('#askForm .primary')`;
  await admin.click(btn('Add: Respect'));
  await admin.until(asking);
  assert.equal(await admin.js(`document.activeElement.id`), 'askName', 'ready to type');
  assert.match(await admin.text('askSong'), /^Respect/);
  await admin.click(`document.getElementById('askCancel')`);
  await admin.until(`!${asking}`);
  await admin.click(btn('Add: Respect'));
  await admin.type('#askName', '   ');
  await admin.click(addNow);
  await sleep(300);
  assert.ok(await admin.js(asking), 'spaces are not a name');
  assert.equal(await admin.js(`document.querySelectorAll('#queue li').length`), queued, 'nothing added yet');
  await admin.js(`document.getElementById('askName').value = ''`);
  await admin.type('#askName', 'Zoe');
  await admin.shot('admin-ask');
  await admin.click(addNow);
  await admin.until(`!${asking} && document.getElementById('queue').textContent.includes('Zoe')`);
  await admin.click(btn('Add: Respect'));
  await admin.until(asking);
  assert.equal(await admin.js(`document.getElementById('askName').value`), '', 'it asks again each time');
  await admin.click(`document.getElementById('askCancel')`);
  // A guest adds a song for a friend, in another colour. It doesn't change their own.
  // Lists are views of the song catalogue. Make one, add songs with Lists, then hide it from guests.
  const chip = (name) => `[...document.querySelectorAll('#chips button')].find((b) => b.textContent === '${name}')`;
  await admin.click(`document.getElementById('newListOpen')`);
  await admin.type('#newList', 'Our party');
  await admin.click(`document.querySelector('#newListForm .primary')`);
  await admin.until(`!document.getElementById('listBar').hidden && document.getElementById('listName').value === 'Our party' && document.getElementById('songs').textContent.includes('This list is empty')`);
  await admin.click(chip('All songs'));
  await admin.until(`document.getElementById('listBar').hidden`);
  await admin.click(btn('Lists: Respect'));
  await admin.until(`document.getElementById('pick').open`);
  await admin.click(`[...document.querySelectorAll('#pickLists label')].find((l) => l.textContent === 'Our party')`);
  await admin.until(`[...document.querySelectorAll('#pickLists label')].find((l) => l.textContent === 'Our party').firstChild.checked`);
  await admin.click(`document.getElementById('pickDone')`);
  await admin.click(btn('Lists: Bohemian'));
  await admin.until(`document.getElementById('pick').open`);
  await admin.click(`[...document.querySelectorAll('#pickLists label')].find((l) => l.textContent === 'Our party')`);
  await admin.until(`[...document.querySelectorAll('#pickLists input')].filter((b) => b.checked).map((b) => b.parentNode.textContent).join() === 'Canada,UK,Our party'`);
  await admin.shot('admin-pick');
  await admin.click(`document.getElementById('pickDone')`);
  await admin.click(chip('Our party'));
  await admin.until(`document.querySelectorAll('#songs li').length === 2 && document.getElementById('listInfo').textContent === '2 songs'`);
  await phone.until(`!!${chip('Our party')}`);
  await admin.shot('admin-list');
  await admin.click(btn('Remove from Our party: Respect'));
  await admin.until(`document.querySelectorAll('#songs li').length === 1`);
  await admin.click(`document.getElementById('listHidden')`);
  await phone.until(`!${chip('Our party')}`);
  await admin.click(`document.getElementById('listDelete')`);
  assert.equal(await admin.text('listDelete'), 'Click again to delete');
  await admin.click(`document.getElementById('listDelete')`);
  await admin.until(`!${chip('Our party')} && document.getElementById('listBar').hidden && document.querySelectorAll('#songs li').length === 5`);
  await tab(admin, 'live');
  await admin.click(`document.querySelector('[data-mode="open"]')`);
  await admin.until(`document.querySelector('[data-mode="open"]').getAttribute('aria-pressed') === 'true'`);
  await phone.cdp('Page.bringToFront');
  await phone.until(`document.getElementById('closed').hidden`);
  await sleep(300);
  await phone.click(`document.getElementById('tabAdd')`);
  await phone.click(btn('Add: Bohemian'));
  assert.equal(await phone.text('askGo'), 'Add song');
  await phone.js(`document.getElementById('askName').value = ' '; 1`);
  await phone.click(`document.getElementById('askGo')`);
  await sleep(200);
  assert.ok(await phone.js(`document.getElementById('ask').open`), 'spaces are not a name');
  await phone.js(`document.getElementById('askName').value = 'Ann'; document.activeElement.blur(); document.getElementById('askName').focus(); 1`);
  await phone.cdp('Input.insertText', { text: 'Luca' }); // replaces the name
  await phone.click(`document.querySelector('#askForm [aria-label="Green"]')`);
  assert.ok((await sheet()).startsWith('true,Luca,3'));
  await phone.shot('phone-friend');
  await phone.click(`document.getElementById('askGo')`);
  await phone.until(`!document.getElementById('ask').open && document.getElementById('status').textContent.endsWith('is in the queue for Luca.')`);
  await phone.until(`[...document.querySelectorAll('#queue li.mine')].some((l) => l.textContent.includes('Luca') && l.querySelector('button') && l.style.getPropertyValue('--c') === '#7bcb5b')`);
  assert.equal(await look(), '#ff8463', 'their own colour stays');
  await admin.until(`document.getElementById('queue').innerHTML.includes('#7bcb5b')`);
  await phone.shot('phone-full');
  await phone.click(`document.getElementById('tabAdd')`);
  await phone.click(btn('Add: Bohemian'));
  assert.equal(await sheet(), 'true,Ann,0,askGo', 'it starts again with their own name and colour');
  await phone.click(`document.getElementById('askCancel')`);
  // They can change their own name and colour. Cancel puts everything back.
  await phone.click(`document.getElementById('me')`);
  await phone.click(`document.querySelector('#join [aria-label="Blue"]')`);
  assert.equal(await look(), '#8fb4ff');
  await phone.click(`document.getElementById('joinCancel')`);
  assert.equal(await look(), '#ff8463');
  await phone.click(`document.getElementById('me')`);
  await phone.js(`document.getElementById('name').value = ''; 1`);
  await phone.type('#name', 'Annabella Wwwwwwwwwwwwww');
  await phone.click(`document.querySelector('#join [aria-label="Blue"]')`);
  await phone.click(`document.getElementById('joinGo')`);
  await admin.until(`document.getElementById('askSingers').dataset.all?.includes('Annabella')`);
  assert.equal(await look(), '#8fb4ff');
  // Phones search the host's music folder too, as they type.
  assert.equal(await phone.js(`document.getElementById('q').placeholder`), 'Song or artist');
  const host2 = new WebSocket(`${BASE.replace('http', 'ws')}/api/party`);
  await new Promise((r) => { host2.onopen = r; });
  host2.send(JSON.stringify({ type: 'hello', role: 'admin', key: KEY }));
  host2.send(JSON.stringify({ type: 'set', folder: 'C:/Music' }));
  await phone.click(`document.getElementById('tabAdd')`);
  await sleep(300); // the phone hears that the folder is set
  await phone.type('#q', 'zombie');
  await phone.until(`!document.getElementById('folder').hidden && document.querySelector('#files li button')?.textContent === 'Make it' && document.getElementById('files').textContent.includes('The Cranberries')`);
  await phone.shot('phone-music-folder');
  host2.send(JSON.stringify({ type: 'set', folder: '' }));
  host2.close();
  await phone.js(`document.getElementById('q').value = ''; document.getElementById('q').dispatchEvent(new Event('input')); 1`);
  await phone.until(`document.getElementById('folder').hidden`);
  await phone.click(`document.getElementById('tabQueue')`);
  // Searching from a phone. The button appears after typing. Saved songs come first, then other versions underneath.
  assert.equal(await phone.js(`getComputedStyle(document.getElementById('go')).display`), 'none');
  await phone.click(`document.getElementById('tabAdd')`);
  assert.equal(await phone.text('songsTitle'), 'Ready to sing');
  await phone.type('#q', 'respect');
  assert.equal(await phone.text('songsTitle'), 'In the database');
  assert.equal(await phone.js(`document.querySelectorAll('#songs li button').length`), 1);
  await phone.click(`document.getElementById('go')`);
  await phone.until(`document.querySelectorAll('#results li').length === 2`);
  assert.equal(await phone.text('foundTitle'), 'Other versions');
  assert.ok(!(await phone.text('results')).includes('Respect'), 'a saved song is only listed once');
  assert.ok(await phone.js(`document.getElementById('songs').getBoundingClientRect().bottom < document.getElementById('go').getBoundingClientRect().top && document.getElementById('go').getBoundingClientRect().bottom < document.getElementById('found').getBoundingClientRect().top`), 'saved songs, the button, then other versions');
  await phone.js(`scrollTo(0, 0)`);
  await phone.shot('phone-versions');
  await phone.js(`document.getElementById('q').value = ''; document.getElementById('q').dispatchEvent(new Event('input')); 1`);
  assert.ok(await phone.js(`document.getElementById('found').hidden && document.getElementById('go').hidden`), 'clearing the search clears the results');
  await sleep(1600);
  await phone.type('#q', 'new song');
  await phone.click(`document.getElementById('go')`);
  await phone.until(`document.querySelectorAll('#results li').length === 2`);
  assert.equal(await phone.text('foundTitle'), 'Found externally');
  await phone.shot('phone-external');
  for (const p of [phone, admin]) assert.ok(!new RegExp('you' + 'tube', 'i').test(await p.js(`document.body.innerHTML`).then((h) => h.replace(/<script[\s\S]*?<\/script>/g, ''))), 'no mention of the banana tree');
  // Nothing is cut off on small phones, in any view.
  for (const width of [320, 390]) {
    await phone.cdp('Emulation.setDeviceMetricsOverride', { width, height: width === 320 ? 568 : 844, deviceScaleFactor: 1, mobile: true });
    for (const view of ['tabAdd', 'tabQueue', 'me']) {
      await phone.click(`document.getElementById('${view}')`);
      await sleep(150);
      assert.equal(await phone.overflow(), 0, `${view} fits at ${width}px`);
      if (width === 320) await phone.shot(`phone-320-${view}`);
      if (view === 'me') await phone.click(`document.getElementById('joinCancel')`);
    }
    await phone.click(`document.getElementById('tabAdd')`);
    await phone.click(btn('Make it: A New'));
    const fits = await phone.js(`(() => { const d = document.getElementById('ask'), r = d.getBoundingClientRect(); return { sides: [r.left, innerWidth - r.right, r.top, innerHeight - r.bottom], wide: d.scrollWidth - d.clientWidth, taps: Math.min(...[...d.querySelectorAll('input, button')].flatMap((b) => [b.offsetWidth, b.offsetHeight])) }; })()`);
    assert.ok(fits.sides.every((n) => n >= 0) && fits.wide <= 0 && fits.taps >= 36, `the window fits at ${width}px: ${JSON.stringify(fits)}`);
    if (width === 320) await phone.shot('phone-320-ask');
    await phone.click(`document.getElementById('askCancel')`);
  }
  // Nothing is hidden behind the bottom bar, and the name and colour survive a reload.
  await phone.js(`scrollTo(0, document.body.scrollHeight)`);
  await sleep(200);
  assert.ok(await phone.js(`[...document.querySelectorAll('#songs li')].at(-1).getBoundingClientRect().bottom < document.querySelector('nav').getBoundingClientRect().top`), 'the last song is clear of the bottom bar');
  await phone.cdp('Page.reload');
  await phone.until(`!document.getElementById('app').hidden && document.getElementById('me').textContent.includes('Annabella')`);
  assert.equal(await look(), '#8fb4ff');
  await admin.cdp('Page.bringToFront');
  // Both windows fit on a phone.
  await admin.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await admin.click(`document.getElementById('openFind')`);
  await admin.until(`document.getElementById('find').open`);
  const small = await admin.js(`(() => { const r = document.getElementById('find').getBoundingClientRect(); return [r.left, innerWidth - r.right, r.top, innerHeight - r.bottom]; })()`);
  assert.ok(small.every((n) => n >= 0), `the search window fits a phone: ${small}`);
  await admin.click(`document.getElementById('closeFind')`);
  await admin.until(`!document.getElementById('find').open`);

  // An add-on may give guests more to do: their page gets a More tab with its card, in OpenSing's own look. A press
  // goes to the helper's add-on, and its answer comes back to that phone.
  helper.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.type === 'guest') helper.send(JSON.stringify({ type: 'guestDone', rid: m.rid, addon: m.addon, ok: true, text: `${m.name} cheers for ${m.values.for}!` }));
  });
  await phone.until(`!document.getElementById('tabMore').hidden`);
  await phone.click(`document.getElementById('tabMore')`);
  assert.match(await phone.js(`document.getElementById('viewMore').innerText`), /Cheer[\s\S]*Cheer for whoever is singing\.[\s\S]*Who for/);
  await phone.type('#viewMore input', 'Nonna');
  await phone.click(`[...document.querySelectorAll('#viewMore button')].find((b) => b.textContent === 'Cheer')`);
  await phone.until(`/ cheers for Nonna!$/.test(document.getElementById('said-vote').textContent)`);
  assert.equal(await phone.overflow(), 0, 'the More tab fits a phone');
  await phone.shot('phone-more');
  await phone.click(`document.getElementById('tabAdd')`);

  // Add-ons also sit inside the pages. Asking for a song has the add-on's extra field and one more colour to choose,
  // and the host sees what was filled in on that song in the queue.
  await phone.click(btn('Add: Respect'));
  await phone.until(`document.getElementById('ask').open && document.querySelectorAll('#askForm .colours input').length === 7`);
  assert.equal(await phone.js(`document.querySelector('#askMore label').textContent`), 'A note for the host');
  await phone.js(`document.querySelectorAll('#askForm .colours input')[6].click(); 1`);
  await phone.type('#askMore input', 'For my nonna');
  await phone.shot('phone-ask-more');
  await phone.click(`document.getElementById('askGo')`);
  await tab(admin, 'live');
  await admin.until(`[...document.querySelectorAll('#queue li, #pending li')].some((li) => li.textContent.includes('A note for the host: For my nonna'))`);
  assert.equal(await admin.js(`getComputedStyle([...document.querySelectorAll('#queue li, #pending li')].find((li) => li.textContent.includes('For my nonna'))).getPropertyValue('--c').trim()`), '#ff4fa3', 'in the add-on’s colour');

  // The places for the host and for everybody. On the guests' phones each waiting song has the add-on's Vote button;
  // in admin each has its Star button, and the Live tab has its card. What it shows reaches the guests' page, the TV
  // and the host's card.
  await phone.click(`document.getElementById('tabQueue')`);
  await phone.until(`[...document.querySelectorAll('#queue button')].some((b) => b.textContent === 'Vote')`);
  await phone.shot('phone-queue-vote');
  await phone.click(`document.getElementById('tabAdd')`);
  await admin.until(`[...document.querySelectorAll('#queue button')].some((b) => b.textContent === 'Star') && document.querySelector('#hostCards h3')?.textContent === 'Announce'`);
  await admin.js(`(() => { const f = document.querySelector('#hostCards form'); f.elements.say.value = 'The bar is open'; f.querySelector('.primary').click(); })()`);
  await sleep(500);
  helper.send(JSON.stringify({ type: 'show', addon: 'hello', where: 'guests', text: 'The bar is open' }));
  helper.send(JSON.stringify({ type: 'show', addon: 'hello', where: 'tv', text: 'Votes\nNonna 3\nLuca 1' }));
  helper.send(JSON.stringify({ type: 'show', addon: 'hello', where: 'host', text: 'Announced to 1 guest.' }));
  await phone.until(`!document.getElementById('news').hidden && document.getElementById('news').textContent === 'The bar is open'`);
  await tv.until(`!document.getElementById('extra').hidden && document.getElementById('extra').innerText.includes('Nonna 3')`);
  await admin.until(`document.getElementById('hostSaid-hello').textContent === 'Announced to 1 guest.'`);
  assert.equal(await phone.overflow(), 0, 'the news fits a phone');
  await phone.shot('phone-news');
  await tv.shot('tv-extra');
  await admin.js(`document.getElementById('hostCards').scrollIntoView(); 1`);
  await admin.shot('admin-host-card');
  // A crowd of add-ons: OpenSing lays out every place they share, so however many there are and however much they
  // say, their parts keep apart from each other and stay inside the page. The TV cuts what doesn't fit.
  const crowd = ['hello', 'two', 'three', 'four', 'five'];
  const lots = 'A long line that an add-on wrote without thinking about anybody else. '.repeat(4);
  for (const addon of crowd) for (const where of ['guests', 'tv', 'host', 'more']) helper.send(JSON.stringify({ type: 'show', addon, where, text: `${addon}\n${lots}\n3\n4\n5\n6` }));
  const apart = (p, parts, frame) => p.js(`(() => {
    const r = [...document.querySelectorAll(${JSON.stringify(parts)})].filter((e) => e.checkVisibility()).map((e) => e.getBoundingClientRect());
    const f = ${frame ? `document.querySelector(${JSON.stringify(frame)}).getBoundingClientRect()` : '{ left: 0, top: -1e9, right: innerWidth, bottom: 1e9 }'};
    const clash = r.some((a, i) => r.some((b, j) => j > i && a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1));
    const out = r.some((a) => a.left < f.left - 1 || a.right > f.right + 1 || a.top < f.top - 1 || a.bottom > f.bottom + 1);
    return { parts: r.length, clash, out };
  })()`);
  await tv.until(`document.querySelectorAll('#extra div').length === 3`);
  await admin.until(`document.getElementById('hostSaid-four')?.textContent.includes('four')`);
  await phone.until(`document.querySelectorAll('#news div').length === 4`);
  assert.deepEqual(await apart(admin, '#hostCards .hostCard, #hostCards .hostCard > *'.split(', ')[0]), { parts: 4, clash: false, out: false }, 'the host’s cards keep apart');
  assert.deepEqual(await apart(tv, '#extra, #join, #logo, #singer'), { parts: 4, clash: false, out: false }, 'the TV’s box stays clear of the join code and the logo');
  assert.ok(await tv.js(`(() => { const r = document.getElementById('extra').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.right <= innerWidth; })()`), 'and on the screen');
  assert.deepEqual(await apart(phone, '#news div'), { parts: 4, clash: false, out: false }, 'the guests’ lines keep apart');
  assert.equal(await phone.overflow(), 0, 'a crowd of add-ons fits a phone');
  await tv.shot('tv-crowd');
  await admin.shot('admin-crowd');
  await phone.shot('phone-crowd');
  for (const addon of crowd) for (const where of ['guests', 'tv', 'host', 'more']) helper.send(JSON.stringify({ type: 'show', addon, where, text: '' }));
  await tv.until(`document.getElementById('extra').hidden`);

  // An add-on's way in: the TV and admin write the address the way the add-on asked, and the QR code opens the real one.
  helper.send(JSON.stringify({ type: 'join', addon: 'hello', url: 'https://party.example.com/tonight', shown: 'party.example.com' }));
  await tv.until(`document.getElementById('joinAt').textContent === 'party.example.com'`);
  await admin.until(`document.getElementById('joinAt').textContent === 'party.example.com'`);
  helper.send(JSON.stringify({ type: 'join', addon: 'hello', url: '' }));
  await tv.until(`document.getElementById('joinAt').textContent.startsWith('127.0.0.1')`);

  // A look from an add-on restyles the TV, logo and all, wherever the TV page is shown: there is no setting for it, the
  // TV wears it while the add-on is on. The join code stays: a look that hides it, or shrinks it too far, comes off
  // again, and the add-on's own row says why.
  const wear = (css, logo) => helper.send(JSON.stringify({ type: 'looks', looks: css ? [{ id: 'hello', from: 'Hello', css, logo }] : [] }));
  const lookSays = () => admin.js(`document.querySelector('#addonList details.addon').textContent`);
  wear('body { background: rgb(40, 0, 60) !important; } #logo { color: rgb(0, 255, 255); } #qr { background: #000; }', 'Neon Bar');
  await tv.until(`document.getElementById('logo').textContent === 'Neon Bar' && getComputedStyle(document.body).backgroundColor === 'rgb(40, 0, 60)'`);
  await sleep(7000); // long enough for the TV to have checked that the join code still shows
  assert.equal(await tv.text('logo'), 'Neon Bar', 'a look that leaves the join code alone stays on');
  assert.ok(await tv.js(`document.getElementById('qr').getBoundingClientRect().width > 40 && !document.querySelector('#qr svg')`), 'the QR code shows, drawn where the look can’t reach');
  assert.ok((await lookSays()).includes('The TV is wearing its look.'), 'the add-on’s row says so');
  await tv.shot('tv-look');
  // Admin's preview is the same page, small: it wears the look too. (So does a Chromecast, which shows that page.)
  await tab(admin, 'live');
  if (await admin.js(`!!document.querySelector('#screen iframe')`)) {
    await admin.until(`document.querySelector('#screen iframe').contentDocument.getElementById('logo')?.textContent === 'Neon Bar'`);
  }
  for (const [css, why] of [['#join { opacity: 0; }', 'hid the join code'], ['#qr { width: 20px !important; }', 'too small to scan']]) {
    wear(css);
    await tv.until(`document.getElementById('logo').textContent === 'OpenSing' && !document.getElementById('look').textContent`, 20000);
    await admin.until(`document.querySelector('#addonList details.addon').textContent.includes('${why}')`);
  }
  wear('#logo { color: rgb(1, 2, 3); }'); // the add-on was mended: it is tried again
  await tv.until(`getComputedStyle(document.getElementById('logo')).color === 'rgb(1, 2, 3)'`, 20000);
  // An add-on's own animation: OpenSing puts an empty layer on the TV for a few seconds, and the add-on's styles draw
  // it. Bursts float where the add-on says. A scene that covers the join code takes the add-on's styles off.
  wear('.scene-fireworks i { width: 10px; height: 10px; background: rgb(255, 0, 0); } .scene-cover { background: #000; z-index: 99 !important; }');
  await tv.until(`document.getElementById('look').textContent.includes('fireworks')`, 20000);
  helper.send(JSON.stringify({ type: 'scene', addon: 'hello', name: 'fireworks', seconds: 4, text: 'Bravo!' }));
  helper.send(JSON.stringify({ type: 'burst', addon: 'hello', text: '👏', where: 'across' }));
  await tv.until(`document.querySelectorAll('.scene.scene-fireworks i').length === 40 && !!document.querySelector('.burst.across')`);
  assert.deepEqual(await tv.js(`[document.querySelector('.scene b').textContent, getComputedStyle(document.querySelector('.scene i')).backgroundColor]`), ['Bravo!', 'rgb(255, 0, 0)']);
  await tv.shot('tv-scene');
  await tv.until(`!document.querySelector('.scene')`, 8000);
  helper.send(JSON.stringify({ type: 'scene', addon: 'hello', name: 'cover', seconds: 20 }));
  await tv.until(`!document.getElementById('look').textContent`, 20000);
  await admin.until(`document.querySelector('#addonList details.addon').textContent.includes('hid the join code')`);
  wear(null);
  await tv.until(`!document.getElementById('look').textContent`);
  await admin.until(`!document.querySelector('#addonList details.addon').textContent.includes('The TV')`); // with no look, the row says nothing about one

  // In the app at the owner's window size: the window buttons take the right of the top bar, the lights stay on one
  // line, and the join info stays in the middle.
  await admin.cdp('Emulation.setDeviceMetricsOverride', { width: 1269, height: 800, deviceScaleFactor: 1, mobile: false });
  await admin.js(`document.documentElement.classList.add('app'); 1`);
  await sleep(300);
  const topBar = await admin.js(`(() => { const r = (id) => document.getElementById(id).getBoundingClientRect(), p = r('party'), l = r('helperState'), g = r('gear'), b = document.querySelector('h1 .box').getBoundingClientRect(); return { lightsTall: document.querySelector('header .lights').getBoundingClientRect().height, offCentre: Math.round((p.left + p.right) / 2 - innerWidth / 2), clear: Math.round(document.querySelector('header .lights').getBoundingClientRect().left - p.right), iconsOff: Math.round(Math.max(...['gear', 'newSession'].map((id) => Math.abs((r(id).top + r(id).bottom) / 2 - (b.top + b.bottom) / 2))) * 10) / 10 }; })()`);
  console.log('top bar in the app at 1269px:', JSON.stringify(topBar));
  assert.ok(topBar.lightsTall < 40, 'the lights stay on one line');
  assert.ok(Math.abs(topBar.offCentre) <= 40 && topBar.clear >= 12, 'the join info is near the middle and clear of the lights');
  assert.ok(topBar.iconsOff <= 1.5, 'the gear and + line up with the logo');
  await admin.shot('admin-app-1269');
  await admin.js(`document.documentElement.classList.remove('app'); 1`);

  // Add-ons, as the app shows them: the app says what's installed and what a marketplace offers (a stand-in here), the
  // helper says how each is. A card's button sends the card's values to its add-on and shows the answer.
  const inApp = await page(null, 1440, 1000);
  await inApp.cdp('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 Chrome/140 Electron/45' });
  await inApp.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    const nothing = () => {}, ok = async () => ({ ok: true }), calls = [];
    const did = (what) => async (...args) => { calls.push([what, ...args]); return { ok: true, text: 'Saved.' }; };
    window.opensing = { calls, chrome: false, restart: nothing, answer: nothing, playing: nothing, close: nothing, onClose: nothing, onConfirm: nothing,
      chooseFolder: async () => null, dismissWhatsNew: did('dismissWhatsNew'),
      whatsNew: async () => ({ version: '0.3.1', notes: [{ version: '0.3.1', lines: ['One thing.'] }, { version: '0.3.0', lines: ['Two.', 'Three.'] }] }),
      addons: { run: did('run'), install: did('install'), remove: did('remove'), turn: did('turn'), folder: did('folder'), addMarket: did('addMarket'), removeMarket: did('removeMarket'),
        list: async () => ({
          here: [{ name: 'hello', title: 'Hello', description: 'An example.', version: '1.0.0', source: 'someone/addons', off: false },
            { name: 'sleepy', title: 'Sleepy', description: 'One that is switched off.', version: '0.1.0', folder: 'C:/sleepy', off: true },
            { name: 'banana-welcome', title: 'Banana welcome', description: 'A banana for every new singer.', version: '1.0.0', folder: 'C:/banana-welcome', off: false }],
          markets: [{ source: 'someone/addons', name: 'Someone’s add-ons', addons: [{ name: 'hello', title: 'Hello', description: 'An example.', version: '1.1.0' },
            { name: 'other', title: 'Other', description: 'Another one.', version: '2.0.0' }] }] }) } };
  })()` });
  await inApp.cdp('Page.navigate', { url: `${BASE}/admin#key=${KEY}&join=127.0.0.1:8798` });
  // The page's own script has run (it writes the join address) and the party has said hello, so a click is heard.
  await inApp.until(`document.getElementById('joinAt').textContent && document.getElementById('code').textContent`);
  // What's new after an update, until Got it.
  assert.deepEqual(await inApp.js(`[document.getElementById('whatsNew').hidden, document.getElementById('whatsNewTitle').textContent,
    [...document.querySelectorAll('#whatsNewList h3, #whatsNewList li')].map((x) => x.textContent)]`),
  [false, 'New in OpenSing 0.3.1', ['0.3.1', 'One thing.', '0.3.0', 'Two.', 'Three.']], 'what’s new shows every version since the last Got it');
  await inApp.shot('admin-whats-new');
  await inApp.click(`document.getElementById('whatsNewOk')`);
  await inApp.until(`document.getElementById('whatsNew').hidden && window.opensing.calls.some((c) => c[0] === 'dismissWhatsNew')`);
  await inApp.click(`document.getElementById('tab-addons')`);
  await inApp.until(`document.querySelectorAll('#addonList details.addon').length === 3`);
  const words = (find) => inApp.js(`${find}.innerText`).then((t) => t.split(/\s+/).join(' '));
  const has = (text, parts, what) => { for (const part of parts) assert.ok(text.includes(part), `${what}: “${part}” in “${text}”`); };
  // Single ones first, then each marketplace. A row is closed until it's clicked: its name and how it is.
  has(await words(`document.querySelectorAll('#addonList .group')[0]`), ['On their own', 'Sleepy', '0.1.0', 'Switched off.'], 'the single add-ons, closed');
  has(await words(`document.querySelectorAll('#addonList .group')[1]`), ['Someone’s add-ons', 'someone/addons', 'Remove', 'Hello', '1.0.0', 'It says: <b>Hello</b>', 'Other', '2.0.0', 'Another one.', 'Add'], 'a marketplace: what is installed from it and what it offers');
  assert.ok(!(await words(`document.getElementById('addonList')`)).includes('Greeting'), 'a closed row keeps its settings to itself');
  await inApp.click(`[...document.querySelectorAll('#addonList summary')].find((s) => s.textContent.startsWith('Hello'))`);
  await inApp.click(`[...document.querySelectorAll('#addonList summary')].find((s) => s.textContent.startsWith('Sleepy'))`);
  has(await words(`document.querySelector('#addonList details.addon[data-name=hello]')`), ['An example.', 'It adds: the effect Tremolo', 'Greeting', 'Save', 'On', 'Update to 1.1.0', 'Remove'], 'an open row: its settings and managing it');
  has(await words(`document.querySelector('#addonList details.addon[data-name=sleepy]')`), ['One that is switched off.', 'Forget it'], 'one that is off, from a folder');
  await inApp.type('#addonList details.addon input[type=text]', 'Ciao');
  await inApp.click(`[...document.querySelectorAll('#addonList details.addon button')].find((b) => b.textContent === 'Save')`);
  await inApp.until(`document.getElementById('addonNote-hello').textContent === 'Saved.'`);
  assert.deepEqual(await inApp.js(`window.opensing.calls.find((c) => c[0] === 'run')`), ['run', 'hello', 'save', { byhand: '', greeting: 'Ciao', mode: 'two', loud: false, speed: 5 }], 'text, a choice, a switch and a slider');
  assert.ok(await inApp.js(`document.querySelector('#addonList details.addon[data-name=hello]').open`), 'the row stays open when the list is drawn again');
  await inApp.click(`document.querySelector('#addonList .offer button')`);
  await inApp.until(`window.opensing.calls.some((c) => c[0] === 'install')`);
  assert.deepEqual(await inApp.js(`window.opensing.calls.find((c) => c[0] === 'install')`), ['install', 'someone/addons', 'other']);
  await inApp.js(`scrollTo(0, 0); 1`);
  await sleep(300);
  await inApp.shot('admin-addons-app');
  assert.equal(await inApp.text('addonToastTitle'), 'An add-on has an update', 'an update is announced when OpenSing opens');
  // What an add-on marked advanced waits under a closed heading, with its instructions as a link; the rest is as before.
  await inApp.until(`!!document.querySelector('#addonList details.addon details.more')`);
  assert.deepEqual(await inApp.js(`(() => { const row = document.querySelector('#addonList details.addon[data-name=hello]'), more = row.querySelector('form details.more');
    return [more.open, more.querySelector('summary').textContent, [...more.querySelectorAll('input')].map((i) => i.name), [...more.querySelectorAll('button')].map((b) => b.textContent),
      more.querySelector('a').href, [...row.querySelectorAll('form > .row button')].map((b) => b.textContent), !!row.querySelector('form > label input[name=greeting]')]; })()`),
    [false, 'Advanced', ['byhand'], ['Do it by hand'], 'https://example.com/guide', ['Save'], true]);
  assert.deepEqual(await inApp.js(`(() => { const d = document.querySelector('#addonList details.addon[data-name=hello] > details.more'); return [d.open, d.querySelector('summary').textContent, [...d.querySelectorAll('ol li')].map((x) => x.textContent)]; })()`),
    [false, 'How to set it up', ['First this.', 'Then that.']], 'its steps are a closed, numbered list');
  // One being built shows, under Advanced, how long each part last took and its own log lines, as text. One installed doesn't.
  assert.deepEqual(await inApp.js(`(() => { const more = document.querySelector('#addonList details.addon[data-name="banana-welcome"] form details.more');
    return [more.open, more.querySelector('summary').textContent, more.querySelector('p').textContent, more.querySelector('pre.log').textContent, !!more.querySelector('b'),
      !!document.querySelector('#addonList details.addon[data-name=hello] pre.log')]; })()`),
    [false, 'Advanced', 'Last took: singer_joined 0.002 s, queue_changed 0.013 s.', '20:01:02 Peeled <b>one</b>\n20:01:03 queue_changed failed: TypeError()', false, false],
    'a folder add-on’s log and timings, under Advanced');
  assert.equal(await inApp.js(`(() => { const p = document.getElementById('addonsPanel'); return Math.max(0, ...[...p.querySelectorAll('.card')].map((c) => Math.round(c.getBoundingClientRect().right - p.getBoundingClientRect().right))); })()`), 0, 'the Add-ons tab fits');

  for (const [w, h] of [[1100, 700], [800, 900], [390, 844]]) {
    await admin.cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 500 });
    await sleep(300);
    assert.equal(await admin.overflow(), 0, `admin fits at ${w}px`);
    for (const t of ['songs', 'live']) {
      await tab(admin, t);
      await sleep(100);
      assert.equal(await admin.overflow(), 0, `${t} fits at ${w}px`);
      assert.ok(await admin.js(`Math.min(...[...document.querySelectorAll('[role=tabpanel] li > div:first-child')].map((d) => d.clientWidth || 999))`) >= 150, `names have room in ${t} at ${w}px`);
    }
    await admin.shot(`admin-${w}`);
  }
  assert.equal(await phone.overflow(), 0);
  assert.deepEqual(problems, []);
  console.log('All page checks passed');
} catch (e) {
  failed = true;
  console.error(String(e.stack).replaceAll(KEY, 'HIDDEN'));
  if (problems.length) console.error('Page errors:', problems.join('\n').replaceAll(KEY, 'HIDDEN'));
} finally {
  kill(chrome);
  kill(dev);
  await sleep(1500);
  process.chdir(MAIN);
  for (const d of [stateDir, profile, root]) { try { rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); } catch (e) { console.error('cleanup:', e.message); } }
}
process.exit(failed ? 1 : 0);
