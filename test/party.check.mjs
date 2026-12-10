// Runs the real Worker locally with its own temporary storage: npm run check
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { relay } from '../relay.mjs';

const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const STATE = 'helper/.tmp/check-state';
const KEY = readFileSync('.dev.vars', 'utf8').match(/^HOST_KEY=(.+)$/m)[1].trim();
const WRANGLER = 'node_modules/wrangler/bin/wrangler.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The public id add-ons are given for a guest (src/index.js), and a queue as add-ons are told it.
const guestId = (gid) => { let h = 5381; for (const c of gid) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0; return `g${h.toString(36)}`; };
const asTold = (queue) => queue.map(({ qid, song, title, artist, singer }) => ({ qid, song, title, artist, singer }));

rmSync(STATE, { recursive: true, force: true });
execFileSync(process.execPath, [WRANGLER, 'd1', 'migrations', 'apply', 'opensing', '--local', '--persist-to', STATE], {
  env: { ...process.env, CI: '1' },
});
let dev = spawn(
  process.execPath,
  [WRANGLER, 'dev', '--ip', '127.0.0.1', '--port', String(PORT), '--inspector-port', '9239', '--persist-to', STATE, '--var', 'BREAK_SECONDS:2'],
  { stdio: 'ignore' },
);

// from: pretend to be another device on the Wi-Fi. base: connect somewhere else, such as through the relay.
async function client(hello, { from, base = BASE } = {}) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/api/party`, from ? { headers: { 'CF-Connecting-IP': from } } : undefined);
  const c = { ws, log: [], state: null, send: (m) => ws.send(JSON.stringify(m)) };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    c.log.push(m);
    if (m.type === 'state') c.state = m;
  };
  ws.onclose = (e) => {
    c.closed = e.code;
  };
  await new Promise((ok, no) => {
    ws.onopen = ok;
    ws.onerror = () => no(new Error('WebSocket failed to open'));
  });
  if (hello) c.send({ type: 'hello', ...hello });
  return c;
}

async function until(test, what) {
  for (let i = 0; i < 100; i++) {
    if (await test()) return; // a condition may need to ask the server
    await sleep(50);
  }
  assert.fail(`timed out: ${what}`);
}

let failed = false;
try {
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${BASE}/api/songs`, { headers: { Authorization: `Bearer ${KEY}` } })).ok) break;
    } catch {
      // still starting
    }
    if (i > 80) throw new Error('The Worker did not start');
    await sleep(500);
  }
  const A = 'aaaaaaaaaaa';
  const B = 'bbbbbbbbbbb';
  const auth = { Authorization: `Bearer ${KEY}` };

  // Files need the host key.
  const file = `${BASE}/api/files/${A}/backing.m4a`;
  assert.equal((await fetch(file)).status, 401);
  assert.equal((await fetch(file, { method: 'PUT', body: 'x', headers: { Authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(file, { method: 'PUT', body: 'sound', headers: auth })).status, 204);
  assert.equal(await (await fetch(file, { headers: auth })).text(), 'sound');
  assert.equal((await fetch(`${BASE}/api/files/${A}/other.txt`, { headers: auth })).status, 404);
  assert.equal((await fetch(`${BASE}/api/files/${A}/lead1.m4a`, { headers: auth })).status, 404);
  assert.equal((await fetch(`${BASE}/api/files/${A}/lead2.m4a`, { headers: auth })).status, 404);

  // Other sites can't connect, nor can a TV with the wrong key.
  const evil = await fetch(`${BASE}/api/party`, { headers: { Upgrade: 'websocket', Origin: 'https://evil.example' } }).catch(() => null);
  assert.ok(!evil || evil.status === 403 || evil.status === 426);
  const bad = await client({ role: 'tv', key: 'wrong' });
  await until(() => bad.log.some((m) => m.type === 'denied'), 'wrong key refused');
  const silent = await client();
  silent.send({ type: 'next', from: null });

  // Guests need the session's code. It's made the first time, and the host sees it.
  const host = await client({ role: 'admin', key: KEY });
  await until(() => host.state, 'the host sees the session');
  let CODE = host.state.session.code;
  assert.match(CODE, /^[A-Z0-9]{6}$/);
  assert.equal((await fetch(`${BASE}/api/songs`)).status, 401, 'the song list needs the code');
  assert.equal((await fetch(`${BASE}/api/songs`, { headers: { 'X-Session-Code': 'WRONG1' } })).status, 401);
  assert.equal((await fetch(`${BASE}/api/songs`, { headers: { 'X-Session-Code': CODE.toLowerCase() } })).status, 200, 'any case works');
  const noCode = await client({ role: 'guest', gid: 'eve-eve-eve-eve-1', name: 'Eve' });
  const wrong = await client({ role: 'guest', gid: 'eve-eve-eve-eve-1', name: 'Eve', code: 'WRONG1' });
  await until(() => noCode.closed === 4002 && wrong.closed === 4002, 'no code or a wrong one is refused');
  assert.match(wrong.log.find((m) => m.type === 'refused').text, /isn’t right/);
  assert.ok(!host.state.singers.includes('Eve'), 'refused guests aren’t singers');
  host.ws.close();

  const ann = await client({ role: 'guest', gid: 'ann-ann-ann-ann-1', name: 'Ann', code: ` ${CODE.slice(0, 3).toLowerCase()} ${CODE.slice(3)}` });
  const bob = await client({ role: 'guest', gid: 'bob-bob-bob-bob-1', name: 'Bob', code: CODE });
  const tv = await client({ role: 'tv', key: KEY });
  const admin = await client({ role: 'admin', key: KEY });
  await until(() => ann.state && bob.state && tv.state && admin.state, 'first state');
  const badAdmin = await client({ role: 'admin', key: 'wrong' });
  await until(() => badAdmin.log.some((m) => m.type === 'denied'), 'wrong admin key refused');
  assert.equal(silent.log.length, 0);

  // Songs wait while there's no helper, and turns are fair.
  ann.send({ type: 'add', id: A, title: 'One', artist: 'X' });
  ann.send({ type: 'add', id: B, title: 'Two', artist: 'X' });
  await until(() => tv.state.queue.length === 2, 'Ann added two');
  bob.send({ type: 'add', id: B, title: 'Two', artist: 'X' });
  await until(() => tv.state.queue.length === 3, 'Bob added one');
  assert.deepEqual(tv.state.queue.map((q) => q.singer), ['Ann', 'Bob', 'Ann']);
  assert.ok(!JSON.stringify(bob.state).includes('ann-ann'), 'guest IDs stay private');
  ann.send({ type: 'add', id: '../../secret', title: 'Bad', artist: '' });
  bob.send({ type: 'remove', qid: tv.state.queue[0].qid });
  for (const type of ['next', 'set', 'make', 'approve']) bob.send({ type, from: null, requests: 'closed', items: [{ id: A, title: 'x' }] });

  // The helper gets one job at a time and keeps it after reconnecting.
  let helper = await client({ role: 'helper', key: KEY, busy: null });
  const jobs = () => helper.log.filter((m) => m.type === 'job').map((m) => m.id);
  await until(() => jobs().length === 1, 'first job');
  assert.deepEqual(jobs(), [A]);
  assert.equal(tv.state.queue.length, 3, 'a guest cannot remove others, skip or add a bad ID');
  assert.equal(tv.state.current, null);
  assert.equal(tv.state.requests, 'open');
  assert.ok(!('wishes' in bob.state) && !('singers' in bob.state), 'guests only get what they need');
  helper.ws.close();
  await until(() => tv.state.helper === false, 'helper shown as off');
  helper = await client({ role: 'helper', key: KEY, busy: A });
  await until(() => tv.state.helper === true, 'helper shown as on');
  await sleep(200);
  assert.deepEqual(jobs(), []);

  // Searching elsewhere is the host's secret: while it's locked, nobody sees it and the server ignores a search.
  assert.equal(ann.state.external, false, 'external search is hidden while locked');
  ann.send({ type: 'search', q: 'hello' });
  await sleep(200);
  assert.ok(!helper.log.some((m) => m.type === 'search'), 'a locked search never reaches the helper');
  admin.send({ type: 'set', banana: true });
  await until(() => admin.state.set.banana === true, 'unlocked');
  assert.equal(ann.state.external, false, 'still hidden: this helper has no add-on');

  // Search results go only to the guest who asked.
  ann.send({ type: 'search', q: 'hello' });
  await until(() => helper.log.some((m) => m.type === 'search'), 'search reached the helper');
  const { rid } = helper.log.find((m) => m.type === 'search');
  helper.send({ type: 'results', rid, items: [{ id: A, title: 'One' }, { id: 'bad' }] });
  await until(() => ann.log.some((m) => m.type === 'results'), 'results');
  assert.equal(ann.log.find((m) => m.type === 'results').items.length, 1);
  assert.ok(!bob.log.some((m) => m.type === 'results'));
  admin.send({ type: 'set', banana: false });
  await until(() => admin.state.set.banana === false, 'locked again');

  // A failed song keeps its place, a ready one plays, and retrying works.
  helper.send({ type: 'failed', id: A, error: 'No audio' });
  await until(() => jobs().includes(B), 'second job');
  helper.send({ type: 'done', id: B, title: 'Two!', artist: 'Y', duration: 10, lyrics: 'aligned', stats: {} });
  await until(() => tv.state.queue[1].job === undefined, 'song B ready');
  assert.equal(tv.state.queue[0].job.error, 'No audio');
  assert.equal((await (await fetch(`${BASE}/api/songs`, { headers: { Authorization: `Bearer ${KEY}` } })).json())[0].title, 'Two!');
  admin.send({ type: 'next', from: null });
  admin.send({ type: 'next', from: null }); // a double click
  await until(() => tv.state.current, 'playing');
  await sleep(200);
  assert.equal(tv.state.current.singer, 'Bob');
  assert.deepEqual(tv.state.queue.map((q) => q.title), ['One', 'Two!']);
  admin.send({ type: 'retry', id: A, upload: true });
  await until(() => jobs().includes(A), 'retry');
  assert.equal(helper.log.findLast((m) => m.type === 'job').upload, true);

  // A newer helper takes over from the old one.
  const newer = await client({ role: 'helper', key: KEY, busy: null, gpu: 'Test card', maker: 2,
    addons: { hello: { title: 'Hello', status: { text: 'Hi' } }, quiz: { title: 'Quiz' } },
    hostButtons: [{ id: 'quiz', label: 'Star' }], host: [{ id: 'quiz', title: 'Announce', note: 'Tell everyone.', fields: [{ name: 'say', label: 'What' }], actions: [{ name: 'go', label: 'Announce', primary: true }] }], makers: [{ id: 'far-away', label: 'Far away' }, { id: 'Bad Id', label: 'x' }, { id: 'asleep', label: 'Asleep', ready: false, why: 'Paste your key first' }],
    now: [{ id: 'quiz', title: 'Rate', labels: ['1', '2', '3'] }],
    request: [{ name: 'extras.note', label: 'A note for the host' }], colours: [{ name: 'Hot pink', c: '#ff4fa3', deep: '#3a0a22', pale: '#ffe6f2' }, { name: 'Bad', c: 'red' }],
    queue: [{ id: 'votes', label: 'Vote' }],
    guest: [{ id: 'vote', title: 'Cheer', note: 'Cheer for a singer.', fields: [{ name: 'for', label: 'Who' }], actions: [{ name: 'cheer', label: 'Cheer', primary: true, run: 'no' }] }] });
  await until(() => helper.closed === 4000, 'old helper replaced');
  await until(() => newer.log.some((m) => m.type === 'job' && m.id === A), 'job handed over');
  const heard = (name) => newer.log.filter((m) => m.type === 'event' && m.name === name).map((m) => m.data);
  assert.deepEqual(heard('queue_changed'), [asTold(tv.state.queue)], 'a helper that connects hears the queue as it is');

  assert.equal(newer.log.findLast((m) => m.type === 'job').where, 'computer', 'songs are made on this computer unless the host chose otherwise');
  await until(() => admin.state.machine?.gpu === 'Test card', 'admin sees the helper’s machine');
  assert.deepEqual(admin.state.machine.addons, { hello: { title: 'Hello', status: { text: 'Hi' } }, quiz: { title: 'Quiz' } }, 'and what its add-ons say');
  assert.ok(!('machine' in tv.state), 'only admin sees the helper’s machine');
  newer.send({ type: 'failed', id: A, error: 'Out of memory' });
  await until(() => admin.state.queue.find((q) => q.song === A)?.job?.stage === 'failed', 'failed on this computer');
  admin.send({ type: 'retry', id: A });
  await until(() => newer.log.filter((m) => m.type === 'job').length === 2, 'Try again');
  // An add-on of the helper's may give guests more to do. A guest's page gets its description, a press goes to the
  // helper with their name and only the fields the card has, and the answer comes back to that guest alone.
  await until(() => ann.state.extras?.[0]?.title === 'Cheer', 'guests see the card');
  assert.deepEqual(ann.state.extras[0].actions, [{ name: 'cheer', label: 'Cheer', primary: true }], 'only what a page needs to draw it');
  assert.ok(!('extras' in tv.state) && !('extras' in admin.state), 'only guests get it');
  ann.send({ type: 'extra', addon: 'vote', action: 'cheer', values: { for: '  Bob  ', sneaky: 'x' } });
  await until(() => newer.log.some((m) => m.type === 'guest'), 'the helper is asked');
  const press = newer.log.find((m) => m.type === 'guest');
  assert.deepEqual([press.addon, press.action, press.values, press.name], ['vote', 'cheer', { for: 'Bob' }, 'Ann']);
  newer.send({ type: 'guestDone', rid: press.rid, addon: 'vote', ok: true, text: 'Ann cheers for Bob' });
  await until(() => ann.log.some((m) => m.type === 'extra'), 'the guest hears back');
  assert.deepEqual(ann.log.find((m) => m.type === 'extra'), { type: 'extra', addon: 'vote', ok: true, text: 'Ann cheers for Bob', toast: false });
  assert.ok(!bob.log.some((m) => m.type === 'extra'), 'nobody else does');
  ann.send({ type: 'extra', addon: 'vote', action: 'no-such-button', values: {} });
  await until(() => ann.log.filter((m) => m.type === 'extra').length === 2, 'a button that isn’t there');
  assert.equal(ann.log.findLast((m) => m.type === 'extra').ok, false);
  // Add-ons can also sit inside the pages: more to fill in when asking for a song, and more colours to choose.
  assert.deepEqual(ann.state.requestFields.map((f) => [f.name, f.label]), [['extras.note', 'A note for the host']], 'guests see the extra field');
  assert.deepEqual(tv.state.gels, [{ name: 'Hot pink', c: '#ff4fa3', deep: '#3a0a22', pale: '#ffe6f2' }], 'every page gets the extra colours, and only real ones');
  const logged = newer.log.length;
  ann.send({ type: 'add', id: B, name: 'Ann', colour: 6, notes: { 'extras.note': '  for Bob  ', 'other.thing': 'x' } });
  await until(() => admin.state.queue.some((q) => q.notes), 'the request is in the queue with what was filled in');
  const noted = admin.state.queue.find((q) => q.notes);
  assert.deepEqual([noted.notes, noted.colour], [[{ label: 'A note for the host', text: 'for Bob' }], 6], 'the host sees the note, and the new colour was taken');
  assert.deepEqual(ann.state.queue.find((q) => q.qid === noted.qid).notes, noted.notes, 'whoever noted sees it too');
  assert.ok(!bob.state.queue.find((q) => q.qid === noted.qid).notes, 'other guests don’t');
  const told = newer.log.slice(logged).find((m) => m.type === 'requested');
  assert.deepEqual([told.request.singer, told.request.notes], ['Ann', { 'extras.note': 'for Bob' }], 'the helper’s add-ons are told');
  admin.send({ type: 'remove', qid: noted.qid });
  await until(() => !admin.state.queue.some((q) => q.qid === noted.qid), 'taken out again');
  // Voting on who sings next: an add-on's button on each song in the guests' queue, and a label it puts on a song.
  // The host sees the label and moves the song if they like: the order stays theirs.
  assert.deepEqual(ann.state.queueButtons, [{ id: 'votes', label: 'Vote' }], 'guests get the button');
  ann.send({ type: 'add', id: B, name: 'Ann' });
  await until(() => admin.state.queue.some((q) => q.song === B), 'a song to vote for');
  const wanted = admin.state.queue.find((q) => q.song === B);
  const pressesBefore = newer.log.filter((m) => m.type === 'guest').length;
  bob.send({ type: 'queueButton', addon: 'votes', qid: wanted.qid });
  await until(() => newer.log.filter((m) => m.type === 'guest').length > pressesBefore, 'the add-on is asked');
  const vote = newer.log.findLast((m) => m.type === 'guest');
  const { singer_id: annId, ...votedFor } = vote.entry;
  assert.deepEqual([vote.addon, vote.name, votedFor], ['votes', 'Bob', { qid: wanted.qid, song: B, title: wanted.title, artist: wanted.artist, singer: 'Ann' }]);
  assert.ok(/^g[0-9a-z]+$/.test(annId) && annId !== vote.id, 'with the singer’s id, which isn’t the voter’s');
  newer.send({ type: 'label', addon: 'votes', qid: wanted.qid, text: '1 vote' });
  newer.send({ type: 'label', addon: 'votes', qid: 999999, text: 'nowhere' });
  newer.send({ type: 'guestDone', rid: vote.rid, addon: 'votes', ok: true, text: 'Voted for Ann', toast: true });
  await until(() => admin.state.queue.find((q) => q.qid === wanted.qid)?.labels?.[0] === '1 vote', 'the host sees the votes on that song');
  assert.deepEqual(bob.state.queue.find((q) => q.qid === wanted.qid).labels, ['1 vote'], 'and so do the guests');
  await until(() => bob.log.some((m) => m.type === 'extra' && m.toast && m.text === 'Voted for Ann'), 'whoever voted is told');
  const order = admin.state.queue.map((q) => q.qid);
  admin.send({ type: 'move', qid: wanted.qid, to: 0 });
  await until(() => admin.state.queue[0].qid === wanted.qid, 'the host moves it up');
  assert.deepEqual(admin.state.queue[0].labels, ['1 vote'], 'its label goes with it');
  admin.send({ type: 'remove', qid: wanted.qid });
  await until(() => !admin.state.queue.some((q) => q.qid === wanted.qid), 'taken out again');
  assert.ok(order.length > 0);
  // For the host: an add-on's button on each song in the queue, its card on the Live tab, and words it shows to
  // everybody: a line for the guests, a box on the TV, words on its card.
  assert.deepEqual([admin.state.hostButtons, admin.state.hostCards[0].title, admin.state.hostCards[0].shown], [[{ id: 'quiz', label: 'Star' }], 'Announce', '']);
  assert.ok(!('hostCards' in ann.state) && !('hostButtons' in tv.state), 'only the host gets them');
  const row = admin.state.queue[0], hostBefore = newer.log.filter((m) => m.type === 'guest').length;
  admin.send({ type: 'hostPress', addon: 'quiz', qid: row.qid });
  await until(() => newer.log.filter((m) => m.type === 'guest').length === hostBefore + 1, 'a button on a song');
  const star = newer.log.findLast((m) => m.type === 'guest');
  assert.deepEqual([star.host, star.entry.qid, star.entry.title], [true, row.qid, row.title]);
  newer.send({ type: 'guestDone', rid: star.rid, addon: 'quiz', ok: true, text: 'Starred', toast: true });
  await until(() => admin.log.some((m) => m.type === 'extra' && m.text === 'Starred'), 'the host is told');
  admin.send({ type: 'hostPress', addon: 'quiz', action: 'go', values: { say: '  The bar is open  ', other: 'x' } });
  await until(() => newer.log.filter((m) => m.type === 'guest').length === hostBefore + 2, 'a button on its card');
  const go = newer.log.findLast((m) => m.type === 'guest');
  assert.deepEqual([go.host, go.action, go.values], [true, 'go', { say: 'The bar is open' }]);
  admin.send({ type: 'hostPress', addon: 'quiz', action: 'no-such', values: {} });
  ann.send({ type: 'hostPress', addon: 'quiz', action: 'go', values: { say: 'I am a guest' } });
  newer.send({ type: 'show', addon: 'quiz', where: 'guests', text: 'The bar is open' });
  newer.send({ type: 'show', addon: 'quiz', where: 'tv', text: 'Ann 3\nBob 2\n3\n4\n5\n6\n7' });
  newer.send({ type: 'show', addon: 'quiz', where: 'host', text: 'Announced.' });
  newer.send({ type: 'show', addon: 'quiz', where: 'everywhere', text: 'no' });
  await until(() => admin.state.hostCards[0].shown === 'Announced.', 'words on the host’s card');
  assert.deepEqual([ann.state.news, bob.state.news], [['The bar is open'], ['The bar is open']], 'a line for every guest');
  assert.deepEqual(tv.state.tvBox, ['Ann 3\nBob 2\n3\n4\n5\n6'], 'a box on the TV, six lines at most');
  assert.equal(newer.log.filter((m) => m.type === 'guest').length, hostBefore + 2, 'a guest can’t press the host’s buttons, and a button that isn’t there does nothing');
  newer.send({ type: 'show', addon: 'quiz', where: 'guests', text: '' });
  await until(() => ann.state.news.length === 0, 'taken away again');
  // The song being sung: add-ons are told when it starts and ends, and guests get an add-on's choices on it.
  const singingNow = admin.state.current;
  assert.ok(newer.log.some((m) => m.type === 'event' && m.name === 'song_started'), 'add-ons were told a song started');
  assert.deepEqual(Object.keys(newer.log.findLast((m) => m.type === 'event' && m.name === 'song_started').data), ['qid', 'song', 'title', 'artist', 'singer', 'singer_id']);
  assert.deepEqual(ann.state.nowButtons, [{ id: 'quiz', title: 'Rate', labels: ['1', '2', '3'] }]);
  const rated = newer.log.filter((m) => m.type === 'guest').length;
  ann.send({ type: 'nowButton', addon: 'quiz', choice: '3' });
  ann.send({ type: 'nowButton', addon: 'quiz', choice: '9' });
  await until(() => newer.log.filter((m) => m.type === 'guest').length === rated + 1, 'a rating reaches the add-on, and a choice it never offered doesn’t');
  const rating = newer.log.findLast((m) => m.type === 'guest');
  assert.deepEqual([rating.now, rating.choice, rating.name, rating.entry.qid, /^g[0-9a-z]+$/.test(rating.id)], [true, '3', 'Ann', singingNow.qid, true], 'with who chose, and an id that is theirs');
  bob.send({ type: 'nowButton', addon: 'quiz', choice: '1' });
  await until(() => newer.log.filter((m) => m.type === 'guest').length === rated + 2, 'another guest');
  assert.notEqual(newer.log.findLast((m) => m.type === 'guest').id, rating.id, 'has another id');
  // Words an add-on keeps on the guests' card and on its own row in the Add-ons tab, with their lines.
  newer.send({ type: 'show', addon: 'vote', where: 'more', text: 'Ann 5\nBob 3' });
  newer.send({ type: 'show', addon: 'quiz', where: 'card', text: '2 songs rated' });
  await until(() => ann.state.extras[0].shown === 'Ann 5\nBob 3' && admin.state.cardWords.quiz === '2 songs rated', 'shown where each belongs');
  // Something an add-on floats up the TV reaches the screens at once, a dozen a second at most, and is never kept.
  for (let i = 0; i < 40; i++) newer.send({ type: 'burst', addon: 'quiz', text: '🔥', by: 'Ann' });
  await until(() => tv.log.some((m) => m.type === 'burst'), 'the TV gets it');
  await sleep(300);
  const floated = tv.log.filter((m) => m.type === 'burst');
  assert.deepEqual([floated[0].text, floated[0].by, floated.length <= 12, ann.log.some((m) => m.type === 'burst')], ['🔥', 'Ann', true, false], 'to screens only, and not a flood');
  // It can go to the phones too, and an add-on's own scene goes to the screens.
  await sleep(1100);
  newer.send({ type: 'burst', addon: 'quiz', text: '👏', where: 'across', phones: true });
  newer.send({ type: 'scene', addon: 'quiz', name: 'fireworks', seconds: 99, text: 'Bravo' });
  await until(() => ann.log.some((m) => m.type === 'burst' && m.where === 'across'), 'a guest gets it');
  await until(() => tv.log.some((m) => m.type === 'scene'), 'the TV gets the scene');
  assert.deepEqual(tv.log.find((m) => m.type === 'scene'), { type: 'scene', name: 'fireworks', seconds: 30, text: 'Bravo', solid: false });
  assert.ok(admin.log.some((m) => m.type === 'scene') && admin.log.some((m) => m.type === 'burst'), 'admin gets them too, for its preview of the TV');
  // An add-on can hide its choices on the song being sung: the host's off switch.
  newer.send({ type: 'nowOn', addon: 'quiz', on: false });
  await until(() => ann.state.nowButtons.length === 0, 'hidden');
  newer.send({ type: 'nowOn', addon: 'quiz', on: true });
  await until(() => ann.state.nowButtons.length === 1, 'and back');
  // A saved song can be made again and deleted, and add-ons are in on both: a store passes them on to other computers.
  const KEEP = 'kkkkkkkkkkk', songsNow = async () => (await fetch(`${BASE}/api/songs?full=1`, { headers: { Authorization: `Bearer ${KEY}` } })).json();
  newer.send({ type: 'done', id: KEEP, title: 'Kept', artist: 'Store', duration: 10, lyrics: 'aligned', stats: { models: ['old.ckpt'] }, made_at: '2026-01-02 03:04:05' });
  await until(async () => (await songsNow()).some((x) => x.id === KEEP), 'a song a store brought is saved');
  const kept = (await songsNow()).find((x) => x.id === KEEP);
  assert.deepEqual([kept.made_at, kept.stats.models], ['2026-01-02 03:04:05', ['old.ckpt']], 'with when it was made, and how');
  assert.ok(!('made_at' in (await (await fetch(`${BASE}/api/songs`, { headers: { Authorization: `Bearer ${KEY}` } })).json())[0]), 'the plain list stays plain');
  // Which songs were made the old way: by an earlier generation of song making than the helper's now. The host's list says so.
  const plain = async () => (await fetch(`${BASE}/api/songs`, { headers: { Authorization: `Bearer ${KEY}` } })).json();
  newer.send({ type: 'done', id: 'nnnnnnnnnnn', title: 'New', artist: 'Store', duration: 10, lyrics: 'aligned', stats: { maker: 2 } });
  newer.send({ type: 'done', id: 'ooooooooooo', title: 'Old', artist: 'Store', duration: 10, lyrics: 'aligned', stats: { seconds: {} } });
  newer.send({ type: 'done', id: 'ccccccccccc', title: 'Disc', artist: 'Store', duration: 10, lyrics: 'cdg', stats: {} });
  await until(async () => (await plain()).some((x) => x.id === 'ccccccccccc'), 'two more');
  const olds = Object.fromEntries((await plain()).map((x) => [x.id, !!x.old]));
  assert.deepEqual([olds[KEEP], olds.nnnnnnnnnnn, olds.ccccccccccc], [false, false, false], 'one that wrote its models down, one of this generation, and a karaoke disc are not old');
  assert.equal(olds.ooooooooooo, true, 'one made before any of that was written down is');
  assert.equal((await songsNow()).find((x) => x.id === 'ooooooooooo').old, true, 'and add-ons are told the same');
  for (const id of ['nnnnnnnnnnn', 'ccccccccccc', 'ooooooooooo']) newer.send({ type: 'removeSong', id });
  await until(async () => !(await plain()).some((x) => x.id === 'ccccccccccc'), 'tidied');
  admin.send({ type: 'remake', id: KEEP });
  await until(() => admin.state.wishes.some((w) => w.song === KEEP && w.job), 'Make again puts the song in line to be made');
  // Added to the queue meanwhile, it is ready to sing as it is: being made again doesn't hold its turn.
  admin.send({ type: 'add', id: KEEP, name: 'Ann' });
  await until(() => admin.state.queue.some((q) => q.song === KEEP), 'queued');
  assert.equal(admin.state.queue.find((q) => q.song === KEEP).job, undefined, 'and not shown as waiting to be made');
  admin.send({ type: 'remove', qid: admin.state.queue.find((q) => q.song === KEEP).qid });
  await until(() => !admin.state.queue.some((q) => q.song === KEEP), 'taken out again');
  // It is handed to the helper in its turn, marked as one to make again (when nothing else is being made).
  const turn = newer.log.findLast((m) => m.type === 'job' && m.id === KEEP);
  if (turn) assert.equal(turn.remake, true);
  newer.send({ type: 'done', id: KEEP, title: 'Kept', artist: 'Store', duration: 10, lyrics: 'aligned', stats: { models: ['new.ckpt'] } });
  await until(async () => (await songsNow()).find((x) => x.id === KEEP)?.stats.models[0] === 'new.ckpt', 'and the new one replaces it');
  assert.notEqual((await songsNow()).find((x) => x.id === KEEP).made_at, '2026-01-02 03:04:05', 'made now');
  admin.send({ type: 'deleteSong', id: KEEP });
  await until(() => newer.log.some((m) => m.type === 'event' && m.name === 'song_removed' && m.data.id === KEEP), 'add-ons are told a song was deleted');
  assert.ok(!(await songsNow()).some((x) => x.id === KEEP), 'and it is gone from the library');
  newer.send({ type: 'done', id: KEEP, title: 'Kept', artist: 'Store', duration: 10, lyrics: 'aligned', stats: {} });
  await until(async () => (await songsNow()).some((x) => x.id === KEEP), 'back');
  const removals = newer.log.filter((m) => m.type === 'event' && m.name === 'song_removed').length;
  newer.send({ type: 'removeSong', id: KEEP }); // a store removing one itself isn't told back
  await until(async () => !(await songsNow()).some((x) => x.id === KEEP), 'a store can remove a song');
  assert.equal(newer.log.filter((m) => m.type === 'event' && m.name === 'song_removed').length, removals);
  // The host's own lists reach add-ons when they change, and an add-on can set them. The charts are left alone.
  const charts = admin.state.lists.filter((l) => l.id.startsWith('chart')).length;
  admin.send({ type: 'list', op: 'create', name: 'For add-ons', song: A });
  await until(() => newer.log.findLast((m) => m.type === 'event' && m.name === 'lists_changed')?.data.lists.some((l) => l.name === 'For add-ons' && l.songs[0] === A), 'lists_changed');
  newer.send({ type: 'setLists', lists: [{ name: 'From the store', songs: [A, B, '../x'], hidden: true }, { name: '' }] });
  await until(() => admin.state.lists.some((l) => l.name === 'From the store'), 'an add-on sets the lists');
  assert.deepEqual([admin.state.lists.filter((l) => l.id.startsWith('chart')).length, admin.state.lists.filter((l) => !l.id.startsWith('chart')).map((l) => [l.name, l.songs, l.hidden])],
    [charts, [['From the store', [A, B], true]]], 'the host’s lists are replaced, cleaned, and the charts stay');
  newer.send({ type: 'setLists', lists: [] });
  await until(() => admin.state.lists.length === charts, 'and can be emptied');

  // An add-on may bring guests in another way than this Wi-Fi: it says where they join, and the TV and admin show it.
  newer.send({ type: 'join', addon: 'quiz', url: 'https://party.example.com/', shown: 'party.example.com tonight' });
  await until(() => tv.state.join === 'https://party.example.com', 'the TV shows the add-on’s address');
  assert.equal(tv.state.joinShown, 'party.example.com tonight', 'written the way the add-on asked');
  assert.equal(admin.state.join, 'https://party.example.com');
  assert.ok(!('join' in ann.state), 'guests are already in');
  newer.send({ type: 'join', addon: 'hello', url: 'javascript:alert(1)' });
  newer.send({ type: 'join', addon: 'hello', url: '' });
  await sleep(200);
  assert.equal(tv.state.join, 'https://party.example.com', 'only a web address is taken, and only its own add-on takes it back');
  newer.send({ type: 'join', addon: 'quiz', url: '' });
  await until(() => tv.state.join === '', 'back to this computer’s own address');
  // An add-on of the helper's may make songs somewhere else: the host can choose it, and the next song goes there.
  assert.deepEqual(admin.state.machine.makers, [{ id: 'far-away', label: 'Far away', ready: true, why: '' }, { id: 'asleep', label: 'Asleep', ready: false, why: 'Paste your key first' }], 'admin sees the helper’s other makers, and which can be used');
  admin.send({ type: 'set', maker: 'asleep' });
  admin.send({ type: 'set', maker: 'somewhere-unknown' });
  admin.send({ type: 'set', maker: 'far-away' });
  await until(() => admin.state.set.maker === 'far-away', 'an add-on’s maker is chosen, and no other name is taken');
  newer.send({ type: 'failed', id: A, error: 'It was down' });
  await until(() => admin.state.queue.find((q) => q.song === A)?.job?.stage === 'failed', 'failed again');
  admin.send({ type: 'retry', id: A });
  await until(() => newer.log.filter((m) => m.type === 'job').length === 3, 'tried again');
  assert.equal(newer.log.findLast((m) => m.type === 'job').where, 'far-away', 'the job says where to make it');
  admin.send({ type: 'set', maker: 'computer' });
  await until(() => admin.state.set.maker === 'computer', 'back to this computer');

  // The host controls playback, and admin sees what the TV is doing.
  const { take, current } = tv.state;
  assert.equal(tv.state.playing, true);
  tv.send({ type: 'player', phase: 'playing', take, pos: 5, dur: 10 });
  await until(() => admin.state.player?.phase === 'playing' && admin.state.player.pos >= 5, 'admin sees the TV');
  admin.send({ type: 'play', on: false, qid: current.qid });
  await until(() => tv.state.playing === false, 'paused');
  admin.send({ type: 'restart', qid: current.qid });
  await until(() => tv.state.playing && tv.state.take === take + 1, 'restarted');
  admin.send({ type: 'set', lead: 500, lead2: -5, volume: 40, sync: 'x', requests: 'nonsense', auto: false });
  await until(() => tv.state.set.volume === 40, 'settings reach the TV');
  assert.deepEqual(tv.state.set, { lead: 100, lead1: 0, lead2: 0, bvox: 100, volume: 40, bgVolume: 35, bgOn: true, bgShuffle: true, bgResume: true, bgSkipIntro: 0, bgFade: 2, sync: 0, gap: 60, screenDelay: 0, requests: 'open', repeats: 'allow', maxPerSinger: 0, auto: false, hold: false, out: 'computer', maker: 'computer', overlap: 4, twoPass: false, duetLookup: false, normalize: false, normalizeTarget: -14, folder: '', folderRefresh: 0, bgPlaylist: '', brand: '', banana: false, historyOn: true, historyPin: false, historyDays: 0 });

  // Only admin controls playback, not the TV. The break between songs stays between 0 and 10 minutes.
  tv.send({ type: 'play', qid: tv.state.current.qid, on: false });
  admin.send({ type: 'set', gap: 9999 });
  await until(() => tv.state.set.gap === 600, 'longest break');
  assert.equal(tv.state.playing, true, 'the TV can’t pause');
  // The sound plays on the computer or on the TV, nowhere else.
  admin.send({ type: 'set', out: 'phone' });
  admin.send({ type: 'set', out: 'tv' });
  await until(() => tv.state.set.out === 'tv', 'sound on the TV');
  admin.send({ type: 'set', out: 'computer' });
  await until(() => tv.state.set.out === 'computer', 'sound back on the computer');
  admin.send({ type: 'set', gap: 60 });
  await until(() => tv.state.set.gap === 60, 'break back to 1 minute');

  // With automatic start off, the next singer waits. A repeated "ended" message doesn't skip anyone.
  const ended = { type: 'ended', take: tv.state.take };
  tv.send({ ...ended, take });
  tv.send(ended);
  tv.send(ended);
  await until(() => tv.state.current?.singer === 'Ann', 'next singer is up');
  await sleep(200);
  assert.equal(tv.state.current.title, 'Two!');
  assert.equal(tv.state.playing, false);
  assert.deepEqual(bob.state.rest, { left: null });
  // Turning it on starts the countdown, and the song then starts by itself.
  admin.send({ type: 'set', auto: true });
  await until(() => tv.state.rest?.left > 0 && tv.state.rest.left <= 2, 'countdown');
  assert.equal(tv.state.playing, false);
  const resting = tv.state.take;
  await until(() => tv.state.playing && !tv.state.rest, 'started after the break');
  assert.equal(tv.state.take, resting);

  // Requests can need approval or be closed. Each guest sees only their own.
  admin.send({ type: 'set', requests: 'ask' });
  await until(() => bob.state.requests === 'ask', 'requests need approval');
  bob.send({ type: 'add', id: B });
  bob.send({ type: 'add', id: B });
  bob.send({ type: 'add', id: B });
  await until(() => admin.state.pending.length === 3, 'requests wait for the host');
  assert.equal(admin.state.queue.length, 1);
  assert.equal(bob.state.pending.length, 3);
  assert.equal(ann.state.pending.length, 0);
  const [yes, no, mine] = admin.state.pending.map((q) => q.qid);
  ann.send({ type: 'remove', qid: yes });
  admin.send({ type: 'approve', qid: yes });
  admin.send({ type: 'approve', qid: yes }); // a double click
  admin.send({ type: 'decline', qid: no });
  bob.send({ type: 'remove', qid: mine });
  await until(() => admin.state.pending.length === 0 && admin.state.queue.length === 2, 'requests answered');
  admin.send({ type: 'set', requests: 'closed' });
  await until(() => bob.state.requests === 'closed', 'requests closed');
  bob.send({ type: 'add', id: B });
  await until(() => bob.log.some((m) => m.type === 'error' && /taking requests/.test(m.text)), 'closed requests refused');

  // The host can add a song for someone without a phone, and move songs.
  const joinedBefore = heard('singer_joined').length;
  admin.send({ type: 'add', id: B, name: 'Nonna' });
  admin.send({ type: 'add', id: B, name: 'BOB' });
  await until(() => admin.state.queue.length === 4, 'host added two');
  assert.deepEqual(admin.state.singers, ['Ann', 'Bob', 'Nonna']);
  const last = admin.state.queue[3];
  admin.send({ type: 'move', qid: last.qid, to: 0 });
  await until(() => tv.state.queue[0].qid === last.qid, 'moved to the top');
  // Add-ons hear of a name the host added (Bob was here already), and of every change to the queue: the songs
  // waiting, in order, as guests see them, without anyone's id.
  await until(() => heard('queue_changed').at(-1)?.[0]?.qid === last.qid, 'add-ons hear of the move');
  assert.deepEqual(heard('queue_changed').at(-1), asTold(tv.state.queue));
  assert.deepEqual(heard('singer_joined').slice(joinedBefore).map((s) => s.singer), ['Nonna'], 'a new name joins, a known one doesn’t');
  assert.match(heard('singer_joined').at(-1).singer_id, /^g[0-9a-z]+$/);

  // Songs made just to be saved come after songs people are waiting for, and can be put on hold.
  const [C, D, E] = ['ccccccccccc', 'ddddddddddd', 'eeeeeeeeeee'];
  const given = () => newer.log.filter((m) => m.type === 'job').map((m) => m.id);
  admin.send({ type: 'make', items: [{ id: C, title: 'Three' }, { id: C, title: 'Again' }, { id: B, title: 'Saved' }, { id: 'bad', title: 'Bad' }, null] });
  await until(() => admin.state.wishes.length === 1, 'one song to make');
  admin.send({ type: 'add', id: D, title: 'Four', name: 'Nonna' });
  await until(() => admin.state.queue.length === 5, 'a queued song to make');
  newer.send({ type: 'failed', id: A, error: 'No audio' });
  await until(() => given().includes(D), 'the queue goes first');
  assert.ok(!given().includes(C));
  // Making progress and an add-on's label aren't changes to the queue, so add-ons aren't told of them.
  const queues = heard('queue_changed').length, four = admin.state.queue.find((q) => q.song === D);
  newer.send({ type: 'progress', id: D, step: 'Separating' });
  newer.send({ type: 'label', addon: 'votes', qid: four.qid, text: '2 votes' });
  await until(() => { const q = admin.state.queue.find((x) => x.qid === four.qid); return q?.job?.step === 'Separating' && q.labels?.includes('2 votes'); }, 'progress and a label');
  newer.send({ type: 'label', addon: 'votes', qid: four.qid, text: '' });
  await until(() => !admin.state.queue.find((x) => x.qid === four.qid).labels, 'the label taken off');
  assert.equal(heard('queue_changed').length, queues, 'no queue_changed for progress or labels');
  admin.send({ type: 'set', hold: true });
  await until(() => admin.state.set.hold, 'on hold');
  newer.send({ type: 'done', id: D, title: 'Four', artist: '', duration: 10, lyrics: 'aligned' });
  await until(() => admin.state.queue.every((q) => q.song !== D || !q.job), 'song D ready');
  await sleep(200);
  assert.ok(!given().includes(C), 'nothing is made while on hold');
  admin.send({ type: 'set', hold: false });
  await until(() => given().includes(C), 'then the saved-song list');
  newer.send({ type: 'done', id: C, title: 'Three', artist: '', duration: 10, lyrics: 'aligned' });
  await until(() => admin.state.wishes.length === 0, 'made and off the list');
  admin.send({ type: 'make', items: [{ id: E, title: 'Five' }] });
  await until(() => given().includes(E), 'another song');
  newer.send({ type: 'failed', id: E, error: 'No audio' });
  await until(() => admin.state.wishes[0]?.job?.stage === 'failed', 'a failed song stays listed');
  admin.send({ type: 'unmake', id: E });
  await until(() => admin.state.wishes.length === 0, 'and can be removed');

  // "Next singer" gives the next singer a break too. The host can start early, or turn the countdown off.
  admin.send({ type: 'next', from: admin.state.current.qid });
  await until(() => tv.state.rest?.left > 0 && !tv.state.playing, 'a break after skipping');
  // +30s adds half a minute, but never makes the break end more than 10 minutes from now.
  admin.send({ type: 'moreTime', take: tv.state.take });
  await until(() => tv.state.rest?.left > 30, '30 seconds more');
  for (let i = 0; i < 25; i++) admin.send({ type: 'moreTime', take: tv.state.take });
  await until(() => tv.state.rest?.left > 590, 'up to 10 minutes');
  await sleep(200);
  assert.ok(tv.state.rest.left <= 600);
  admin.send({ type: 'set', auto: false });
  await until(() => tv.state.rest?.left === null, 'the countdown stops');
  await sleep(2500);
  assert.equal(tv.state.playing, false, 'an old countdown doesn’t start the song');
  admin.send({ type: 'play', on: true, qid: tv.state.current.qid });
  await until(() => tv.state.playing && tv.state.rest === null, 'started by the host');

  // "End song early" asks a TV that's playing to fade out. The song stays up until the TV says it has ended.
  const { take: fading, current: { qid } } = tv.state;
  tv.send({ type: 'player', phase: 'playing', take: fading });
  await until(() => admin.state.player?.phase === 'playing', 'the TV is playing');
  admin.send({ type: 'next', from: qid, fade: true });
  await until(() => tv.log.some((m) => m.type === 'fade' && m.take === fading), 'the TV is asked to fade');
  assert.equal(tv.state.current.qid, qid);
  // If the TV isn't playing, the song ends straight away.
  tv.send({ type: 'player', phase: 'error', take: fading });
  await until(() => admin.state.player?.phase === 'error', 'the TV has stopped');
  admin.send({ type: 'next', from: qid, fade: true });
  await until(() => tv.state.current?.qid !== qid, 'ended without the TV');

  // Guests choose a colour, can add songs for other people, and can pick a colour for one song.
  admin.send({ type: 'set', requests: 'open' });
  const cat = await client({ role: 'guest', gid: 'cat-cat-cat-cat-1', name: 'Cat', colour: 4, code: CODE });
  const dan = await client({ role: 'guest', gid: 'dan-dan-dan-dan-1', name: 'Dan', colour: 99, code: CODE });
  await until(() => cat.state?.requests === 'open' && dan.state, 'two more guests');
  assert.equal(cat.state.colour, 4);
  assert.ok(dan.state.colour >= 0 && dan.state.colour < 6, 'a colour that doesn’t exist is ignored');
  const added = async (who, m) => {
    const before = new Set(admin.state.queue.map((q) => q.qid));
    who.send({ type: 'add', id: B, ...m });
    await until(() => admin.state.queue.some((q) => !before.has(q.qid)), `added ${JSON.stringify(m)}`);
    return admin.state.queue.find((q) => !before.has(q.qid));
  };
  const seen = (who, q) => who.state.queue.find((x) => x.qid === q.qid);
  const own = await added(cat, {}); // a page from before names and colours
  assert.deepEqual([own.singer, own.colour], ['Cat', 4]);
  const red = await added(cat, { name: ' cat ', colour: 0 });
  assert.deepEqual([red.singer, red.colour], ['Cat', 0]);
  assert.equal(seen(admin, own).colour, 4, 'the colour is only for that song');
  const friend = await added(cat, { name: 'Luca', colour: 3 });
  assert.deepEqual([friend.singer, friend.colour], ['Luca', 3]);
  assert.deepEqual([seen(cat, friend).mine, seen(cat, friend).you], [true, false]);
  assert.equal(seen(dan, friend).mine, false);
  const forDan = await added(cat, { name: 'DAN', colour: -1 });
  assert.deepEqual([forDan.singer, forDan.colour], ['Dan', dan.state.colour], 'an existing singer keeps their name and colour');
  assert.deepEqual([seen(dan, forDan).mine, seen(dan, forDan).you], [true, true]);
  // Dan's second song waits for a later round, after Luca's first.
  const danTwo = await added(dan, {});
  const place = (q) => admin.state.queue.findIndex((x) => x.qid === q.qid);
  assert.ok(place(friend) < place(danTwo) && place(forDan) < place(danTwo), 'turns follow the singer, not the phone');
  // Songs for other people count towards the limit of the phone that added them.
  await added(cat, { name: 'Luca' });
  cat.send({ type: 'add', id: B, name: 'Someone new' });
  await until(() => cat.log.some((m) => m.type === 'error' && /up to 5 songs/.test(m.text)), 'the limit is for each phone');
  assert.ok(!admin.state.singers.includes('Someone new'));
  // The singer and whoever added the song can remove it. Nobody else can.
  dan.send({ type: 'remove', qid: friend.qid });
  dan.send({ type: 'remove', qid: forDan.qid });
  await until(() => place(forDan) < 0, 'the singer removed it');
  assert.ok(place(friend) >= 0, 'another guest can’t');
  cat.send({ type: 'remove', qid: friend.qid });
  await until(() => place(friend) < 0, 'whoever added it removed it');
  // Removed songs are kept, so admin can put one back for the same singer.
  const gone = admin.state.history.find((h) => h.how === 'removed' && h.title === friend.title && h.singer === friend.singer);
  assert.ok(gone, 'a removed song is in the history');
  const before = new Set(admin.state.queue.map((q) => q.qid));
  admin.send({ type: 'again', hid: gone.hid });
  await until(() => !admin.state.history.some((h) => h.hid === gone.hid), 'put back');
  const back = admin.state.queue.find((q) => !before.has(q.qid));
  assert.deepEqual([back.singer, back.title, back.colour], [friend.singer, friend.title, friend.colour]);
  admin.send({ type: 'remove', qid: back.qid });
  await until(() => place(back) < 0, 'removed again');
  assert.ok(!('history' in dan.state), 'guests don’t see the history');
  // The name and colour are kept while the host decides.
  admin.send({ type: 'set', requests: 'ask' });
  await until(() => cat.state.requests === 'ask', 'asking first');
  cat.send({ type: 'add', id: B, name: 'Mia', colour: 5 });
  await until(() => cat.state.pending.length === 1 && admin.state.pending.length === 1, 'asked for a friend');
  assert.equal(dan.state.pending.length, 0);
  const [{ qid: asked }] = admin.state.pending;
  admin.send({ type: 'approve', qid: asked });
  await until(() => admin.state.queue.some((q) => q.singer === 'Mia'), 'approved');
  const mia = admin.state.queue.find((q) => q.singer === 'Mia');
  assert.equal(mia.colour, 5);
  assert.equal(seen(cat, mia).mine, true);
  // Changing your name and colour keeps your songs. You can't take over someone else's ID.
  cat.send({ type: 'hello', gid: 'dan-dan-dan-dan-1', name: 'Kate', colour: 2 });
  await until(() => cat.state.colour === 2 && seen(cat, own)?.singer === 'Kate', 'changed name and colour');
  assert.equal(seen(cat, own).you, true);
  assert.equal(seen(dan, danTwo).singer, 'Dan');

  // Lists: admin edits them, guests see the ones that aren't hidden, the TV gets none.
  const listed = (c) => c.state.lists?.map((l) => l.name);
  assert.equal(admin.state.lists.length, 4, 'the starting lists');
  assert.equal(tv.state.lists, undefined);
  cat.send({ type: 'list', op: 'create', name: 'Guest list' });
  admin.send({ type: 'list', op: 'create', name: '  Ours  ', song: A });
  await until(() => listed(admin).includes('Ours'), 'list created');
  assert.ok(!listed(admin).includes('Guest list'), 'guests can’t edit lists');
  const ours = admin.state.lists.at(-1);
  assert.deepEqual(ours.songs, [A]);
  for (const song of [B, B, '../x']) admin.send({ type: 'list', op: 'add', id: ours.id, song });
  admin.send({ type: 'list', op: 'move', id: ours.id, to: 0 });
  admin.send({ type: 'list', op: 'rename', id: ours.id, name: 'Mine' });
  await until(() => admin.state.lists[0].name === 'Mine', 'moved and renamed');
  assert.deepEqual(admin.state.lists[0].songs, [A, B], 'no repeats or bad IDs');
  admin.send({ type: 'list', op: 'hide', id: ours.id, hidden: true });
  await until(() => !listed(cat).includes('Mine'), 'hidden from guests');
  assert.ok(listed(admin).includes('Mine'));
  admin.send({ type: 'list', op: 'remove', id: ours.id, song: A });
  admin.send({ type: 'list', op: 'delete', id: admin.state.lists[1].id });
  await until(() => admin.state.lists.length === 4 && admin.state.lists[0].songs.length === 1, 'song removed and a list deleted');

  // TV pages are screens: any number, counted in admin. They see the player but can't control anything.
  const screen1 = await client({ role: 'screen', key: KEY });
  const screen2 = await client({ role: 'screen', key: KEY, cast: true });
  await until(() => admin.state.screens === 2 && screen1.state && screen2.state, 'two screens');
  assert.equal(admin.state.casts, 1, 'admin knows which TV page is cast');
  screen1.send({ type: 'uncast' });
  admin.send({ type: 'uncast' });
  await until(() => screen2.log.some((m) => m.type === 'uncast'), 'stop casting reaches the cast page');
  assert.ok(!screen1.log.some((m) => m.type === 'uncast'), 'only the cast page is asked, and a screen can’t ask');
  assert.ok('player' in screen1.state && !('lists' in screen1.state), 'screens get the player, not the lists');
  screen1.send({ type: 'set', volume: 1 });
  screen1.send({ type: 'next', from: admin.state.current?.qid ?? null });
  screen2.ws.close();
  await until(() => admin.state.screens === 1, 'a screen closed');
  assert.notEqual(admin.state.set.volume, 1, 'a screen can’t change settings');
  assert.equal(screen1.closed, undefined, 'a new screen doesn’t replace the old one');
  screen1.ws.close();

  // Closed requests let back only guests who joined. A new session has the host's code, a fresh queue, opens requests
  // again, and sends guests away.
  admin.send({ type: 'set', requests: 'closed' });
  await until(() => admin.state.set.requests === 'closed' && tv.state.set.requests === 'closed', 'closed');
  assert.equal(cat.state.session, undefined, 'guests don’t get the session');
  const joinedSoFar = heard('singer_joined').length;
  const late = await client({ role: 'guest', gid: 'fay-fay-fay-fay-1', name: 'Fay', code: CODE });
  await until(() => late.closed === 4002, 'a new guest can’t join while requests are closed');
  assert.match(late.log.find((m) => m.type === 'refused').text, /closed requests/);
  cat.ws.close();
  const catAgain = await client({ role: 'guest', gid: 'cat-cat-cat-cat-1', name: 'Cat', code: CODE });
  await until(() => catAgain.state, 'a guest who joined gets back in');
  admin.send({ type: 'newSession', code: 'ab' });
  admin.send({ type: 'newSession', code: 'x'.repeat(13) });
  await sleep(300);
  assert.equal(admin.state.session.code, CODE, 'a code must be 4 to 12 letters or numbers');
  const lastStarted = admin.state.session.started;
  assert.equal(catAgain.state.sessionStarted, lastStarted, 'guests know when their session started, to drop a request from the last one');
  admin.send({ type: 'newSession', code: 'sing night 2' });
  await until(() => newer.log.some((m) => m.type === 'event' && m.name === 'party_started'), 'add-ons are told a new party began');
  await until(() => admin.state.session.code === 'SINGNIGHT2', 'new session');
  assert.deepEqual([admin.state.set.requests, admin.state.queue.length, admin.state.current, admin.state.singers.length, admin.state.history.length, admin.state.pending.length],
    ['open', 0, null, 0, 0, 0], 'a new session starts empty, with requests open');
  assert.ok(admin.state.session.started >= lastStarted);
  assert.ok(admin.state.lists.length > 0, 'lists stay');
  await until(() => catAgain.closed === 4003 && dan.closed === 4003, 'guests from the last session are sent away');
  const old = await client({ role: 'guest', gid: 'dan-dan-dan-dan-1', name: 'Dan', code: CODE });
  await until(() => old.closed === 4002, 'the old code no longer works');
  CODE = 'SINGNIGHT2';
  const gus = await client({ role: 'guest', gid: 'gus-gus-gus-gus-1', name: 'Gus', code: 'singnight2' });
  await until(() => gus.state && admin.state.singers.includes('Gus'), 'the new code works');
  assert.equal(gus.state.sessionStarted, admin.state.session.started);
  await until(() => heard('singer_joined').at(-1)?.singer === 'Gus', 'add-ons hear Gus join');
  assert.deepEqual(heard('singer_joined').slice(joinedSoFar), [{ singer: 'Gus', singer_id: guestId('gus-gus-gus-gus-1') }], 'Cat coming back, or Fay kept out, isn’t a new singer');
  assert.deepEqual(heard('queue_changed').at(-1), [], 'the new party’s queue is empty');
  gus.ws.close();

  // The host key only works from this computer, even if another device has it.
  const lan = { 'CF-Connecting-IP': '10.0.0.5' };
  const far = await client({ role: 'admin', key: KEY }, { from: '10.0.0.5' });
  const farTv = await client({ role: 'tv', key: KEY }, { from: '10.0.0.5' });
  await until(() => far.closed === 4001 && farTv.closed === 4001, 'host roles refused from another device');
  assert.equal((await fetch(file, { headers: { ...auth, ...lan } })).status, 403, 'files only from this computer');
  assert.equal((await fetch(`${BASE}/api/songs`, { headers: { ...auth, ...lan } })).status, 401, 'the key alone doesn’t open the song list there');
  assert.equal((await fetch(`${BASE}/api/songs`, { headers: { ...lan, 'X-Session-Code': CODE } })).status, 200, 'the code does');

  // After 5 wrong codes, a device waits, even with the right code. Other devices aren't affected.
  const guess = { 'CF-Connecting-IP': '10.0.0.6' };
  for (let i = 0; i < 3; i++) assert.equal((await fetch(`${BASE}/api/songs`, { headers: { ...guess, 'X-Session-Code': `GUESS${i}` } })).status, 401);
  for (let i = 3; i < 5; i++) {
    const g = await client({ role: 'guest', gid: 'guess-guess-guess-1', name: 'G', code: `GUESS${i}` }, { from: '10.0.0.6' });
    await until(() => g.closed === 4002, 'wrong code');
  }
  const right = await client({ role: 'guest', gid: 'guess-guess-guess-1', name: 'G', code: CODE }, { from: '10.0.0.6' });
  await until(() => right.closed === 4002, 'blocked after 5 wrong codes');
  assert.match(right.log.find((m) => m.type === 'refused').text, /Too many wrong codes.*10 minutes/);
  assert.equal((await fetch(`${BASE}/api/songs`, { headers: { ...guess, 'X-Session-Code': CODE } })).status, 401, 'the song list too');
  const other = await client({ role: 'guest', gid: 'other-other-other-1', name: 'O', code: CODE }, { from: '10.0.0.7' });
  await until(() => other.state, 'another device still joins');

  // Admin on another device: off until the host sets a password and turns it on, and then only the live controls.
  const phone = { from: '10.0.0.8' }, PASS = 'party-phone';
  admin.send({ type: 'remote', password: 'short' });
  admin.send({ type: 'remote', on: true });
  await until(() => admin.state.remote && !admin.state.remote.on && !admin.state.remote.set, 'no password, so it stays off');
  admin.send({ type: 'remote', password: PASS });
  await until(() => admin.state.remote.set && !admin.state.remote.on, 'a password alone doesn’t turn it on');
  const early = await client({ role: 'admin', key: PASS }, phone);
  await until(() => early.closed === 4001, 'refused while it’s off');
  admin.send({ type: 'remote', on: true });
  await until(() => admin.state.remote.on, 'on');
  const wrongPass = await client({ role: 'admin', key: 'not-the-password' }, phone);
  await until(() => wrongPass.closed === 4001, 'a wrong password is refused');
  const pad = await client({ role: 'admin', key: PASS }, phone);
  await until(() => pad.state?.limited === true, 'the phone opens admin with the password');
  assert.equal(admin.state.limited, false, 'this computer’s admin isn’t limited');
  const padTv = await client({ role: 'tv', key: PASS }, phone);
  const hereWithPass = await client({ role: 'admin', key: PASS });
  await until(() => padTv.closed === 4001 && hereWithPass.closed === 4001, 'the password only opens admin, and only from another device');
  const padAuth = { Authorization: `Bearer ${PASS}`, 'CF-Connecting-IP': '10.0.0.8' };
  assert.equal((await fetch(`${BASE}/api/songs`, { headers: padAuth })).status, 200, 'the phone gets the song list');
  assert.equal((await fetch(file, { headers: padAuth })).status, 403, 'but never the sound files');
  const wasSet = { ...admin.state.set }, wasCode = admin.state.session.code;
  pad.send({ type: 'set', volume: wasSet.volume === 37 ? 38 : 37, out: wasSet.out === 'tv' ? 'computer' : 'tv', banana: !wasSet.banana, folder: 'C:\\elsewhere' });
  await until(() => admin.state.set.volume !== wasSet.volume, 'the phone changes the volume');
  assert.deepEqual([admin.state.set.out, admin.state.set.banana, admin.state.set.folder], [wasSet.out, wasSet.banana, wasSet.folder], 'but not the settings');
  pad.send({ type: 'newSession', code: 'PHONE1' });
  pad.send({ type: 'remote', password: 'taken-over' });
  admin.send({ type: 'set', volume: wasSet.volume });
  await until(() => admin.state.set.volume === wasSet.volume, 'volume back');
  assert.equal(admin.state.session.code, wasCode, 'the phone can’t start a new session');
  const still = await client({ role: 'admin', key: PASS }, phone);
  await until(() => still.state?.limited, 'or change the password');
  admin.send({ type: 'remote', on: false });
  await until(() => pad.closed === 4001 && still.closed === 4001 && !admin.state.remote.on, 'turning it off sends the phone away');

  // A page sending far too much is slowed down.
  for (let i = 0; i < 40; i++) other.send({ type: 'search', q: 'x' });
  await until(() => other.log.some((m) => m.type === 'error' && /too fast/.test(m.text)), 'too fast');
  assert.equal(other.log.filter((m) => /too fast/.test(m.text ?? '')).length, 1, 'said once');
  other.ws.close();

  // Through the relay, a device can't claim to be this computer: the relay puts in its real address.
  const lanAddress = Object.values(networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal)?.address;
  if (lanAddress) {
    const r = await relay({ host: '0.0.0.0', port: PORT + 1, inner: PORT });
    const via = `http://${lanAddress}:${PORT + 1}`;
    const fake = await fetch(`${via}/api/songs`, { headers: { ...auth, 'CF-Connecting-IP': '127.0.0.1' } });
    assert.equal(fake.status, 401, 'a fake address is replaced');
    assert.equal((await fetch(`${via}/api/songs`, { headers: { 'X-Session-Code': CODE } })).status, 200, 'pages and the song list pass through');
    const sneak = await client({ role: 'admin', key: KEY }, { base: via, from: '127.0.0.1' });
    await until(() => sneak.closed === 4001, 'no host roles through the relay from another address');
    const viaGuest = await client({ role: 'guest', gid: 'relay-relay-relay-1', name: 'R', code: CODE }, { base: via });
    await until(() => viaGuest.state, 'guests connect through the relay');
    viaGuest.ws.close();
    // The door for add-ons' ways in: whoever comes through it can be a guest and nothing else, even from this computer,
    // with the host's key, or with the password for admin on another device.
    const door = await relay({ host: '127.0.0.1', port: PORT + 2, inner: PORT, as: 'outside' });
    const through = `http://127.0.0.1:${PORT + 2}`;
    assert.equal((await fetch(`${through}/api/songs`, { headers: auth })).status, 401, 'the host’s key opens nothing through the door');
    assert.equal((await fetch(`${through}/api/songs`, { headers: { 'X-Session-Code': CODE } })).status, 200, 'the party’s code does');
    const doorAdmin = await client({ role: 'admin', key: KEY }, { base: through });
    await until(() => doorAdmin.closed === 4001, 'no admin through the door');
    admin.send({ type: 'remote', password: PASS });
    admin.send({ type: 'remote', on: true });
    await until(() => admin.state.remote.on, 'admin on another device is on');
    const doorPhone = await client({ role: 'admin', key: PASS }, { base: through });
    await until(() => doorPhone.closed === 4001, 'not with the password for admin on another device either');
    assert.equal((await fetch(`${through}/api/songs`, { headers: { Authorization: `Bearer ${PASS}` } })).status, 401, 'nor the song list with it');
    admin.send({ type: 'remote', on: false });
    const doorGuest = await client({ role: 'guest', gid: 'door-door-door-door1', name: 'D', code: CODE }, { base: through });
    await until(() => doorGuest.state, 'a guest with the code comes in through the door');
    doorGuest.ws.close();
    door.closeAllConnections();
    door.close();
    const here = await client({ role: 'admin', key: KEY }, { base: `http://127.0.0.1:${PORT + 1}` });
    await until(() => here.state, 'this computer still gets in through the relay');
    here.ws.close();
    r.close();
  } else console.log('No network address, so the relay check was skipped.');

  // With automatic start on, a song that becomes ready while nothing is up starts after its break: when it finishes
  // being made, or when it's added to an empty queue. The party's first song still waits for the host.
  const late3 = 'lllllllllll';
  admin.send({ type: 'set', auto: true, requests: 'open' });
  admin.send({ type: 'add', id: B, name: 'Hal' });
  await until(() => admin.state.queue.some((q) => q.song === B), 'a ready song is waiting');
  await sleep(2500);
  assert.equal(admin.state.current, null, 'the first song waits for the host');
  admin.send({ type: 'next', from: null });
  await until(() => tv.state.playing, 'the host starts the first song');
  admin.send({ type: 'add', id: late3, title: 'Three', name: 'Hal' });
  await until(() => admin.state.queue.some((q) => q.song === late3 && q.job), 'the next song is being made');
  tv.send({ type: 'ended', take: tv.state.take });
  await until(() => admin.state.current === null, 'nothing is ready, so nothing is up');
  newer.send({ type: 'done', id: late3, title: 'Three', artist: 'Z', duration: 10, lyrics: 'aligned', stats: {} });
  await until(() => tv.state.current?.title === 'Three' && tv.state.playing, 'it starts once it’s made');
  tv.send({ type: 'ended', take: tv.state.take });
  await until(() => admin.state.current === null && !admin.state.queue.length, 'the queue is empty');
  admin.send({ type: 'add', id: B, name: 'Hal' });
  await until(() => tv.state.current?.title === 'Two!' && tv.state.playing, 'a ready song added now starts too');

  // A long queue reaches add-ons whole: a helper that connects hears all of it, and a change at its end is a change.
  const already = admin.state.queue.length, long = '🍌'.repeat(75);
  for (let i = 0; i < 150; i++) admin.send({ type: 'add', id: 'zzzzzzzzzzz', title: long, artist: long, name: 'Nonna' });
  await until(() => admin.state.queue.length === already + 150, '150 songs added');
  const fresh = await client({ role: 'helper', key: KEY, busy: null });
  const toFresh = () => fresh.log.filter((m) => m.type === 'event' && m.name === 'queue_changed').map((m) => m.data);
  await until(() => toFresh().length, 'a new helper hears the queue');
  assert.ok(Buffer.byteLength(JSON.stringify(toFresh()[0])) > 64_000, 'more than a helper used to take in one message');
  assert.deepEqual(toFresh()[0], asTold(admin.state.queue), 'all of it');
  const end = toFresh()[0].at(-1).qid;
  admin.send({ type: 'remove', qid: end });
  await until(() => toFresh().length === 2, 'a change at its end is told');
  assert.deepEqual(toFresh()[1], toFresh()[0].filter((q) => q.qid !== end));
  fresh.ws.close();

  // A newer TV page takes over from the old one.
  const tv2 = await client({ role: 'tv', key: KEY });
  await until(() => tv.closed === 4000 && tv2.state, 'old TV replaced');
  await until(() => admin.state.player?.phase === 'locked', 'the new TV needs a click');
  tv2.ws.close();
  await until(() => admin.state.player === null, 'TV shown as closed');

  // A song paused at 30 s comes back paused at 30 s after a restart, and an ordinary state message doesn't pause a playing song.
  if (!admin.state.current) {
    admin.send({ type: 'add', id: B, name: 'Ann' });
    await until(() => admin.state.current, 'song ready for resume check');
  }
  admin.send({ type: 'play', qid: admin.state.current.qid, on: true });
  await until(() => admin.state.playing, 'song playing before pause/restart');
  const tv3 = await client({ role: 'tv', key: KEY });
  await until(() => tv3.state, 'tv3 connected');
  tv3.send({ type: 'pos', take: admin.state.take, pos: 30 });
  admin.send({ type: 'play', qid: admin.state.current.qid, on: false });
  await until(() => !admin.state.playing && admin.state.resumePos === 30, 'paused at 30 s');
  const savedQid = admin.state.current.qid;
  tv3.ws.close();
  admin.ws.close();
  if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(dev.pid), '/T', '/F'], { stdio: 'ignore' });
  else dev.kill();
  await sleep(500);
  dev = spawn(
    process.execPath,
    [WRANGLER, 'dev', '--ip', '127.0.0.1', '--port', String(PORT), '--inspector-port', '9239', '--persist-to', STATE, '--var', 'BREAK_SECONDS:2'],
    { stdio: 'ignore' },
  );
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${BASE}/api/songs`, { headers: auth })).ok) break;
    } catch {
      // still starting
    }
    if (i > 200) assert.fail('restarted server did not answer');
    await sleep(100);
  }
  await fetch(`${BASE}/api/pause-on-launch`, { method: 'POST', headers: auth });
  const admin2 = await client({ role: 'admin', key: KEY });
  await until(() => admin2.state, 'admin reconnected after restart');
  assert.equal(admin2.state.current?.qid, savedQid, 'same song after restart');
  assert.equal(admin2.state.playing, false, 'paused song comes back paused after restart');
  assert.equal(admin2.state.resumePos, 30, 'paused song comes back at 30 s after restart');
  admin2.send({ type: 'play', qid: admin2.state.current.qid, on: true });
  await until(() => admin2.state.playing, 'song playing after resume');
  const h2 = await client({ role: 'helper', key: KEY, fresh: false });
  await until(() => h2.state, 'non-fresh helper connected');
  admin2.send({ type: 'set', gap: 60 });
  await until(() => admin2.state.set.gap === 60, 'ordinary state message processed');
  assert.equal(admin2.state.playing, true, 'an ordinary state message does not pause a playing song');
  h2.ws.close();
  admin2.ws.close();

  console.log('All party checks passed');
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  // Stop Wrangler and the Worker process it started.
  if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(dev.pid), '/T', '/F'], { stdio: 'ignore' });
  else dev.kill();
  await sleep(500);
  rmSync(STATE, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
process.exit(failed ? 1 : 0);
