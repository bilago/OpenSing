"""Connects this PC to the party: makes one song at a time, finds songs in the music folder, and runs the add-ons
(addons.py), which may bring other places to find, make and keep songs."""
import asyncio
import importlib.util
import json
import logging
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse

import requests
import websockets

import addons
import library
import make

# Songs come from the host's own files. An add-on (addons.py) may bring another place to search.
NO_SEARCH = "There's nowhere else to search. Add songs from audio files instead"

def graphics_card():
    import torch
    if torch.cuda.is_available():
        return torch.cuda.get_device_name(0)
    if torch.backends.mps.is_available():  # a Mac with Apple silicon: its chip's own GPU
        chip = subprocess.run(["sysctl", "-n", "machdep.cpu.brand_string"], capture_output=True, text=True).stdout.strip()
        return f"{chip or 'Apple'} GPU"
    return "No NVIDIA graphics card"

SERVER = os.environ.get("OPENSING_URL", "http://127.0.0.1:8787").rstrip("/")
PARTS = ("backing.m4a", "lead.m4a", "lyrics.json")
OPTIONAL = ("bvox.m4a", "lead1.m4a", "lead2.m4a")  # backing vocals and split duet tracks
IN_ORDER = ThreadPoolExecutor(1)  # add-ons' handlers for events whose order matters, one at a time


def host_key():
    key = os.environ.get("HOST_KEY")
    if not key:
        for line in (make.DATA.parent / ".dev.vars").read_text(encoding="utf-8").splitlines():
            if line.startswith("HOST_KEY="):
                key = line.split("=", 1)[1].strip()
    if not key:
        raise SystemExit("HOST_KEY is missing from .dev.vars")
    return key


KEY = host_key()
AUTH = {"Authorization": f"Bearer {KEY}"}


def put(song, name, path):
    with open(path, "rb") as f:
        r = requests.put(f"{SERVER}/api/files/{song}/{name}", data=f, timeout=120, headers=AUTH)
    r.raise_for_status()


def get(song, name, path):
    with requests.get(f"{SERVER}/api/files/{song}/{name}", stream=True, timeout=120, headers=AUTH) as r:
        r.raise_for_status()
        with open(path, "wb") as f:
            for block in r.iter_content(1 << 20):
                f.write(block)
    return path


_saved = {"at": 0.0, "ids": set()}


def saved_songs():
    """The ids of the songs on this computer, asked for at most every 20 seconds."""
    if time.time() - _saved["at"] > 20:
        r = requests.get(f"{SERVER}/api/songs", headers=AUTH, timeout=30)
        r.raise_for_status()
        _saved.update(at=time.time(), ids={s["id"] for s in r.json()})
    return _saved["ids"]


def run_job(job, progress):
    """Runs in a thread. Returns the message to send when it finishes."""
    song = job["id"]
    folder = make.WORK / song
    try:
        if not make.VIDEO_ID.fullmatch(song):
            raise make.SongError("That isn't a valid song ID")
        shutil.rmtree(folder, ignore_errors=True)  # leftovers from an earlier try
        folder.mkdir(parents=True)
        again = bool(job.get("remake"))  # the host asked for a saved song to be made again, from its original recording
        local = None if again else library.path_of(job.get("folder"), song)
        ready = None if again else addons.fetch(song, folder, progress)  # an add-on may keep it made already
        if job.get("keep") and not ready:  # asked for by an add-on, from its store: it is never made here instead
            raise make.SongError("No store has it")
        kind = local and library.FORMATS.get(local.suffix.lower())
        if not ready and kind:  # a kind of file an add-on reads: it hands over a finished song
            ready = kind["read"](local, folder, progress)
            if addons.faults_in_song(ready, folder):
                logging.warning("%s files: %s", kind["name"], "; ".join(addons.faults_in_song(ready, folder)))
                raise make.SongError(f"That {kind['name']} file couldn't be read")
        if ready:
            for name in ready.pop("files"):
                put(song, name, folder / name)
            return {"type": "done", "id": song, **ready}
        progress("Getting the audio")
        used_source = False
        if again and job.get("video") and not str(song).startswith("f") and addons.sources():
            original, info = addons.sources()[0]["get"](song, folder)
            used_source = True
        elif again:
            try:
                original, info = get(song, "original", folder / "original.bin"), None
            except requests.HTTPError:  # it came from an add-on's store without it: the store may still have it, or re-download from source
                original = addons.original(song, folder)
                if original:
                    info = None
                elif not str(song).startswith("f") and addons.sources():
                    original, info = addons.sources()[0]["get"](song, folder)
                    used_source = True
                else:
                    raise make.SongError("Its original recording isn't kept here, so it can't be made again") from None
        elif local:  # a song from the music folder: made from the file itself, which is only read
            original, info = local, None
        elif job.get("upload"):
            original, info = get(song, "upload", folder / "upload.bin"), None
        elif addons.sources():
            original, info = addons.sources()[0]["get"](song, folder)
            used_source = True
        else:
            raise make.SongError(NO_SEARCH)
        names = {"title": job.get("title", ""), "artist": job.get("artist", "")}
        disc = library.pair(local, folder) if local else None
        if (local and local.suffix.lower() in library.VIDEO) or (isinstance(info, dict) and info.get("video")):
            done = karaoke_video(folder, progress, original, **names)
            put(song, "video.mp4", folder / "video.mp4")
        elif disc:
            done = karaoke_disc(folder, progress, *disc, **names)
            put(song, "graphics.cdg", disc[1])
        elif job.get("where") in addons.makers():  # somewhere an add-on makes songs
            maker = addons.makers()[job["where"]]
            done = {"original": str(original), **maker["make"](folder, progress, original, info, **names)}
            if not all((folder / name).is_file() for name in PARTS):
                raise make.SongError(f"{maker['label']} didn't hand back a whole song")
            done["stats"] = {**(done.get("stats") or {}), "maker": make.MAKER}
        else:
            done = make.make(folder, progress, original, info, **names, overlap=job.get("overlap"), two_pass=bool(job.get("twoPass")), duet=job.get("duet"), duet_lookup=bool(job.get("duetLookup")))
            done["stats"] = {**(done.get("stats") or {}), "maker": make.MAKER}  # which generation of making made it
        if used_source:
            done["stats"] = {**(done.get("stats") or {}), "source": "youtube"}
        src_ext = (local.suffix if local else Path(original).suffix).lstrip(".").upper()
        if src_ext and src_ext != "BIN":
            done["stats"] = {**(done.get("stats") or {}), "ext": src_ext}
        ct, ca, extracted_brand = library.extract_brand(done.get("title", ""), done.get("artist", ""))
        if ct:
            done["title"], done["artist"] = ct, ca
        brand = (library.brand_of(job.get("folder"), song) if local else "") or extracted_brand
        if brand:
            done["stats"] = {**(done.get("stats") or {}), "brand": brand}
        # Add-ons' last steps, on the finished files, before they are saved.
        addons.finish(folder, {"id": song, "file": str(local) if local else None, **{k: done.get(k) for k in ("title", "artist", "duration", "lyrics")}})
        for name in PARTS:
            put(song, name, folder / name)
        for name in OPTIONAL:
            if (folder / name).exists():
                put(song, name, folder / name)
            else:  # a song made again may have had one before
                requests.delete(f"{SERVER}/api/files/{song}/{name}", timeout=60, headers=AUTH).raise_for_status()
        put(song, "original", done.pop("original"))
        return {"type": "done", "id": song, **done}
    except make.SongError as e:
        return {"type": "failed", "id": song, "error": str(e)}
    except Exception as e:  # one bad song must not stop the helper
        logging.exception("Making %s failed", song)
        maker = addons.makers().get(job.get("where"))
        text = f"{maker['label']} couldn't make it. The helper window has the details" if maker \
            else "The graphics card ran out of memory. Close other apps and try again" if "out of memory" in str(e).lower() \
            else "Something went wrong. The helper window has the details"
        make.free_gpu()
        return {"type": "failed", "id": song, "error": text}
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def karaoke_video(folder, progress, original, title, artist):
    """A karaoke video the host already has: the words are in its picture. Its sound is saved as the backing track
    and its picture, without sound, for the TV to show in time with it."""
    progress("Saving the song")
    tags = library.read_tags(original)
    probe = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name", "-of", "csv=p=0", str(original)],
                           capture_output=True, text=True, encoding="utf-8").stdout.strip()
    if not tags or not tags["duration"] or not probe:
        raise make.SongError("That video couldn't be read")
    # ponytail: only H.264 is taken, as it is. Convert other kinds here if hosts turn up with them (the Windows
    # FFmpeg we ship can't write H.264, so it would mean VP9, which is slow).
    if probe != "h264":
        raise make.SongError(f"That video is {probe.upper()}, which the TV page can't show. Convert it to MP4 (H.264) first")
    make.ffmpeg("-i", original, "-an", "-c:v", "copy", "-movflags", "+faststart", folder / "video.mp4")
    make.ffmpeg("-i", original, "-vn", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", folder / "backing.m4a")
    make.ffmpeg("-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", tags["duration"], "-c:a", "aac", "-b:a", "32k", folder / "lead.m4a")  # see karaoke_disc
    (folder / "lyrics.json").write_text(json.dumps({"lines": [], "video": True}), encoding="utf-8")
    return {"title": title or tags["title"], "artist": artist or tags["artist"], "duration": tags["duration"], "lyrics": "video",
            "original": str(folder / "backing.m4a"), "stats": {"kind": "video", "seconds": {}}}


def karaoke_disc(folder, progress, original, disc, title, artist):
    """A karaoke song the host already has (MP3+G): music without the singer, and a .cdg file of lyric pictures.
    Nothing is separated or timed. The music is saved as the backing track, and the TV draws the pictures."""
    progress("Saving the song")
    tags = library.read_tags(original)
    if tags and original.stem == "disc":  # unpacked from a zip: the zip had the names
        tags.update(title="", artist="")
    if not tags or not tags["duration"]:
        raise make.SongError("That audio file couldn't be read")
    make.ffmpeg("-i", original, "-vn", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", folder / "backing.m4a")
    # ponytail: the player wants a lead track for every song, so this one gets a silent one. Make the lead optional
    # in player.js if more kinds of song arrive without a singer.
    make.ffmpeg("-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", tags["duration"], "-c:a", "aac", "-b:a", "32k", folder / "lead.m4a")
    (folder / "lyrics.json").write_text(json.dumps({"lines": [], "graphics": True}), encoding="utf-8")
    return {"title": title or tags["title"], "artist": artist or tags["artist"], "duration": tags["duration"], "lyrics": "cdg",
            "original": str(original), "stats": {"kind": "cdg", "seconds": {}}}


def recheck(song):
    """Runs in a thread. Times a saved song again if it was last checked with older timing rules.

    Returns the message to send if its timing is better now, or None. Songs with singer colours are left alone,
    because new lines would lose them."""
    folder = make.WORK / f"recheck-{song['id']}"
    try:
        details = next((x["details"] for x in addons.sources() if x["details"]), None)
        if not make.VIDEO_ID.fullmatch(song["id"]) or not details:  # rechecking needs the song's details from its source
            return None
        shutil.rmtree(folder, ignore_errors=True)
        folder.mkdir(parents=True)
        saved = get(song["id"], "lyrics.json", folder / "lyrics.json")
        old = json.loads(saved.read_text(encoding="utf-8"))
        if old.get("timing", 1) >= make.TIMING or any("who" in line for line in old["lines"]):
            return None
        for name in ("lead.m4a", "backing.m4a"):
            get(song["id"], name, folder / name)
        try:
            get(song["id"], "bvox.m4a", folder / "bvox.m4a")
        except requests.HTTPError as e:
            if e.response.status_code != 404:
                raise
            (folder / "bvox.m4a").unlink(missing_ok=True)
        better = make.recheck(folder, song["duration"], details(song["id"]))
        if better:
            backups = make.WORK / "timing-backups"
            backups.mkdir(exist_ok=True)
            shutil.copyfile(saved, backups / f"{song['id']}-{time.time_ns()}.json")
        # Even if nothing is better, remember that it's been checked.
        new = {**old, "timing": make.TIMING, **({"lines": better[0]} if better else {})}
        saved.write_text(json.dumps(new, ensure_ascii=False), encoding="utf-8")
        put(song["id"], "lyrics.json", saved)
        print(f"Rechecked {song['title']}: {'better timing saved' if better else 'no better timing found'}", flush=True)
        if better:
            return {"type": "done", **{k: song[k] for k in ("id", "title", "artist", "duration")},
                    "lyrics": better[1], "stats": {**better[2], "rechecked": True}}
    except Exception as e:  # it's tried again the next time the helper starts
        logging.warning("Couldn't recheck %s: %s", song["id"], e)
        make.free_gpu()
    finally:
        shutil.rmtree(folder, ignore_errors=True)


class Helper:
    def __init__(self):
        self.card = asyncio.Lock()  # one song at a time on the graphics card. Whoever asks first goes first
        self.rechecking = False
        self.ws = None
        self.busy = None
        self.step = None
        self.unsent = None  # a result that finished while we were offline
        self.cancelled = set()
        self.pending_job = None
        self.tasks = set()

    async def send(self, msg):
        try:
            await self.ws.send(json.dumps(msg))
            return True
        except (AttributeError, websockets.ConnectionClosed):
            return False

    def spawn(self, coro):
        task = asyncio.create_task(coro)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    async def search(self, m):
        try:
            if not addons.sources():
                raise make.SongError(NO_SEARCH)
            found = await asyncio.to_thread(addons.sources()[0]["search"], str(m["q"]))
            items, error = (found["items"], found.get("note", "")) if isinstance(found, dict) else (found, "")
            error = error if items else "Nothing found. Try adding the artist's name."
        except make.SongError as e:
            items, error = [], f"{e}."
        except Exception as e:
            logging.warning("Search failed: %s", e)
            items, error = [], "That search isn't working right now. Try again soon."
        await self.send({"type": "results", "rid": m["rid"], "items": items, "error": error})

    async def guest(self, m):
        who = {"name": str(m.get("name") or ""), "id": str(m.get("id") or "")}
        if m.get("now"):  # a choice on the song being sung
            ok, text = await asyncio.to_thread(addons.now_run, str(m.get("addon")), m.get("entry") or {}, who, str(m.get("choice")))
        elif m.get("host"):  # the host's own press: a button on a song, or on an add-on's card on the Live tab
            ok, text = await asyncio.to_thread(addons.host_run, str(m.get("addon")), str(m.get("action")), m.get("values") or {}, m.get("entry"))
        elif m.get("entry"):  # a button on a song in the queue
            ok, text = await asyncio.to_thread(addons.queue_run, str(m.get("addon")), m["entry"], who)
        else:  # a button on an add-on's card
            ok, text = await asyncio.to_thread(addons.guest_run, str(m.get("addon")), str(m.get("action")), m.get("values") or {}, who)
        await self.send({"type": "guestDone", "rid": m["rid"], "addon": m.get("addon"), "ok": ok, "text": text, "toast": bool(m.get("entry") or m.get("host") or m.get("now"))})

    async def files(self, m):
        """Admin's Add song, as the host types: songs in the music folder, found by their tags."""
        try:
            items = await asyncio.to_thread(library.search, str(m["folder"]), str(m["q"]), fresh=m.get("refresh", library.FRESH))
            # Then what add-ons' stores have, without the songs this computer has already.
            more = await asyncio.to_thread(addons.find, str(m["q"]))
            if more:
                have = await asyncio.to_thread(saved_songs)
                items = (items + [x for x in more if x.get("id") not in have])[:20]
        except Exception as e:  # a folder that's gone or can't be read
            logging.warning("Couldn't search the music folder: %s", e)
            items = None
        # Songs from the folders that are there, and which can't be found (an unplugged drive, say).
        gone = await asyncio.to_thread(library.missing, str(m["folder"])) if items is not None else []
        await self.send({"type": "files", "rid": m["rid"], "q": m["q"], "items": items, "missing": gone})

    async def browse(self, m):
        """Paginated karaoke-book view of the music folder(s)."""
        try:
            data = await asyncio.to_thread(library.browse, str(m.get("folder") or ""), m.get("letter") or "", m.get("page"), m.get("sort") or "artist", fresh=m.get("refresh", library.FRESH), q=str(m.get("q") or ""))
        except Exception as e:
            logging.warning("Couldn't browse the music folder: %s", e)
            data = {"total": 0, "page": 0, "pages": 1, "anchor": 0, "sort": "artist", "items": None}
        await self.send({"type": "book", "rid": m["rid"], "letter": m.get("letter") or "", **data})

    async def rescan(self, m):
        """Force an immediate rescan of the music folder(s)."""
        loop = asyncio.get_running_loop()
        def progress(step, done=0, total=0):
            asyncio.run_coroutine_threadsafe(
                self.send({"type": "scanProgress", "rid": m["rid"], "step": step, "done": done, "total": total}),
                loop,
            )
        try:
            count = await asyncio.to_thread(library.rescan, str(m.get("folder") or ""), progress)
        except Exception as e:
            logging.warning("Couldn't rescan the music folder: %s", e)
            count = None
        await self.send({
            "type": "rescanned",
            "rid": m["rid"],
            "count": count,
            **({"added": library._index.get("added", 0), "removed": library._index.get("removed", 0)} if count is not None else {}),
        })

    async def edit_song(self, m):
        """Update a song's title and artist in the local library index when edited in admin."""
        try:
            await asyncio.to_thread(library.edit, str(m.get("id") or ""), str(m.get("title") or ""), str(m.get("artist") or ""))
        except Exception as e:
            logging.warning("Couldn't update library song %s: %s", m.get("id"), e)

    async def job(self, m):
        loop = asyncio.get_running_loop()
        started = time.perf_counter()
        print(f"Making {m.get('title')}", flush=True)

        def progress(step):
            if m["id"] in self.cancelled:
                raise make.SongError("Cancelled")
            self.step = step
            asyncio.run_coroutine_threadsafe(self.send({"type": "progress", "id": m["id"], "step": step}), loop)

        async with self.card:
            result = await asyncio.to_thread(run_job, m, progress)
        print(f"  {result['type']} after {time.perf_counter() - started:.0f} s {result.get('error', '')}", flush=True)
        if m["id"] in self.cancelled:
            self.cancelled.discard(m["id"])
            self.unsent = self.busy = self.step = None
            if self.pending_job:
                nxt, self.pending_job = self.pending_job, None
                self.busy = nxt["id"]
                self.spawn(self.job(nxt))
            else:
                await self.send({"type": "cancelled", "id": m["id"]})
            return
        # Stay "busy" until the result is sent, so a reconnect doesn't make the server start this song again.
        self.unsent = result
        if await self.send(result) and self.unsent is result:
            self.unsent = self.busy = None
        if result["type"] == "done":  # its files are with the server by now, so add-ons can read them
            song = {k: result.get(k) for k in ("id", "title", "artist", "duration", "lyrics")}
            self.spawn(asyncio.to_thread(addons.emit, "song_made", song))

    async def keeper(self):
        """Brings in the songs add-ons asked to keep here (opensing.keep), one at a time, and never while a song is
        being made: that one has people waiting."""
        while True:
            song, again = await self.keeps.get()
            try:
                while self.busy:
                    await asyncio.sleep(5)
                if not again and song in await asyncio.to_thread(saved_songs):
                    continue
                result = await asyncio.to_thread(run_job, {"id": song, "keep": True}, lambda step: None)
                if result["type"] == "done":
                    _saved["ids"].add(song)
                    while not await self.send(result):  # the party is away for a moment: its files are there, so it waits
                        await asyncio.sleep(3)
                    print(f"Kept {result.get('title')}", flush=True)
                else:
                    logging.warning("Couldn't keep %s: %s", song, result.get("error"))
            except Exception as e:
                logging.warning("Couldn't keep %s: %s", song, e)

    async def recheck(self):
        """Once each time the helper starts. A new song waits for one recheck at most, because they take turns."""
        try:
            r = await asyncio.to_thread(requests.get, f"{SERVER}/api/songs", headers=AUTH, timeout=30)
            r.raise_for_status()
            songs = [s for s in r.json() if s["lyrics"] == "check"]
        except (requests.RequestException, ValueError) as e:
            return logging.warning("Couldn't get the songs to recheck: %s", e)
        for song in songs:
            async with self.card:
                result = await asyncio.to_thread(recheck, song)
            while result and not await self.send(result):
                await asyncio.sleep(5)

    async def refresh(self):
        """An add-on's files changed (someone is building one): load the add-ons again, as they are now, and say
        hello again so admin shows the news. Nothing restarts, and a song being made carries on."""
        await asyncio.to_thread(addons.reload)
        make.OWN_LYRICS, library.FORMATS = addons.lyrics, addons.formats()
        addons.ready(SERVER, AUTH)
        print(f"Add-ons loaded again: {', '.join(addons.loaded) or 'none'}", flush=True)
        if self.ws:
            await self.ws.close()

    def watch(self, loop):
        seen = addons.signature()
        while True:
            time.sleep(1)
            now = addons.signature()
            if now != seen:
                seen = now
                asyncio.run_coroutine_threadsafe(self.refresh(), loop)

    async def run(self):
        loop = asyncio.get_running_loop()
        threading.Thread(target=self.watch, args=(loop,), daemon=True).start()
        self.refreshed = 0

        def outbox(message):  # what add-ons send the party: labels, words to show, a way in
            if message.get("type") == "keep":  # opensing.keep(): a song to bring from a store, in its turn
                return loop.call_soon_threadsafe(self.keeps.put_nowait, (message["song"], bool(message.get("again"))))
            if message.get("type") != "refresh":
                return asyncio.run_coroutine_threadsafe(self.send(message), loop)
            # opensing.refresh(): say hello again, so every card's status and every maker's readiness is asked afresh
            if time.time() - self.refreshed > 3 and self.ws:
                self.refreshed = time.time()
                asyncio.run_coroutine_threadsafe(self.ws.close(), loop)
        addons.outbox = outbox
        self.keeps = asyncio.Queue()
        self.spawn(self.keeper())
        url = SERVER.replace("http", "ws", 1) + "/api/party"
        wait = 1
        while True:
            try:
                # No size limit, so add-ons get the whole queue however long: the helper only connects to our own
                # party on this computer, and any limit smaller than what the party can store would make a long queue
                # disconnect the helper on every reconnect.
                async with websockets.connect(url, max_size=None) as ws:
                    await ws.send(json.dumps({"type": "hello", "role": "helper", "key": KEY, "busy": self.busy,
                                              "gpu": GPU, "maker": make.MAKER, "search": "on" if addons.sources() else "", "stores": addons.stores(),
                                              "makers": await asyncio.to_thread(addons.maker_list), "now": addons.now_buttons(),
                                              "guest": addons.guest_cards(), "queue": addons.queue_buttons(),
                                              "hostButtons": addons.host_buttons(), "host": addons.host_cards(),
                                              "request": addons.request_fields(), "colours": addons.colours(),
                                              "addons": await asyncio.to_thread(addons.report)}))
                    self.ws = ws
                    wait = 1
                    await ws.send(json.dumps({"type": "looks", "looks": addons.worn()}))  # what the TV's looks are made of
                    print("Connected to the party", flush=True)
                    if not self.rechecking:
                        self.rechecking = True
                        self.spawn(self.recheck())
                    if self.unsent and await self.send(self.unsent):
                        self.unsent = self.busy = None
                    elif self.busy and self.step:
                        await self.send({"type": "progress", "id": self.busy, "step": self.step})
                    async for raw in ws:
                        m = json.loads(raw)
                        if m["type"] == "search":
                            self.spawn(self.search(m))
                        elif m["type"] == "files":
                            self.spawn(self.files(m))
                        elif m["type"] == "browse":
                            self.spawn(self.browse(m))
                        elif m["type"] == "rescan":
                            self.spawn(self.rescan(m))
                        elif m["type"] == "editSong":
                            self.spawn(self.edit_song(m))
                        elif m["type"] == "event" and m.get("name") in ("song_started", "song_ended"):  # from the party
                            self.spawn(asyncio.to_thread(addons.emit, m["name"], m.get("data") or {}))
                        elif m["type"] == "event" and m.get("name") in ("singer_joined", "queue_changed", "party_started"):
                            # One after another, in the order they came: the newest queue is the one heard last, and a
                            # new party can't overtake someone joining it.
                            asyncio.get_running_loop().run_in_executor(IN_ORDER, addons.emit, m["name"], *([] if m["name"] == "party_started" else [m.get("data")]))
                        elif m["type"] == "event" and m.get("name") == "song_removed":
                            _saved["ids"].discard((m.get("data") or {}).get("id"))
                            self.spawn(asyncio.to_thread(addons.emit, "song_removed", m.get("data") or {}))
                        elif m["type"] == "event" and m.get("name") == "lists_changed":
                            data = m.get("data") or {}
                            addons.lists_now = data.get("lists") or []
                            if not data.get("hello"):  # at hello it is only so opensing.lists() is right
                                self.spawn(asyncio.to_thread(addons.emit, "lists_changed", addons.lists_now))
                        elif m["type"] == "requested":  # a guest asked for a song: add-ons that listen are told
                            self.spawn(asyncio.to_thread(addons.requested, m.get("request") or {}))
                        elif m["type"] == "guest":  # a guest pressed a button on an add-on's card
                            self.spawn(self.guest(m))
                        elif m["type"] == "job":
                            if not self.busy or self.unsent:
                                # A job that arrives while a result is being sent means the server has that result.
                                self.unsent, self.step, self.busy = None, None, m["id"]
                                self.pending_job = None
                                self.cancelled.discard(m["id"])
                                self.spawn(self.job(m))
                            elif self.busy in self.cancelled:
                                self.pending_job = m
                        elif m["type"] == "cancel":
                            if m.get("id") == self.busy:
                                self.cancelled.add(m["id"])
                            if self.pending_job and self.pending_job.get("id") == m.get("id"):
                                self.pending_job = None
                        elif m["type"] == "reload":  # the app changed an add-on
                            if not self.busy:
                                # A fresh helper (start.mjs starts it again) loads the add-ons as they are now, and
                                # what pip just installed for them.
                                raise SystemExit(0)
                            # ponytail: while a song is being made, it only loads new add-ons; a changed or removed one
                            # waits for OpenSing to start again.
                            addons.load()
                            library.FORMATS = addons.formats()
                            await ws.close()  # says hello again with the news
                        elif m["type"] == "denied":
                            raise SystemExit("The server refused the host key. Check .dev.vars")
                    code = ws.close_code
            except (OSError, websockets.WebSocketException) as e:
                code = None
                logging.warning("Not connected: %s", e)
            self.ws = None
            if code == 4000:
                raise SystemExit("Another helper has taken over, so this one has stopped")
            await asyncio.sleep(wait)
            wait = min(wait * 2, 15)


_bg_lock = threading.Lock()
_bg_state = {"url": "", "ids": [], "index": 0, "tracks": {}}


_YT_NOISE = re.compile(
    r"\s*[\(\[](?:official\s*(?:music\s*|lyric\s*|hd\s*|4k\s*)?(?:video|audio)|"
    r"lyrics?(?:\s*video)?|with\s*lyrics|audio(?:\s*only)?|visualizer|"
    r"karaoke(?:\s*version)?|remastered(?:\s*\d{4})?|hd|4k|hq|explicit|clean)[\)\]]",
    re.IGNORECASE,
)


def clean_yt_meta(info, fallback_id=""):
    """Extract clean (title, artist) from yt-dlp info, stripping video tags and splitting 'Artist - Title'."""
    track = str(info.get("track") or "").strip()
    artist = str(info.get("artist") or info.get("creator") or "").strip()
    if track:
        title = _YT_NOISE.sub("", track).strip() or track
    else:
        raw = str(info.get("title") or fallback_id).strip()
        raw = _YT_NOISE.sub("", raw).strip()
        raw = re.sub(r"\s*[|｜]\s*.*$", "", raw).strip()
        m = re.match(r"^(.+?)\s+[-–—]\s+(.+)$", raw)
        if m:
            if not artist:
                artist = m.group(1).strip()
            title = m.group(2).strip()
        else:
            title = raw
    if not artist:
        ch = str(info.get("uploader") or info.get("channel") or "").strip()
        artist = re.sub(r"\s*-\s*Topic$", "", ch, flags=re.IGNORECASE).strip()
    return title[:150], artist[:100]


BG_AUDIO_EXTS = {".mp3", ".m4a", ".ogg", ".wav", ".flac", ".aac", ".opus"}


def _read_local_bg_meta(path):
    """Extract (title, artist) from audio tags via ffprobe, falling back to 'Artist - Title' filename."""
    title = artist = ""
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "quiet", "-print_format", "json", "-show_entries", "format_tags=title,artist", str(path)],
            capture_output=True, text=True, timeout=5,
        )
        if out.returncode == 0:
            tags = {k.lower(): v for k, v in (json.loads(out.stdout).get("format") or {}).get("tags", {}).items()}
            title = str(tags.get("title") or "").strip()
            artist = str(tags.get("artist") or "").strip()
    except (OSError, ValueError, subprocess.TimeoutExpired):
        pass
    if not title:
        parts = re.split(r"\s+[-–—]\s+", path.stem, maxsplit=1)
        if len(parts) == 2:
            artist = artist or parts[0].strip()
            title = parts[1].strip()
        else:
            title = path.stem.strip()
    return title[:150], artist[:100]


def next_bg_track(playlist_url, nonce="", shuffle=True):
    """Return (Path, title, artist) for the next audio track from a YouTube playlist or local folder."""
    folder = Path(playlist_url).expanduser()
    if folder.is_dir():
        with _bg_lock:
            if nonce and (playlist_url, nonce) in _bg_state["tracks"]:
                return _bg_state["tracks"][(playlist_url, nonce)]
            if _bg_state["url"] != playlist_url or not _bg_state["ids"] or _bg_state.get("shuffle") != shuffle:
                files = sorted(
                    (p for p in folder.rglob("*") if p.is_file() and p.suffix.lower() in BG_AUDIO_EXTS),
                    key=lambda p: str(p).lower(),
                )
                if not files:
                    return None
                if shuffle:
                    random.shuffle(files)
                _bg_state.update(url=playlist_url, ids=[str(p) for p in files], index=0, shuffle=shuffle, tracks={})
            path = Path(_bg_state["ids"][_bg_state["index"] % len(_bg_state["ids"])])
            _bg_state["index"] += 1
        title, artist = _read_local_bg_meta(path)
        result = (path, title, artist)
        if nonce:
            with _bg_lock:
                _bg_state["tracks"][(playlist_url, nonce)] = result
                if len(_bg_state["tracks"]) > 20:
                    _bg_state["tracks"].pop(next(iter(_bg_state["tracks"])))
        return result

    import yt_dlp

    with _bg_lock:
        if nonce and (playlist_url, nonce) in _bg_state["tracks"]:
            return _bg_state["tracks"][(playlist_url, nonce)]
        if _bg_state["url"] != playlist_url or not _bg_state["ids"] or _bg_state.get("shuffle") != shuffle:
            opts = {"quiet": True, "no_warnings": True, "extract_flat": "in_playlist", "noplaylist": False, "playlistend": 50, "skip_download": True}
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(playlist_url, download=False) or {}
            entries = info.get("entries") or ([info] if info.get("id") else [])
            ids = [str(e["id"]) for e in entries if e and e.get("id") and make.VIDEO_ID.fullmatch(str(e["id"]))]
            if not ids:
                return None
            if shuffle:
                random.shuffle(ids)
            _bg_state.update(url=playlist_url, ids=ids, index=0, shuffle=shuffle, tracks={})
        vid = _bg_state["ids"][_bg_state["index"] % len(_bg_state["ids"])]
        _bg_state["index"] += 1

    bg_dir = make.WORK / "bg"
    bg_dir.mkdir(parents=True, exist_ok=True)
    meta_file = bg_dir / f"{vid}.json"
    existing = next((p for p in bg_dir.glob(f"{vid}.*") if p.is_file() and p.suffix.lower() != ".json" and not p.name.endswith(".part")), None)
    meta = {}
    if meta_file.is_file():
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            meta = {}
    if not existing or not meta.get("title"):
        opts = {
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "format": "bestaudio[ext=m4a]/bestaudio/best",
            "outtmpl": str(bg_dir / "%(id)s.%(ext)s"),
        }
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(f"https://www.youtube.com/watch?v={vid}", download=not existing) or {}
        t, a = clean_yt_meta(info, vid)
        meta = {"title": t, "artist": a}
        meta_file.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
        if not existing:
            existing = next((p for p in bg_dir.glob(f"{vid}.*") if p.is_file() and p.suffix.lower() != ".json" and not p.name.endswith(".part")), None)
    result = existing and (existing, meta.get("title", ""), meta.get("artist", ""))
    if result and nonce:
        with _bg_lock:
            _bg_state["tracks"][(playlist_url, nonce)] = result
            if len(_bg_state["tracks"]) > 20:
                _bg_state["tracks"].pop(next(iter(_bg_state["tracks"])))
    return result


def start_bg_server():
    port = int(os.environ.get("OPENSING_BG_PORT") or 0)
    if not port:
        return

    class BgHandler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def do_GET(self):
            parsed = urlparse(self.path)
            if parsed.path != "/api/bg/next":
                self.send_response(404)
                self.end_headers()
                return
            qs = parse_qs(parsed.query)
            token = (qs.get("token") or [""])[0]
            expected = AUTH.get("Authorization", "").removeprefix("Bearer ")
            if expected and token != expected:
                self.send_response(401)
                self.end_headers()
                return
            playlist_url = (qs.get("list") or [""])[0].strip()
            nonce = (qs.get("n") or [""])[0].strip()
            shuffle = (qs.get("shuffle") or ["1"])[0] != "0"
            if not playlist_url:
                self.send_response(400)
                self.end_headers()
                return
            try:
                found = next_bg_track(playlist_url, nonce, shuffle=shuffle)
            except Exception as e:
                logging.warning("Background playlist error: %s", e)
                self.send_response(502)
                self.end_headers()
                return
            if not found:
                self.send_response(404)
                self.end_headers()
                return
            path, title, artist = found
            data = path.read_bytes()
            total = len(data)
            ctype = {
                ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".webm": "audio/webm", ".ogg": "audio/ogg",
                ".wav": "audio/wav", ".flac": "audio/flac", ".aac": "audio/aac", ".opus": "audio/opus",
            }.get(path.suffix.lower(), "application/octet-stream")
            meta_headers = [("X-Bg-Title", quote(title)), ("X-Bg-Artist", quote(artist))]
            rng = self.headers.get("Range")
            if rng and rng.startswith("bytes="):
                spec = rng[6:].split(",")[0].strip()
                start_s, _, end_s = spec.partition("-")
                start = int(start_s) if start_s else 0
                end = int(end_s) if end_s else total - 1
                end = min(end, total - 1)
                if start >= total or start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{total}")
                    self.end_headers()
                    return
                chunk = data[start:end + 1]
                self.send_response(206)
                self.send_header("Content-Type", ctype)
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Range", f"bytes {start}-{end}/{total}")
                self.send_header("Content-Length", str(len(chunk)))
                for k, v in meta_headers:
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(chunk)
                return
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(total))
            for k, v in meta_headers:
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(data)

    server = ThreadingHTTPServer(("127.0.0.1", port), BgHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    start_bg_server()
    GPU = graphics_card()
    # The voice mix is its own program, so making a song can't make a voice stutter. It stops when its pipe closes.
    VOICE = subprocess.Popen([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "voice.py")],
                             stdin=subprocess.PIPE, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    print(f"Graphics card: {GPU}.", flush=True)
    logging.basicConfig(level=logging.WARNING)
    addons.load()  # optional extras (addons.py); OpenSing ships none
    make.OWN_LYRICS, library.FORMATS = addons.lyrics, addons.formats()
    addons.ready(SERVER, AUTH)
    print(f"Add-ons: {', '.join(addons.loaded) or 'none'}", flush=True)
    try:
        asyncio.run(Helper().run())
    except KeyboardInterrupt:
        pass
