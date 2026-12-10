// npm start              phones on the same Wi-Fi can join
// npm start -- --local   this PC only
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { relay } from './relay.mjs';
import { data, installed, python } from './runtime-paths.mjs';

const root = import.meta.dirname;
const lan = !process.argv.includes('--local');
const PORT = Number(process.env.OPENSING_PORT) || 8787; // another port lets a second copy run, for testing
const local = `http://127.0.0.1:${PORT}`;
// Wrangler only listens on this computer, on another port. Phones reach it through the relay (relay.mjs), which
// tells it each device's real address, so only this computer can use the host key.
const INNER = PORT + 10000;
// A door for add-ons that bring guests in from somewhere else than this Wi-Fi (helper/addons.py: opensing.door). It
// only listens on this computer: the add-on connects its own way in to it. Whoever comes through is a guest from
// outside, never this computer, so the host's controls can't be reached that way.
const DOOR = PORT + 10001;
const BG_PORT = PORT + 10002;
const wrangler = path.join(root, 'node_modules/wrangler/bin/wrangler.js');
const tmp = path.join(data, 'helper/.tmp');
// Wrangler keeps its scratch files (.wrangler/tmp) beside its configuration. Installed, it gets a copy of the
// configuration in the data folder, pointing back here, so nothing is written inside the app (runtime-paths.mjs).
function config() {
  if (!installed) return [];
  const c = JSON.parse(readFileSync(path.join(root, 'wrangler.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  delete c.$schema;
  c.main = path.join(root, c.main);
  c.assets.directory = path.join(root, c.assets.directory);
  for (const d of c.d1_databases) d.migrations_dir = path.join(root, d.migrations_dir);
  const file = path.join(data, 'wrangler.json');
  mkdirSync(data, { recursive: true });
  writeFileSync(file, JSON.stringify(c, null, 2));
  return ['--config', file];
}
const state = [...config(), '--persist-to', path.join(data, '.wrangler/state')]; // the songs and the party

if (!existsSync(wrangler) || !existsSync(python)) {
  console.error('OpenSing isn’t installed yet. Follow the install steps in README.md.');
  process.exit(1);
}
mkdirSync(tmp, { recursive: true }); // big temporary files stay with the data, not in the system's temp folder on C
const vars = path.join(data, '.dev.vars');
if (!existsSync(vars)) writeFileSync(vars, `HOST_KEY=${randomBytes(24).toString('hex')}\n`);
const key = readFileSync(vars, 'utf8').match(/^HOST_KEY=(.+)$/m)?.[1].trim();
if (!key) {
  console.error('.dev.vars has no HOST_KEY. Delete the file and start again to make a new one.');
  process.exit(1);
}
for (const p of [PORT, INNER]) {
  try {
    await fetch(`http://127.0.0.1:${p}`);
    console.error(`Something is already running on port ${p}. Stop it first.`);
    process.exit(1);
  } catch {
    // the port is free
  }
}

const base = { cwd: root, env: { ...process.env, PATH: `${path.dirname(python)}${path.delimiter}${process.env.PATH ?? ''}`, TMP: tmp, TEMP: tmp, PYTHONUTF8: '1', OPENSING_URL: local, OPENSING_DOOR: `http://127.0.0.1:${DOOR}`, OPENSING_BG_PORT: String(BG_PORT) } };
execFileSync(process.execPath, [wrangler, 'd1', 'migrations', 'apply', 'opensing', '--local', ...state], {
  ...base, stdio: ['ignore', 'ignore', 'inherit'], env: { ...base.env, CI: '1' },
});

const running = [];
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const p of running) {
    if (p.exitCode !== null) continue;
    if (process.platform === 'win32') {
      // Wrangler starts other processes, so stop the whole tree.
      try { execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ }
    } else p.kill();
  }
  process.exit(code);
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => stop());

const worker = spawn(process.execPath,
  [wrangler, 'dev', '--ip', '127.0.0.1', '--port', String(INNER), '--show-interactive-dev-session=false', '--log-level', 'warn', ...state,
    ...(vars === path.join(root, '.dev.vars') ? [] : ['--env-file', vars])],
  { ...base, stdio: ['ignore', 'inherit', 'inherit'] });
running.push(worker);
worker.on('exit', (code) => { if (!stopping) { console.error('The Worker stopped.'); stop(code || 1); } });
try {
  await relay({ host: lan ? '0.0.0.0' : '127.0.0.1', port: PORT, inner: INNER, bgPort: BG_PORT });
  await relay({ host: '127.0.0.1', port: DOOR, inner: INNER, as: 'outside' }).catch(() => {}); // without it, add-ons have no door
} catch (e) {
  console.error(`Couldn’t open port ${PORT}: ${e.message}`);
  stop(1);
}

for (let i = 0; ; i++) {
  try {
    if ((await fetch(`${local}/api/songs`, { headers: { Authorization: `Bearer ${key}` } })).ok) break;
  } catch {
    // still starting
  }
  if (i > 80) { console.error('The Worker didn’t start.'); stop(1); }
  await new Promise((r) => setTimeout(r, 500));
}

if (process.argv.includes('--fresh') || !process.argv.includes('--no-open')) {
  // Pause any song that was playing when OpenSing last quit, before admin/TV connects.
  await fetch(`${local}/api/pause-on-launch`, { method: 'POST', headers: { Authorization: `Bearer ${key}` } }).catch(() => {});
}

// The server can stop answering without stopping: its runtime killed from outside (another program's clean-up, an
// antivirus), or started again by Wrangler and deaf. Nothing would say so, and admin would wait on "Reconnecting…" for
// ever. So it is asked every ten seconds, and after three silences in a row this stops with a code of its own (75),
// which the app answers by starting everything again.
let deaf = 0;
setInterval(async () => {
  if (stopping) return;
  try {
    await fetch(`${local}/`, { signal: AbortSignal.timeout(5000) });
    deaf = 0;
  } catch {
    if (++deaf >= 3) { console.error('The server stopped answering.'); stop(75); }
  }
}, 10_000).unref();

// If the helper stops, start it again, unless it keeps stopping: then something needs fixing, and admin says it's off.
const helperStops = [];
function startHelper() {
  const helper = spawn(python, ['-u', path.join(root, 'helper/helper.py')], { ...base, stdio: ['ignore', 'inherit', 'inherit'] });
  running.push(helper);
  helper.on('exit', () => {
    if (stopping) return;
    helperStops.push(Date.now());
    if (helperStops.filter((t) => Date.now() - t < 60_000).length >= 3) {
      console.error('The helper keeps stopping. Saved songs still play. Restart OpenSing to make new ones.');
    } else {
      console.error('The helper stopped. Starting it again.');
      setTimeout(startHelper, 2000);
    }
  });
}
startHelper();

// Private addresses only. Virtual adapters such as Docker's can show up here too.
const ips = Object.entries(networkInterfaces())
  .filter(([name]) => !/vEthernet|WSL|Docker|Tailscale|VirtualBox|VMware/i.test(name))
  .flatMap(([, list]) => list)
  .filter((a) => a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address))
  .map((a) => `${a.address}:${PORT}`);
const join = lan && ips.length ? ips[0] : `127.0.0.1:${PORT}`;

// Open admin, which opens the TV window. If Chrome isn't there, use the link below.
const chrome = process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : 'C:/Program Files/Google/Chrome/Application/chrome.exe';
if (existsSync(chrome) && !process.argv.includes('--no-open')) {
  spawn(chrome, ['--new-window', `${local}/admin#key=${key}&join=${join}`], { detached: true, stdio: 'ignore' })
    .on('error', () => {})
    .unref();
}

console.log(`
Admin (keep this link private, it controls the party). Open the TV window from there:
  ${local}/admin#key=${key}&join=${join}

Guests:
  ${(lan && ips.length ? ips : [join]).map((a) => `http://${a}`).join('\n  ')}

Press Ctrl+C to stop.
`);
