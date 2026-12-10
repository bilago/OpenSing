// The OpenSing app: starts the server and helper (start.mjs), shows admin, and stops everything when it closes.
// Admin is an ordinary web page with no access to files or programs. It can ask the app for a new window, which opens
// in Chrome (the TV window, and the cast page, since Electron can't cast), a restart, to say whether a song is playing,
// and to close once the host has said yes (preload.cjs).
//   npm run app              phones on the same Wi-Fi can join
//   npm run app -- --local   this PC only
import { app, BrowserWindow, dialog, ipcMain, Notification, powerSaveBlocker, shell } from 'electron';
import { spawn, execFileSync } from 'node:child_process';
import { accessSync, appendFileSync, constants, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rm, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { basePython, data, installed, node, python } from '../runtime-paths.mjs';
import { addons } from './addons.mjs';
import { newer, readSeen, seenAtStart, unseen, writeSeen } from './changes.mjs';

const root = path.join(import.meta.dirname, '..');
// Chrome is optional: without it, pages open in the default browser and admin has no Cast to a TV.
const CHROME = (process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
  : [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
    .filter(Boolean).map((dir) => path.join(dir, 'Google/Chrome/Application/chrome.exe'))).find((p) => existsSync(p));
const log = path.join(data, 'helper/.tmp/app.log');
// The log is only for finding problems: a line that can't be written (the file is locked by a virus scanner or
// a backup) is skipped, rather than stopping the app.
const note = (text) => { try { appendFileSync(log, text); } catch { /* skipped */ } };
const icon = (ext) => path.join(import.meta.dirname, `icon.${ext}`);
const loading = path.join(import.meta.dirname, 'loading.html');
const FEED = 'a-streetcoder/OpenSing';
const latest = async (repo) => {
  // OPENSING_TEST_FEED is for trying an update before a release: an address that answers like GitHub's. What it offers
  // must still be signed by StreetCoding, as any update must.
  const r = await fetch(process.env.OPENSING_TEST_FEED || `https://api.github.com/repos/${repo}/releases/latest`, { headers: { 'User-Agent': 'OpenSing' } });
  if (!r.ok) throw new Error('Couldn’t reach GitHub. Check the internet connection and try again.');
  return r.json();
};
// The last version whose notes the host said Got it to (What's new, changes.mjs).
const seenFile = path.join(data, 'helper/seen-version.txt');

// Runs the helper's Python for Settings and answers with whether it worked and its last line. onLine gets each line
// as it comes, for progress.
function runPython(args, input, onLine) {
  return new Promise((done) => {
    const p = spawn(python, args, { cwd: root, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    let out = '', rest = '';
    for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { out += d; });
    if (onLine) p.stdout.on('data', (d) => { const lines = (rest + d).split('\n'); rest = lines.pop(); lines.forEach(onLine); });
    p.on('error', () => done({ ok: false, text: 'The helper’s Python isn’t installed.' }));
    p.on('exit', (code) => {
      note(`\n${args.join(' ')}: exit ${code}\n${out.replace(/\b(ak|as)-[A-Za-z0-9]+/g, '$1-HIDDEN')}\n`);
      done({ ok: code === 0, text: out.trim().split('\n').filter(Boolean).at(-1) ?? '' });
    });
    p.stdin.end(input ?? '');
  });
}
app.setAppUserModelId('OpenSing'); // its own taskbar button and icon, not Electron's
// A test copy on another port (OPENSING_PORT) keeps its own settings, so it can run next to the real one.
if (process.env.OPENSING_PORT) app.setPath('userData', `${app.getPath('userData')}-${process.env.OPENSING_PORT}`);

// Sound here starts without waiting for a click.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

if (process.argv.includes('--make-shortcut') && process.platform === 'darwin') {
  // A Mac has no shortcuts: make a small OpenSing app on the desktop that starts this one, with Node and ffmpeg
  // from wherever they are now on the PATH.
  const out = path.join(app.getPath('desktop'), 'OpenSing.app'), q = (s) => s.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  const sh = `export PATH='${process.env.PATH}'; cd '${root}' && nohup '${process.execPath}' . > /dev/null 2>&1 &`;
  execFileSync('osacompile', ['-o', out, '-e', `do shell script "${q(sh)}"`]);
  const set = path.join(root, 'helper/.tmp/icon.iconset');
  mkdirSync(set, { recursive: true });
  for (const n of [16, 32, 128, 256, 512]) {
    execFileSync('sips', ['-z', String(n), String(n), icon('png'), '--out', path.join(set, `icon_${n}x${n}.png`)], { stdio: 'ignore' });
    execFileSync('sips', ['-z', String(n * 2), String(n * 2), icon('png'), '--out', path.join(set, `icon_${n}x${n}@2x.png`)], { stdio: 'ignore' });
  }
  execFileSync('iconutil', ['-c', 'icns', set, '-o', path.join(out, 'Contents/Resources/applet.icns')]);
  execFileSync('touch', [out]); // Finder shows the new icon
  console.log('The OpenSing app is on the desktop.');
  process.exit(0);
} else if (process.argv.includes('--make-shortcut')) {
  app.whenReady().then(() => {
    const ok = shell.writeShortcutLink(path.join(app.getPath('desktop'), 'OpenSing.lnk'), {
      target: process.execPath, args: `"${root}"`, cwd: root, description: 'Start an OpenSing party',
      icon: icon('ico'), iconIndex: 0, appUserModelId: 'OpenSing',
    });
    console.log(ok ? 'The OpenSing shortcut is on the desktop.' : 'Couldn’t make the shortcut.');
    app.quit();
  });
} else run();

function openInChrome(url) {
  if (!CHROME) return shell.openExternal(url);
  spawn(CHROME, ['--new-window', url], { detached: true, stdio: 'ignore' }).on('error', () => shell.openExternal(url)).unref();
}

function run() {
  // One copy at a time: opening OpenSing again shows the open window instead of starting a second server.
  if (!app.requestSingleInstanceLock()) return app.quit();
  let server, win, playing = false, closing = false, opened = false;
  app.on('second-instance', () => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus(); } });
  // start.mjs starts Wrangler and the helper, so stop the whole tree.
  const stop = () => {
    const p = server;
    if (!p || p.exitCode !== null) return;
    p.stopped = true;
    if (process.platform === 'win32') {
      try { execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* gone */ }
    } else p.kill();
  };
  app.on('before-quit', stop);
  app.on('window-all-closed', () => app.quit());

  app.whenReady().then(() => {
    win = new BrowserWindow({
      width: 1280, height: 860, minWidth: 420, minHeight: 360, autoHideMenuBar: true, backgroundColor: '#142520', title: 'OpenSing',
      icon: icon('png'),
      // No Windows frame: admin's top bar is the title bar, with the window buttons drawn in its colours on the right.
      titleBarStyle: 'hidden', titleBarOverlay: { color: '#0d1714', symbolColor: '#eef5f2', height: 40 },
      // Keep the sound and its timers running when the window is hidden or behind others.
      webPreferences: { backgroundThrottling: false, preload: path.join(import.meta.dirname, 'preload.cjs'),
        additionalArguments: CHROME ? ['--opensing-chrome'] : [] },
    });
    // Parties are long: keep the computer and screen awake while the app is open.
    powerSaveBlocker.start('prevent-display-sleep');
    // Closing during a song asks first, in admin's own style.
    // ponytail: if admin hangs mid-song, the window won't close; end OpenSing in Task Manager. A timeout if that happens.
    ipcMain.on('playing', (e, on) => { if (e.sender === win.webContents) playing = on; });
    ipcMain.on('close', (e) => { if (e.sender === win.webContents) { closing = true; win.close(); } });
    win.on('close', (e) => {
      if (!playing || closing) return;
      e.preventDefault();
      win.webContents.send('ask-close');
    });
    const call = (fn, ...args) => win.isDestroyed() || win.webContents.executeJavaScript(`${fn}(...${JSON.stringify(args)})`).catch(() => {});
    const fail = async (text, details = '', title) => {
      if (win.isDestroyed()) return;
      await (win.webContents.getURL().startsWith('http') ? win.loadFile(loading) : first).catch(() => {});
      call('failed', text, details, log, ...(title ? [title] : []));
    };
    const first = win.loadFile(loading);
    win.webContents.setWindowOpenHandler(({ url }) => { openInChrome(url); return { action: 'deny' }; });
    win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('http://127.0.0.1:')) { e.preventDefault(); openInChrome(url); } });

    mkdirSync(path.dirname(log), { recursive: true });
    // The last run's log is kept, since reopening the app is the usual fix and would lose what went wrong.
    try { renameSync(log, log.replace(/\.log$/, '.previous.log')); } catch { /* the first run */ }
    writeFileSync(log, `OpenSing app started ${new Date().toISOString()}\n`);
    const hide = (text) => text.replace(/key=[0-9a-f]+/g, 'key=HIDDEN');
    // What's new (changes.mjs): read before begin() makes the helper's Python, which tells an update from a fresh install.
    const record = readSeen(seenFile);
    let seen = seenAtStart(record, existsSync(python), app.getVersion());
    const dismiss = () => {
      try { writeSeen(seenFile, app.getVersion()); seen = app.getVersion(); } catch (err) { note(`\nWhat's new: ${err.message}\n`); }
    };
    if (!record && seen === app.getVersion()) dismiss(); // a fresh install starts the record
    begin();
    // Settings. Only this window may ask.
    const mine = (e) => e.sender === win.webContents;
    // A question in admin's own style (its notice dialog, through preload.cjs onConfirm): true for yes. With no second
    // answer, a message with one button. lead is the highlighted answer: the safe one, unless it's yes.
    const confirm = (title, text, yes, no, lead = 'no') => new Promise((done) => {
      const id = randomUUID();
      const answer = (e, rid, choice) => { if (mine(e) && rid === id) { ipcMain.off('confirm-answer', answer); done(choice); } };
      ipcMain.on('confirm-answer', answer);
      win.webContents.send('confirm', { id, title, text, yes, no, lead });
    });
    const chooseFolder = async (title) => {
      const r = await dialog.showOpenDialog(win, { title, properties: ['openDirectory'] });
      return r.canceled ? null : r.filePaths[0];
    };
    ipcMain.handle('whats-new', (e) => {
      if (!mine(e)) return null;
      try {
        const notes = unseen(JSON.parse(readFileSync(path.join(root, 'public/changes.json'), 'utf8')), app.getVersion(), seen);
        return notes.length ? { version: app.getVersion(), notes } : null;
      } catch (err) { note(`\nWhat's new: ${err.message}\n`); return null; }
    });
    ipcMain.handle('whats-new-dismiss', (e) => { if (mine(e)) dismiss(); });
    ipcMain.handle('choose-folder', (e) => (mine(e) ? chooseFolder('Choose your music folder') : null));
    // Add-ons: Settings lists, installs and removes them (addons.mjs).
    const migrateAddons = addons({ data, root, ipcMain, mine, confirm, runPython, chooseFolder, note, official: 'a-streetcoder/OpenSing',
      progress: (name, said) => { if (!win.isDestroyed()) win.webContents.send('addon-progress', { name, text: said.progress, done: said.done, total: said.total }); } });
    // Admin's Restart button and the error screen's Start again. Only this window may ask.
    ipcMain.on('restart', async (e) => {
      if (e.sender !== win.webContents) return;
      stop();
      playing = false;
      note(`\nRestarted ${new Date().toISOString()}\n`);
      await win.loadFile(loading).catch(() => {});
      call('step', 'Starting again…');
      begin();
    });

    // First run: install what makes songs here and download the models (helper/firstrun.py), with progress, before
    // anything starts. Later runs only ask whether anything is missing, which takes a moment.
    async function begin() {
      // Installed, the packages go in a Python of their own in the data folder, made once from the bundled one.
      // Keep pyvenv.cfg pointing at the current bundled Python so portable/moved builds always find python.exe.
      if (installed) {
        const venv = path.dirname(path.dirname(python));
        if (!existsSync(python)) {
          call('step', 'Getting ready…');
          await new Promise((done) => spawn(basePython, ['-m', 'venv', venv], { windowsHide: true })
            .on('exit', done).on('error', done));
        }
        const cfgPath = path.join(venv, 'pyvenv.cfg');
        if (existsSync(cfgPath)) {
          const home = path.dirname(basePython);
          const raw = readFileSync(cfgPath, 'utf8');
          const next = raw
            .replace(/^home\s*=.*$/m, `home = ${home}`)
            .replace(/^executable\s*=.*$/m, `executable = ${basePython}`);
          if (next !== raw) writeFileSync(cfgPath, next, 'utf8');
        }
      }
      const status = await runPython([path.join(root, 'helper/firstrun.py'), '--status']);
      if (status.ok && JSON.parse(status.text).ready) return start();
      if (!status.ok && !existsSync(python)) return fail('The helper’s Python isn’t installed. Install OpenSing again.');
      call('setup');
      const p = spawn(python, [path.join(root, 'helper/firstrun.py')], { cwd: root, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
      server = p; // so closing the app stops it too
      let last = {}, output = '';
      p.stderr.on('data', (d) => { output += d; });
      let rest = '';
      p.stdout.on('data', (d) => {
        const lines = (rest + d).split('\n');
        rest = lines.pop();
        for (const line of lines) {
          note(`${line}\n`);
          try { last = JSON.parse(line); } catch { continue; }
          if (last.text) call('progress', last);
        }
      });
      p.on('error', () => fail('The helper’s Python isn’t installed. Install OpenSing again.'));
      p.on('exit', (code) => {
        if (p.stopped) return;
        note(output);
        if (code === 0) return start();
        fail(`${last.error ?? 'Setting up stopped.'} Check the internet connection, then choose Start again: it carries on from where it was.`,
          output.trim().split('\n').slice(-8).join('\n'), 'Setting up didn’t finish');
      });
    }

    // A question on the setup screen, answered with one of two buttons: true for the first.
    const ask = (title, text, yes, no) => new Promise((done) => {
      const answer = (e, choice) => { if (mine(e)) { ipcMain.off('answer', answer); done(choice); } };
      ipcMain.on('answer', answer);
      call('ask', title, text, yes, no);
    });
    // Windows PowerShell cannot load PowerShell 7's modules; strip inherited PSModulePath so it uses its own.
    const powershell = (command) => new Promise((done) => {
      let out = '';
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'));
      const p = spawn('powershell', ['-NoProfile', '-Command', command], { windowsHide: true, env });
      p.stdout.on('data', (d) => { out += d; });
      p.on('exit', () => done(out)).on('error', () => done(out));
    });

    // Windows: phones reach the party through the bundled node.exe, so it needs a firewall rule. OpenSing asks the host,
    // in its own words, and adds the rule itself before anything listens, so Windows' own "allow this app" dialog,
    // which names Node.js, doesn't show. The rule covers every kind of network, public too (the owner's choice,
    // 2026-12-02): Windows calls a new Wi-Fi public until someone changes it, which many home networks are. Guests
    // still need the session's code, and admin only works from this computer. Returns true if the party should stay on
    // this computer: the host chose Not now, or Windows' admin prompt was declined.
    async function firewall() {
      if (!installed || process.platform !== 'win32' || process.argv.includes('--local')) return false;
      const has = () => new Promise((done) => spawn('netsh', ['advfirewall', 'firewall', 'show', 'rule', 'name=OpenSing'], { windowsHide: true })
        .on('exit', (code) => done(code === 0)).on('error', () => done(false)));
      if (await has()) return false;
      if (!(await ask('Let phones join the party', 'Guests join from their phones over the same Wi-Fi as this computer, so Windows needs '
        + 'to let OpenSing accept connections from it. Choose Allow, then Yes if Windows asks. This happens once. With Not now, the party '
        + 'runs on this computer only, and OpenSing asks again next time.', 'Allow', 'Not now'))) return true;
      call('step', 'Choose Yes if Windows asks…');
      return !(await addRule()) || !(await has());
    }

    async function addRule() {
      // Any earlier rules for this node.exe go first, including the Block rule Windows saves when its dialog is cancelled.
      const script = path.join(data, 'helper/.tmp/firewall.cmd');
      writeFileSync(script, ['@chcp 65001 >nul',
        `netsh advfirewall firewall delete rule name=all program="${node}"`,
        `netsh advfirewall firewall add rule name="OpenSing" description="Lets phones on the same Wi-Fi join the party" dir=in action=allow program="${node}" profile=any enable=yes`,
      ].join('\r\n'));
      // Declining Windows' prompt makes Start-Process fail, so 'ok' isn't printed.
      return (await powershell(`Start-Process -FilePath '${script.replaceAll("'", "''")}' -Verb RunAs -Wait -WindowStyle Hidden; 'ok'`)).includes('ok');
    }

    // Updates come from the newest GitHub release of this version's repo. The app downloads the installer (Windows) or
    // the disk image (Mac), checks it is signed by StreetCoding, puts it in place and starts again. A Mac app that
    // can't replace itself (still in Downloads, or in a folder it may not write to) opens the release page instead.
    async function checkForUpdate() {
      try {
        // Each update's download is 300 MB and stayed in the temp folder. One still installing is in use, so it stays
        // until the next start.
        const temp = app.getPath('temp');
        for (const f of readdirSync(temp)) if (/^OpenSing-(Setup-.*\.exe|.*-mac\.dmg)$/.test(f)) rm(path.join(temp, f), { force: true }, () => {});
        const release = await latest(FEED);
        if (!newer(release.tag_name, app.getVersion())) return;
        const yes = await confirm(`OpenSing ${release.tag_name.replace(/^v/, '')} is out`,
          'It downloads now and OpenSing starts again by itself. Your songs and settings stay.', 'Update now', 'Later', 'yes');
        if (!yes) return;
        const r = await install(release).catch((err) => ({ ok: false, text: err.message }));
        if (!r.ok) confirm('The update didn’t work', r.text, 'OK');
      } catch (err) { note(`\nUpdate check: ${err.message}\n`); }
    }

    // Downloads one of a release's files to the temp folder, with the progress on the taskbar or Dock.
    async function download(asset) {
      const file = path.join(app.getPath('temp'), asset.name);
      new Notification({ title: 'Downloading the update', body: 'The party carries on meanwhile.' }).show();
      const r = await fetch(asset.browser_download_url);
      if (!r.ok) throw new Error('The download didn’t work. Check the internet connection and try again.');
      let got = 0;
      const progress = new Transform({ transform(chunk, _, next) { got += chunk.length; win.isDestroyed() || win.setProgressBar(got / asset.size); next(null, chunk); } });
      await pipeline(Readable.fromWeb(r.body), progress, createWriteStream(file));
      if (!win.isDestroyed()) win.setProgressBar(-1);
      return file;
    }

    // OpenSing is gone for a while, which looks like a crash without a word first.
    async function goingAway() {
      new Notification({ title: 'Updating OpenSing', body: 'This takes a few minutes. It opens again by itself.' }).show();
      await win.loadFile(loading).catch(() => {});
      call('step', 'Updating. This takes a few minutes, and OpenSing opens again by itself.');
      await new Promise((done) => setTimeout(done, 3000));
      closing = true; // no "a song is playing" question
    }

    // A Mac: the new app comes in a disk image. It must be signed by StreetCoding's Apple Developer ID and notarized,
    // or it isn't installed. A small shell script then waits for this app to close, swaps the app (keeping the old
    // one until the new one is in place) and opens it.
    const run = (cmd, args) => new Promise((done) => {
      let out = '';
      const p = spawn(cmd, args);
      for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { out += d; });
      p.on('exit', (code) => done({ ok: code === 0, out })).on('error', (err) => done({ ok: false, out: err.message }));
    });
    const OURS = 'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists'
      + ' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "D37Z4S3883"';
    const SWAP = 'while kill -0 "$1" 2>/dev/null; do sleep 0.5; done; rm -rf "$2.old"; mv "$2" "$2.old" || exit 1; '
      + 'if ditto "$3/OpenSing.app" "$2"; then rm -rf "$2.old"; else rm -rf "$2"; mv "$2.old" "$2"; fi; '
      + 'hdiutil detach "$3" -force; rm -f "$4"; open "$2"';
    async function installMac(release) {
      const bundle = path.resolve(process.execPath, '../../..'), page = () => {
        shell.openExternal(release.html_url);
        return { ok: false, text: 'Download it from the page that opened, then drag it to Applications.' };
      };
      const asset = release.assets.find((a) => /^OpenSing-.*-mac\.dmg$/.test(a.name));
      if (!asset) return { ok: false, text: 'That release has no Mac app yet. Try again later.' };
      try { accessSync(path.dirname(bundle), constants.W_OK); } catch { return page(); }
      if (!bundle.endsWith('.app') || bundle.includes('/AppTranslocation/')) return page();
      const file = await download(asset), at = path.join(app.getPath('temp'), 'OpenSing-update');
      await run('hdiutil', ['detach', at, '-force']);
      if (!(await run('hdiutil', ['attach', file, '-nobrowse', '-readonly', '-mountpoint', at])).ok) return { ok: false, text: 'The download couldn’t be opened. Try again.' };
      const fresh = path.join(at, 'OpenSing.app');
      const signed = await run('codesign', ['--verify', '--deep', '--strict', `-R=${OURS}`, fresh]), trusted = await run('spctl', ['--assess', '--type', 'execute', fresh]);
      if (!signed.ok || !trusted.ok) {
        note(`\nUpdate refused: ${signed.out} ${trusted.out}\n`);
        await run('hdiutil', ['detach', at, '-force']);
        return { ok: false, text: 'The download isn’t signed by StreetCoding, so it wasn’t installed.' };
      }
      stop();
      await goingAway();
      spawn('/bin/sh', ['-c', SWAP, 'sh', String(process.pid), bundle, at, file], { detached: true, stdio: 'ignore' }).unref();
      app.quit();
      return { ok: true };
    }

    async function install(release) {
      if (process.platform !== 'win32') return installMac(release);
      const asset = release.assets.find((a) => /^OpenSing-Setup-.*\.exe$/.test(a.name));
      if (!asset) return { ok: false, text: 'That release has no Windows installer yet. Try again later.' };
      const file = await download(asset);
      const q = file.replaceAll("'", "''");
      const sig = await powershell(`$s = Get-AuthenticodeSignature -LiteralPath '${q}'; "$($s.Status) $($s.SignerCertificate.Subject)"`);
      if (!/^Valid .*CN=STREETCODING LTD/m.test(sig)) {
        note(`\nUpdate refused, signature: ${sig}\n`);
        return { ok: false, text: 'The download isn’t signed by StreetCoding, so it wasn’t installed.' };
      }
      stop(); // the installer replaces node.exe and the rest, so nothing may be running from the install folder
      // The installer runs with its own progress window, not silently, so there's always something on screen.
      await goingAway();
      spawn(file, ['--updated', '--force-run'], { detached: true, stdio: 'ignore' }).unref();
      app.quit();
      return { ok: true };
    }

    let deafStops = [];
    async function start() {
    await migrateAddons().catch((err) => note(`
Add-ons, moving the old one: ${err.message}
`));
    const local = await firewall();
    call('step', local ? 'Starting the party on this computer only…' : 'Starting the party…');
    // The installed Node runs start.mjs. Electron's own Node breaks Wrangler, which starts Node again with its arguments.
    const p = server = spawn('node', [path.join(root, 'start.mjs'), '--no-open', ...(opened ? [] : ['--fresh']), ...(local || process.argv.includes('--local') ? ['--local'] : [])],
      { cwd: root, windowsHide: true });
    p.on('error', () => fail('Node.js isn’t installed. Install it from nodejs.org.'));
    let output = '';
    for (const stream of [p.stdout, p.stderr]) {
      stream.on('data', (d) => {
        const text = String(d);
        output += text;
        note(hide(text));
        const admin = !win.isDestroyed() && output.match(/http:\/\/127\.0\.0\.1:\d+\/admin#\S+/)?.[0];
        if (admin && !win.webContents.getURL().startsWith('http')) {
          call('step', 'Opening admin…');
          // The first time, admin asks whether to carry on the last session. A restart goes straight back into it.
          win.loadURL(opened ? admin : `${admin}&fresh=1`);
          opened = true;
        }
      });
    }
    p.on('exit', (code) => {
      if (p.stopped) return;
      // 75: the server stopped answering (start.mjs). It is started again here, without a word from the host, so a
      // party carries on: admin, the TV and the phones find it again by themselves. Three times in ten minutes means
      // something needs fixing, and then it says so like any other stop.
      const now = Date.now();
      deafStops = deafStops.filter((t) => now - t < 600_000);
      if (code === 75 && deafStops.length < 3) {
        deafStops.push(now);
        note(`
The server stopped answering. Started again ${new Date().toISOString()}
`);
        return start();
      }
      // Stay open with the reason, so it can be read, and a button to start again. Closing the window quits.
      fail(`It stopped with code ${code}. Your songs and queue are safe.`, hide(output).trim().split('\n').slice(-12).join('\n'));
    });
    }
  });
}
