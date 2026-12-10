"""YouTube source: an OpenSing add-on for submitting YouTube links and searching YouTube."""
import re
from pathlib import Path

YT_URL_RE = re.compile(
    r"(?:https?://)?(?:(?:www|m|music)\.)?"
    r"(?:youtube\.com/(?:watch\?(?:[^#\s]*&)?v=|shorts/|embed/|live/)|youtu\.be/)"
    r"([\w-]{11})",
    re.IGNORECASE,
)
ID_RE = re.compile(r"^[\w-]{11}$")


def extract_id(text):
    """Return the 11-character YouTube video ID from a URL, or None."""
    m = YT_URL_RE.search(str(text or "").strip())
    return m.group(1) if m else None


def _yt_dlp(opensing):
    try:
        import yt_dlp
        return yt_dlp
    except ImportError as exc:
        raise opensing.Problem("yt-dlp isn't installed in OpenSing's helper yet.") from exc


_YT_NOISE = re.compile(
    r"\s*[\(\[](?:official\s*(?:music\s*|lyric\s*|hd\s*|4k\s*)?(?:video|audio)|"
    r"lyrics?(?:\s*video)?|with\s*lyrics|audio(?:\s*only)?|visualizer|"
    r"karaoke(?:\s*version)?|remastered(?:\s*\d{4})?|hd|4k|hq|explicit|clean)[\)\]]",
    re.IGNORECASE,
)


def _clean_meta(info):
    track = str(info.get("track") or "").strip()
    artist = str(info.get("artist") or info.get("creator") or "").strip()
    if track:
        title = _YT_NOISE.sub("", track).strip() or track
    else:
        raw = str(info.get("title") or "Untitled").strip()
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
    duration = float(info.get("duration") or 0)
    return {
        "title": title[:150],
        "artist": artist[:100],
        "album": str(info.get("album") or "")[:100],
        "duration": duration,
    }


def setup(opensing):
    def details(song_id):
        if not ID_RE.fullmatch(str(song_id or "")):
            raise opensing.Problem("That doesn't look like a valid YouTube video ID.")
        yt_dlp = _yt_dlp(opensing)
        opts = {"quiet": True, "no_warnings": True, "skip_download": True, "noplaylist": True}
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(f"https://www.youtube.com/watch?v={song_id}", download=False)
        except Exception as exc:
            raise opensing.Problem(f"Couldn't read that YouTube video: {exc}") from exc
        if not info:
            raise opensing.Problem("No information returned for that YouTube video.")
        return _clean_meta(info)

    def search(text):
        query = str(text or "").strip()
        if len(query) < 2:
            return []
        vid = extract_id(query)
        if vid:
            meta = details(vid)
            return [{"id": vid, "title": meta["title"], "artist": meta["artist"], "duration": meta["duration"]}]
        yt_dlp = _yt_dlp(opensing)
        opts = {"quiet": True, "no_warnings": True, "skip_download": True, "extract_flat": True, "noplaylist": True}
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                data = ydl.extract_info(f"ytsearch5:{query}", download=False)
        except Exception as exc:
            raise opensing.Problem(f"YouTube search failed: {exc}") from exc
        entries = (data or {}).get("entries") or []
        results = []
        for entry in entries:
            eid = str(entry.get("id") or "")
            if not ID_RE.fullmatch(eid):
                continue
            meta = _clean_meta(entry)
            results.append({"id": eid, "title": meta["title"], "artist": meta["artist"], "duration": meta["duration"]})
        return results

    def get(song_id, folder):
        if not ID_RE.fullmatch(str(song_id or "")):
            raise opensing.Problem("That doesn't look like a valid YouTube video ID.")
        yt_dlp = _yt_dlp(opensing)
        out_dir = Path(folder)
        out_dir.mkdir(parents=True, exist_ok=True)
        probe_opts = {"quiet": True, "no_warnings": True, "skip_download": True, "noplaylist": True}
        is_karaoke = False
        try:
            with yt_dlp.YoutubeDL(probe_opts) as ydl:
                probe = ydl.extract_info(f"https://www.youtube.com/watch?v={song_id}", download=False) or {}
                haystack = f"{probe.get('title', '')} {probe.get('channel', '')} {probe.get('uploader', '')}"
                is_karaoke = bool(re.search(r"\bkaraoke\b", haystack, re.IGNORECASE))
        except Exception:
            pass
        opts = {
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "format": (
                "bestvideo[vcodec^=avc1][ext=mp4]+bestaudio[ext=m4a]/best[vcodec^=avc1][ext=mp4]/best[ext=mp4]"
                if is_karaoke else "bestaudio/best"
            ),
            **({"merge_output_format": "mp4"} if is_karaoke else {}),
            "outtmpl": str(out_dir / "%(id)s.%(ext)s"),
        }
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                ydl.extract_info(f"https://www.youtube.com/watch?v={song_id}", download=True)
        except Exception as exc:
            raise opensing.Problem(f"Couldn't download that YouTube video: {exc}") from exc
        files = [p for p in out_dir.iterdir() if p.is_file() and not p.name.endswith(".part")]
        if not files:
            raise opensing.Problem("YouTube download finished without an audio file.")
        return files[0], ({"video": True} if is_karaoke else None)

    opensing.source(search=search, get=get, details=details)
