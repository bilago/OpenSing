// Shared by the phone, admin and TV pages.
export const GELS = [
  { name: 'Coral', c: '#ff8463', deep: '#5a1a10', pale: '#ffe3da' },
  { name: 'Turquoise', c: '#38c7d4', deep: '#06414a', pale: '#d8f7fa' },
  { name: 'Amber', c: '#f5b82e', deep: '#4b3300', pale: '#fff0c9' },
  { name: 'Green', c: '#7bcb5b', deep: '#1d4415', pale: '#e2f8d8' },
  { name: 'Pink', c: '#f28bc0', deep: '#561037', pale: '#ffe0f0' },
  { name: 'Blue', c: '#8fb4ff', deep: '#15306e', pale: '#e2ebff' },
];

// Add-ons may bring more colours (the party's state lists them, in an order that never changes). They join the list
// here, on every page, so a singer's colour means the same everywhere. True if any were new.
export function moreGels(list) {
  let grew = false;
  for (const g of list ?? []) if (!GELS.some((x) => x.name === g.name)) { GELS.push(g); grew = true; }
  return grew;
}

// The second singer in a duet is blue or amber, whichever is easier to tell apart, including for colour-blind guests.
export const second = (colour) => GELS[[5, 2, 5, 5, 2, 2][colour] ?? 5].c;

// A duet's singers, and when they change: [[seconds, [0], [1] or [0, 1]], ...]. Each change lasts until the next one.
// ponytail: both voices are in one recording, so this goes line by line and can't separate lines they sing together.
// Make a recording for each singer if that's ever needed.
export function voices(lines) {
  const from = (l) => Math.max(0, l.t - 0.1); // just before the first word
  const times = [...new Set(lines.flatMap((l) => [from(l), l.e]))].sort((a, b) => a - b);
  return times.flatMap((time) => {
    const now = lines.filter((l) => from(l) <= time && time < l.e);
    // A line that's shared (2) or has no label counts as both.
    return now.length ? [[time, [0, 1].filter((n) => now.some((l) => l.who !== 1 - n))]] : [];
  });
}

export const $ = (id) => document.getElementById(id);

// Saved in this browser. In a private window it may only last until reload.
export const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* not saved */ } },
};

export function el(tag, text, cls) {
  const n = document.createElement(tag);
  if (text != null) n.textContent = text;
  if (cls) n.className = cls;
  return n;
}

export function button(text, onclick, label) {
  const b = el('button', text);
  b.type = 'button';
  b.onclick = onclick;
  if (label) b.setAttribute('aria-label', label);
  return b;
}

export const mins = (s) => `${Math.floor(Math.round(s) / 60)}:${String(Math.round(s) % 60).padStart(2, '0')}`;

// The host key and join address arrive after #, so they never reach the server's logs. They're then removed from
// the address bar. This browser remembers the key, so it's only needed once. The join address can change each time
// OpenSing starts, so only this window and the TV window that admin opens keep it.
export function hostLink() {
  const link = new URLSearchParams(location.hash.slice(1));
  if (link.get('key')) store.set('hostKey', link.get('key'));
  if (link.get('join')) sessionStorage.setItem('join', link.get('join'));
  if (link.size) history.replaceState(null, '', location.pathname);
  // fresh: the app has just opened, so admin asks whether to carry on the last session. Not after a reload.
  return { key: link.get('key') || store.get('hostKey') || '', joinAt: sessionStorage.getItem('join') || location.host, fresh: link.get('fresh') === '1' };
}

// Connects with the host key, asking for it first if needed.
export function unlock(form, key, start) {
  const ask = () => { form.hidden = false; form.querySelector('input').focus(); };
  form.onsubmit = (e) => {
    e.preventDefault();
    const input = form.querySelector('input');
    store.set('hostKey', input.value.trim());
    input.value = '';
    location.reload();
  };
  if (key) start(); else ask();
  return () => { store.set('hostKey', ''); ask(); }; // call this if the key is refused
}

// Ignores capitals, accents and apostrophes, so "perche" finds "perché".
const plain = (s) => s.normalize('NFD').replace(/[\p{M}'’]/gu, '').toLowerCase();

const KIND_LABEL = { cdg: 'CDG', 'yt-karaoke': 'YT Karaoke', 'yt-generated': 'YT Generated', video: 'Video', generated: 'Generated', yt: 'YT', local: 'Local' };
const tagWords = (t) => (t ? [KIND_LABEL[t.kind] ?? t.kind, t.source === 'youtube' ? 'youtube' : '', t.brand, t.duet ? 'duet' : ''].filter(Boolean).join(' ') : '');

// The songs with every word in their title, artist, or tags. Accents and capitals don't matter.
export function matching(songs, text) {
  const words = plain(text).split(/\s+/).filter(Boolean);
  return songs.filter((s) => words.every((w) => plain(`${s.title} ${s.artist} ${tagWords(s.tags)}`).includes(w)));
}

// External search results, without the saved songs already listed above them.
export function versions(songs, text, items) {
  const hits = matching(songs, text);
  return {
    title: hits.length ? 'Other versions' : 'Found externally',
    none: hits.length ? 'No other versions found.' : 'Nothing found. Try the artist and song name.',
    items: items.filter((x) => !hits.some((s) => s.id === x.id)),
  };
}

// The saved songs, filtered by the chosen list. If there's a search box, they're also filtered as you type.
// The lists come with the party's updates, so call setLists with each one.
// auth: the headers that let this page load the songs (the host key, or a guest's session code).
export function songList({ input, chips, list, row, failed, auth, filters = null }) {
  const all = { songs: [], lists: [], chosen: '', show, load, setLists, choose };
  let sig = '';
  function choose(id) {
    all.chosen = id;
    show();
  }
  function show() {
    const text = input?.value.trim() ?? '';
    const filter = filters?.find((f) => f.id === all.chosen);
    const picked = !filters && all.lists.find((l) => l.id === all.chosen);
    const from = filter ? all.songs.filter(filter.test)
      : !text && picked ? picked.songs.map((id) => all.songs.find((s) => s.id === id)).filter(Boolean)
      : all.songs;
    const hits = matching(from, text);
    const bar = filters ?? all.lists;
    chips.hidden = filters ? !all.songs.length : (!!text || !all.lists.length);
    chips.replaceChildren(...[{ id: '', name: 'All songs' }, ...bar].map((l) => {
      const b = button(l.name, () => { choose(l.id); chips.querySelector('[aria-pressed="true"]').focus(); });
      b.setAttribute('aria-pressed', l.id === ((filter ?? picked)?.id ?? ''));
      return b;
    }));
    const none = filter ? `No ${filter.name} songs match.`
      : picked && !text ? (picked.songs.length ? 'None of this list’s songs are ready yet.' : 'This list is empty. Choose Lists on any song to add it.')
      : all.songs.length ? 'No saved songs match. Search externally to make a new one.' : 'No saved songs yet. Search externally to make the first one.';
    list.replaceChildren(...(hits.length ? hits.map(row) : [el('li', none, 'note')]));
  }
  // Only redraws when the lists have changed, because party updates arrive often.
  function setLists(lists = []) {
    const next = JSON.stringify(lists);
    if (next === sig) return;
    sig = next;
    all.lists = lists;
    show();
  }
  async function load() {
    try {
      const songs = await fetch('/api/songs', { headers: auth(), cache: 'no-store' });
      if (!songs.ok) throw new Error();
      all.songs = (await songs.json()).sort((a, b) => a.title.localeCompare(b.title));
      show();
    } catch { failed('Couldn’t load the saved songs. Reload the page to try again.'); }
  }
  input?.addEventListener('input', show);
  return all;
}

export function status(q) {
  if (!q.job) return 'Ready';
  if (q.job.stage === 'failed') return q.job.error || 'Couldn’t make this song';
  if (q.job.stage === 'working') return q.job.step || 'Being made';
  return 'Waiting to be made';
}

// Stays connected, and says hello again after every reconnect.
export function connect(hello, onMessage, onLink) {
  let ws, closed = false, timer = null;
  let wait = 500;
  const open = () => {
    clearTimeout(timer);
    timer = null;
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/party`);
    ws.onopen = () => {
      wait = 500;
      ws.send(JSON.stringify({ type: 'hello', ...hello() }));
      onLink(true);
    };
    ws.onmessage = (e) => onMessage(JSON.parse(e.data));
    ws.onclose = (e) => {
      // Wrong host key, another page took over, a guest not let in, or a new session started: this connection is
      // finished, so waking the phone or getting back online mustn't open it again either.
      if ([4000, 4001, 4002, 4003].includes(e.code)) end();
      onLink(false, e.code);
      if (closed) return;
      clearTimeout(timer);
      timer = setTimeout(open, wait);
      wait = Math.min(wait * 2, 8000);
    };
  };
  // A phone that slept or lost its signal may be waiting seconds for the next try: try again now.
  // Only once the old socket has closed: one that is open or still connecting (a slow phone) is left alone, and so is
  // one that is closing, because its close may be "another page took over", which ends this connection for good.
  const reconnect = () => {
    if (closed || ws.readyState !== WebSocket.CLOSED) return;
    wait = 500;
    open();
  };
  const onWake = () => { if (document.visibilityState === 'visible') reconnect(); };
  const end = () => {
    closed = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onWake);
    removeEventListener('online', reconnect);
  };
  document.addEventListener('visibilitychange', onWake);
  addEventListener('online', reconnect);
  open();
  return {
    send(msg) {
      if (ws.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify(msg));
      return true;
    },
    reconnect,
    close() {
      end();
      ws.close();
    },
  };
}
