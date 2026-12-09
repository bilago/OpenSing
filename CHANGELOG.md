# Changelog

## Session Changes (2026-12-08)

### YouTube Song Selection & Karaoke Video Detection
- **YouTube source add-on (`addons/youtube-source/addon.json`, `addons/youtube-source/addon.py`, `addons.json`)**:
  - Added `youtube-source` (`opensing.source`) powered by `yt-dlp` to search YouTube and resolve YouTube links (`youtube.com/watch?v=`, `youtu.be/`, `music.youtube.com`, `shorts/`, `embed/`, `live/`).
  - Automatically detects karaoke videos (`karaoke` in title/channel), downloads H.264 MP4 video+audio, and routes them through `karaoke_video()` in `helper/helper.py` without running vocal separation or lyrics alignment.
  - Added `_clean_meta()` to strip noise tags (`(Official Music Video)`, `[Lyrics]`, `(HD)`, `(Karaoke Version)`, etc.), split `"Artist - Song Title"`, and clean ` - Topic` channel names.
- **Always-on YouTube link requests (`src/index.js`, `public/index.html`, `public/admin.html`)**:
  - Updated `search()` in `src/index.js` and search inputs in `public/index.html` and `public/admin.html` so YouTube URLs can be looked up and requested anytime without enabling the `banana` search setting.
- **Auto-start newly converted songs (`src/index.js`)**:
  - Updated `fromHelper()` (`m.type === 'done'`) to call `advance(true)` when `!this.s.current && this.s.set.auto` and a queued song is ready.

### Real-Time Key Adjustment (`-12` to `+12` in `0.5` Semitones)
- **Rubber Band WASM AudioWorklet (`public/pitch-worklet.js`, `public/vendor/rubberband.esm.js`, `public/vendor/rubberband.wasm`, `public/player.js`)**:
  - Added real-time tempo-preserving pitch shifting using `rubberband-wasm` (`3.3.0`) inside `PitchShiftProcessor` (`AudioWorkletProcessor`), bypassing cleanly at `0` semitones.
- **Key controls & state (`src/index.js`, `public/index.html`, `public/admin.html`)**:
  - Added `clampKey` (`[-12, 12]` in `0.5`-semitone steps) and `setKey` WebSocket message handling.
  - Added mobile-friendly, fixed-width (`5.5ch`, `tabular-nums`) `−` / `+` key steppers in guest request modals, guest queue items, admin add modal, and admin live mix controls.

### Server-Side User Data & Song History
- **D1 migration (`migrations/0002_users.sql`)**:
  - Added `users` and `user_history` tables keyed by lowercase username (`name_key`) so history and `key_shift` persist across parties and devices.
- **History sync & pre-fill (`src/index.js`, `public/index.html`)**:
  - Upserts users on `hello`, records `user_history` when a song finishes (`how === 'sung'`), and sends `myHistory` (`items` and `lastKeys`) to connected guests.
  - Added a **History** tab in `public/index.html` with **Sing again** and automatic pre-fill of the last-sung key in the request modal.

### Duet Enhancements
- **Duet detection & hybrid playback (`helper/make.py`, `helper/helper.py`, `src/index.js`, `public/player.js`)**:
  - Updated `is_duet(info, title, artist)` in `helper/make.py` to detect duet cues in `title` and `artist` for YouTube and local files (`info=None`).
  - Implemented hybrid duet playback: solo lines (`who === 0` or `1`) play full-quality `lead.m4a`, while overlapping lines (`who === 2`) crossfade to separated `lead1.m4a` and `lead2.m4a` tracks controlled independently by **First voice** (`lead1`) and **Second voice** (`lead2`).
- **Duet queuing & defaults (`src/index.js`, `public/index.html`, `public/admin.html`)**:
  - Added a **Singing as a duet** checkbox and **Other singer's name** field to guest and admin request modals.
  - When a song is queued without the duet checkbox selected, `advance()` defaults `lead1` to `0%` and `lead2` to `100%`.

### Between-Song YouTube Playlist, Silence Trimming & Seeking
- **Trailing silence detection (`public/player.js`)**:
  - Added `audibleEnd(buffer)` to detect >4s of trailing silence (such as YouTube end-cards), fade out over 2s, and end the song cleanly.
- **Between-song playlist (`src/index.js`, `helper/helper.py`, `relay.mjs`, `start.mjs`, `public/player.js`, `public/tv.html`, `public/admin.html`)**:
  - Added `bgPlaylist` and `bgVolume` settings, `/api/bg/next` endpoint in `helper/helper.py` with `clean_yt_meta()` and byte-range support, and 2s fade-in / 1.5s fade-out playback that resumes across karaoke breaks.
  - Displays `Now Listening to: <song> by <artist>` on the TV footer and admin live status, and added a **Skip music** button (`skipBg`) that fades into the next random track.
- **Karaoke seeking & early-stop video fix (`src/index.js`, `public/player.js`, `public/admin.html`, `public/tv.html`)**:
  - Made `#bar` in `public/admin.html` interactive (click, drag, `ArrowLeft`/`ArrowRight` ±5s) via `seek` messages to `player.js`.
  - Added `stopMedia()` in `public/tv.html` so ending a song early immediately pauses and hides `#film` (`<video>`).

### Library, Branding, Queue Tags & Tooling
- **Multiple music folders & Chrome folder input (`src/index.js`, `helper/library.py`, `public/admin.html`)**:
  - Added support for multiple newline-separated music folders in `set.folder`, scanned and deduplicated in `helper/library.py`, with add/remove UI in both Electron and Chrome.
- **Custom brand name (`src/index.js`, `public/admin.html`, `public/tv.html`, `public/index.html`)**:
  - Added `brand` setting in **Settings** to replace `OpenSing` across TV, guest, and admin pages.
- **Source/format tags (`helper/helper.py`, `src/index.js`, `public/admin.html`, `public/index.html`)**:
  - Added `[CDG]`, `[YT-Karaoke]`, `[YT-Generated]`, `[Video]`, `[Generated]`, `[Local]`, and `[YT]` tags to queue, pending, and played/removed rows.
- **Build & setup scripts (`build.ps1`, `build.cmd`, `setup-quick.cmd`, `setup-full.cmd`, `start.mjs`, `test/features.test.js`)**:
  - Added Windows build and setup scripts (using cached Python 3.13.18 and installing `yt-dlp` / `ffmpeg` / `pedalboard`), updated `start.mjs` `PATH` to include `helper/.venv/Scripts`, and added unit tests in `test/features.test.js`.
