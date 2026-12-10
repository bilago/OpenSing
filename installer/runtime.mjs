// Puts Python, Node and ffmpeg in installer/.cache/runtime, for the installer to carry as runtime/ (npm run dist). Each download is a fixed
// version, checked against the SHA-256 its publisher lists, and kept in installer/.cache so a rebuild doesn't fetch it
// again. When runtime/ exists, the app uses it instead of the developer's own tools (runtime-paths.mjs).
//   node installer/runtime.mjs
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const cache = path.join(import.meta.dirname, '.cache');
const out = path.join(cache, 'runtime'); // the installer puts it at runtime/ (package.json build.files)
const PARTS = {
  win32: [
    // Python 3.13, a build that installs anywhere (python-build-standalone), with pip.
    { name: 'python', url: 'https://github.com/astral-sh/python-build-standalone/releases/download/20261201/cpython-3.13.18%2B20261201-x86_64-pc-windows-msvc-install_only.tar.gz',
      sha256: 'f8d22ea1ca7274e0f48910911c0082b5b0562b1dd254d1aafa56887a2b4eee10', inside: 'python' },
    { name: 'node', url: 'https://nodejs.org/dist/v22.23.5/node-v22.23.5-win-x64.zip',
      sha256: '4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3', inside: 'node-v22.23.5-win-x64' },
    // The LGPL build: it has everything OpenSing uses, and fewer licence conditions than the GPL one.
    { name: 'ffmpeg', url: 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-n9.1-7-gb19b76de55-win64-lgpl-9.1.zip',
      sha256: 'b6542fbb6d391bab3c52f77210e2403b3804b90241c3099f8497d8f4ca772536', inside: 'ffmpeg-n9.1-7-gb19b76de55-win64-lgpl-9.1/bin',
      keep: ['ffmpeg.exe', 'ffprobe.exe'] },
  ],
  darwin: [ // Apple silicon
    { name: 'python', url: 'https://github.com/astral-sh/python-build-standalone/releases/download/20261201/cpython-3.13.18%2B20261201-aarch64-apple-darwin-install_only.tar.gz',
      sha256: '2b0c3a141c5af9ea19383ecfc42fd52158e9ef74cfdaf5a18050534436bf27b1', inside: 'python' },
    { name: 'node', url: 'https://nodejs.org/dist/v22.23.5/node-v22.23.5-darwin-arm64.tar.gz',
      sha256: 'e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d', inside: 'node-v22.23.5-darwin-arm64/bin',
      into: 'node/bin', keep: ['node'] }, // only node itself: the rest is npm, which the app doesn't use
    // Martin Riedl's builds, signed by him: there's no LGPL build for Macs with published checksums, so this one is
    // GPL (v3, with x264 and x265). It's a separate program, so that's allowed: OpenSing ships its licence and says
    // where its source is. ffmpeg and ffprobe come in a zip each.
    { name: 'ffmpeg', into: 'ffmpeg', file: 'ffmpeg-9.1-macos-arm64.zip', url: 'https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffmpeg.zip',
      sha256: '1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1', inside: '.', keep: ['ffmpeg'] },
    { name: 'ffprobe', into: 'ffmpeg', file: 'ffprobe-9.1-macos-arm64.zip', url: 'https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffprobe.zip',
      sha256: '6ef2df5f575042923a28537ab37adf936f28bf3e7b85de23a1447ed447ec1dbd', inside: '.', keep: ['ffprobe'] },
  ],
}[process.platform];
if (!PARTS) throw new Error(`No runtime for ${process.platform} yet`);

mkdirSync(cache, { recursive: true });
rmSync(out, { recursive: true, force: true });
mkdirSync(out);
for (const part of PARTS) {
  const file = path.join(cache, part.file ?? decodeURIComponent(path.basename(part.url)));
  if (!existsSync(file)) {
    console.log(`Downloading ${part.name}…`);
    const r = await fetch(part.url);
    if (!r.ok) throw new Error(`${part.url}: ${r.status}`);
    writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  }
  if (createHash('sha256').update(readFileSync(file)).digest('hex') !== part.sha256) {
    rmSync(file);
    throw new Error(`${part.name} doesn't match its checksum. Run this again to download it again.`);
  }
  const tmp = path.join(cache, `unpack-${part.name}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp);
  // Windows 10 and later have tar, and it reads zip files too. Not Git's tar, which can't read drive letters.
  // Pass -m on Windows so bsdtar does not fail restoring out-of-range/unsupported file timestamps.
  execFileSync(process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32/tar.exe') : 'tar', process.platform === 'win32' ? ['-m', '-xf', file, '-C', tmp] : ['-xf', file, '-C', tmp]);
  const from = path.join(tmp, part.inside), to = path.join(out, part.into ?? part.name);
  if (part.keep) {
    mkdirSync(to, { recursive: true });
    for (const f of part.keep) cpSync(path.join(from, f), path.join(to, f));
  } else renameSync(from, to);
  rmSync(tmp, { recursive: true, force: true });
  console.log(`${part.name}: ${readdirSync(to).length} files`);
}

// Wrangler's workerd.exe needs Microsoft's C++ runtime, which a fresh Windows doesn't have (found in Windows Sandbox,
// 2026-12-02). Microsoft lets apps carry these files next to their own program, so they're copied from this computer's
// runtime (Visual C++ 2015-2022) and the installer puts them beside workerd.exe (package.json build.files).
if (process.platform === 'win32') {
  const vc = path.join(cache, 'vcruntime');
  rmSync(vc, { recursive: true, force: true });
  mkdirSync(vc);
  for (const f of ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']) cpSync(path.join(process.env.SystemRoot, 'System32', f), path.join(vc, f));
  // PyTorch needs msvcp140.dll too. The bundled Python brings the other two, and the packages' Python (a venv) runs
  // the bundled python.exe, so Windows finds it next to that.
  cpSync(path.join(vc, 'msvcp140.dll'), path.join(out, 'python', 'msvcp140.dll'));
  console.log('vcruntime: 3 files');
}
