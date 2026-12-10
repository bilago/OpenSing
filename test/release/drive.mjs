// Drives an installed OpenSing for the release test (.github/workflows/release-test.yml). Needs Node 22.
//   node drive.mjs wait <port> <seconds>                    until the admin page answers
//   node drive.mjs works <port>                             the pages a party needs answer
//   node drive.mjs click <debug port> <seconds> <button>    presses a button the app shows, by its words
//   node drive.mjs text <debug port> <seconds> <words>      until the app shows these words
//   node drive.mjs feed <folder> <port>                     a pretend release: serves the folder, and latest.json
//                                                           offering its installer or disk image as version 9.9.9
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

const [cmd, a, b, ...rest] = process.argv.slice(2), words = rest.join(' ');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Runs an expression in each of the app's pages (the Chrome DevTools protocol) and gives the first true answer.
async function inPages(port, expression) {
  const pages = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => []);
  for (const p of pages.filter((x) => x.type === 'page')) {
    const value = await new Promise((done) => {
      const s = new WebSocket(p.webSocketDebuggerUrl), t = setTimeout(() => { s.close(); done(null); }, 5000);
      s.onopen = () => s.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
      s.onmessage = (m) => { clearTimeout(t); s.close(); done(JSON.parse(m.data).result?.result?.value ?? null); };
      s.onerror = () => { clearTimeout(t); done(null); };
    });
    if (value) return value;
  }
  return null;
}

async function until(seconds, what, check) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(2000)) {
    const r = await check();
    if (r) { console.log(`${what}: ${r === true ? 'yes' : r}`); return; }
  }
  console.error(`${what}: not within ${seconds} seconds`);
  process.exit(1);
}

if (cmd === 'wait') {
  await until(Number(b), `admin page on port ${a}`, () => fetch(`http://127.0.0.1:${a}/admin`).then((r) => r.ok, () => false));
} else if (cmd === 'works') {
  // The host's page, the guests' page, the TV, and the song list (which only the host may read: 401 without the key).
  for (const [page, want] of [['/admin', 200], ['/', 200], ['/tv', 200], ['/api/songs', 401]]) {
    const got = await fetch(`http://127.0.0.1:${a}${page}`).then((r) => r.status, () => 0);
    console.log(`${page}: ${got}`);
    if (got !== want) { console.error(`${page} should answer ${want}`); process.exit(1); }
  }
} else if (cmd === 'click') {
  await until(Number(b), `pressed "${words}"`, () => inPages(a, `(() => { const b = [...document.querySelectorAll('button')]
    .find((x) => x.offsetParent && x.textContent.trim() === ${JSON.stringify(words)}); if (b) b.click(); return !!b; })()`));
} else if (cmd === 'text') {
  await until(Number(b), `the app says "${words}"`, () => inPages(a, `document.body.innerText.includes(${JSON.stringify(words)})`));
} else if (cmd === 'feed') {
  const file = readdirSync(a).find((f) => /^OpenSing-(Setup-.*\.exe|.*-mac\.dmg)$/.test(f));
  const latest = JSON.stringify({ tag_name: 'v9.9.9', html_url: 'https://github.com/a-streetcoder/OpenSing/releases',
    assets: [{ name: file, size: statSync(path.join(a, file)).size, browser_download_url: `http://127.0.0.1:${b}/${file}` }] });
  createServer((req, res) => {
    if (req.url === '/latest.json') return res.end(latest);
    if (req.url !== `/${file}`) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Length': statSync(path.join(a, file)).size });
    createReadStream(path.join(a, file)).pipe(res);
  }).listen(Number(b), '127.0.0.1', () => console.log(`offering ${file} on port ${b}`));
} else {
  console.error('wait, click, text or feed');
  process.exit(2);
}
