// Add-ons, the app's side: where they come from, and installing, updating, switching off and removing them.
// docs/addons.md is the guide; helper/addons.py loads and runs them.
//
// An add-on is a folder with addon.json and addon.py. Installed ones live in the data folder (helper/addons/<name>),
// never the install folder, so updating OpenSing leaves them alone. helper/addons.json records the marketplaces the
// host added, what is installed and from where, which are switched off, and folders loaded straight from disk.
//
// A marketplace is a list of add-ons that someone publishes: an addons.json in a GitHub repo ("owner/repo") or at any
// https address. It names each add-on's files with their SHA-256, and a file that doesn't match is refused.
// OpenSing's own (the addons folder of its repo) is there from the start and can be removed like any other; the
// host adds the others they trust.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/, FILE = /^\w[\w.-]{0,59}$/, SHA = /^[0-9a-f]{64}$/;
const REPO = /^[\w.-]{1,60}\/[\w.-]{1,100}$/;
// What pip may be asked for: a package, with extras and a version, and nothing that could be an option.
const NEED = /^[A-Za-z0-9][\w.-]{0,60}(\[[\w,.-]{1,60}\])?((==|>=|<=|~=)[\w.*]{1,30})?$/;
const text = (v, n) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '');
const WARNING = 'An add-on is code that someone else wrote. It runs on this computer with the same access as OpenSing, to your '
  + 'files and the internet, and nobody at OpenSing has checked it. Only go on if you trust who made it.';

export function addons({ data, root, ipcMain, mine, confirm, runPython, chooseFolder, note, progress, official }) {
  const dir = path.join(data, 'helper/addons'), file = path.join(data, 'helper/addons.json');
  const read = () => {
    let s = {};
    try { s = JSON.parse(readFileSync(file, 'utf8')); } catch { /* none yet */ }
    return { sources: official ? [official] : [], installed: {}, off: [], local: [], ...s };
  };
  const write = (s) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(s, null, 1)); };
  const about = (folder) => {
    try {
      const a = JSON.parse(readFileSync(path.join(folder, 'addon.json'), 'utf8'));
      return NAME.test(a.name) ? { name: a.name, title: text(a.title, 60) || a.name, description: text(a.description, 300), version: text(a.version, 20), needs: a.needs } : null;
    } catch { return null; }
  };

  // A marketplace's list, asked for at most every five minutes.
  const lists = new Map();
  const address = (source) => (REPO.test(source) ? `https://raw.githubusercontent.com/${source}/HEAD/addons.json` : source);
  async function market(source, fresh) {
    const had = lists.get(source);
    if (had && !fresh && Date.now() - had.at < 300_000) return had;
    const url = address(source);
    if (!/^https:\/\//.test(url)) throw new Error('That isn’t a marketplace. It looks like owner/repo on GitHub, or an https address of an addons.json.');
    const r = await fetch(url, { headers: { 'User-Agent': 'OpenSing' } }).catch(() => null);
    if (!r) throw new Error('Couldn’t reach that marketplace. Check the internet connection.');
    if (r.status === 404) throw new Error(REPO.test(source) ? 'That repo has no add-on list. It needs an addons.json at its top, and to exist and be public.' : 'There is no add-on list at that address.');
    if (!r.ok) throw new Error('Couldn’t read that marketplace just now. Try again in a minute.');
    const list = await r.json().catch(() => null);
    if (!Array.isArray(list?.addons)) throw new Error('That address has no list of add-ons.');
    const found = { at: Date.now(), base: new URL('.', url).href, name: text(list.name, 60) || source,
      addons: list.addons.slice(0, 100).filter((a) => NAME.test(a?.name) && a.files && typeof a.files === 'object'
        && Object.entries(a.files).every(([f, sha]) => FILE.test(f) && SHA.test(sha)) && SHA.test(a.files['addon.json'] ?? '') && SHA.test(a.files['addon.py'] ?? ''))
        .map((a) => ({ name: a.name, title: text(a.title, 60) || a.name, description: text(a.description, 300), version: text(a.version, 20),
          path: text(a.path, 100).replace(/^\/+|\/+$/g, ''), files: a.files })) };
    lists.set(source, found);
    return found;
  }

  // Downloads one add-on from a marketplace, each file checked against the list, then swaps it in whole.
  // One install of an add-on at a time: two at once share the folder being filled, and the second deleted what the
  // first had just put in place (a second press of Install while pip was still running).
  const installing = new Set();
  async function install(source, name) {
    if (installing.has(name)) throw new Error('It’s still being installed. Give it a moment.');
    installing.add(name);
    try { await installOne(source, name); } finally { installing.delete(name); }
  }
  async function installOne(source, name) {
    const entry = (await market(source, true)).addons.find((a) => a.name === name);
    if (!entry || /(^|\/)\.\.(\/|$)/.test(entry.path)) throw new Error('That marketplace no longer has that add-on.');
    const base = lists.get(source).base + (entry.path ? `${entry.path}/` : '');
    const fresh = path.join(dir, `.${name}.new`);
    rmSync(fresh, { recursive: true, force: true });
    mkdirSync(fresh, { recursive: true });
    try {
      for (const [f, sha] of Object.entries(entry.files).slice(0, 30)) {
        const r = await fetch(base + f, { headers: { 'User-Agent': 'OpenSing' } }).catch(() => null);
        if (!r?.ok) throw new Error('Couldn’t download it. Check the internet connection and try again.');
        const bytes = Buffer.from(await r.arrayBuffer());
        if (bytes.length > 5_000_000 || createHash('sha256').update(bytes).digest('hex') !== sha) throw new Error('The download didn’t match its marketplace’s list, so it wasn’t installed.');
        writeFileSync(path.join(fresh, f), bytes);
      }
      const made = about(fresh);
      if (made?.name !== name) throw new Error('That add-on’s files don’t say what it is, so it wasn’t installed.');
      const needs = [made.needs ?? []].flat();
      if (!needs.every((n) => typeof n === 'string' && NEED.test(n))) throw new Error('That add-on asks for something OpenSing won’t install for it.');
      if (needs.length) {
        const r = await runPython(['-m', 'pip', 'install', '--upgrade', ...needs]);
        if (!r.ok) throw new Error('Couldn’t install what the add-on needs. Check the internet connection and try again.');
      }
      rmSync(path.join(dir, name), { recursive: true, force: true });
      renameSync(fresh, path.join(dir, name));
      const s = read();
      s.installed[name] = { version: made.version, source };
      s.off = s.off.filter((n) => n !== name);
      write(s);
    } finally { rmSync(fresh, { recursive: true, force: true }); }
  }

  // Everything the Add-ons tab shows: what's here, and what each marketplace offers.
  async function list() {
    const s = read();
    const here = [
      ...Object.entries(s.installed).map(([name, i]) => ({ ...about(path.join(dir, name)), name, source: i.source, version: i.version })),
      ...s.local.map((folder) => ({ ...about(folder), folder })).filter((a) => a.name),
    ].map((a) => ({ name: a.name, title: a.title || a.name, description: a.description || '', version: a.version || '', source: a.source, folder: a.folder, off: s.off.includes(a.name) }));
    const markets = await Promise.all(s.sources.map(async (source) => {
      try {
        const m = await market(source);
        return { source, name: m.name, addons: m.addons.map(({ name, title, description, version }) => ({ name, title, description, version })) };
      } catch (err) { return { source, name: source, error: err.message, addons: [] }; }
    }));
    return { here, markets };
  }

  const done = (work) => async (e, ...args) => {
    if (!mine(e)) return { ok: false };
    try { return (await work(...args)) ?? { ok: true }; } catch (err) { note(`\nAdd-ons: ${err.message}\n`); return { ok: false, text: err.message }; }
  };
  const cancelled = { ok: false, text: 'Nothing was changed.' };
  ipcMain.handle('addons-list', (e) => (mine(e) ? list().catch(() => ({ here: [], markets: [] })) : null));
  ipcMain.handle('addons-market-add', done(async (source, sure) => {
    source = String(source).trim().replace(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(\.git)?\/?$/, '$1');
    const s = read();
    if (s.sources.includes(source)) return;
    const m = await market(source, true);
    if (!sure && !(await confirm(`Add the marketplace “${m.name}”?`, `Its add-ons will be offered in the Add-ons tab. ${WARNING}`, 'Add it', 'Cancel'))) return cancelled;
    write({ ...read(), sources: [...s.sources, source] });
  }));
  ipcMain.handle('addons-market-remove', done((source) => { const s = read(); write({ ...s, sources: s.sources.filter((x) => x !== source) }); }));
  ipcMain.handle('addons-install', done(async (source, name) => {
    const s = read();
    if (!s.sources.includes(source) || !NAME.test(name)) throw new Error('That marketplace isn’t one of yours.');
    // OpenSing's own are ours, so the warning about someone else's code would be wrong for them.
    if (!s.installed[name] && source !== official && !(await confirm('Install this add-on?', WARNING, 'Install it', 'Cancel'))) return cancelled;
    await install(source, name);
  }));
  ipcMain.handle('addons-remove', done((name) => {
    const s = read(), local = s.local.find((folder) => about(folder)?.name === name);
    if (local) s.local = s.local.filter((folder) => folder !== local); // a folder being built is only forgotten, never deleted
    else if (NAME.test(name) && s.installed[name]) { rmSync(path.join(dir, name), { recursive: true, force: true }); delete s.installed[name]; }
    s.off = s.off.filter((n) => n !== name);
    write(s);
  }));
  ipcMain.handle('addons-switch', done((name, on) => {
    const s = read();
    if (!NAME.test(name)) return;
    write({ ...s, off: on ? s.off.filter((n) => n !== name) : [...new Set([...s.off, name])] });
  }));
  // For someone building an add-on: it's loaded from where it is, so a change shows the next time the helper starts.
  ipcMain.handle('addons-folder', done(async () => {
    const folder = await chooseFolder('Choose an add-on’s folder');
    if (!folder) return cancelled;
    if (!about(folder) || !existsSync(path.join(folder, 'addon.py'))) throw new Error('That folder isn’t an add-on: it needs an addon.json with a name, and an addon.py.');
    const s = read();
    if (!s.local.includes(folder)) write({ ...s, local: [...s.local, folder] });
  }));
  // A button on an add-on's card. The card's values go on stdin, never on the command line; the answer is the last
  // line the add-on prints.
  ipcMain.handle('addons-run', (e, name, action, values) => (mine(e) && NAME.test(name) && /^[a-z0-9-]{1,30}$/.test(action)
    ? runPython([path.join(root, 'helper/addons.py'), 'run', name, action], `${JSON.stringify(values ?? {})}\n`, (line) => {
      // What it says on the way, for work that takes minutes: shown under the add-on's card as it comes.
      try { const said = JSON.parse(line); if (typeof said?.progress === 'string') progress?.(name, said); } catch { /* its answer, or other output */ }
    }) : { ok: false }));

  // Before add-ons were folders, one could be added as a single file (helper/addon/banana.py). Whoever has that gets
  // its marketplace and the add-on as it is now, once, and the old file goes.
  return async function migrate() {
    const old = path.join(data, 'helper/addon/banana.py'), source = 'almoretti/robinsing-builds';
    if (!existsSync(old) || read().installed.banana) return;
    const s = read();
    if (!s.sources.includes(source)) write({ ...s, sources: [...s.sources, source] });
    await install(source, 'banana');
    rmSync(old, { force: true });
  };
}
