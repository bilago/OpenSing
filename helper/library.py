"""The music folder: finds songs by the audio files' own tags (title, artist, album), wherever they are in the folder.

An audio file with a .cdg file of the same name next to it is a karaoke song already (MP3+G): it has "kind": "cdg".
So is a .zip that holds such a pair, which is how they are usually sold. A video file is a karaoke video, with the
words in its picture: "kind": "video".

Each file's tags are read once with ffprobe and kept in a cache file, so later searches are instant. Only new or
changed files are read again. A file with no tags falls back to its name ("Artist - Title" or "01 - Title").
Check:  python library.py --check
"""
import base64
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from make import WORK, norm

AUDIO = {".mp3", ".m4a", ".flac", ".wav", ".ogg", ".opus", ".aac", ".wma", ".aiff", ".alac"}
VIDEO = {".mp4", ".m4v", ".mov", ".mkv", ".avi", ".webm"}
DB = WORK / "library.db"
FRESH = 0  # seconds before the folder is listed again (0 = manual rescan only)
FORMATS = {}  # the helper sets this: kinds of file that add-ons can read, by extension (addons.py formats)
_lock = threading.Lock()
_scan_lock = threading.Lock()
_index = {"folder": None, "listed": 0, "total": 0, "missing": [], "refreshing": False, "off_artist": {}, "off_title": {}}


def _connect():
    DB.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DB, timeout=30)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.execute("PRAGMA temp_store=MEMORY")
    con.execute("""
        CREATE TABLE IF NOT EXISTS songs (
            path TEXT PRIMARY KEY,
            root TEXT NOT NULL,
            stamp TEXT NOT NULL,
            id TEXT NOT NULL,
            title TEXT NOT NULL,
            artist TEXT NOT NULL,
            album TEXT NOT NULL,
            duration REAL NOT NULL,
            ext TEXT NOT NULL,
            kind TEXT NOT NULL,
            brand TEXT NOT NULL DEFAULT '',
            words TEXT NOT NULL,
            sort_artist TEXT NOT NULL,
            sort_title TEXT NOT NULL,
            active INTEGER NOT NULL DEFAULT 1
        )
    """)
    try:
        con.execute("ALTER TABLE songs ADD COLUMN brand TEXT NOT NULL DEFAULT ''")
    except sqlite3.OperationalError:
        pass
    con.execute("CREATE INDEX IF NOT EXISTS idx_songs_id ON songs(active, id)")
    con.execute("CREATE INDEX IF NOT EXISTS idx_songs_artist ON songs(active, sort_artist, sort_title)")
    con.execute("CREATE INDEX IF NOT EXISTS idx_songs_title ON songs(active, sort_title, sort_artist)")
    con.execute("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)")
    con.execute("CREATE VIRTUAL TABLE IF NOT EXISTS songs_fts USING fts5(words, content='songs', content_rowid='rowid', tokenize='unicode61')")
    return con


def zipped(path):
    """The audio file and the .cdg file inside a karaoke .zip, as their names in it, or None."""
    try:
        with zipfile.ZipFile(path) as z:
            names = [i.filename for i in z.infolist() if not i.is_dir()]
    except (OSError, zipfile.BadZipFile):
        return None
    audio = [x for x in names if Path(x).suffix.lower() in AUDIO]
    disc = [x for x in names if x.lower().endswith(".cdg")]
    return (audio[0], disc[0]) if len(audio) == 1 and len(disc) == 1 else None


def pair(path, folder=None):
    """A karaoke song's audio file and .cdg file, or None if path isn't one. A .zip's pair is unpacked into folder;
    without a folder, this only says whether there is one."""
    if path.suffix.lower() == ".zip":
        inside = zipped(path)
        if not inside or not folder:
            return inside
        with zipfile.ZipFile(path) as z:  # under our own names: a name in a zip may point outside the folder
            out = [folder / ("disc" + Path(inside[0]).suffix.lower()), folder / "disc.cdg"]
            for name, to in zip(inside, out):
                to.write_bytes(z.read(name))
        return tuple(out)
    disc = next((p for p in (path.with_suffix(".cdg"), path.with_suffix(".CDG")) if p.is_file()), None)
    return (path, disc) if disc else None


def song_id(path):
    """11 characters, like the other song IDs. It starts with f, so it's clearly a file."""
    return "f" + base64.urlsafe_b64encode(hashlib.sha1(str(path).lower().encode()).digest()).decode()[:10]


def read_tags(path):
    kind = FORMATS.get(path.suffix.lower())
    if kind:  # an add-on's kind of file: what the add-on says about it, over the file's name
        tags = {**named(path.stem, ""), "album": "", "duration": 0}
        try:
            said = kind["about"](path) if kind["about"] else None
        except Exception:  # the add-on can't say: the file's name will do
            said = None
        for key in ("title", "artist", "duration"):
            if said and said.get(key):
                tags[key] = round(float(said[key]), 1) if key == "duration" else str(said[key])
        return tags
    if path.suffix.lower() == ".zip":  # the tags of the audio inside, under the zip's name
        with tempfile.TemporaryDirectory() as tmp:
            inside = pair(path, Path(tmp))
            tags = inside and read_tags(inside[0])
        if tags and tags["title"] == "disc":
            tags.update(named(path.stem, ""))
        if tags:
            t, a, brand = extract_brand(tags["title"], tags.get("artist", ""), path.stem)
            tags["title"], tags["artist"], tags["brand"] = t, a, brand or tags.get("brand", "")
        return tags
    try:
        out = subprocess.run(["ffprobe", "-v", "quiet", "-print_format", "json", "-show_format", str(path)],
                             capture_output=True, text=True, encoding="utf-8", timeout=20).stdout
        fmt = json.loads(out)["format"]
    except (OSError, ValueError, KeyError, subprocess.TimeoutExpired):
        return None  # not audio ffprobe can read
    tags = {k.lower(): str(v).strip() for k, v in fmt.get("tags", {}).items()}
    title, artist = tags.get("title", ""), tags.get("artist") or tags.get("album_artist", "")
    if not title:  # no tags: the file's name
        title, artist = named(path.stem, artist).values()
    elif "\ufffd" in title or "\ufffd" in artist:
        fn = named(path.stem, "")
        if "\ufffd" in title and fn["title"] and "\ufffd" not in fn["title"]:
            title = fn["title"]
        if "\ufffd" in artist and fn["artist"] and "\ufffd" not in fn["artist"]:
            artist = fn["artist"]
    title, artist, brand = extract_brand(title, artist, path.stem)
    return {"title": title, "artist": artist, "album": tags.get("album", ""), "brand": brand,
            "duration": round(float(fmt.get("duration") or 0), 1)}


KARAOKE_BRANDS = {
    "sc": "SC", "sound choice": "SC", "soundchoice": "SC",
    "sf": "SF", "sunfly": "SF", "sfkk": "SF", "sftp": "SF",
    "ams": "AMS", "all music services": "AMS",
    "cb": "CB", "cbe": "CB", "cbk": "CB", "chartbuster": "CB",
    "dk": "DK", "dkk": "DK",
    "kv": "KV", "karaoke version": "KV", "karaoke-version": "KV",
    "zm": "ZM", "zoom": "ZM", "zmp": "ZM",
    "sbi": "SBI",
    "mm": "MM", "music maestro": "MM",
    "phm": "PHM", "ps": "PHM", "pocket songs": "PHM",
    "lg": "LG", "legend": "LG",
    "thm": "THM", "top hits monthly": "THM",
    "sgb": "SGB",
    "bs": "BS", "backstage": "BS",
    "ek": "EK", "ezk": "EK", "ezh": "EK", "easy karaoke": "EK",
    "khm": "KHM", "karaoke hits monthly": "KHM",
    "mrh": "MRH", "me": "MRH", "mr entertainer": "MRH", "mr. entertainer": "MRH",
    "bh": "BH", "dc": "DC", "kf": "KF", "karafun": "KF", "sk": "SK", "sing king": "SK",
    "pt": "PT", "party tyme": "PT", "partytyme": "PT",
    "pk": "PK", "prosound": "PK", "pop hits": "PK",
    "pr": "PR", "priddis": "PR",
    "ry": "RY", "royalty": "RY",
    "stw": "STW", "str": "STW", "stingray": "STW",
    "tu": "TU", "tuneup": "TU",
    "nt": "NT", "nutech": "NT",
    "pi": "PI", "pioneer": "PI",
    "syb": "SYB", "sybersound": "SYB",
    "ask": "ASK", "as": "AS", "#z": "#Z", "all star": "ASK", "all star karaoke": "ASK",
    "hv": "HV",
    "kc": "KC", "karaoke channel": "KC",
    "lmp": "LMP",
    "mg": "MG", "megahits": "MG",
    "sfl": "SFL",
    "tt": "TT", "top tunes": "TT",
    "us": "US", "us karaoke": "US",
    "nstar": "NSTAR", "s star": "SSTAR", "disney": "DISNEY", "rok box": "ROKBOX",
    "singers c": "SC", "singer's c": "SC", "singer choice": "SC", "singc": "SC", "sc karaoke jingle": "SC", "sc karaoke jing": "SC",
    "myfanwy": "MYFANWY", "silver saddle": "SS", "hector": "HECTOR", "extreme": "EXTREME",
    "trakrite": "TRAKRITE", "australian": "AUSTRALIAN", "austrailian": "AUSTRALIAN",
    "homestar": "HOMESTAR", "care bears": "CAREBEARS", "100 hits": "100HITS", "100 hit": "100HITS", "digitrax": "DIGITRAX",
    "madacy": "MADACY", "capitol": "CAPITOL", "funtime": "FUNTIME", "stellar": "STELLAR",
    "kantare": "KANTARE", "carol": "CAROL", "caves": "CAVES", "uk mega": "UKMEGA",
    "a sing": "ASING", "amari sing": "AMARISING", "songf": "SONGF", "rox box": "ROKBOX", "dkc": "DKC",
    "mm spanish": "MM", "avf cantare spanish": "AVF", "multi spanish": "SPANISH", "vs": "VS",
}


KARAOKE_LANGUAGES = {
    "swedish", "danish", "spanish", "french", "german", "italian", "portuguese", "dutch",
    "norwegian", "finnish", "polish", "russian", "japanese", "korean", "chinese", "thai",
    "tagalog", "english", "greek", "arabic", "turkish", "hindi", "vietnamese", "irish",
    "maltese", "jewish", "celtic", "hebrew", "hewbrew", "scottish", "netherlands", "maori", "traditional",
}


def _match_brand(text):
    s = re.sub(r"\s+", " ", str(text or "")).strip().lower().lstrip("#")
    m_k = re.match(r"^(.+?)\s*(?:(?<= )\s*(?:k|ka|kar\w*)|karaoke)$", s)
    if not m_k:
        m_k = re.match(r"^(.+?)\s+(?:k|ka|kar\w*)$", s)
    s_no_k = m_k.group(1).strip() if m_k else s
    s_no_num = re.sub(r"[\s_-]*\d.*$", "", s_no_k).strip()
    known = KARAOKE_BRANDS.get(s) or KARAOKE_BRANDS.get("#" + s) or KARAOKE_BRANDS.get(s_no_k) or KARAOKE_BRANDS.get("#" + s_no_k) or KARAOKE_BRANDS.get(s_no_num)
    if known:
        return known
    if m_k:
        if s_no_k in KARAOKE_LANGUAGES:
            return "HEBREW" if s_no_k == "hewbrew" else s_no_k.upper()
        if re.fullmatch(r"[a-z0-9#]{1,4}", s_no_k):
            return s_no_k.upper()
    return ""


def extract_brand(title, artist="", stem=""):
    """Strip bracketed/parenthesized karaoke brand tags from title/artist and detect disc-code prefixes."""
    brand = ""

    def strip_brackets(val):
        nonlocal brand
        out = str(val or "")
        for _ in range(2):
            nxt = re.sub(r"\s*(?:\[+([^\[\]]+?)(?:\]+|$)|\(\s*([^)]+?)\s*\))\s*", repl_group, out)
            if nxt == out:
                break
            out = nxt
        return re.sub(r"\s+", " ", out).strip(" -")

    def repl_group(m):
        nonlocal brand
        inner = m.group(1) if m.group(1) is not None else m.group(2)
        if re.fullmatch(r"#?(?:karaoke|karoke|ka|kar\w*)(?:\s+(?:with\s+)?lyrics|\s+version|\s+instrumental)?|with\s+lyrics", inner.strip(), re.I) and (m.group(0).endswith(("]", ")")) or inner.strip().lower().lstrip("#").startswith(("kar", "ka"))):
            return " "
        b = _match_brand(inner)
        if b:
            if not brand:
                brand = b
            return " "
        return m.group(0)

    clean_title = strip_brackets(title) or str(title or "").strip()
    clean_artist = strip_brackets(artist)
    artist_brand = _match_brand(clean_artist)
    if artist_brand:
        if not brand:
            brand = artist_brand
        clean_artist = ""
        if " - " in clean_title:
            parsed = named(clean_title, "")
            clean_title, clean_artist = parsed["title"], parsed["artist"]
    if not brand and stem:
        strip_brackets(stem)
        if brand:
            clean_title = re.sub(r"\s*\[[^\]]*$", "", clean_title).strip(" -") or clean_title
            clean_artist = re.sub(r"\s*\[[^\]]*$", "", clean_artist).strip(" -")
        if not brand:
            m = re.match(r"^([A-Za-z]{2,4})\d[\d-]*\w*\s+-\s+", str(stem).strip())
            if m:
                brand = KARAOKE_BRANDS.get(m.group(1).lower(), "")
    return clean_title, clean_artist, brand


def named(stem, artist):
    """Title and artist from a file's name: "Artist - Title", "01 - Title", or a karaoke disc's
    "ZM04921 - Artist - Title"."""
    name = re.sub(r"^\d+\s*[-._]\s*", "", stem).strip()
    if name.count(" - ") >= 2:
        name = re.sub(r"^[A-Za-z]{1,6}[\d-]{2,}\w*\s+-\s+", "", name)  # the disc's number
    artist_part, sep, title_part = name.partition(" - ")
    return {"title": title_part, "artist": artist or artist_part} if sep else {"title": name, "artist": artist}


def split_folders(folder):
    """The music folders, one per line, as the party keeps them (src/index.js): only a newline ends a line, a
    path too long to be one is left out, and so is any folder past the 20th."""
    if isinstance(folder, (list, tuple)):
        dirs = [str(f).strip() for f in folder]
    else:
        dirs = [line.strip() for line in str(folder or "").split("\n")]
    return list(dict.fromkeys(d for d in dirs if d and len(d) <= 400))[:20]


def missing(folder):
    """The music folders that can't be found: unplugged, moved, or from another computer, or gone while being listed."""
    dirs = split_folders(folder)
    if _index["folder"] == "\n".join(dirs):
        return _index["missing"]
    return [d for d in dirs if not Path(d).is_dir()]


def _letter_offsets(con, col):
    counts = dict(con.execute(
        f"SELECT upper(substr({col}, 1, 1)) AS ch, COUNT(*) FROM songs WHERE active = 1 GROUP BY ch"
    ).fetchall())
    total = sum(counts.values())
    offsets = {}
    pos = 0
    for ch, n in sorted(counts.items()):
        if len(ch) == 1 and ch.isalpha():
            offsets[ch] = pos
        pos += n
    last = max(0, total - 1)
    for code in range(ord("Z"), ord("A") - 1, -1):
        ch = chr(code)
        if ch in offsets:
            last = offsets[ch]
        else:
            offsets[ch] = last
    return total, offsets


def _walk_dir(root):
    """Fast iterative os.scandir walk yielding (Path, normcase_key, stamp, has_cdg_sibling)."""
    exts = AUDIO | VIDEO | {".zip"} | set(FORMATS)
    stack = [root]
    while stack:
        cur = stack.pop()
        entries = []
        cdg_stems = set()
        with os.scandir(cur) as it:
            for e in it:
                try:
                    if e.is_dir(follow_symlinks=False):
                        stack.append(e.path)
                    elif e.is_file(follow_symlinks=False):
                        name = e.name
                        dot = name.rfind(".")
                        if dot < 0:
                            continue
                        ext = name[dot:].lower()
                        if ext == ".cdg":
                            cdg_stems.add(name[:dot].lower())
                        elif ext in exts:
                            entries.append((e, ext, name[:dot].lower()))
                except OSError:
                    continue
        for e, ext, stem_low in entries:
            try:
                st = e.stat(follow_symlinks=False)
                yield Path(e.path), os.path.normcase(os.path.abspath(e.path)), f"{st.st_mtime_ns}:{st.st_size}", (stem_low in cdg_stems)
            except OSError:
                continue


def _index_entry(item):
    p, root, stamp, has_cdg = item
    tags = read_tags(p)
    if not tags:
        return None
    ext_low = p.suffix.lower()
    kind = FORMATS[ext_low]["name"] if ext_low in FORMATS else "video" if ext_low in VIDEO else "cdg" if (has_cdg or (ext_low == ".zip" and zipped(p))) else "audio"
    title = tags["title"]
    artist = tags["artist"]
    album = tags.get("album", "")
    brand = tags.get("brand", "")
    nt, na = norm(title), norm(artist)
    return (
        str(p), root, stamp, song_id(p), title, artist, album, float(tags.get("duration") or 0),
        p.suffix.lstrip(".").upper(), kind, brand, norm(" ".join((title, artist, album, brand))),
        na or nt, nt, 1,
    )


def _scan(dirs, key, progress=None):
    with _scan_lock:
        gone, seen, items, present_roots = [], set(), [], []
        last_tick = 0.0
        def report(step, done=0, total=0, force=False):
            nonlocal last_tick
            if not progress:
                return
            now = time.monotonic()
            if force or now - last_tick >= 0.35:
                last_tick = now
                progress(step, done, total)

        for d in dirs:
            mine = []
            report(f"Finding files in {Path(d).name or d}", force=True)
            try:
                if not os.path.isdir(d):
                    raise FileNotFoundError(d)
                for p, real, st, has_cdg in _walk_dir(d):
                    if real not in seen:
                        seen.add(real)
                        mine.append((p, d, st, has_cdg))
                        if len(items) + len(mine) % 500 == 0 or time.monotonic() - last_tick >= 0.35:
                            report(f"Finding files ({len(items) + len(mine):,} found)")
            except OSError:
                gone.append(d)
                continue
            present_roots.append(d)
            items.extend(mine)
        if len(gone) == len(dirs):
            raise FileNotFoundError(f"No such folder: {key}")

        report(f"Checking {len(items):,} files for changes", force=True)
        with _connect() as con:
            existing = dict(con.execute("SELECT path, stamp FROM songs").fetchall())
            active_paths = set()
            to_read = []
            for p, root, st, has_cdg in items:
                sp = str(p)
                active_paths.add(sp)
                if existing.get(sp) != st:
                    to_read.append((p, root, st, has_cdg))

            rows = []
            if to_read:
                total_read = len(to_read)
                report(f"Reading tags (0 / {total_read:,})", 0, total_read, force=True)
                with ThreadPoolExecutor(8) as pool:
                    for done_idx, row in enumerate(pool.map(_index_entry, to_read), 1):
                        if row:
                            rows.append(row)
                        if done_idx == total_read or time.monotonic() - last_tick >= 0.35:
                            report(f"Reading tags ({done_idx:,} / {total_read:,})", done_idx, total_read, force=(done_idx == total_read))

            removed = [sp for sp in existing if sp not in active_paths and any(Path(sp).is_relative_to(r) for r in present_roots)]
            # Keep tags for temporarily missing folders (gone), but mark them inactive for queries.
            gone_set = [sp for sp in existing if sp not in active_paths and any(Path(sp).is_relative_to(g) for g in gone)]
            other_dead = [sp for sp in existing if sp not in active_paths and sp not in removed and sp not in gone_set]

            changed = bool(rows or removed or other_dead)
            report("Updating search index", len(to_read), len(to_read), force=True)
            con.execute("BEGIN")
            if rows:
                con.executemany(
                    "INSERT OR REPLACE INTO songs (path, root, stamp, id, title, artist, album, duration, ext, kind, brand, words, sort_artist, sort_title, active) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    rows,
                )
            for chunk_start in range(0, len(removed) + len(other_dead), 500):
                batch = (removed + other_dead)[chunk_start:chunk_start + 500]
                con.execute(f"DELETE FROM songs WHERE path IN ({','.join('?' * len(batch))})", batch)
            if gone_set:
                for chunk_start in range(0, len(gone_set), 500):
                    batch = gone_set[chunk_start:chunk_start + 500]
                    con.execute(f"UPDATE songs SET active = 0 WHERE path IN ({','.join('?' * len(batch))})", batch)
            if active_paths:
                con.execute("UPDATE songs SET active = 1 WHERE active = 0 AND path NOT IN ({})".format(",".join("?" * len(gone_set))) if gone_set else "UPDATE songs SET active = 1 WHERE active = 0", gone_set)
            if changed or gone_set:
                con.execute("INSERT INTO songs_fts(songs_fts) VALUES('rebuild')")
            now = time.time()
            con.executemany("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", [("folder", key), ("listed", str(now))])
            con.commit()

            added_count = sum(1 for r in rows if r[0] not in existing)
            removed_count = len(removed) + len(other_dead)
            total, off_artist = _letter_offsets(con, "sort_artist")
            _, off_title = _letter_offsets(con, "sort_title")
            return total, gone, {"off_artist": off_artist, "off_title": off_title, "added": added_count, "removed": removed_count}


def _bg_refresh(dirs, key):
    try:
        total, gone, book = _scan(dirs, key)
        with _lock:
            if _index["folder"] == key:
                _index.update(listed=time.time(), total=total, missing=gone, **book)
    except Exception:
        pass
    finally:
        with _lock:
            _index["refreshing"] = False


def _ensure_index(folder, fresh=FRESH):
    dirs = split_folders(folder)
    key = "\n".join(dirs)
    with _lock:
        if _index["folder"] == key:
            if fresh and fresh > 0 and time.time() - _index["listed"] >= fresh and not _index["refreshing"]:
                _index["refreshing"] = True
                threading.Thread(target=_bg_refresh, args=(dirs, key), daemon=True).start()
            return
    with _connect() as con:
        meta = dict(con.execute("SELECT k, v FROM meta").fetchall())
        if meta.get("folder") == key:
            total, off_artist = _letter_offsets(con, "sort_artist")
            _, off_title = _letter_offsets(con, "sort_title")
            listed = float(meta.get("listed") or 0)
            gone = [d for d in dirs if not os.path.isdir(d)]
            with _lock:
                _index.update(folder=key, listed=listed, total=total, missing=gone, refreshing=False, off_artist=off_artist, off_title=off_title)
                if fresh and fresh > 0 and time.time() - listed >= fresh and not _index["refreshing"]:
                    _index["refreshing"] = True
                    threading.Thread(target=_bg_refresh, args=(dirs, key), daemon=True).start()
            return
    total, gone, book = _scan(dirs, key)
    with _lock:
        _index.update(folder=key, listed=time.time(), total=total, missing=gone, refreshing=False, **book)


def songs(folder, fresh=FRESH):
    """Every active song across the configured folder(s). Serves cached SQLite index and refreshes in background."""
    _ensure_index(folder, fresh=fresh)
    with _connect() as con:
        rows = con.execute("SELECT id, path, title, artist, album, duration, ext, kind, brand, words FROM songs WHERE active = 1 ORDER BY path").fetchall()
    return [{"id": r[0], "path": r[1], "title": r[2], "artist": r[3], "album": r[4], "duration": r[5], "ext": r[6], "kind": r[7], "brand": r[8], "words": r[9]} for r in rows]


def rescan(folder, progress=None):
    """Force an immediate rescan of the configured folder(s) and return the number of songs found."""
    dirs = split_folders(folder)
    key = "\n".join(dirs)
    total, gone, book = _scan(dirs, key, progress=progress)
    with _lock:
        _index.update(folder=key, listed=time.time(), total=total, missing=gone, refreshing=False, **book)
    return total


def _public(s):
    return {k: s[k] for k in ("id", "title", "artist", "duration", "kind", "ext", "brand") if s.get(k) not in (None, "")}


def search(folder, query, limit=20, fresh=FRESH):
    """Songs whose title, artist or album has every word of the query. Title matches first."""
    words = norm(query).split()
    if not words or not folder:
        return []
    _ensure_index(folder, fresh=fresh)
    fts_query = " ".join(f'"{w}"*' for w in words)
    with _connect() as con:
        rows = con.execute(
            "SELECT s.id, s.title, s.artist, s.duration, s.kind, s.ext, s.brand, s.sort_title, s.sort_artist "
            "FROM songs_fts f JOIN songs s ON s.rowid = f.rowid "
            "WHERE f.words MATCH ? AND s.active = 1 LIMIT ?",
            (fts_query, max(limit * 10, 200)),
        ).fetchall()
    hits = [{"id": r[0], "title": r[1], "artist": r[2], "duration": r[3], "kind": r[4], "ext": r[5], "brand": r[6], "sort_title": r[7], "sort_artist": r[8]} for r in rows]
    hits.sort(key=lambda s: (not all(w in s["sort_title"] for w in words), s["sort_artist"], s["sort_title"]))
    return [_public(s) for s in hits[:limit]]


def browse(folder, letter="", page=None, sort="artist", limit=50, fresh=FRESH, q=""):
    """Paginated karaoke-book view backed by SQLite index, with optional title/artist/tag filter."""
    if not folder:
        return {"total": 0, "page": 0, "pages": 1, "anchor": 0, "sort": "artist", "items": []}
    _ensure_index(folder, fresh=fresh)
    mode = sort if sort in ("artist", "title") else "artist"
    col = "sort_title" if mode == "title" else "sort_artist"
    order = "sort_title, sort_artist" if mode == "title" else "sort_artist, sort_title"
    words = norm(q).split()
    let = str(letter or "").strip().upper()
    if words:
        fts_query = " ".join(f'"{w}"*' for w in words)
        if len(words) == 1 and words[0] in ("cdg", "video", "audio"):
            where = "s.active = 1 AND (s.kind = ? OR s.rowid IN (SELECT rowid FROM songs_fts WHERE words MATCH ?))"
            params = (words[0], fts_query)
        else:
            where = "s.active = 1 AND s.rowid IN (SELECT rowid FROM songs_fts WHERE words MATCH ?)"
            params = (fts_query,)
        with _connect() as con:
            total = con.execute(f"SELECT COUNT(*) FROM songs s WHERE {where}", params).fetchone()[0]
            pages = max(1, (total + limit - 1) // limit)
            anchor = 0
            if page is None:
                offset = con.execute(
                    f"SELECT COUNT(*) FROM songs s WHERE {where} AND upper(substr(s.{col}, 1, 1)) < ?",
                    (*params, let),
                ).fetchone()[0] if len(let) == 1 and let.isalpha() else 0
                pg = min(offset // limit, pages - 1)
                anchor = max(0, offset - pg * limit)
            else:
                pg = max(0, min(int(page), pages - 1))
            rows = con.execute(
                f"SELECT s.id, s.title, s.artist, s.duration, s.kind, s.ext, s.brand FROM songs s WHERE {where} ORDER BY {order} LIMIT ? OFFSET ?",
                (*params, limit, pg * limit),
            ).fetchall()
    else:
        with _lock:
            total = _index["total"]
            offsets = _index["off_title"] if mode == "title" else _index["off_artist"]
        pages = max(1, (total + limit - 1) // limit)
        anchor = 0
        if page is None:
            offset = offsets.get(let, 0) if len(let) == 1 and let.isalpha() else 0
            pg = min(offset // limit, pages - 1)
            anchor = max(0, offset - pg * limit)
        else:
            pg = max(0, min(int(page), pages - 1))
        with _connect() as con:
            rows = con.execute(
                f"SELECT id, title, artist, duration, kind, ext, brand FROM songs WHERE active = 1 ORDER BY {order} LIMIT ? OFFSET ?",
                (limit, pg * limit),
            ).fetchall()
    items = [_public({"id": r[0], "title": r[1], "artist": r[2], "duration": r[3], "kind": r[4], "ext": r[5], "brand": r[6]}) for r in rows]
    return {"total": total, "page": pg, "pages": pages, "anchor": anchor, "sort": mode, "items": items}


def path_of(folder, song):
    """The file for a song ID from search, or None."""
    if not folder or not str(song).startswith("f"):
        return None
    _ensure_index(folder)
    with _connect() as con:
        row = con.execute("SELECT path FROM songs WHERE active = 1 AND id = ? LIMIT 1", (song,)).fetchone()
    return Path(row[0]) if row else None


def brand_of(folder, song):
    """The detected karaoke brand tag for a song ID from search, or ''."""
    if not folder or not str(song).startswith("f"):
        return ""
    _ensure_index(folder)
    with _connect() as con:
        row = con.execute("SELECT brand FROM songs WHERE active = 1 AND id = ? LIMIT 1", (song,)).fetchone()
    return row[0] if row else ""


def edit(song, title, artist=""):
    """Update a library song's title and artist in library.db and its FTS/sort indexes."""
    if not song or not str(song).startswith("f") or not title:
        return 0
    nt, na = norm(title), norm(artist)
    with _scan_lock:
        with _connect() as con:
            rows = con.execute("SELECT rowid, album, brand, words FROM songs WHERE id = ?", (song,)).fetchall()
            if not rows:
                return 0
            con.execute("BEGIN")
            for rowid, album, brand, old_words in rows:
                new_words = norm(" ".join((title, artist, album, brand)))
                con.execute("INSERT INTO songs_fts(songs_fts, rowid, words) VALUES('delete', ?, ?)", (rowid, old_words))
                con.execute(
                    "UPDATE songs SET title = ?, artist = ?, words = ?, sort_artist = ?, sort_title = ? WHERE rowid = ?",
                    (title, artist, new_words, na or nt, nt, rowid),
                )
                con.execute("INSERT INTO songs_fts(rowid, words) VALUES(?, ?)", (rowid, new_words))
            _, off_artist = _letter_offsets(con, "sort_artist")
            _, off_title = _letter_offsets(con, "sort_title")
            con.commit()
    with _lock:
        _index.update(off_artist=off_artist, off_title=off_title)
    return len(rows)


def check():
    import shutil
    import tempfile
    from make import ffmpeg
    global DB
    tmp = Path(tempfile.mkdtemp())
    try:
        DB = tmp / "library.db"
        music = tmp / "music"
        (music / "Some Folder").mkdir(parents=True)
        tagged = music / "Some Folder" / "track1.mp3"
        ffmpeg("-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", 2, "-metadata", "title=Enter Sandman",
               "-metadata", "artist=Metallica", "-metadata", "album=Metallica", tagged)
        ffmpeg("-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", 1, music / "03 - Zombie.mp3")
        (music / "notes.txt").write_text("not audio")
        ffmpeg("-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", 1, music / "Abba - Waterloo.mp3")
        (music / "Abba - Waterloo.cdg").write_bytes(bytes(24))
        with zipfile.ZipFile(music / "SF123-04 - Queen - Bohemian Rhapsody.zip", "w") as z:
            z.write(music / "Abba - Waterloo.mp3", "track.mp3")
            z.writestr("track.cdg", bytes(24))
        with zipfile.ZipFile(music / "photos.zip", "w") as z:
            z.writestr("a.txt", "x")
        # Found by its tags, not by its folder or file name.
        assert [s["title"] for s in search(str(music), "metallica")] == ["Enter Sandman"]
        assert search(str(music), "sandm")[0]["artist"] == "Metallica", "a word can be typed in part"
        assert search(str(music), "some folder") == [] and search(str(music), "track1") == [], "names don't count when there are tags"
        # No tags: the file's name, without the track number.
        assert search(str(music), "zombie")[0]["title"] == "Zombie"
        # A .cdg next to it makes it a karaoke song.
        assert search(str(music), "waterloo")[0]["kind"] == "cdg" and search(str(music), "zombie")[0]["kind"] == "audio"
        # A zipped pair too, named from the zip when the audio has no tags. Any other zip is left out.
        queen = search(str(music), "bohemian")[0]
        assert (queen["artist"], queen["title"], queen["kind"]) == ("Queen", "Bohemian Rhapsody", "cdg") and search(str(music), "photos") == []
        unpacked = pair(path_of(str(music), queen["id"]), tmp)
        assert [p.name for p in unpacked] == ["disc.mp3", "disc.cdg"] and unpacked[1].read_bytes() == bytes(24)
        assert named("Blink182 - Dammit", "") == {"title": "Dammit", "artist": "Blink182"}, "a band with a number is not a disc number"
        hit = search(str(music), "enter sandman")[0]
        assert len(hit["id"]) == 11 and path_of(str(music), hit["id"]) == tagged
        assert DB.exists(), "tags are cached"
        try:
            search(str(tmp / "gone"), "zombie")
            raise AssertionError("a missing folder must not look like an empty one")
        except FileNotFoundError:
            pass
        both = f"{music}\n{tmp / 'gone'}"
        assert search(both, "zombie")[0]["title"] == "Zombie" and missing(both) == [str(tmp / "gone")]
        assert len(search(f"{music}\n{music / 'Some Folder'}", "metallica")) == 1
        assert edit(hit["id"], "Sandman Edited", "New Band") == 1
        assert search(str(music), "enter sandman") == []
        edited = search(str(music), "sandman edited")[0]
        assert (edited["title"], edited["artist"]) == ("Sandman Edited", "New Band")
        assert split_folders("a\u2028b\r\nc\n" + "x" * 401 + "".join(f"\n{i}" for i in range(30))) == ["a\u2028b", "c"] + [str(i) for i in range(18)]
        print("All library checks passed")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__" and "--check" in sys.argv:
    sys.stdout.reconfigure(encoding="utf-8")
    check()
