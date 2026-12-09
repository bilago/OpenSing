// Where Python, Node and ffmpeg are, and where OpenSing keeps its data. Installed, the tools are in runtime/
// (installer/runtime.mjs) and the data is in the user's own app data folder, so updating or removing the app leaves
// the songs, packages and models alone. For development, both stay in this folder, with the helper's own Python
// (helper/.venv) and Node and ffmpeg from the PATH. Importing this puts runtime/ first on the PATH, and tells the
// helper where the data is (OPENSING_DATA), for everything started from here.
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const bundled = path.join(import.meta.dirname, 'runtime'), win = process.platform === 'win32';
export const installed = existsSync(bundled);
export const data = !installed ? import.meta.dirname
  : win ? path.join(process.env.LOCALAPPDATA, 'OpenSing') : path.join(os.homedir(), 'Library/Application Support/OpenSing');
// The bundled Python, which makes the packages' own Python (a venv in the data folder) on the first run.
export const node = path.join(bundled, 'node', win ? 'node.exe' : 'bin/node'); // phones connect to it (the relay)
export const basePython = path.join(bundled, 'python', win ? 'python.exe' : 'bin/python3');
export const python = path.join(installed ? path.join(data, 'python') : path.join(import.meta.dirname, 'helper/.venv'),
  win ? 'Scripts/python.exe' : 'bin/python');
if (installed) {
  process.env.OPENSING_DATA = data;
  // Nothing is written inside the app once it is installed: a signed Mac app must stay as it was signed. Python's
  // compiled files go with the data, and the server doesn't fetch and save Cloudflare's location details.
  process.env.PYTHONPYCACHEPREFIX = path.join(data, 'helper/.tmp/pycache');
  process.env.CLOUDFLARE_CF_FETCH_ENABLED = 'false';
  process.env.PATH = [path.join(bundled, 'node', win ? '' : 'bin'), path.join(bundled, 'ffmpeg'), path.dirname(python),
    process.env.PATH].join(path.delimiter);
}
