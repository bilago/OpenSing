import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// Stub cloudflare:workers DurableObject and JSON imports so src/index.js runs directly in Node.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      return { url: 'node:cloudflare-workers-stub', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'node:cloudflare-workers-stub') {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
      };
    }
    if (url.endsWith('.json')) {
      const filePath = new URL(url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
      const data = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(data);
      const skip = new Set(['private', 'public', 'protected', 'default', 'class', 'export', 'import', 'package', 'interface', 'implements', 'static', 'yield', 'await', 'enum']);
      const named = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? Object.entries(parsed).filter(([k]) => /^[A-Za-z_$][\w$]*$/.test(k) && !skip.has(k)).map(([k, v]) => `export const ${k} = ${JSON.stringify(v)};`).join('\n')
        : '';
      return { format: 'module', shortCircuit: true, source: `export default ${data};\n${named}` };
    }
    return nextLoad(url, context);
  },
});

const { Party } = await import('../src/index.js');
const { ordered } = await import('../src/turns.js');
const { matching, versions } = await import('../public/party.js');

function createD1() {
  const db = new DatabaseSync(':memory:');
  const migDir = path.resolve('migrations');
  for (const file of fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(migDir, file), 'utf8'));
  }
  return {
    raw: db,
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...args) { params = args; return stmt; },
        async first() { return db.prepare(sql).get(...params) ?? null; },
        async all() { return { results: db.prepare(sql).all(...params) }; },
        async run() { return db.prepare(sql).run(...params); },
      };
      return stmt;
    },
  };
}

function createSocket(attachment = {}) {
  let att = { ...attachment };
  const sent = [];
  const closed = [];
  return {
    readyState: 1,
    sent,
    closed,
    serializeAttachment(next) { att = next; },
    deserializeAttachment() { return att; },
    send(raw) { sent.push(JSON.parse(raw)); },
    close(code, reason) { closed.push({ code, reason }); },
    last(type) { return [...sent].reverse().find((m) => m.type === type); },
  };
}

async function createParty(seedState = null) {
  const kv = new Map();
  if (seedState) kv.set('state', seedState);
  const sockets = [];
  let pendingInit = Promise.resolve();
  const ctx = {
    storage: {
      kv: {
        get: (k) => kv.get(k),
        put: (k, v) => kv.set(k, v),
      },
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
    blockConcurrencyWhile(fn) {
      pendingInit = Promise.resolve().then(fn);
      return pendingInit;
    },
    waitUntil() {},
    getWebSockets: () => sockets,
    acceptWebSocket(ws) { sockets.push(ws); },
  };
  const env = { DB: createD1(), AUDIO: { delete: async () => {} } };
  const party = new Party(ctx, env);
  await pendingInit;
  return { party, env, sockets, kv };
}

async function insertSong(env, id, title, artist, lyrics = 'cdg', duration = 180, stats = '{}') {
  await env.DB.prepare('INSERT INTO songs (id, title, artist, duration, lyrics, stats) VALUES (?, ?, ?, ?, ?, ?)').bind(id, title, artist, duration, lyrics, stats).run();
}

test('hello prevents two guests from joining with the same name and allows reconnects', async () => {
  const { party, env, sockets } = await createParty();
  const code = party.s.session.code;

  const ws1 = createSocket({ ip: '1.1.1.1' });
  sockets.push(ws1);
  await party.hello(ws1, { role: 'guest', gid: 'guest-aaaaaaaaaaaa0001', name: 'Bill', code });
  assert.equal(ws1.closed.length, 0);
  assert.equal(party.s.singers['guest-aaaaaaaaaaaa0001']?.name, 'Bill');

  // Same guest reconnecting with same gid succeeds.
  const ws1b = createSocket({ ip: '1.1.1.1' });
  sockets.push(ws1b);
  await party.hello(ws1b, { role: 'guest', gid: 'guest-aaaaaaaaaaaa0001', name: 'Bill', code });
  assert.equal(ws1b.closed.length, 0);

  // Different guest with same name (different case) is refused.
  const ws2 = createSocket({ ip: '2.2.2.2' });
  sockets.push(ws2);
  await party.hello(ws2, { role: 'guest', gid: 'guest-bbbbbbbbbbbb0002', name: 'bill', code });
  assert.equal(ws2.closed[0]?.code, 4002);
  assert.match(ws2.last('refused')?.text ?? '', /already in this party/i);

  // Already-connected guest renaming to an existing singer gets an error without disconnect.
  const ws3 = createSocket({ ip: '3.3.3.3' });
  sockets.push(ws3);
  await party.hello(ws3, { role: 'guest', gid: 'guest-cccccccccccc0003', name: 'Alex', code });
  assert.equal(ws3.closed.length, 0);
  await party.hello(ws3, { role: 'guest', gid: 'guest-cccccccccccc0003', name: 'BILL', code });
  assert.equal(ws3.closed.length, 0);
  assert.match(ws3.last('error')?.text ?? '', /already in this party/i);

  // If admin created a placeholder singer ('host-...') before the guest joined on their phone, the phone claims it.
  const admin = createSocket({ role: 'admin' });
  sockets.push(admin);
  await insertSong(env, 'fClaim00001', 'Claimed Song', 'Artist', 'cdg', 180);
  await party.admin(admin, admin.deserializeAttachment(), { type: 'add', id: 'fClaim00001', name: 'Jordan', key: 0 });
  const ws4 = createSocket({ ip: '4.4.4.4' });
  sockets.push(ws4);
  await party.hello(ws4, { role: 'guest', gid: 'guest-dddddddddddd0004', name: 'Jordan', code });
  assert.equal(ws4.closed.length, 0);
  assert.equal(party.s.queue.find((q) => q.song === 'fClaim00001')?.gid, 'guest-dddddddddddd0004');
});

test('wrong session code refuses guest and locks out after repeated failures', async () => {
  const { party, sockets } = await createParty();
  for (let i = 0; i < 6; i++) {
    const ws = createSocket({ ip: '9.9.9.9' });
    sockets.push(ws);
    await party.hello(ws, { role: 'guest', gid: `guest-wrong000000000${i}`, name: `User${i}`, code: 'WRONG' });
    assert.equal(ws.closed[0]?.code, 4002);
  }
  const locked = createSocket({ ip: '9.9.9.9' });
  sockets.push(locked);
  await party.hello(locked, { role: 'guest', gid: 'guest-wrong0000000099', name: 'ValidUser', code: party.s.session.code });
  assert.equal(locked.closed[0]?.code, 4002);
  assert.match(locked.last('refused')?.text ?? '', /Too many wrong codes/i);
});

test('admin add supports adding and swapping a queued song for the same singer', async () => {
  const { party, env, sockets } = await createParty();
  await insertSong(env, 'fSong000001', 'Basket Case', 'Greenday', 'cdg', 180);
  await insertSong(env, 'fSong000002', 'Longview', 'Greenday', 'cdg', 200);
  await insertSong(env, 'fSong000003', 'Waterloo', 'Abba', 'cdg', 170);

  const admin = createSocket({ role: 'admin' });
  sockets.push(admin);

  // Admin adds first song for Bill and one for Sam.
  const sendAdmin = (m) => party.admin(admin, admin.deserializeAttachment(), m);
  await sendAdmin({ type: 'add', id: 'fSong000001', name: 'Bill', key: 0 });
  await sendAdmin({ type: 'add', id: 'fSong000003', name: 'Sam', key: 0 });
  assert.equal(party.s.queue.length, 2);
  const billQid = party.s.queue[0].qid;
  const samQid = party.s.queue[1].qid;

  // Swap Bill's queued song to Longview in-place.
  await sendAdmin({ type: 'add', id: 'fSong000002', name: 'Bill', key: -1.5, duet: true, partner: 'Sam', swapQid: billQid });
  assert.equal(party.s.queue.length, 2);
  assert.equal(party.s.queue[0].qid, billQid);
  assert.equal(party.s.queue[0].title, 'Longview');
  assert.equal(party.s.queue[0].key, -1.5);
  assert.equal(party.s.queue[0].duet, true);
  assert.equal(party.s.queue[0].partner, 'Sam');
  assert.equal(admin.last('added')?.swapped, true);

  // Trying to swap Sam's qid while adding for Bill does NOT overwrite Sam's song.
  await sendAdmin({ type: 'add', id: 'fSong000001', name: 'Bill', key: 0, swapQid: samQid });
  assert.equal(party.s.queue.length, 3);
  assert.equal(party.s.queue.find((q) => q.qid === samQid)?.title, 'Waterloo');
});

test('editSong updates D1, queue/history, connected helper, and fromHelper overlays D1 titles', async () => {
  const { party, env, sockets } = await createParty();
  await insertSong(env, 'fmSwWctApBI', 'Greenday', 'Basket Case', 'cdg', 180);

  const admin = createSocket({ role: 'admin' });
  const helper = createSocket({ role: 'helper', machine: {} });
  const guest = createSocket({ role: 'guest', gid: 'guest-aaaaaaaaaaaa0001', fid: 'f1', bid: 'b1' });
  party.s.singers['guest-aaaaaaaaaaaa0001'] = { last: 0, colour: 0, name: 'Bill' };
  sockets.push(admin, helper, guest);

  const sendAdmin = (m) => party.admin(admin, admin.deserializeAttachment(), m);
  await sendAdmin({ type: 'add', id: 'fmSwWctApBI', name: 'Bill', key: 0 });
  await sendAdmin({ type: 'editSong', id: 'fmSwWctApBI', title: 'Basket Case', artist: 'Greenday' });

  const row = await env.DB.prepare('SELECT title, artist FROM songs WHERE id = ?').bind('fmSwWctApBI').first();
  assert.deepEqual({ ...row }, { title: 'Basket Case', artist: 'Greenday' });
  assert.equal(party.s.queue[0].title, 'Basket Case');
  assert.equal(party.s.queue[0].artist, 'Greenday');
  assert.deepEqual(helper.last('editSong'), { type: 'editSong', id: 'fmSwWctApBI', title: 'Basket Case', artist: 'Greenday' });
  assert.equal(guest.last('catalogue')?.type, 'catalogue');

  // fromHelper overlays D1 title/artist/votes onto stale helper metadata, and leaves unsaved/deleted songs as-is.
  await party.voteSong('host', { id: 'fmSwWctApBI', v: 1 });
  await party.fromHelper({
    type: 'files',
    rid: 'f1',
    q: 'greenday',
    items: [
      { id: 'fmSwWctApBI', title: 'Greenday', artist: 'Basket Case', duration: 180, kind: 'cdg' },
      { id: 'fUnsaved001', title: 'Unsaved Song', artist: 'Someone', duration: 150, kind: 'cdg' },
    ],
  });
  const filesMsg = guest.last('files');
  assert.equal(filesMsg.items[0].title, 'Basket Case');
  assert.equal(filesMsg.items[0].artist, 'Greenday');
  assert.equal(filesMsg.items[0].up, 1);
  assert.equal(filesMsg.items[0].down, 0);
  assert.equal(filesMsg.items[1].title, 'Unsaved Song');

  await party.fromHelper({
    type: 'book',
    rid: 'b1',
    letter: 'B',
    sort: 'title',
    page: 0,
    pages: 1,
    anchor: 0,
    total: 1,
    items: [{ id: 'fmSwWctApBI', title: 'Greenday', artist: 'Basket Case', duration: 180, kind: 'cdg' }],
  });
  assert.equal(guest.last('book').items[0].title, 'Basket Case');
  assert.equal(guest.last('book').items[0].up, 1);
});

test('startup syncs D1 titles onto restored session state unless song was deleted', async () => {
  const seed = {
    seq: 2,
    current: { qid: 1, gid: 'g1', song: 'fSaved000001', title: 'Old Title', artist: 'Old Artist', key: 0, round: 1 },
    queue: [{ qid: 2, gid: 'g1', song: 'fDeleted0001', title: 'Kept Deleted Title', artist: 'Deleted Artist', key: 0, round: 1 }],
    pending: [],
    wishes: [],
    history: [],
    singers: { g1: { last: 1, colour: 0, name: 'Bill' } },
    jobs: {},
    playing: false,
    take: 0,
    rest: null,
    resumePos: 0,
  };
  const kv = new Map([['state', seed]]);
  const sockets = [];
  const env = { DB: createD1(), AUDIO: { delete: async () => {} } };
  await insertSong(env, 'fSaved000001', 'New Library Title', 'New Library Artist', 'cdg', 180);

  let pendingInit;
  const ctx = {
    storage: { kv: { get: (k) => kv.get(k), put: (k, v) => kv.set(k, v) }, setAlarm: async () => {}, deleteAlarm: async () => {} },
    blockConcurrencyWhile(fn) { pendingInit = Promise.resolve().then(fn); return pendingInit; },
    waitUntil() {},
    getWebSockets: () => sockets,
    acceptWebSocket(ws) { sockets.push(ws); },
  };
  const party = new Party(ctx, env);
  await pendingInit;

  assert.equal(party.s.current.title, 'New Library Title');
  assert.equal(party.s.current.artist, 'New Library Artist');
  assert.equal(party.s.queue[0].title, 'Kept Deleted Title');
});

test('voteSong and favSong toggle and persist votes and favorites', async () => {
  const { party, env, sockets } = await createParty();
  await insertSong(env, 'fVote000001', 'Song One', 'Artist One', 'cdg', 180);
  const admin = createSocket({ role: 'admin' });
  sockets.push(admin);

  await party.voteSong('host', { id: 'fVote000001', v: 1 });
  let row = await env.DB.prepare('SELECT up, down FROM songs WHERE id = ?').bind('fVote000001').first();
  assert.deepEqual({ ...row }, { up: 1, down: 0 });

  // Switch vote to -1.
  await party.voteSong('host', { id: 'fVote000001', v: -1 });
  row = await env.DB.prepare('SELECT up, down FROM songs WHERE id = ?').bind('fVote000001').first();
  assert.deepEqual({ ...row }, { up: 0, down: 1 });

  // Undo vote.
  await party.voteSong('host', { id: 'fVote000001', v: 0 });
  row = await env.DB.prepare('SELECT up, down FROM songs WHERE id = ?').bind('fVote000001').first();
  assert.deepEqual({ ...row }, { up: 0, down: 0 });

  // Favorite and unfavorite.
  await party.toggleFavorite('host', { id: 'fVote000001' });
  assert.equal(party.favsByVoter.get('host')?.has('fVote000001'), true);
  await party.toggleFavorite('host', { id: 'fVote000001' });
  assert.equal(party.favsByVoter.get('host')?.has('fVote000001'), false);
});

test('sendHistory uses live D1 title unless deleted, and forget respects active queue', async () => {
  const { party, env, sockets } = await createParty();
  await insertSong(env, 'fHist000001', 'Original Name', 'Original Artist', 'cdg', 180);
  const admin = createSocket({ role: 'admin' });
  const guest = createSocket({ role: 'guest', gid: 'guest-hist0000000001' });
  party.s.singers['guest-hist0000000001'] = { last: 0, colour: 0, name: 'Bill' };
  sockets.push(admin, guest);
  const sendAdmin = (m) => party.admin(admin, admin.deserializeAttachment(), m);

  await party.recordUserHistory({ gid: 'guest-hist0000000001', colour: 0, song: 'fHist000001', title: 'Original Name', artist: 'Original Artist', key: 2 });
  await sendAdmin({ type: 'editSong', id: 'fHist000001', title: 'Updated Name', artist: 'Updated Artist' });
  await party.sendHistory(guest, 'Bill');
  let hist = guest.last('myHistory');
  assert.equal(hist.items[0].title, 'Updated Name');
  assert.equal(hist.items[0].saved, true);
  assert.equal(hist.lastKeys['fHist000001'], 2);

  // If added to queue, deleteSong refuses; after removal, forget deletes it and history falls back to stored snapshot.
  await sendAdmin({ type: 'add', id: 'fHist000001', name: 'Bill', key: 0 });
  assert.equal(await party.forget('fHist000001', true), false);
  await sendAdmin({ type: 'remove', qid: party.s.queue[0].qid });
  assert.equal(await party.forget('fHist000001', true), true);

  await party.sendHistory(guest, 'Bill');
  hist = guest.last('myHistory');
  assert.equal(hist.items[0].title, 'Original Name');
  assert.equal(hist.items[0].saved, false);
});

test('move during countdown swaps current song and editList manages custom lists', async () => {
  const { party, env, sockets } = await createParty();
  await insertSong(env, 'fMove000001', 'First Song', 'Artist A', 'cdg', 180);
  await insertSong(env, 'fMove000002', 'Second Song', 'Artist B', 'cdg', 180);
  const admin = createSocket({ role: 'admin' });
  sockets.push(admin);
  const sendAdmin = (m) => party.admin(admin, admin.deserializeAttachment(), m);

  await sendAdmin({ type: 'add', id: 'fMove000001', name: 'Bill', key: 0 });
  await sendAdmin({ type: 'add', id: 'fMove000002', name: 'Sam', key: 0 });
  // Simulate current song counting down (rest !== null).
  party.s.current = party.s.queue.shift();
  party.s.rest = Date.now() + 30_000;
  const secondQid = party.s.queue[0].qid;
  const takeBefore = party.s.take;

  await sendAdmin({ type: 'move', qid: secondQid, to: 0 });
  assert.equal(party.s.current.qid, secondQid);
  assert.equal(party.s.current.title, 'Second Song');
  assert.equal(party.s.queue[0].title, 'First Song');
  assert.equal(party.s.take, takeBefore + 1);

  // Custom list lifecycle.
  await sendAdmin({ type: 'list', op: 'create', name: 'Party Hits', song: 'fMove000001' });
  const created = party.s.lists.at(-1);
  assert.equal(created.name, 'Party Hits');
  assert.deepEqual(created.songs, ['fMove000001']);
  await sendAdmin({ type: 'list', op: 'rename', id: created.id, name: 'Late Night' });
  assert.equal(created.name, 'Late Night');
  await sendAdmin({ type: 'list', op: 'hide', id: created.id, hidden: true });
  assert.equal(created.hidden, true);
  await sendAdmin({ type: 'list', op: 'delete', id: created.id });
  assert.equal(party.s.lists.some((l) => l.id === created.id), false);
});

test('inline scripts in public HTML pages have valid JavaScript syntax', () => {
  const tmpFile = path.resolve('helper/.tmp_script_check.mjs');
  try {
    for (const page of ['public/admin.html', 'public/index.html', 'public/tv.html', 'public/cast.html']) {
      if (!fs.existsSync(page)) continue;
      const html = fs.readFileSync(page, 'utf8');
      const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
      for (const s of scripts) {
        fs.writeFileSync(tmpFile, s);
        execFileSync(process.execPath, ['--check', tmpFile], { stdio: 'pipe' });
      }
    }
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test('guest request flow: ask mode, approve, decline, MAX_WAITING, and ownership', async () => {
  const { party, env, sockets } = await createParty();
  for (let i = 1; i <= 6; i++) {
    await insertSong(env, `fReq000000${i}`, `Song ${i}`, `Artist ${i}`, 'cdg', 180);
  }
  const admin = createSocket({ role: 'admin' });
  const g1 = createSocket({ ip: '1.1.1.1' });
  const g2 = createSocket({ ip: '2.2.2.2' });
  sockets.push(admin, g1, g2);
  const code = party.s.session.code;

  await party.hello(g1, { role: 'guest', gid: 'guest-req11111111111', name: 'Alice', code });
  await party.hello(g2, { role: 'guest', gid: 'guest-req22222222222', name: 'Bob', code });
  const sendAdmin = (m) => party.admin(admin, admin.deserializeAttachment(), m);
  const sendG1 = (m) => party.guest(g1, g1.deserializeAttachment(), m);
  const sendG2 = (m) => party.guest(g2, g2.deserializeAttachment(), m);

  // Set requests to 'ask' and queue limit to 5.
  await sendAdmin({ type: 'set', requests: 'ask', maxPerSinger: 5 });
  await sendG1({ type: 'add', id: 'fReq0000001', key: 1.5 });
  await sendG1({ type: 'add', id: 'fReq0000002', key: 0 });
  assert.equal(party.s.pending.length, 2);
  assert.equal(party.s.queue.length, 0);

  // Approve first, decline second.
  await sendAdmin({ type: 'approve', qid: party.s.pending[0].qid });
  assert.equal(party.s.queue.length, 1);
  assert.equal(party.s.pending.length, 1);
  await sendAdmin({ type: 'decline', qid: party.s.pending[0].qid });
  assert.equal(party.s.pending.length, 0);

  // Guest can change key and remove their own song, but Bob cannot touch Alice's song.
  const aliceQid = party.s.queue[0].qid;
  await sendG2({ type: 'setKey', qid: aliceQid, key: -3 });
  assert.equal(party.s.queue[0].key, 1.5);
  await sendG1({ type: 'setKey', qid: aliceQid, key: -3 });
  assert.equal(party.s.queue[0].key, -3);

  // Add 4 more to hit maxPerSinger = 5, then 6th is rejected.
  for (let i = 2; i <= 5; i++) await sendG1({ type: 'add', id: `fReq000000${i}` });
  assert.equal(party.s.queue.length + party.s.pending.length, 5);
  await sendG1({ type: 'add', id: 'fReq0000006' });
  assert.match(g1.last('error')?.text ?? '', /limit reached/i);

  // Bob cannot remove Alice's song; Alice can.
  await sendG2({ type: 'remove', qid: aliceQid });
  assert.equal(party.s.queue.some((q) => q.qid === aliceQid), true);
  await sendG1({ type: 'remove', qid: aliceQid });
  assert.equal(party.s.queue.some((q) => q.qid === aliceQid), false);
});

test('set validates ranges/choices and remote admin cannot change restricted settings', async () => {
  const { party, sockets } = await createParty();
  const admin = createSocket({ role: 'admin' });
  const remoteAdmin = createSocket({ role: 'admin', remote: true });
  sockets.push(admin, remoteAdmin);

  await party.admin(admin, admin.deserializeAttachment(), {
    type: 'set',
    volume: 999,
    gap: -10,
    normalize: true,
    normalizeTarget: -16,
    bgOn: false,
    bgShuffle: false,
    bgResume: false,
    bgSkipIntro: 999,
    bgFade: 4,
    bgPlaylist: 'H:\\Music\\Breaks',
    requests: 'invalid_choice',
    folder: 'C:\\Music\nC:\\Music\nD:\\More',
  });
  assert.equal(party.s.set.volume, 100);
  assert.equal(party.s.set.gap, 0);
  assert.equal(party.s.set.normalize, true);
  assert.equal(party.s.set.normalizeTarget, -16);
  assert.equal(party.s.set.bgOn, false);
  assert.equal(party.s.set.bgShuffle, false);
  assert.equal(party.s.set.bgResume, false);
  assert.equal(party.s.set.bgSkipIntro, 60);
  assert.equal(party.s.set.bgFade, 4);
  assert.equal(party.s.set.bgPlaylist, 'H:\\Music\\Breaks');
  assert.equal(party.s.set.requests, 'open');
  assert.equal(party.s.set.folder, 'C:\\Music\nD:\\More');

  // Remote admin can adjust volume/requests, but not folder.
  await party.admin(remoteAdmin, remoteAdmin.deserializeAttachment(), {
    type: 'set',
    volume: 75,
    folder: 'Z:\\Blocked',
    requests: 'closed',
  });
  assert.equal(party.s.set.volume, 75);
  assert.equal(party.s.set.folder, 'C:\\Music\nD:\\More');
  assert.equal(party.s.set.requests, 'closed');
});

test('setPin protects guest history and clearHistory wipes user_history', async () => {
  const { party, env, sockets } = await createParty();
  await insertSong(env, 'fPin0000001', 'Pin Song', 'Pin Artist', 'cdg', 180);
  const admin = createSocket({ role: 'admin' });
  const guest = createSocket({ ip: '1.1.1.1' });
  sockets.push(admin, guest);

  await party.admin(admin, admin.deserializeAttachment(), { type: 'set', historyPin: true });
  await party.hello(guest, { role: 'guest', gid: 'guest-pin11111111111', name: 'PinUser', code: party.s.session.code });
  await party.recordUserHistory({ gid: 'guest-pin11111111111', colour: 0, song: 'fPin0000001', title: 'Pin Song', artist: 'Pin Artist', key: 0 });

  // Without PIN set, history asks to set one.
  await party.guest(guest, guest.deserializeAttachment(), { type: 'myHistory' });
  assert.equal(guest.last('myHistory')?.pinNeeded, 'set');

  // Set PIN and read history.
  await party.guest(guest, guest.deserializeAttachment(), { type: 'setPin', pin: '1234' });
  assert.equal(guest.last('myHistory')?.items.length, 1);

  // Wrong PIN on a fresh socket is rejected.
  const guest2 = createSocket({ role: 'guest', gid: 'guest-pin11111111111' });
  sockets.push(guest2);
  await party.guest(guest2, guest2.deserializeAttachment(), { type: 'myHistory', pin: '9999' });
  assert.equal(guest2.last('myHistory')?.pinNeeded, 'unlock');
  assert.match(guest2.last('myHistory')?.pinError ?? '', /Wrong PIN/);

  // clearHistory clears all user_history.
  await party.admin(admin, admin.deserializeAttachment(), { type: 'clearHistory' });
  await party.guest(guest, guest.deserializeAttachment(), { type: 'myHistory', pin: '1234' });
  assert.equal(guest.last('myHistory')?.items.length, 0);
});

test('make and unmake manage wishes and skip already-saved songs', async () => {
  const { party, env, sockets } = await createParty();
  await insertSong(env, 'fSavedWish1', 'Already Saved', 'Artist', 'cdg', 180);
  const admin = createSocket({ role: 'admin' });
  sockets.push(admin);
  const sendAdmin = (m) => party.admin(admin, admin.deserializeAttachment(), m);

  await sendAdmin({
    type: 'make',
    items: [
      { id: 'fSavedWish1', title: 'Already Saved', artist: 'Artist' },
      { id: 'ytWish00001', title: 'New Wish', artist: 'Someone' },
    ],
  });
  assert.equal(party.s.wishes.length, 1);
  assert.equal(party.s.wishes[0].song, 'ytWish00001');
  assert.equal(party.s.jobs['ytWish00001']?.stage, 'waiting');

  await sendAdmin({ type: 'unmake', id: 'ytWish00001' });
  assert.equal(party.s.wishes.length, 0);
});

test('cancelMake cancels active/queued jobs and remake marks video songs', async () => {
  const { party, env, sockets } = await createParty();
  await insertSong(env, 'ytVideo0001', 'YT Karaoke', 'Channel', 'video', 180);
  const admin = createSocket({ role: 'admin' });
  const helper = createSocket({ role: 'helper', machine: {} });
  sockets.push(admin, helper);
  const sendAdmin = (m) => party.admin(admin, admin.deserializeAttachment(), m);

  // Remake on a video song marks job.video = true and forwards it to helper.
  await sendAdmin({ type: 'remake', id: 'ytVideo0001' });
  assert.equal(party.s.jobs['ytVideo0001']?.video, true);
  assert.equal(helper.last('job')?.video, true);

  // Cancel remake keeps saved song in queue/D1, clears job & wish, and notifies helper.
  party.s.jobs['ytVideo0001'].stage = 'working';
  await sendAdmin({ type: 'cancelMake', id: 'ytVideo0001' });
  assert.equal(party.s.jobs['ytVideo0001'], undefined);
  assert.equal(party.s.wishes.length, 0);
  assert.deepEqual(helper.last('cancel'), { type: 'cancel', id: 'ytVideo0001' });

  // Cancel on an unsaved queued song drops it from queue too.
  await sendAdmin({ type: 'add', id: 'ytUnsaved01', title: 'Unsaved YT', artist: 'Someone', name: 'Bill', key: 0 });
  assert.equal(party.s.queue.length, 1);
  await sendAdmin({ type: 'cancelMake', id: 'ytUnsaved01' });
  assert.equal(party.s.jobs['ytUnsaved01'], undefined);
  assert.equal(party.s.queue.length, 0);

  // Cancel then immediate remake sends a new job and handles helper 'cancelled' ack.
  await sendAdmin({ type: 'remake', id: 'ytVideo0001' });
  assert.equal(party.s.jobs['ytVideo0001']?.stage, 'working');
  await sendAdmin({ type: 'cancelMake', id: 'ytVideo0001' });
  await sendAdmin({ type: 'remake', id: 'ytVideo0001' });
  assert.equal(helper.last('job')?.id, 'ytVideo0001');
  await party.fromHelper({ type: 'cancelled', id: 'ytVideo0001' });
  assert.equal(party.s.jobs['ytVideo0001']?.stage, 'working');
});

test('fair queue scenarios: stacking, newcomers, same-round current, settle on remove, and late return', async () => {
  const { party, env, sockets } = await createParty();
  for (let i = 1; i <= 10; i++) {
    await insertSong(env, `fFair0000${String(i).padStart(2, '0')}`, `Song ${i}`, `Artist ${i}`, 'cdg', 180);
  }
  const admin = createSocket({ role: 'admin' });
  sockets.push(admin);
  const sendAdmin = (m) => party.admin(admin, admin.deserializeAttachment(), m);
  const namesInQueue = () => ordered(party.s.queue).map((q) => `${party.s.singers[q.gid].name}(r${q.round})`);

  // Scenario 1: Alice stacks 3 songs (first starts singing), then newcomer Bob joins ahead of Alice's r2 & r3.
  await sendAdmin({ type: 'add', id: 'fFair000001', name: 'Alice', key: 0 });
  party.s.current = party.s.queue.shift(); // Alice r1 is now singing
  await sendAdmin({ type: 'add', id: 'fFair000002', name: 'Alice', key: 0 });
  await sendAdmin({ type: 'add', id: 'fFair000003', name: 'Alice', key: 0 });
  await sendAdmin({ type: 'add', id: 'fFair000004', name: 'Bob', key: 0 });
  assert.deepEqual(namesInQueue(), ['Bob(r1)', 'Alice(r2)', 'Alice(r3)']);

  // Scenario 2 & 3: Bob stacks r2 & r3; while Alice is current, Bob's r2 & r3 sit ahead of Alice's r2 & r3.
  await sendAdmin({ type: 'add', id: 'fFair000005', name: 'Bob', key: 0 });
  await sendAdmin({ type: 'add', id: 'fFair000006', name: 'Bob', key: 0 });
  assert.deepEqual(namesInQueue(), ['Bob(r1)', 'Bob(r2)', 'Alice(r2)', 'Bob(r3)', 'Alice(r3)']);

  // Advance so Bob(r1) is current, then Charlie joins with 2 songs -> Charlie gets r1 (ahead of r2!) then r2 (ahead of Bob's r2).
  party.advance(true);
  assert.equal(party.s.singers[party.s.current.gid].name, 'Bob');
  await sendAdmin({ type: 'add', id: 'fFair000007', name: 'Charlie', key: 0 });
  await sendAdmin({ type: 'add', id: 'fFair000008', name: 'Charlie', key: 0 });
  assert.deepEqual(namesInQueue(), ['Charlie(r1)', 'Charlie(r2)', 'Bob(r2)', 'Alice(r2)', 'Bob(r3)', 'Alice(r3)']);

  // Scenario 4: Same-round newcomer priority when current singer has a song in the same round.
  // Advance to Charlie(r1), then move Charlie(r2) to position 0 (joins r2, while Alice & Bob are in r2).
  party.advance(true); // Charlie(r1) is current
  const charlieR2 = party.s.queue.find((q) => party.s.singers[q.gid].name === 'Charlie').qid;
  await sendAdmin({ type: 'move', qid: charlieR2, to: 0 });
  assert.equal(party.s.queue[0].round, 2);
  // Advance to Charlie(r2) so Charlie is current in round 2, move Alice(r2) to r3, keep Charlie(r2)...
  // Simpler: Alice is current in r2, has an r2 song queued; newcomer Dana joins -> Dana goes ahead of Alice's r2 song.
  party.advance(true); // Charlie(r2) is current
  await sendAdmin({ type: 'add', id: 'fFair000009', name: 'Charlie', key: 0 }); // r3
  // Move Charlie's r3 song to index 0 (joins round 2 while Charlie is current in round 2).
  await sendAdmin({ type: 'move', qid: party.s.queue.at(-1).qid, to: 0 });
  assert.equal(party.s.queue[0].round, 2);
  await sendAdmin({ type: 'add', id: 'fFair000010', name: 'Dana', key: 0 });
  const qView = ordered(party.s.queue);
  const danaIdx = qView.findIndex((q) => party.s.singers[q.gid].name === 'Dana');
  const charlieIdx = qView.findIndex((q) => party.s.singers[q.gid].name === 'Charlie');
  assert.ok(danaIdx >= 0 && danaIdx < charlieIdx, `Expected Dana before Charlie's same-round song, got ${namesInQueue().join(', ')}`);

  // Scenario 5: Removing a singer's queued song settles their `last` round so re-adding doesn't skip a round.
  const aliceR3 = party.s.queue.find((q) => party.s.singers[q.gid].name === 'Alice' && q.round === 3);
  await sendAdmin({ type: 'remove', qid: aliceR3.qid });
  const aliceGid = aliceR3.gid;
  assert.equal(party.s.singers[aliceGid].last, 2);
  await sendAdmin({ type: 'add', id: 'fFair000001', name: 'Alice', key: 0 });
  const aliceReadded = party.s.queue.findLast((q) => q.gid === aliceGid);
  assert.equal(aliceReadded.round, 3);

  // Scenario 6: Singer who hasn't sung since round 1 returns in round 5 -> joins round 5, not round 2.
  party.s.current.round = 5;
  await sendAdmin({ type: 'add', id: 'fFair000002', name: 'Latecomer', key: 0 });
  const late = party.s.queue.findLast((q) => party.s.singers[q.gid].name === 'Latecomer');
  assert.equal(late.round, 5);
});

test('state.sung tracks songs sung in current session and resets on newSession', async () => {
  const { party, env, sockets } = await createParty();
  await insertSong(env, 'fSung000001', 'Sung Song', 'Artist A', 'cdg', 180);
  await insertSong(env, 'fEarly00001', 'Early Song', 'Artist B', 'cdg', 180);
  await insertSong(env, 'fSkip000001', 'Skipped Song', 'Artist C', 'cdg', 180);
  const admin = createSocket({ role: 'admin' });
  const guest = createSocket({ ip: '1.1.1.1' });
  const tv = createSocket({ role: 'tv' });
  sockets.push(admin, guest, tv);
  await party.hello(guest, { role: 'guest', gid: 'guest-sung0000000001', name: 'Bill', code: party.s.session.code });
  const sendAdmin = (m) => party.admin(admin, admin.deserializeAttachment(), m);

  await sendAdmin({ type: 'add', id: 'fSung000001', name: 'Bill', key: 0 });
  await sendAdmin({ type: 'add', id: 'fEarly00001', name: 'Bill', key: 0 });
  await sendAdmin({ type: 'add', id: 'fSkip000001', name: 'Bill', key: 0 });

  party.advance(true); // fSung000001 is current (playing)
  party.tv(tv, tv.deserializeAttachment(), { type: 'player', phase: 'playing', take: party.s.take, pos: 175, dur: 180 });
  party.advance(false); // fSung000001 marked 'sung'; fEarly00001 is current in countdown

  // Simulate fEarly00001 starting and being ended early at 8 seconds.
  party.play({ qid: party.s.current.qid, on: true });
  party.tv(tv, tv.deserializeAttachment(), { type: 'player', phase: 'playing', take: party.s.take, pos: 8, dur: 180 });
  party.advance(false); // fEarly00001 ended early -> 'skipped'; fSkip000001 is current in countdown
  party.advance(false); // fSkip000001 skipped during countdown -> 'skipped'

  assert.deepEqual(guest.last('state')?.sung, ['fSung000001']);
  assert.deepEqual(admin.last('state')?.sung, ['fSung000001']);

  await sendAdmin({ type: 'newSession', code: 'NEW1' });
  assert.deepEqual(admin.last('state')?.sung, []);
});

test('repeats setting allow/ask/deny controls guest repeat requests', async () => {
  const { party, env, sockets } = await createParty();
  await insertSong(env, 'fRep0000001', 'Repeat Song', 'Artist A', 'cdg', 180);
  await insertSong(env, 'fRep0000002', 'Fresh Song', 'Artist B', 'cdg', 180);
  const admin = createSocket({ role: 'admin' });
  const guest = createSocket({ ip: '1.1.1.1' });
  const tv = createSocket({ role: 'tv' });
  sockets.push(admin, guest, tv);
  await party.hello(guest, { role: 'guest', gid: 'guest-rep00000000001', name: 'Bill', code: party.s.session.code });
  const sendAdmin = (m) => party.admin(admin, admin.deserializeAttachment(), m);
  const sendGuest = (m) => party.guest(guest, guest.deserializeAttachment(), m);

  // Sing fRep0000001 completely so it counts as sung.
  await sendAdmin({ type: 'add', id: 'fRep0000001', name: 'Bill', key: 0 });
  party.advance(true);
  party.tv(tv, tv.deserializeAttachment(), { type: 'player', phase: 'playing', take: party.s.take, pos: 170, dur: 180 });
  party.advance(false);

  // 1. allow (default): repeat goes straight into queue (or current if nothing was up).
  await sendGuest({ type: 'add', id: 'fRep0000001', key: 0 });
  assert.equal(party.s.queue.length + (party.s.current ? 1 : 0), 1);
  party.s.current = null;
  party.s.queue = [];

  // 2. ask: repeat goes to pending with repeat: true, while fresh song goes straight to queue/current.
  await sendAdmin({ type: 'set', repeats: 'ask' });
  await sendGuest({ type: 'add', id: 'fRep0000001', key: 0 });
  assert.equal(party.s.pending.length, 1);
  assert.equal(party.s.pending[0].repeat, true);
  await sendGuest({ type: 'add', id: 'fRep0000002', key: 0 });
  assert.equal(party.s.queue.length + (party.s.current ? 1 : 0), 1);
  party.s.pending = [];
  party.s.current = null;
  party.s.queue = [];

  // 3. deny: repeat is rejected with an error.
  await sendAdmin({ type: 'set', repeats: 'deny' });
  await sendGuest({ type: 'add', id: 'fRep0000001', key: 0 });
  assert.equal(party.s.queue.length, 0);
  assert.equal(party.s.pending.length, 0);
  assert.match(guest.last('error')?.text ?? '', /already sung/i);
});

test('guest bump moves their song to top of their queue without losing position, and maxPerSinger defaults to unlimited', async () => {
  const { party, env, sockets } = await createParty();
  for (let i = 1; i <= 4; i++) {
    await insertSong(env, `fBump00000${i}`, `Song ${i}`, `Artist ${i}`, 'cdg', 180);
  }
  const admin = createSocket({ role: 'admin' });
  const g1 = createSocket({ ip: '1.1.1.1' });
  const g2 = createSocket({ ip: '2.2.2.2' });
  sockets.push(admin, g1, g2);
  await party.hello(g1, { role: 'guest', gid: 'guest-bump1111111111', name: 'Alice', code: party.s.session.code });
  await party.hello(g2, { role: 'guest', gid: 'guest-bump2222222222', name: 'Bob', code: party.s.session.code });

  assert.equal(party.s.set.maxPerSinger, 0);
  const sendG1 = (m) => party.guest(g1, g1.deserializeAttachment(), m);
  const sendG2 = (m) => party.guest(g2, g2.deserializeAttachment(), m);

  await sendG1({ type: 'add', id: 'fBump000001' });
  await sendG2({ type: 'add', id: 'fBump000002' });
  await sendG1({ type: 'add', id: 'fBump000003' });
  await sendG1({ type: 'add', id: 'fBump000004' });

  // Order is Alice(1, r1), Bob(2, r1), Alice(3, r2), Alice(4, r3).
  const aliceThirdQid = party.s.queue[3].qid;
  await sendG1({ type: 'bump', qid: aliceThirdQid });

  // Alice's 1st slot (index 0, round 1) now has Song 4; Bob stays at index 1; Alice's other songs shift down.
  assert.deepEqual(party.s.queue.map((q) => q.song), ['fBump000004', 'fBump000002', 'fBump000001', 'fBump000003']);
  assert.deepEqual(party.s.queue.map((q) => q.round), [1, 1, 2, 3]);
  const st = g1.last('state');
  assert.equal(st?.myQueued, 3);
  assert.equal(st?.queue[0].duration, 180);
  assert.equal(st?.gap, 60);
  assert.equal(st?.curLeft, 0);
});

test('fromHelper forwards scanProgress and rescanned to requesting admin', async () => {
  const { party, sockets } = await createParty();
  const admin = createSocket({ role: 'admin', sid: 'scan-rid-1' });
  sockets.push(admin);

  await party.fromHelper({ type: 'scanProgress', rid: 'scan-rid-1', step: 'Reading tags (5 / 10)', done: 5, total: 10 });
  assert.deepEqual(admin.last('scanProgress'), { type: 'scanProgress', step: 'Reading tags (5 / 10)', done: 5, total: 10 });

  await party.fromHelper({ type: 'rescanned', rid: 'scan-rid-1', count: 10, added: 3, removed: 1 });
  assert.equal(admin.last('rescanned')?.count, 10);
  assert.match(admin.last('rescanned')?.text ?? '', /3 added, 1 removed/);
});

test('party.js matching and versions filter by title, artist, and tags', () => {
  const songs = [
    { id: '1', title: 'Café Racer', artist: 'Artist A', tags: { kind: 'cdg', brand: 'SC' } },
    { id: '2', title: 'Midnight', artist: 'Artist B', tags: { kind: 'yt-karaoke', source: 'youtube', duet: true } },
  ];
  assert.deepEqual(matching(songs, 'cafe sc').map((s) => s.id), ['1']);
  assert.deepEqual(matching(songs, 'youtube duet').map((s) => s.id), ['2']);
  const ext = versions(songs, 'cafe', [{ id: '1' }, { id: '3' }]);
  assert.equal(ext.title, 'Other versions');
  assert.deepEqual(ext.items, [{ id: '3' }]);
});

test('resumePos: constructor preserves playing, fresh helper hello pauses, and savePos throttles writes', async () => {
  const initialState = {
    seq: 1,
    current: { qid: 1, song: 's1', title: 'Song 1', artist: 'A', gid: 'g1', name: 'Ann', key: 0 },
    queue: [],
    singers: { g1: { name: 'Ann', colour: 0, last: 1 } },
    jobs: {},
    pending: [],
    wishes: [],
    playing: true,
    take: 2,
    rest: null,
    resumePos: 30,
  };
  const { party, env, sockets } = await createParty(initialState);
  env.HOST_KEY = 'host-key';
  assert.equal(party.s.playing, true, 'constructor wake does not pause a playing song');
  assert.equal(party.s.resumePos, 30);

  const admin = createSocket({ role: 'admin', here: true });
  const tv = createSocket({ role: 'tv', here: true });
  const helper = createSocket({ role: null, here: true });
  sockets.push(admin, tv, helper);

  const origTse = crypto.subtle.timingSafeEqual;
  if (!origTse) crypto.subtle.timingSafeEqual = (a, b) => Buffer.from(a).equals(Buffer.from(b));
  try {
    // Non-fresh helper reconnect and ordinary messages do not pause a playing song.
    await party.hello(helper, { role: 'helper', key: 'host-key', fresh: false });
    assert.equal(party.s.playing, true);
    await party.admin(admin, admin.deserializeAttachment(), { type: 'set', gap: 60 });
    assert.equal(party.s.playing, true);

    // Throttled savePos: first write persists, rapid subsequent pos/player/seek/close throttle within 5s.
    let kvPuts = 0;
    const kv = party.ctx.storage.kv;
    const origPut = kv.put.bind(kv);
    kv.put = (k, v) => { if (k === 'state') kvPuts++; return origPut(k, v); };
    party.tv(tv, tv.deserializeAttachment(), { type: 'pos', take: 2, pos: 31 });
    party.tv(tv, tv.deserializeAttachment(), { type: 'player', phase: 'paused', take: 2, pos: 32, dur: 180 });
    party.webSocketClose(tv);
    await party.admin(admin, admin.deserializeAttachment(), { type: 'seek', take: 2, pos: 33 });
    assert.equal(kvPuts, 1, 'pos, paused player, close, and seek share one 5s throttled write');
    assert.equal(party.s.resumePos, 33);

    // pauseOnLaunch pauses a playing song while keeping resumePos.
    party.pauseOnLaunch();
    assert.equal(party.s.playing, false, 'pauseOnLaunch pauses a playing song');
    assert.equal(party.s.resumePos, 33);
  } finally {
    if (!origTse) delete crypto.subtle.timingSafeEqual;
  }
});
