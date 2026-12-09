import { DurableObject } from 'cloudflare:workers';
import { roundFor, ordered, nextReady, move } from './turns.js';
import CHARTS from './lists.json';
import { version as VERSION } from '../package.json';

const ID = /^[\w-]{11}$/;
const FILES = {
  'backing.m4a': 'audio/mp4',
  'lead.m4a': 'audio/mp4',
  'lead1.m4a': 'audio/mp4',
  'lead2.m4a': 'audio/mp4',
  'bvox.m4a': 'audio/mp4', // backing vocals; older songs and some duets don't have it
  'lyrics.json': 'application/json',
  'video.mp4': 'video/mp4', // a karaoke video's picture, without its sound
  'graphics.cdg': 'application/octet-stream', // a karaoke disc's own lyric pictures (CD+G), for a song added from one
  original: 'application/octet-stream',
  upload: 'application/octet-stream',
};
const COLOURS = 6;
const MAX_WAITING = 5; // per guest
const MAX_WISHES = 500;
const MAX_LISTS = 50;
const MAX_LIST_SONGS = 500;
const MAX_HISTORY = 50; // songs sung, skipped or removed, newest first
// What the host can change. Numbers are [lowest, highest], and lists are the allowed choices.
// lead is for one singer. lead1 and lead2 are for the two singers in a duet.
// gap is the break between songs in seconds, when they start automatically. screenDelay shows the words on TV pages
// that much later or earlier, in ms, for a TV that shows the picture late, like a Chromecast.
const RANGES = { lead: [0, 100], lead1: [0, 100], lead2: [0, 100], bvox: [0, 100], volume: [0, 100], bgVolume: [0, 100], sync: [-500, 500], gap: [0, 600], screenDelay: [0, 3000] };
const CHOICES = { requests: ['open', 'ask', 'closed'], auto: [true, false], hold: [true, false], out: ['computer', 'tv'], maker: ['computer'], overlap: [2, 4], twoPass: [true, false], banana: [true, false] };
const DEFAULTS = { lead: 15, lead1: 15, lead2: 15, bvox: 100, volume: 100, bgVolume: 35, sync: 0, gap: 60, screenDelay: 0, requests: 'open', auto: true, hold: false, out: 'computer', maker: 'computer', overlap: 4, twoPass: false, folder: '', bgPlaylist: '', brand: '', banana: false };
// OpenSing turns the host's own audio files into karaoke songs. Searching elsewhere (the banana) is a secret: hidden
// everywhere until the host unlocks it in Settings, and only there if the helper has the add-on.
const PHASES = ['locked', 'idle', 'loading', 'playing', 'paused', 'error'];
// What the helper's add-ons say about themselves, for their cards in Settings (helper/addons.py report): passed on
// to admin as it is, unless it's too much. Admin shows it as text only.
const addons = (all) => {
  try { return all && typeof all === 'object' && JSON.stringify(all).length < 40_000 ? all : {}; } catch { return {}; }
};
// What add-ons put on the guests' phones (helper/addons.py: opensing.guest_card): a title, a note, a few fields and
// buttons each. Only text gets through, and little of it.
const guestCards = (cards) => (Array.isArray(cards) ? cards : []).slice(0, 4).filter((c) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(c?.id)).map((c) => ({
  id: c.id, title: clean(c.title, 40) || c.id, note: clean(c.note, 300),
  fields: (Array.isArray(c.fields) ? c.fields : []).slice(0, 6).filter((f) => /^[a-z0-9_-]{1,30}$/i.test(f?.name)).map((f) => ({
    name: f.name, label: clean(f.label, 60) || f.name, placeholder: clean(f.placeholder, 60), kind: f.kind === 'choice' ? 'choice' : 'text',
    options: (Array.isArray(f.options) ? f.options : []).slice(0, 12).map((o) => clean(typeof o === 'string' ? o : o?.value, 60)).filter(Boolean) })),
  actions: (Array.isArray(c.actions) ? c.actions : []).slice(0, 4).filter((a) => /^[a-z0-9-]{1,30}$/.test(a?.name)).map((a) => ({ name: a.name, label: clean(a.label, 30) || a.name, primary: a.primary === true })),
}));
// A guest as add-ons know them: an id that is theirs for the whole party (not the key their phone holds), so "one vote
// each" can be counted even when two guests share a name.
const guestId = (gid) => { let h = 5381; for (const c of String(gid)) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0; return `g${h.toString(36)}`; };
const clean = (v, n) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '');
// A colour someone chose, or undefined.
const chosen = (v, more = 0) => (Number.isInteger(v) && v >= 0 && v < COLOURS + more ? v : undefined); // more: colours add-ons brought
// A session's code: what the host chose, as capitals and digits. Guests may type it in any case, with spaces.
const CODE = /^[A-Z0-9]{4,12}$/;
const codeOf = (v) => (typeof v === 'string' ? v.toUpperCase().replace(/[^A-Z0-9]/g, '') : '');
// Suggested codes skip letters and digits that look alike (0 and O, 1 and I).
const newCode = () => [...crypto.getRandomValues(new Uint8Array(6))].map((b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');
// Guests can see and remove songs they're singing (gid) and songs they added for someone else (by).
const belongs = (q, gid) => !!gid && (q.gid === gid || q.by === gid);

// Where a request came from. The relay in front (relay.mjs) sets this to the device's real address, so it can be
// trusted: only this computer may use the host key, even if another device has it.
const LOOPBACK = new Set(['127.0.0.1', '::1']);
// Someone who came in through the door for add-ons' ways in (start.mjs, relay.mjs): a guest from beyond the Wi-Fi. They
// can be a guest and nothing else: not admin, not even with the password for admin on another device, and not a TV.
const outside = (ip) => String(ip ?? '').startsWith('outside');
const fromHere = (request) => LOOPBACK.has(request.headers.get('CF-Connecting-IP'));
const TRIES = 5; // wrong codes allowed from one device...
const TRIES_MS = 10 * 60_000; // ...in this long
const BURST = 30; // messages a guest's page may send...
const BURST_MS = 10_000; // ...in this long

const clampKey = (v) => (Number.isFinite(Number(v)) ? Math.max(-12, Math.min(12, Math.round(Number(v) * 2) / 2)) : 0);
const YT_URL = /(?:https?:\/\/)?(?:(?:www|m|music)\.)?(?:youtube\.com\/(?:watch\?(?:[^#\s]*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([\w-]{11})/i;
const youtubeId = (text) => YT_URL.exec(String(text ?? '').trim())?.[1] ?? null;
function songTag(row, id = '', ext = '') {
  let stats = row?.stats;
  if (typeof stats === 'string') { try { stats = JSON.parse(stats); } catch { stats = {}; } }
  const cleanExt = String(stats?.ext || ext || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  const extTag = cleanExt ? ` [${cleanExt}]` : '';
  const duetTag = (stats?.checks?.duet || stats?.duet) ? ' [Duet]' : '';
  if (!row) return `${id.startsWith('f') ? '[Local]' : '[YT]'}${extTag}`;
  const isYt = stats?.source === 'youtube' || (!id.startsWith('f') && stats?.source !== 'upload');
  if (row.lyrics === 'cdg') return `[CDG]${extTag}${duetTag}`;
  if (row.lyrics === 'video') return `${isYt ? '[YT-Karaoke]' : '[Video]'}${extTag}${duetTag}`;
  return `${isYt ? '[YT-Generated]' : '[Generated]'}${extTag}${duetTag}`;
}

// Admin on another device (the host's phone): off until the host turns it on in Settings and sets a password of
// their own. It only gets the live controls below; the host key itself still only works on this computer.
const REMOTE_TYPES = new Set(['search', 'next', 'play', 'restart', 'moreTime', 'seek', 'set', 'setKey', 'skipBg', 'move', 'remove', 'add', 'again', 'approve', 'decline', 'files', 'hostPress']);
const REMOTE_SET = new Set(['type', 'volume', 'bgVolume', 'lead', 'lead1', 'lead2', 'bvox', 'sync', 'gap', 'screenDelay', 'requests', 'auto']);
// ponytail: one salted SHA-256, because it's only reachable on the host's Wi-Fi and wrong tries are limited per device.
// Use PBKDF2 if this password is ever accepted from the internet.
const digest = async (salt, password) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${salt}:${password}`)))].map((b) => b.toString(16).padStart(2, '0')).join('');

async function isHost(env, key) {
  if (!env.HOST_KEY || typeof key !== 'string') return false;
  const hash = (s) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return crypto.subtle.timingSafeEqual(await hash(key), await hash(env.HOST_KEY));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/party') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
      // Browsers always send Origin on a WebSocket. Refuse other sites; the helper sends none.
      const origin = request.headers.get('Origin');
      // The same host is enough: through an add-on's way in the page may be https while this server is plain http.
      const from = (() => { try { return new URL(origin).host; } catch { return ''; } })();
      if (origin && from !== url.host) return new Response('Wrong origin', { status: 403 });
      // ponytail: one party. Use a room code as the name when several hosts need it.
      return env.PARTY.getByName('main').fetch(request);
    }

    if (url.pathname === '/api/songs' && request.method === 'GET') {
      // For the host, and for guests with this session's code.
      const key = request.headers.get('Authorization')?.replace(/^Bearer /, '');
      const party = env.PARTY.getByName('main'), ip = request.headers.get('CF-Connecting-IP');
      const host = fromHere(request) ? await isHost(env, key) : !outside(ip) && (await party.remoteOk(key, ip));
      if (!host && !(await party.codeOk(request.headers.get('X-Session-Code'), ip))) {
        return new Response('Session code needed', { status: 401 });
      }
      // ?full=1, for the host (and so for add-ons): also when each was made, and how.
      // For the host, each song also says whether it was made the old way: by an earlier generation of song making
      // than the helper's now (helper/make.py MAKER). Songs made before that was written down count as old, unless
      // they wrote their models down, which only the newest of them did. Karaoke files and videos aren't made at all.
      const full = host && url.searchParams.get('full') === '1';
      const { results } = await env.DB.prepare(
        `SELECT id, title, artist, duration, lyrics, stats${host ? ', made_at' : ''} FROM songs ORDER BY artist, title LIMIT 2000`,
      ).all();
      if (!host) return Response.json(results.map(({ stats, ...r }) => ({ ...r, tag: songTag({ lyrics: r.lyrics, stats }, r.id) })));
      const now = await party.makerNow();
      return Response.json(results.map(({ made_at, stats: text, ...r }) => {
        let stats = {};
        try { stats = JSON.parse(text); } catch { /* none */ }
        const tag = songTag({ lyrics: r.lyrics, stats }, r.id);
        const old = !!now && !['cdg', 'video'].includes(r.lyrics) && !(stats.maker >= now) && !(stats.maker === undefined && stats.models);
        return full ? { ...r, made_at, stats, old, tag } : { ...r, tag, ...(old && { old }) };
      }));
    }

    const file = url.pathname.match(/^\/api\/files\/([^/]+)\/([^/]+)$/);
    if (file) {
      const [, id, name] = file;
      if (!ID.test(id) || !Object.hasOwn(FILES, name)) return new Response('Not found', { status: 404 });
      if (!fromHere(request)) return new Response('Only from the host’s computer', { status: 403 });
      const key = request.headers.get('Authorization')?.replace(/^Bearer /, '');
      if (!(await isHost(env, key))) return new Response('Host key needed', { status: 401 });
      const path = `songs/${id}/${name}`;
      if (request.method === 'PUT') {
        if (!request.body) return new Response('Empty file', { status: 400 });
        await env.AUDIO.put(path, request.body, { httpMetadata: { contentType: FILES[name] } });
        return new Response(null, { status: 204 });
      }
      if (request.method === 'DELETE') {
        await env.AUDIO.delete(path);
        return new Response(null, { status: 204 });
      }
      if (request.method === 'GET') {
        const object = await env.AUDIO.get(path);
        if (!object) return new Response('Not found', { status: 404 });
        return new Response(object.body, {
          headers: { 'Content-Type': FILES[name], 'Cache-Control': 'private, no-store' },
        });
      }
      return new Response('Method not allowed', { status: 405 });
    }
    return new Response('Not found', { status: 404 });
  },
};

// Seconds spent so far, not a time of day, because the pages' clocks can be wrong.
const jobView = (job) => job && { stage: job.stage, step: job.step, error: job.error, took: job.stage === 'working' && job.started ? (Date.now() - job.started) / 1000 : undefined };

export class Party extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // jobs holds only songs that aren't ready: { stage: waiting|working|failed, step, error, upload }
    // pending: requests the host hasn't answered. wishes: songs to make and save without anyone singing them.
    // take goes up each time a song should start from the beginning, so the TV knows when to load it.
    // rest: the current song hasn't started yet. It starts at { until }, or when the host says if that's null.
    this.s = {
      seq: 0, current: null, queue: [], singers: {}, jobs: {}, pending: [], wishes: [], playing: false, take: 0, rest: null,
      ...ctx.storage.kv.get('state'),
    };
    this.s.set = { ...DEFAULTS, ...this.s.set };
    this.s.history ??= [];
    // The session guests join with its code. When requests are closed, only guests who have already joined get back in.
    this.s.session ??= { code: newCode(), started: Date.now() };
    // Song lists that admin and guests can filter by. The first ones are the country charts.
    this.s.lists ??= Object.entries(CHARTS).map(([name, songs], n) => ({ id: `chart${n}`, name, songs, hidden: false }));
    ctx.blockConcurrencyWhile(async () => {
      const { results } = await env.DB.prepare('SELECT id, lyrics, stats FROM songs').all();
      const tags = new Map(results.map((r) => [r.id, songTag(r, r.id)]));
      let changed = false;
      for (const item of [this.s.current, ...this.s.queue, ...this.s.pending, ...this.s.history]) {
        if (item && !item.tag) {
          item.tag = tags.get(item.song) ?? songTag(null, item.song);
          changed = true;
        }
      }
      if (changed) ctx.storage.kv.put('state', this.s);
    });
  }

  // For the song list, which guests may only load with the code. Wrong codes count towards the device's limit.
  codeOk(code, ip) {
    if (this.blocked(ip)) return false;
    const ok = codeOf(code) === this.s.session.code;
    if (!ok) this.wrong(ip);
    return ok;
  }

  // The generation of song making the helper has now; the last one known while the helper is off.
  makerNow() {
    return this.s.maker ?? 0;
  }

  // The password for admin on another device. Wrong ones count towards the device's limit, like wrong codes.
  async remoteOk(password, ip) {
    const r = this.s.remote;
    if (!r?.on || typeof password !== 'string' || !password || this.blocked(ip)) return false;
    const text = new TextEncoder();
    const ok = crypto.subtle.timingSafeEqual(text.encode(await digest(r.salt, password)), text.encode(r.hash));
    if (!ok) this.wrong(ip);
    return ok;
  }

  // Wrong codes from each device in the last TRIES_MS. After TRIES of them, it waits until the oldest is that old.
  // ponytail: kept in memory, so restarting OpenSing forgets them; store them if that ever matters.
  wrong(ip) {
    this.tries ??= new Map();
    this.tries.set(ip, [...(this.tries.get(ip) ?? []), Date.now()]);
  }
  blocked(ip) {
    const recent = (this.tries?.get(ip) ?? []).filter((t) => Date.now() - t < TRIES_MS);
    this.tries?.set(ip, recent);
    return recent.length >= TRIES ? Math.ceil((recent[0] + TRIES_MS - Date.now()) / 60_000) : 0;
  }

  async fetch(request) {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    // Kept with the connection until it says who it is.
    server.serializeAttachment({ ip: request.headers.get('CF-Connecting-IP') ?? '', here: fromHere(request) });
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---- who is connected ----
  // What is known about a connection. A connection can carry only a little with it, and what the helper says about
  // itself and its add-ons can be a lot, so that is kept in storage ('machine') and joined on here.
  who(ws) {
    const me = ws.deserializeAttachment();
    return me?.role === 'helper' ? { ...me, machine: (this.machine ??= this.ctx.storage.kv.get('machine') ?? {}) } : me;
  }

  byRole(role) {
    return this.ctx.getWebSockets().filter((w) => w.readyState === WebSocket.OPEN && this.who(w)?.role === role);
  }

  helper() {
    return this.byRole('helper')[0];
  }

  send(ws, msg) {
    try {
      ws?.send(JSON.stringify(msg));
    } catch {
      // It has just disconnected; its close event updates everyone.
    }
  }

  view(q, gid) {
    const job = this.s.jobs[q.song];
    const singer = this.s.singers[q.gid];
    return {
      qid: q.qid,
      song: q.song,
      title: q.title,
      artist: q.artist,
      singer: q.duet && q.partner ? `${singer.name} & ${q.partner}` : singer.name,
      colour: q.colour ?? singer.colour,
      key: clampKey(q.key),
      ...(q.tag && { tag: q.tag }),
      ...(q.duet ? { duet: true, ...(q.partner && { partner: q.partner }) } : {}),
      mine: belongs(q, gid),
      ...(this.s.labels?.[q.qid] && { labels: Object.values(this.s.labels[q.qid]) }), // a few words from add-ons: "3 votes"
      ...(q.notes && (!gid || belongs(q, gid)) && { notes: q.notes }), // what was filled in with the request: for the host, and whoever asked
      you: !!gid && q.gid === gid,
      // A saved song being made again is ready to sing as it is: only its line among the songs being made says so.
      job: jobView(job?.remake ? undefined : job),
    };
  }

  // What the TV is doing. It only reports changes, so work out how far the song has got since then.
  player() {
    const tv = this.byRole('tv')[0];
    if (!tv) return null;
    const { at, ...p } = this.who(tv).player ?? { phase: 'locked' };
    return p.phase === 'playing' ? { ...p, pos: p.pos + (Date.now() - at) / 1000 } : p;
  }

  broadcast() {
    const { current, pending, wishes, jobs, singers, set, playing, take, rest } = this.s;
    const list = ordered(this.s.queue);
    const helper = !!this.helper();
    const external = set.banana && !!this.helper() && !!this.who(this.helper()).machine?.search;
    const youtube = !!this.helper() && !!this.who(this.helper()).machine?.search;
    // Seconds left, not a time of day, because the pages' clocks can be wrong.
    const wait = rest && { left: rest.until && Math.max(0, (rest.until - Date.now()) / 1000) };
    for (const ws of [...this.byRole('guest'), ...this.byRole('tv'), ...this.byRole('screen'), ...this.byRole('admin')]) {
      const { role, gid } = this.who(ws);
      const msg = {
        type: 'state',
        helper,
        requests: set.requests,
        external,
        youtube,
        folder: helper && (!!set.folder || !!this.who(this.helper()).machine?.stores), // there is a music folder, or an add-on's store, to search
        rest: wait,
        gels: this.s.gels ?? [], // colours beyond OpenSing's six
        current: current && this.view(current, gid),
        queue: list.map((q) => this.view(q, gid)),
      };
      if (role === 'admin' || role === 'guest') msg.lists = this.s.lists.filter((l) => role === 'admin' || (!l.hidden && l.songs.length));
      if (role === 'screen') msg.player = this.player();
      if (role === 'guest') {
        msg.brand = set.brand || '';
        msg.pending = pending.filter((q) => belongs(q, gid)).map((q) => this.view(q, gid));
        msg.colour = singers[gid].colour;
        msg.extras = ((helper && this.who(this.helper()).machine?.guest) || []).map((c) => ({ ...c, shown: this.s.shown?.more?.[c.id] ?? '' })); // more to do, from the helper's add-ons, with the words each is showing
        msg.nowButtons = ((helper && this.who(this.helper()).machine?.now) || []).filter((b) => !this.s.nowOff?.[b.id]);
        msg.queueButtons = (helper && this.who(this.helper()).machine?.queue) || []; // a button on each song in the queue
        msg.news = Object.values(this.s.shown?.guests ?? {}); // a line from each add-on that has something to tell everyone
        msg.requestFields = (helper && this.who(this.helper()).machine?.request) || []; // more to fill in with a request
      } else Object.assign(msg, { set, playing, take, session: this.s.session, lookStamp: this.s.lookStamp ?? 0, join: this.s.join?.url ?? '', joinShown: this.s.join?.shown ?? '', tvBox: Object.values(this.s.shown?.tv ?? {}) });
      if (role === 'admin') {
        msg.pending = pending.map((q) => this.view(q));
        msg.wishes = wishes.map((w) => ({ ...w, job: jobView(jobs[w.song]) }));
        msg.singers = [...new Set(Object.values(singers).map((x) => x.name))];
        msg.player = this.player();
        msg.screens = this.byRole('screen').length;
        msg.casts = this.byRole('screen').filter((x) => this.who(x).cast).length;
        msg.machine = this.helper() && this.who(this.helper()).machine;
        msg.version = VERSION;
        const machine = helper ? this.who(this.helper()).machine : null;
        msg.hostCards = (machine?.host ?? []).map((c) => ({ ...c, shown: this.s.shown?.host?.[c.id] ?? '' })); // add-ons' cards for the host
        msg.hostButtons = machine?.hostButtons ?? [];
        msg.cardWords = this.s.shown?.card ?? {}; // words an add-on put on its own row in the Add-ons tab
        msg.look = this.s.look ?? null; // which add-on's look the TV wears, and why it was taken off if it was
        msg.limited = !!this.who(ws).remote; // admin on another device: the live controls only
        msg.remote = { on: !!this.s.remote?.on, set: !!this.s.remote?.hash };
        msg.history = this.s.history.map((h) => ({ hid: h.hid, title: h.title, artist: h.artist, how: h.how, at: h.at, ...(h.tag && { tag: h.tag }), singer: singers[h.gid]?.name ?? '', colour: h.colour ?? singers[h.gid]?.colour }));
      }
      this.send(ws, msg);
    }
  }

  // Save first, then give the helper its next song and tell everyone.
  commit() {
    const { jobs, queue, wishes, set } = this.s;
    // A song has started once it plays for the first time: after the break before it, if there is one.
    if (this.s.current && this.s.playing && this.s.started !== this.s.current.qid) {
      this.s.started = this.s.current.qid;
      this.tell('song_started', this.entry(this.s.current));
    }
    const wanted = new Set([...queue, ...wishes].map((q) => q.song));
    for (const id of Object.keys(jobs)) {
      if (!wanted.has(id) && jobs[id].stage !== 'working') delete jobs[id];
    }
    const helper = this.helper();
    let next;
    if (helper && !Object.values(jobs).some((j) => j.stage === 'working')) {
      // Songs people are waiting to sing come first.
      const waiting = (q) => jobs[q.song]?.stage === 'waiting';
      next = ordered(queue).find(waiting) ?? (set.hold ? undefined : wishes.find(waiting));
      if (next) Object.assign(jobs[next.song], { stage: 'working', step: 'Starting', started: Date.now() });
    }
    let where = 'computer';
    if (next) {
      // An add-on's maker: the one the host chose, or the one they sent this song to with Try again. One that isn't
      // there, or says it isn't ready, leaves the song to this computer.
      const wanted = jobs[next.song].maker ?? set.maker;
      if (this.who(helper).machine?.makers?.some((x) => x.id === wanted && x.ready)) where = wanted;
    }
    this.ctx.storage.kv.put('state', this.s);
    if (next) {
      this.send(helper, {
        type: 'job',
        id: next.song,
        overlap: set.overlap ?? 4,
        twoPass: !!set.twoPass,
        duet: !!next.duet,
        title: next.title,
        artist: next.artist,
        upload: !!jobs[next.song].upload,
        remake: !!jobs[next.song].remake,
        folder: set.folder, // a song from the music folder is made from its file there
        where,
      });
    }
    this.broadcast();
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 32_000) return;
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (!m || typeof m !== 'object') return;
    const me = this.who(ws);
    if (!me?.role) {
      if (m.type === 'hello') await this.hello(ws, m);
      return;
    }
    // A guest's page sends a few messages a minute. Far more means something is wrong, so slow it down.
    if (me.role === 'guest') {
      this.burst ??= new WeakMap();
      const b = this.burst.get(ws);
      const now = Date.now(), n = b && now - b.start < BURST_MS ? b.n + 1 : 1;
      this.burst.set(ws, { start: n === 1 ? now : b.start, n });
      if (n === BURST + 1) this.send(ws, { type: 'error', text: 'You’re going too fast. Wait a few seconds, then try again.' });
      if (n > BURST) return;
    }
    if (me.role === 'guest') await this.guest(ws, me, m);
    else if (me.role === 'tv') this.tv(ws, me, m);
    else if (me.role === 'admin') await this.admin(ws, me, m);
    else if (me.role === 'helper') await this.fromHelper(m);
    else if (me.role === 'screen') this.screen(ws, m);
  }

  async hello(ws, m) {
    if (m.role === 'guest') {
      const gid = clean(m.gid, 64);
      const name = clean(m.name, 24);
      if (gid.length < 16 || !name) return this.send(ws, { type: 'error', text: 'Enter a name to join.' });
      const known = this.s.singers[gid];
      // 4002 tells the page not to try again by itself: the guest needs to do something first.
      const refuse = (text) => { this.send(ws, { type: 'refused', text }); ws.close(4002, 'Not let in'); };
      const { ip } = this.who(ws), wait = this.blocked(ip);
      if (wait) return refuse(`Too many wrong codes from this phone. Try again in ${wait} minute${wait === 1 ? '' : 's'}.`);
      const code = codeOf(m.code);
      if (code !== this.s.session.code) {
        if (code) this.wrong(ip);
        return refuse(code ? 'That code isn’t right. Check the code on the TV.' : 'Enter the code from the TV.');
      }
      if (this.s.set.requests === 'closed' && !known) return refuse('The host has closed requests, so no one new can join right now.');
      const colour = chosen(m.colour, this.s.gels?.length) ?? known?.colour ?? this.nextColour();
      this.s.singers[gid] = { last: 0, ...known, colour, name };
      ws.serializeAttachment({ ...this.who(ws), role: 'guest', gid });
      await this.touchUser(name, colour);
      await this.sendHistory(ws, name);
      return this.commit();
    }
    // tv is the page that plays the sound, which is admin. A screen is a TV page, which only shows the words.
    if (!['tv', 'screen', 'admin', 'helper'].includes(m.role)) return;
    // Only this computer, with the key: or admin on another device, with the host's own password, if that's on.
    // The same answer either way, so a guess learns nothing.
    const { here, ip } = this.who(ws);
    const remote = !here && !outside(ip) && m.role === 'admin' && (await this.remoteOk(m.key, ip));
    if (!remote && (!here || !(await isHost(this.env, m.key)))) {
      this.send(ws, { type: 'denied' });
      ws.close(4001, 'Wrong host key');
      return;
    }
    // Two players would play over each other, and two helpers would make the same song. The newest one wins.
    if (m.role === 'tv' || m.role === 'helper') {
      for (const old of this.byRole(m.role)) {
        old.serializeAttachment({ role: 'replaced' });
        old.close(4000, 'Replaced by a newer one');
      }
    }
    if (m.role === 'helper') {
      // Anything the helper isn't still making goes back to waiting.
      for (const [id, job] of Object.entries(this.s.jobs)) {
        if (job.stage === 'working' && id !== m.busy) job.stage = 'waiting';
      }
    }
    // A TV page being cast says so, so admin can show it and stop it from anywhere, even after the page that cast it closed.
    ws.serializeAttachment({ ...ws.deserializeAttachment(), role: m.role, remote, cast: m.role === 'screen' && m.cast === true });
    if (m.role === 'helper') {
      // What the helper can make songs with: its graphics card. And what each of its
      // add-ons (helper/addons.py) says about itself and brings.
      if (Number.isInteger(m.maker) && m.maker !== this.s.maker) { this.s.maker = m.maker; this.ctx.storage.kv.put('state', this.s); } // kept, so it is known while the helper is off
      this.machine = { gpu: clean(m.gpu, 80), search: clean(m.search, 40), stores: m.stores === true, addons: addons(m.addons),
        guest: guestCards(m.guest),
        // Buttons on the song being sung, on the guests' phones: a few choices from an add-on, such as a rating.
        now: (Array.isArray(m.now) ? m.now : []).slice(0, 2).filter((b) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(b?.id)).map((b) => ({ id: b.id, title: clean(b.title, 40),
          labels: (Array.isArray(b.labels) ? b.labels : []).slice(0, 12).map((l) => clean(l, 12)).filter(Boolean) })),
        // For the host: a card from each add-on on the Live tab, and a button on each song in the queue.
        host: guestCards(m.host),
        hostButtons: (Array.isArray(m.hostButtons) ? m.hostButtons : []).slice(0, 3).filter((b) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(b?.id)).map((b) => ({ id: b.id, label: clean(b.label, 20) || b.id })),
        // A button on each song in the guests' queue, one for each add-on that wants one.
        queue: (Array.isArray(m.queue) ? m.queue : []).slice(0, 3).filter((b) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(b?.id)).map((b) => ({ id: b.id, label: clean(b.label, 20) || b.id })),
        // More to fill in when someone asks for a song, as fields like a card's.
        request: guestCards([{ id: 'request', fields: (Array.isArray(m.request) ? m.request : []).map((f) => ({ ...f, name: String(f?.name ?? '').replace('.', '--') })) }])[0].fields
          .map((f) => ({ ...f, name: f.name.replace('--', '.') })),
        makers: Array.isArray(m.makers) ? m.makers.slice(0, 10).filter((x) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(x?.id)).map((x) => ({ id: x.id, label: clean(x.label, 30) || x.id, ready: x.ready !== false, why: clean(x.why, 120) })) : [] };
      this.ctx.storage.kv.put('machine', this.machine);
      // A helper that starts in the middle of a song is told who is singing, so its add-ons know too.
      if (this.s.current && this.s.playing) this.send(ws, { type: 'event', name: 'song_started', data: this.entry(this.s.current) });
      this.send(ws, { type: 'event', name: 'lists_changed', data: { lists: this.ownLists(), hello: true } });
      // Words an add-on is showing stay only while that add-on is there.
      if (this.s.join && !Object.hasOwn(this.machine.addons, this.s.join.addon)) this.s.join = null; // its way in went with it
      for (const where of Object.values(this.s.shown ?? {})) for (const addon of Object.keys(where)) if (!Object.hasOwn(this.machine.addons, addon)) delete where[addon];
      // Colours add-ons bring are kept for good, in the order they came: singers and songs remember a colour by its
      // place in the list, so one mustn't move or go when its add-on does.
      const hex = (v) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
      for (const c of (Array.isArray(m.colours) ? m.colours : []).slice(0, 12)) {
        const name = clean(c?.name, 24);
        this.s.gels ??= [];
        if (name && hex(c.c) && hex(c.deep) && hex(c.pale) && this.s.gels.length < 12 && !this.s.gels.some((g) => g.name === name)) this.s.gels.push({ name, c: c.c, deep: c.deep, pale: c.pale });
      }
    }
    this.commit();
  }

  search(ws, me, m) {
    const q = clean(m.q, 120);
    if (q.length < 2) return;
    if (Date.now() - (me.searched ?? 0) < 1500) {
      return this.send(ws, { type: 'results', items: [], error: 'Wait a moment, then search again.' });
    }
    const helper = this.helper();
    const isYt = !!youtubeId(q);
    if (!isYt && !this.s.set.banana) return; // the secret is locked, so there's no general external search
    if (!helper) {
      return this.send(ws, { type: 'results', items: [], error: 'The host’s helper is off, so you can’t search externally. You can still pick a saved song.' });
    }
    if (isYt && !this.who(helper).machine?.search) {
      return this.send(ws, { type: 'results', items: [], error: 'YouTube links need a source add-on (such as YouTube links) enabled in OpenSing.' });
    }
    const rid = crypto.randomUUID();
    ws.serializeAttachment({ ...me, searched: Date.now(), rid });
    this.send(helper, { type: 'search', rid, q });
  }

  // Add song, on admin and phones, searches the music folder as people type. Only each page's newest search is answered.
  files(ws, me, m) {
    const q = clean(m.q, 120), helper = this.helper();
    if (q.length < 2 || !helper || !(this.s.set.folder || this.who(helper).machine?.stores)) return; // nowhere to look
    const fid = crypto.randomUUID();
    ws.serializeAttachment({ ...me, fid });
    this.send(helper, { type: 'files', rid: fid, q, folder: this.s.set.folder });
  }

  // The song's saved names if we have it, or the ones sent with the request.
  async song(id, sent) {
    if (typeof id !== 'string' || !ID.test(id)) return null;
    const row = await this.env.DB.prepare('SELECT title, artist, lyrics, stats FROM songs WHERE id = ?').bind(id).first();
    const title = row?.title ?? clean(sent.title, 150);
    return title ? { song: id, title, artist: row?.artist ?? clean(sent.artist, 100), tag: songTag(row, id, sent.ext), saved: !!row } : null;
  }

  nextColour() {
    return Object.keys(this.s.singers).length % COLOURS;
  }

  // Finds the singer with this name, or adds someone without a phone.
  // ponytail: singers are matched by name, so two people with the same name can count as one here.
  singer(name, colour) {
    const { singers } = this.s;
    let gid = Object.keys(singers).find((id) => singers[id].name.toLowerCase() === name.toLowerCase());
    if (!gid) {
      gid = `host-${crypto.randomUUID()}`;
      singers[gid] = { last: 0, colour: colour ?? this.nextColour(), name };
    }
    return gid;
  }

  // Persistent user profile & song history (keyed by lowercase username so it travels across devices).
  async touchUser(name, colour = 0) {
    const cleanName = clean(name, 24);
    if (!cleanName) return;
    await this.env.DB.prepare(
      `INSERT INTO users (name_key, name, colour, last_seen) VALUES (?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(name_key) DO UPDATE SET name = excluded.name, colour = excluded.colour, last_seen = CURRENT_TIMESTAMP`,
    ).bind(cleanName.toLowerCase(), cleanName, Number.isInteger(colour) ? colour : 0).run();
  }

  async sendHistory(ws, name) {
    const key = clean(name, 24).toLowerCase();
    if (!key) return;
    const { results } = await this.env.DB.prepare(
      `SELECT h.song_id AS song, h.title, h.artist, h.key_shift AS key, h.sung_at, s.lyrics, s.stats
       FROM user_history h LEFT JOIN songs s ON s.id = h.song_id
       WHERE h.name_key = ? ORDER BY h.id DESC LIMIT 50`,
    ).bind(key).all();
    const lastKeys = {};
    const items = results.map(({ lyrics, stats, ...row }) => {
      if (!(row.song in lastKeys)) lastKeys[row.song] = clampKey(row.key);
      return { ...row, tag: songTag(lyrics ? { lyrics, stats } : null, row.song) };
    });
    this.send(ws, { type: 'myHistory', items, lastKeys });
  }

  async recordUserHistory(q) {
    const name = this.s.singers[q.gid]?.name;
    const key = clean(name, 24).toLowerCase();
    if (!key) return;
    await this.touchUser(name, q.colour ?? this.s.singers[q.gid]?.colour ?? 0);
    await this.env.DB.prepare(
      'INSERT INTO user_history (name_key, song_id, title, artist, key_shift) VALUES (?, ?, ?, ?, ?)',
    ).bind(key, q.song, q.title, q.artist, clampKey(q.key)).run();
    for (const ws of this.byRole('guest')) {
      const g = this.s.singers[this.who(ws).gid];
      if (g && g.name.toLowerCase() === key) await this.sendHistory(ws, g.name);
    }
  }

  // by is the guest who added the song. colour is only for this song.
  enqueue(gid, { song, title, artist, tag, saved }, { by, colour, notes, key, duet, partner } = {}) {
    const singer = this.s.singers[gid];
    singer.last = roundFor(this.s.current?.round ?? this.lowestRound(), singer.last);
    const isDuet = duet === true;
    const partnerName = isDuet ? clean(partner, 24) : '';
    this.s.queue.push({ qid: ++this.s.seq, gid, by, colour, notes, key: clampKey(key), ...(tag && { tag }), ...(isDuet && { duet: true, ...(partnerName && { partner: partnerName }) }), song, title, artist, round: singer.last });
    if (!saved) this.s.jobs[song] ??= { stage: 'waiting' };
    this.resume();
    this.commit();
  }

  // With automatic start on, a song that becomes ready while nothing is up gets its break and starts. The party's
  // first song still waits for the host.
  resume() {
    if (!this.s.current && this.s.set.auto && this.s.started && nextReady(this.s.queue, this.s.jobs)) this.advance(false);
  }

  async guest(ws, me, m) {
    const { s } = this;
    if (m.type === 'hello') { // they've changed their name or colour
      await this.hello(ws, { ...m, role: 'guest', gid: me.gid, code: this.s.session.code }); // they're already in
    } else if (m.type === 'search') {
      this.search(ws, me, m);
    } else if (m.type === 'files') {
      this.files(ws, me, m);
    } else if (m.type === 'nowButton') { // a choice on the song being sung now (a rating, say): its add-on answers this guest
      const helper = this.helper(), q = s.current, mine = helper && this.who(helper).machine?.now?.find((b) => b.id === m.addon);
      if (!q || !mine?.labels.includes(m.choice) || s.nowOff?.[m.addon]) return;
      const xid = crypto.randomUUID();
      ws.serializeAttachment({ ...me, xid });
      this.send(helper, { type: 'guest', rid: xid, addon: m.addon, now: true, choice: m.choice, name: s.singers[me.gid]?.name ?? '', id: guestId(me.gid), entry: this.entry(q) });
    } else if (m.type === 'queueButton') { // an add-on's button on a song in the queue: its add-on answers this guest
      const helper = this.helper(), q = s.queue.find((x) => x.qid === m.qid);
      if (!q || !helper || !this.who(helper).machine?.queue?.some((b) => b.id === m.addon)) return;
      const xid = crypto.randomUUID();
      ws.serializeAttachment({ ...me, xid });
      this.send(helper, { type: 'guest', rid: xid, addon: m.addon, name: s.singers[me.gid]?.name ?? '', id: guestId(me.gid),
        entry: this.entry(q) });
    } else if (m.type === 'extra') { // a button on an add-on's card: the helper's add-on answers, and only this guest hears
      const helper = this.helper(), card = helper && this.who(helper).machine?.guest?.find((c) => c.id === m.addon);
      if (!card?.actions.some((a) => a.name === m.action)) return this.send(ws, { type: 'extra', addon: clean(m.addon, 40), ok: false, text: 'That isn’t there any more.' });
      const values = Object.fromEntries(card.fields.map((f) => [f.name, clean(m.values?.[f.name], 300)]));
      const xid = crypto.randomUUID();
      ws.serializeAttachment({ ...me, xid });
      this.send(helper, { type: 'guest', rid: xid, addon: card.id, action: m.action, values, name: s.singers[me.gid]?.name ?? '', id: guestId(me.gid) });
    } else if (m.type === 'add') {
      const found = await this.song(m.id, m);
      if (!found) return;
      if (s.set.requests === 'closed') return this.send(ws, { type: 'error', text: 'The host isn’t taking requests right now.' });
      if ([...s.queue, ...s.pending].filter((q) => (q.by ?? q.gid) === me.gid).length >= MAX_WAITING) {
        return this.send(ws, { type: 'error', text: `You can have up to ${MAX_WAITING} songs waiting, including songs for other people.` });
      }
      // Their own name always means them, even if someone else has the same name.
      const own = s.singers[me.gid].name, name = clean(m.name, 24) || own, colour = chosen(m.colour, s.gels?.length);
      const gid = name.toLowerCase() === own.toLowerCase() ? me.gid : this.singer(name, colour);
      const ask = s.set.requests === 'ask';
      // What they filled in for the fields add-ons added to the request, kept with it and told to those add-ons.
      const helper = this.helper(), fields = (helper && this.who(helper).machine?.request) || [];
      const filled = fields.map((f) => [f, clean(m.notes?.[f.name], 200)]).filter(([, text]) => text);
      const notes = filled.length ? filled.map(([f, text]) => ({ label: f.label, text })) : undefined;
      if (helper && fields.length) {
        this.send(helper, { type: 'requested', request: { song: found.song, title: found.title, artist: found.artist, singer: s.singers[gid].name, by: own,
          notes: Object.fromEntries(filled.map(([f, text]) => [f.name, text])) } });
      }
      const key = clampKey(m.key);
      const duet = m.duet === true;
      const partner = duet ? clean(m.partner, 24) : '';
      this.send(ws, { type: 'added', title: found.title, name: s.singers[gid].name, ask });
      if (!ask) return this.enqueue(gid, found, { by: me.gid, colour, notes, key, duet, partner });
      s.pending.push({ qid: ++s.seq, gid, by: me.gid, colour, notes, key, ...(found.tag && { tag: found.tag }), ...(duet && { duet: true, ...(partner && { partner }) }), song: found.song, title: found.title, artist: found.artist });
      this.commit();
    } else if (m.type === 'setKey') {
      const q = [s.current, ...s.queue, ...s.pending].find((x) => x?.qid === m.qid && belongs(x, me.gid));
      if (!q) return;
      q.key = clampKey(m.key);
      this.commit();
    } else if (m.type === 'myHistory') {
      const singer = s.singers[me.gid];
      if (singer) await this.sendHistory(ws, singer.name);
    } else if (m.type === 'remove') {
      const mine = (q) => q.qid === m.qid && belongs(q, me.gid);
      if (!this.answer(mine)) this.drop(mine);
    }
  }

  // Takes a request off the waiting list and returns it.
  answer(match) {
    const gone = this.s.pending.find(match);
    if (gone) {
      this.s.pending = this.s.pending.filter((q) => q !== gone);
      this.commit();
    }
    return gone;
  }

  // With nothing playing, a newcomer joins the earliest round still waiting.
  lowestRound() {
    return this.s.queue.length ? ordered(this.s.queue)[0].round : 1;
  }

  // After a removal, the singer's next song can use the freed turn.
  drop(match) {
    const gone = this.s.queue.find(match);
    if (!gone) return;
    this.remember(gone, 'removed');
    this.s.queue = this.s.queue.filter((q) => q !== gone);
    this.settle(gone.gid);
    this.commit();
  }

  settle(gid) {
    const rounds = [...this.s.queue, this.s.current].filter((q) => q?.gid === gid).map((q) => q.round);
    this.s.singers[gid].last = Math.max(0, ...rounds);
  }

  // A song as add-ons are told of it.
  entry(q) {
    // singer_id: the id of whoever is singing, the same one a guest has when they press something, so an add-on can
    // tell that a guest is the singer (no voting for yourself) even when two people share a name.
    return { qid: q.qid, song: q.song, title: q.title, artist: q.artist, singer: this.s.singers[q.gid]?.name ?? '', singer_id: guestId(q.gid) };
  }

  // Tells the helper's add-ons that something happened at the party (helper/addons.py: opensing.on).
  // Takes a saved song out of the library for good: its row and its files. Not while it is in the queue or playing.
  // told: the host did it, so add-ons hear of it (a store passes it on); a store doing it itself is not told back.
  async forget(id, told) {
    const { s } = this;
    if ([s.current, ...s.queue, ...s.pending].some((q) => q?.song === id)) return false;
    const row = await this.env.DB.prepare('SELECT title, artist FROM songs WHERE id = ?').bind(id).first();
    if (!row) return false;
    await this.env.DB.prepare('DELETE FROM songs WHERE id = ?').bind(id).run();
    await this.env.AUDIO.delete(Object.keys(FILES).map((name) => `songs/${id}/${name}`));
    delete s.jobs[id];
    s.wishes = s.wishes.filter((w) => w.song !== id);
    for (const w of [...this.byRole('guest'), ...this.byRole('admin')]) this.send(w, { type: 'catalogue' });
    if (told) this.tell('song_removed', { id, title: row.title, artist: row.artist });
    this.commit();
    return true;
  }

  // The lists the host made (not the built-in charts), as add-ons are told them and may set them.
  ownLists() {
    return this.s.lists.filter((l) => !l.id.startsWith('chart')).map((l) => ({ name: l.name, songs: l.songs, hidden: l.hidden }));
  }

  tell(name, data) {
    const helper = this.helper();
    if (helper) this.send(helper, { type: 'event', name, data });
  }

  // So admin can put a song back after a mistake.
  remember(q, how) {
    const { gid, colour, song, title, artist, key, tag } = q;
    this.s.history.unshift({ hid: ++this.s.seq, gid, colour, key: clampKey(key), ...(tag && { tag }), song, title, artist, how, at: Date.now() });
    this.s.history.length = Math.min(this.s.history.length, MAX_HISTORY);
  }

  // Moves on to the first song that's ready, and either starts it or shows the holding screen first.
  advance(start) {
    // A song that never started (the host chose Next singer during the break) was skipped.
    if (this.s.current) {
      const how = this.s.rest ? 'skipped' : 'sung';
      this.tell('song_ended', { ...this.entry(this.s.current), how });
      this.remember(this.s.current, how);
      if (how === 'sung') this.ctx.waitUntil(this.recordUserHistory(this.s.current));
    }
    const pick = nextReady(this.s.queue, this.s.jobs);
    this.s.current = pick ?? null;
    if (pick) {
      // If a duet song wasn't queued as a duet, mute First voice (for the solo singer) and keep Second voice up.
      if (pick.duet) { this.s.set.lead1 = DEFAULTS.lead1; this.s.set.lead2 = DEFAULTS.lead2; }
      else { this.s.set.lead1 = 0; this.s.set.lead2 = 100; }
    }
    this.s.queue = this.s.queue.filter((q) => q !== pick);
    this.s.playing = !!pick && start;
    this.s.take++;
    this.s.rest = null;
    if (pick && !start) this.rest();
    this.commit();
  }

  rest() {
    const until = this.s.set.auto ? Date.now() + (Number(this.env.BREAK_SECONDS) || this.s.set.gap) * 1000 : null;
    this.s.rest = { until };
    if (until) this.ctx.storage.setAlarm(until);
  }

  // The break may have been skipped, stopped or started again since this alarm was set.
  alarm() {
    const until = this.s.rest?.until;
    if (!until) return;
    if (Date.now() < until) this.ctx.storage.setAlarm(until);
    else this.play({ qid: this.s.current.qid, on: true });
  }

  play(m) {
    if (!this.s.current || m.qid !== this.s.current.qid) return;
    this.s.playing = !!m.on;
    if (m.on) this.s.rest = null;
    this.commit();
  }

  // The TV page. A look is how an add-on of the helper's restyles it (helper/addons.py: opensing.tv_look): there is no
  // setting for it, the TV simply wears the look while that add-on is on. The page asks for it, and says so if it had
  // to take it off because the join code no longer showed. It stays off until the add-on changes.
  screen(ws, m) {
    const look = this.ctx.storage.kv.get('look');
    if (m.type === 'look') {
      const on = look && !this.s.look?.problem;
      this.send(ws, { type: 'look', id: on ? look.id : '', css: on ? look.css : '', logo: on ? look.logo : '' });
    } else if (m.type === 'lookRefused' && look && m.id === look.id && this.s.look && !this.s.look.problem) {
      this.s.look.problem = `The TV went back to its own look, because ${clean(m.why, 150) || 'this one hid the join code'}.`;
      this.s.lookStamp = Date.now();
      this.commit();
    }
  }

  tv(ws, me, m) {
    if (m.type === 'player' && PHASES.includes(m.phase)) {
      const time = (v, low = 0) => (Number.isFinite(v) ? Math.max(low, v) : 0);
      // Just before a song starts, its position is a little below 0.
      const bgTrack = m.bgTrack?.title ? { title: clean(m.bgTrack.title, 150), artist: clean(m.bgTrack.artist, 100) } : null;
      const player = { phase: m.phase, take: m.take, pos: time(m.pos, -5), dur: time(m.dur), duet: m.duet === true, bvox: m.bvox === true, bgTrack, error: clean(m.error, 200), at: Date.now() };
      ws.serializeAttachment({ ...me, player });
      this.broadcast();
    } else if (m.type === 'ended') {
      // The take stops a repeated message from skipping the next song.
      if (this.s.current && m.take === this.s.take) this.advance(false);
    }
  }

  async admin(ws, me, m) {
    if (m.type === 'hostPress') { // the host pressed an add-on's button: on a song in the queue, or on its card
      const helper = this.helper(), machine = helper && this.who(helper).machine;
      const q = this.s.queue.find((x) => x.qid === m.qid), card = machine?.host?.find((c) => c.id === m.addon);
      const xid = crypto.randomUUID();
      if (q && machine?.hostButtons?.some((b) => b.id === m.addon)) {
        ws.serializeAttachment({ ...me, xid });
        this.send(helper, { type: 'guest', rid: xid, addon: m.addon, host: true, entry: this.entry(q) });
      } else if (m.qid === undefined && card?.actions.some((a) => a.name === m.action)) {
        ws.serializeAttachment({ ...me, xid });
        this.send(helper, { type: 'guest', rid: xid, addon: card.id, host: true, action: m.action, values: Object.fromEntries(card.fields.map((f) => [f.name, clean(m.values?.[f.name], 300)])) });
      }
      return;
    }
    if (m.type === 'look') return this.screen(ws, { type: 'look' }); // the TV preview in admin wears the look too
    const { s } = this;
    if (me.remote) {
      if (!REMOTE_TYPES.has(m.type)) return;
      if (m.type === 'set') m = Object.fromEntries(Object.entries(m).filter(([k]) => REMOTE_SET.has(k)));
    }
    if (m.type === 'search') {
      this.search(ws, me, m);
    } else if (m.type === 'next') {
      // "from" stops a double click or a second admin page from skipping two songs.
      // The first song starts at once. After that, there's a break between songs.
      if ((s.current?.qid ?? null) !== (m.from ?? null)) return;
      // The TV fades the song out, then says it has ended. If it isn't playing, there's nothing to fade.
      const tv = this.byRole('tv')[0], player = tv && this.who(tv).player;
      if (m.fade && s.playing && player?.phase === 'playing' && player.take === s.take) this.send(tv, { type: 'fade', take: s.take });
      else this.advance(!s.current);
    } else if (m.type === 'play') {
      this.play(m);
    } else if (m.type === 'moreTime' && s.rest?.until) {
      s.rest.until = Math.max(Date.now(), s.rest.until) + 30_000;
      this.ctx.storage.setAlarm(s.rest.until);
      this.commit();
    } else if (m.type === 'newSession') {
      // A fresh queue, singers, requests and played list, with the host's code. Songs, lists and settings stay.
      const code = codeOf(m.code);
      if (!CODE.test(code)) return;
      // Closed requests would keep everyone out of the new session, so they open again.
      if (s.set.requests === 'closed') s.set.requests = 'open';
      Object.assign(s, { session: { code, started: Date.now() }, current: null, queue: [], pending: [], singers: {}, history: [], playing: false, rest: null,
        labels: {}, shown: {}, started: null }); // what add-ons were showing belonged to the last party
      this.tell('party_started', {}); // so add-ons can start afresh too: scores, votes
      s.take++;
      // Phones from the last session must not add to this one. 4003 tells them to ask for the new code.
      for (const w of this.byRole('guest')) {
        w.serializeAttachment({ role: 'ended' });
        w.close(4003, 'New session');
      }
      this.commit();
    } else if (m.type === 'restart') {
      if (!s.current || m.qid !== s.current.qid) return;
      s.playing = true;
      s.rest = null;
      s.take++;
      this.commit();
    } else if (m.type === 'seek' && s.current && Number.isFinite(m.pos)) {
      const pos = Math.max(0, m.pos);
      for (const x of this.byRole('tv')) this.send(x, { type: 'seek', take: s.take, pos });
    } else if (m.type === 'set') {
      const { auto, gap } = s.set;
      for (const [k, [low, high]] of Object.entries(RANGES)) {
        if (Number.isFinite(m[k])) s.set[k] = Math.max(low, Math.min(high, Math.round(m[k])));
      }
      for (const [k, allowed] of Object.entries(CHOICES)) if (allowed.includes(m[k])) s.set[k] = m[k];
      // Songs can also be made wherever an add-on of the helper's makes them.
      if (this.helper() && this.who(this.helper()).machine?.makers?.some((x) => x.id === m.maker && x.ready)) s.set.maker = m.maker;
      // The music folder(s) on the helper's computer, newline-separated. Only the helper reads them.
      if (typeof m.folder === 'string') {
        const cleanFolders = [...new Set(m.folder.split(/\r?\n/).map((f) => f.trim()).filter(Boolean))];
        s.set.folder = cleanFolders.join('\n').slice(0, 4000);
      }
      if (typeof m.bgPlaylist === 'string') s.set.bgPlaylist = m.bgPlaylist.trim().slice(0, 400);
      if (typeof m.brand === 'string') s.set.brand = clean(m.brand, 30);
      if (s.rest && (s.set.auto !== auto || s.set.gap !== gap)) this.rest(); // starts, stops or restarts the countdown
      this.commit();
    } else if (m.type === 'move') {
      const q = s.queue.find((x) => x.qid === m.qid);
      if (!q) return;
      s.queue = move(s.queue, m.qid, m.to);
      this.settle(q.gid);
      this.commit();
    } else if (m.type === 'remove') {
      this.drop((q) => q.qid === m.qid);
    } else if (m.type === 'add') {
      const name = clean(m.name, 24);
      const found = name && (await this.song(m.id, m));
      if (!found) return;
      const gid = this.singer(name);
      this.send(ws, { type: 'added', title: found.title, name: s.singers[gid].name });
      this.enqueue(gid, found, { key: m.key, duet: m.duet, partner: m.partner });
    } else if (m.type === 'setKey') {
      const q = [s.current, ...s.queue, ...s.pending].find((x) => x?.qid === m.qid);
      if (!q) return;
      q.key = clampKey(m.key);
      this.commit();
    } else if (m.type === 'remote') {
      // Admin on another device: its password, and on or off. A new password or turning it off sends those devices away.
      const password = typeof m.password === 'string' ? m.password : '';
      if (password && (password.length < 6 || password.length > 100)) return;
      if (password) {
        const salt = crypto.randomUUID();
        s.remote = { on: !!s.remote?.on, salt, hash: await digest(salt, password) };
      }
      if (typeof m.on === 'boolean') s.remote = { ...s.remote, on: m.on && !!s.remote?.hash };
      if (password || !s.remote?.on) {
        for (const w of this.byRole('admin')) {
          if (!this.who(w).remote) continue;
          this.send(w, { type: 'denied' });
          w.serializeAttachment({ role: 'replaced' });
          w.close(4001, 'Wrong host key');
        }
      }
      this.commit();
    } else if (m.type === 'uncast') {
      for (const x of this.byRole('screen')) if (this.who(x).cast) this.send(x, { type: 'uncast' });
    } else if (m.type === 'skipBg') {
      for (const x of this.byRole('tv')) this.send(x, { type: 'skipBg' });
    } else if (m.type === 'again') {
      // Back to the end of the queue, for the same singer.
      const h = s.history.find((x) => x.hid === m.hid);
      const found = h && s.singers[h.gid] && (await this.song(h.song, h));
      if (!found) return;
      s.history = s.history.filter((x) => x !== h);
      this.enqueue(h.gid, found, h);
    } else if (m.type === 'approve') {
      const gone = this.answer((q) => q.qid === m.qid);
      const found = gone && (await this.song(gone.song, gone));
      if (found) this.enqueue(gone.gid, found, gone);
    } else if (m.type === 'decline') {
      this.answer((q) => q.qid === m.qid);
    } else if (m.type === 'make' && Array.isArray(m.items)) {
      const { results } = await this.env.DB.prepare('SELECT id FROM songs').all();
      const have = new Set([...results.map((r) => r.id), ...s.wishes.map((w) => w.song)]);
      for (const x of m.items) {
        const title = clean(x?.title, 150);
        if (typeof x?.id !== 'string' || !ID.test(x.id) || !title || have.has(x.id) || s.wishes.length >= MAX_WISHES) continue;
        have.add(x.id);
        s.wishes.push({ song: x.id, title, artist: clean(x.artist, 100) });
        s.jobs[x.id] ??= { stage: 'waiting' };
      }
      this.commit();
    } else if (m.type === 'unmake') {
      s.wishes = s.wishes.filter((w) => w.song !== m.id);
      this.commit();
    } else if (m.type === 'list') {
      this.editList(m);
    } else if (m.type === 'files') {
      this.files(ws, me, m);
    } else if (m.type === 'reloadHelper') {
      // After the app changed an add-on: the helper looks again and says hello again.
      const helper = this.helper();
      if (helper) this.send(helper, { type: 'reload' });
    } else if (m.type === 'deleteSong' && typeof m.id === 'string' && ID.test(m.id)) {
      if (!(await this.forget(m.id, true))) this.send(ws, { type: 'note', text: 'That song is in the queue. Take it out first.' });
    } else if (m.type === 'remake' && typeof m.id === 'string' && ID.test(m.id) && !s.jobs[m.id]) {
      // Made again from its original recording, with what this OpenSing makes songs with now. It stays playable meanwhile.
      const row = await this.env.DB.prepare('SELECT title, artist FROM songs WHERE id = ?').bind(m.id).first();
      if (!row) return;
      s.wishes = [...s.wishes.filter((w) => w.song !== m.id), { song: m.id, title: row.title, artist: row.artist }];
      s.jobs[m.id] = { stage: 'waiting', remake: true };
      this.commit();
    } else if (m.type === 'retry' && Object.hasOwn(s.jobs, m.id) && s.jobs[m.id].stage === 'failed') {
      // maker: Try again, somewhere an add-on makes songs
      s.jobs[m.id] = { stage: 'waiting', upload: !!m.upload, ...(typeof m.maker === 'string' && { maker: clean(m.maker, 40) }) };
      this.commit();
    }
  }

  // Lists only change from admin. Songs are saved by ID, so a list can include songs that aren't made yet.
  editList(m) {
    const { s } = this, name = clean(m.name, 40), song = typeof m.song === 'string' && ID.test(m.song) ? m.song : null;
    const list = s.lists.find((l) => l.id === m.id);
    if (m.op === 'create') {
      if (!name || s.lists.length >= MAX_LISTS) return;
      s.lists.push({ id: `list${++s.seq}`, name, songs: song ? [song] : [], hidden: false });
    } else if (!list) {
      return;
    } else if (m.op === 'rename' && name) {
      list.name = name;
    } else if (m.op === 'hide') {
      list.hidden = m.hidden === true;
    } else if (m.op === 'delete') {
      s.lists = s.lists.filter((l) => l !== list);
    } else if (m.op === 'move' && Number.isInteger(m.to) && m.to >= 0 && m.to < s.lists.length) {
      s.lists = s.lists.filter((l) => l !== list);
      s.lists.splice(m.to, 0, list);
    } else if (m.op === 'add' && song && !list.songs.includes(song) && list.songs.length < MAX_LIST_SONGS) {
      list.songs.push(song);
    } else if (m.op === 'remove' && song) {
      list.songs = list.songs.filter((x) => x !== song);
    } else return;
    this.commit();
    this.tell('lists_changed', { lists: this.ownLists() }); // for add-ons that keep the lists somewhere else too
  }

  async fromHelper(m) {
    if (m.type === 'files') {
      const ws = [...this.byRole('guest'), ...this.byRole('admin')].find((w) => this.who(w).fid === m.rid);
      const items = Array.isArray(m.items) ? m.items.filter((i) => ID.test(i?.id)).slice(0, 20)
        .map((i) => ({ id: i.id, title: clean(i.title, 150), artist: clean(i.artist, 100), duration: Number(i.duration) || 0, kind: i.kind === 'audio' ? undefined : clean(i.kind, 30) || undefined, ...(i.ext && { ext: clean(i.ext, 10) }) })) : null;
      return this.send(ws, { type: 'files', q: clean(m.q, 120), items });
    }
    if (m.type === 'results') {
      const ws = [...this.byRole('guest'), ...this.byRole('admin')].find((w) => this.who(w).rid === m.rid);
      const items = (Array.isArray(m.items) ? m.items : []).filter((i) => ID.test(i?.id)).slice(0, 8);
      return this.send(ws, { type: 'results', items, error: clean(m.error, 200) || undefined });
    }
    if (m.type === 'guestDone') {
      const ws = [...this.byRole('guest'), ...this.byRole('admin')].find((w) => this.who(w).xid === m.rid);
      return ws && this.send(ws, { type: 'extra', addon: clean(m.addon, 40), ok: m.ok === true, text: clean(m.text, 300), toast: m.toast === true });
    }
    if (m.type === 'join') { // an add-on's way in: where guests join, in place of this computer's own address
      const addon = clean(m.addon, 40), url = clean(m.url, 200);
      if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(addon)) return;
      const ok = /^https?:\/\/[^\s/?#]+[^\s]*$/i.test(url);
      // shown: the words to display for it, if the add-on wants other than the address itself.
      this.s.join = ok ? { addon, url: url.replace(/\/+$/, ''), shown: clean(m.shown, 60) } : this.s.join?.addon === addon ? null : this.s.join;
      return this.commit();
    }
    if (m.type === 'removeSong') return typeof m.id === 'string' && ID.test(m.id) ? this.forget(m.id, false) : null; // opensing.remove()
    if (m.type === 'setLists' && Array.isArray(m.lists)) { // opensing.set_lists(): the host's own lists, replaced; the charts stay
      const own = m.lists.slice(0, MAX_LISTS).map((l) => ({ id: `list${++this.s.seq}`, name: clean(l?.name, 40),
        songs: (Array.isArray(l?.songs) ? l.songs : []).filter((x) => typeof x === 'string' && ID.test(x)).slice(0, MAX_LIST_SONGS), hidden: l?.hidden === true })).filter((l) => l.name);
      const chosen = new Map(this.s.lists.map((l) => [l.name, l.id]));
      for (const l of own) if (chosen.has(l.name) && !chosen.get(l.name).startsWith('chart')) l.id = chosen.get(l.name); // the same list keeps its id, so a page showing it stays on it
      this.s.lists = [...this.s.lists.filter((l) => l.id.startsWith('chart')), ...own].slice(0, MAX_LISTS);
      return this.commit();
    }
    if (m.type === 'burst') { // something an add-on floats up the TV. It isn't kept: only the screens open now see it
      const now = Date.now();
      this.bursts = (this.bursts ?? []).filter((t) => now - t < 1000);
      const text = clean(m.text, 8);
      if (!text || this.bursts.length >= 12) return; // a dozen a second is plenty: the rest are dropped
      this.bursts.push(now);
      const where = ['left', 'across'].includes(m.where) ? m.where : 'right';
      // (admin too: its preview of the TV is the same page, connected as admin)
      for (const ws of [...this.byRole('tv'), ...this.byRole('screen'), ...this.byRole('admin'), ...(m.phones === true ? this.byRole('guest') : [])]) this.send(ws, { type: 'burst', text, by: clean(m.by, 14), where });
      return;
    }
    if (m.type === 'scene') { // an animation of an add-on's own on the TV for a few seconds; its styles draw it
      const now = Date.now(), name = clean(m.name, 40);
      if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name) || now - (this.lastScene ?? 0) < 500) return;
      this.lastScene = now;
      for (const ws of [...this.byRole('tv'), ...this.byRole('screen'), ...this.byRole('admin')]) this.send(ws, { type: 'scene', name, seconds: Math.max(1, Math.min(30, +m.seconds || 5)), text: clean(m.text, 60), solid: m.solid === true });
      return;
    }
    if (m.type === 'nowOn') { // an add-on shows or hides its choices on the song being sung
      const addon = clean(m.addon, 40);
      this.s.nowOff = { ...this.s.nowOff, [addon]: m.on === false };
      return this.commit();
    }
    if (m.type === 'show') { // an add-on's words for everybody: the guests, the TV, or the host's card
      const addon = clean(m.addon, 40), text = typeof m.text === 'string' ? m.text.replace(/[^\S\n]+/g, ' ').trim().slice(0, ['host', 'more'].includes(m.where) ? 1000 : 300) : '';
      if (!['guests', 'tv', 'host', 'more', 'card'].includes(m.where) || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(addon)) return;
      this.s.shown ??= {};
      this.s.shown[m.where] ??= {};
      // The TV has room for six lines, the host's and the guests' cards for twenty; the rest are one line.
      const lines = { tv: 6, host: 20, more: 20 }[m.where];
      if (text) this.s.shown[m.where][addon] = lines ? text.split('\n').slice(0, lines).join('\n') : text.replace(/\n/g, ' ');
      else delete this.s.shown[m.where][addon];
      return this.commit();
    }
    if (m.type === 'label') { // an add-on's few words on a song in the queue, until that song leaves it
      const here = new Set([...this.s.queue, ...this.s.pending, this.s.current].filter(Boolean).map((q) => String(q.qid)));
      const labels = Object.fromEntries(Object.entries(this.s.labels ?? {}).filter(([qid]) => here.has(qid)));
      const addon = clean(m.addon, 40), text = clean(m.text, 30);
      if (here.has(String(m.qid)) && /^[a-z0-9][a-z0-9-]{0,39}$/.test(addon)) {
        labels[m.qid] = { ...labels[m.qid], [addon]: text };
        if (!text) delete labels[m.qid][addon];
        if (!Object.keys(labels[m.qid]).length) delete labels[m.qid];
      }
      this.s.labels = labels;
      return this.commit();
    }
    if (m.type === 'looks') { // its add-ons' looks for the TV. The first is worn; it is kept apart from the party's state because it is big
      const first = (Array.isArray(m.looks) ? m.looks : []).find((x) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(x?.id) && typeof x.css === 'string' && x.css.length <= 1_000_000);
      const was = this.ctx.storage.kv.get('look');
      if (first) this.ctx.storage.kv.put('look', { id: first.id, css: first.css, logo: clean(first.logo, 60) });
      else this.ctx.storage.kv.delete('look');
      // One the TV took off is tried again only once it has changed.
      const same = first && was && was.id === first.id && was.css === first.css && this.s.look?.problem;
      this.s.look = first ? { id: first.id, from: clean(first.from, 60) || first.id, problem: same ? this.s.look.problem : '' } : null;
      this.s.lookStamp = Date.now(); // the TV asks again, so a look changed while it's on shows at once
      return this.commit();
    }
    if (typeof m.id !== 'string' || !ID.test(m.id)) return;
    const job = this.s.jobs[m.id];
    if (m.type === 'progress' && job) {
      job.step = clean(m.step, 60);
    } else if (m.type === 'failed' && job) {
      this.s.jobs[m.id] = { stage: 'failed', error: clean(m.error, 200), ...(job.remake && { remake: true }) };
    } else if (m.type === 'done') {
      const title = clean(m.title, 150);
      const artist = clean(m.artist, 100);
      // One that a store brought says when it was made; one made here was made now.
      const made = typeof m.made_at === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(m.made_at) ? m.made_at : null;
      await this.env.DB.prepare(
        `INSERT OR REPLACE INTO songs (id, title, artist, duration, lyrics, stats, made_at) VALUES (?, ?, ?, ?, ?, ?, ${made ? '?' : 'CURRENT_TIMESTAMP'})`,
      )
        .bind(...[m.id, title, artist, Number(m.duration) || 0, clean(m.lyrics, 20) || 'none', JSON.stringify(m.stats ?? {})], ...(made ? [made] : []))
        .run();
      delete this.s.jobs[m.id];
      this.s.wishes = this.s.wishes.filter((w) => w.song !== m.id);
      const tag = songTag({ lyrics: clean(m.lyrics, 20) || 'none', stats: m.stats ?? {} }, m.id);
      for (const q of [...this.s.queue, this.s.current]) if (q?.song === m.id) Object.assign(q, { title, artist, tag });
      for (const w of [...this.byRole('guest'), ...this.byRole('admin')]) this.send(w, { type: 'catalogue' });
      this.resume();
    } else return;
    this.commit();
  }

  webSocketClose() {
    this.broadcast();
  }

  webSocketError() {
    this.broadcast();
  }
}
