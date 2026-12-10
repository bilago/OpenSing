"""Turns a song into a karaoke song: audio -> vocals split off -> every word timed.

Run on one song:   python make.py VIDEO_ID   (needs the external search add-on, banana.py)
Run the checks:    python make.py --check
"""
import argparse
import functools
import json
import logging
import os
import re
import statistics
import subprocess
import sys
import time
import unicodedata
from pathlib import Path

HERE = Path(__file__).parent
# Songs being made, the models and temporary files. Installed, in the user's app data folder (runtime-paths.mjs), so
# an update or uninstall leaves them; otherwise here.
DATA = Path(os.environ["OPENSING_DATA"]) / "helper" if os.environ.get("OPENSING_DATA") else HERE
WORK = DATA / "work"
MODELS = DATA / "models"
TMP = DATA / ".tmp"
# Which generation of song making this is. Raise it when songs made now are worth more than the ones made before (a
# better model, a backing-vocals track, better timing): songs with a lower number, or none, are then shown as made the
# old way, with Make again beside them. 1: the first releases. 2: since 0.2, with the backing-vocals track.
MAKER = 2
KARAOKE = "mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt"  # takes out the lead, keeps backing vocals
VOCALS = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"  # takes out every voice
OVERLAP = 4  # higher overlap gives cleaner vocal separation (4 is the karaoke model's native setting)
VOICEPRINT = (  # tells two singers apart (WeSpeaker ResNet34, CC BY 4.0): fixed version, SHA-256
    "https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34-LM/resolve/"
    "f0c48c298fd835726c27956a5d617bad7115627e/voxceleb_resnet34_LM.onnx",
    "7bb2f06e9df17cdf1ef14ee8a15ab08ed28e8d0ef5054ee135741560df2ec068")
# Finds where two people sing together. It has no licence, so it's only for personal use: don't share its files or put
# them in a public app. They're downloaded, not kept with our code. One fixed version, and a SHA-256 for each file.
UNMIXX = "https://raw.githubusercontent.com/jihoojung0106/unmixx/8e750521b5942f4717656cac86a23cf0bd90dea5/"
UNMIXX_FILES = {
    "look2hear/models/unmixx_model.py": "225c7a9e2ebb63cfe42be9737fa32fe86426bf0455f04aeb7cfb947281b9403b",
    "look2hear/models/layers/activations.py": "bc3707fd81e8783007b1dfe7fd23f9cdde5fc5c087028a62e7c1415e70d3cfc1",
    "look2hear/models/layers/normalizations.py": "5d8305d3b45afde0ff635fd7ebd3fa31a92ff6047ed610a19b9090896cba73b9",
    "ckpt/best.ckpt": "edd8bd0782f85ebb8a6b26bec47808b3130d15c2ccd49c741d2ff5983cb6c359",
}
UNMIXX_RATE = 24000
MAX_SECONDS = 10 * 60
TIMING = 2  # saved with each song's lyrics. Raise it when timing improves, and the helper rechecks songs marked "check"
# Saved in each song's stats as "audio", with the models that made it. Raise it when a model or the separation changes,
# so songs made before can be offered to be made again.
AUDIO = 2
VIDEO_ID = re.compile(r"[\w-]{11}", re.ASCII)


class SongError(Exception):
    """A problem the host can understand. The text is shown on screen."""


# ---------- song details (from a banana or an uploaded file) ----------

def artists_of(info):
    """Each credited artist once, without the web addresses some tracks list as artists."""
    return list(dict.fromkeys(a for a in info.get("artists") or [info.get("artist") or ""] if a and "://" not in a))


def credits(info):
    """(artist names, main artist)"""
    artists = artists_of(info)
    return ", ".join(artists), artists[0] if artists else ""


def singers_of(info):
    """The credited artists, without those who clearly aren't another singer. Anyone else counts, because missing a
    second singer leaves their voice in the music."""
    roles = {}
    for role, people in re.findall(r"^([^:\n]+): (.+)$", info.get("description") or "", re.M):
        roles.setdefault(norm(people), []).append(role)
    names = []
    for a in artists_of(info):
        # Some tracks put every singer in one name. One act can have commas too, such as "Earth, Wind & Fire".
        names += [a] if re.search(r"&|\band\b|, the\b", a, re.I) else a.split(", ")
    singers = []
    for name in names:
        key = norm(name)
        mine = roles.get(key, [])
        studio = re.fullmatch(r"disney|.* cast", key)
        behind = singers and mine and all(re.fullmatch(r"(\w+ )?(producer|engineer)", r.strip(), re.I) for r in mine)
        again = any(f"{key} ".startswith(f"{s} ") or f"{s} ".startswith(f"{key} ") for s in singers)  # such as a short and a full name
        if key and not (studio or behind or again):
            singers.append(key)
    return singers


def is_duet(info):
    """More than one credited singer. Known before the voices are separated, unlike who sings each line."""
    return len(singers_of(info)) > 1


def lookup_duet(title, artist=""):
    """Opt-in MusicBrainz lookup to detect duets when metadata only lists one artist."""
    t = re.sub(r'["\\]', " ", str(title or "")).strip()
    if not t:
        return False
    a = re.sub(r'["\\]', " ", str(artist or "")).strip()
    try:
        import requests
        q = f'recording:"{t}"' + (f' AND artist:"{a}"' if a else "")
        r = requests.get(
            "https://musicbrainz.org/ws/2/recording/",
            params={"query": q, "fmt": "json", "limit": 3},
            headers={"User-Agent": "OpenSing/0.2.5 (https://github.com/a-streetcoder/OpenSing)"},
            timeout=4,
        )
        if r.ok:
            recs = [rec for rec in (r.json().get("recordings") or []) if int(rec.get("score") or 0) >= 85]
            if recs:
                return any(len(rec.get("artist-credit") or []) > 1 for rec in recs)
    except Exception as e:
        logging.debug("Duet lookup skipped: %s", e)
    return False


# ---------- audio ----------

def ffmpeg(*args):
    r = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", *map(str, args)], capture_output=True, text=True,
                       encoding="utf-8", errors="replace")
    if r.returncode:
        logging.error("ffmpeg: %s", r.stderr[-800:])
        raise SongError("Couldn't read that audio file")


_separator = {"name": None, "overlap": None, "sep": None}


def separate(wav, model, folder, overlap=None):
    """Writes vocals.wav in folder. The model stays loaded for the next song."""
    from audio_separator.separator import Separator
    ov = overlap if overlap in (2, 4) else OVERLAP
    if _separator["name"] != model or _separator["overlap"] != ov:
        _separator.update(name=None, overlap=None, sep=None)
        free_gpu()
        # normalization 1.0: don't change the stem's volume, because we subtract it from the song.
        sep = Separator(log_level=logging.WARNING, model_file_dir=str(MODELS), output_dir=str(folder),
                        output_format="WAV", output_single_stem="Vocals", normalization_threshold=1.0,
                        use_autocast=True,
                        mdxc_params={"segment_size": 256, "override_model_segment_size": False, "batch_size": 1,
                                     "overlap": ov, "pitch_shift": 0})
        sep.load_model(model_filename=model)
        _separator.update(name=model, overlap=ov, sep=sep)
    sep = _separator["sep"]
    sep.output_dir = str(folder)
    if sep.model_instance:
        sep.model_instance.output_dir = str(folder)
    sep.separate(str(wav), custom_output_names={"Vocals": "vocals", "vocals": "vocals"})


def gpu():
    """NVIDIA first, then Apple's GPU (Metal), then the processor."""
    import torch
    if torch.cuda.is_available():
        return "cuda"
    return "mps" if torch.backends.mps.is_available() else "cpu"


def free_gpu():
    import gc
    import torch
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    elif torch.backends.mps.is_available():
        torch.mps.empty_cache()


def split(wav, folder, progress, overlap=None, two_pass=False):
    """Writes backing.wav (only music), lead.wav (the lead singer) and bvox.wav (backing vocals: the other voices),
    which together add up to the original, and voices.wav (every voice) for timing a duet and telling its singers apart.

    It takes two models: one takes out every voice, the other only the lead."""
    import numpy as np
    import soundfile as sf
    mix, rate = sf.read(wav, dtype="float32", always_2d=True)

    def stem(model, message, source=wav):
        progress(message)
        separate(source, model, folder, overlap=overlap)
        out, out_rate = sf.read(folder / "vocals.wav", dtype="float32", always_2d=True)
        if out_rate != rate:
            raise SongError("The vocal track came back at the wrong sample rate")
        if abs(len(mix) - len(out)) > rate // 10:
            raise SongError("The vocal track came back with the wrong length")
        return out

    voices = stem(VOCALS, "Separating all the voices")
    lead = stem(KARAOKE, "Separating the lead vocal")
    (folder / "vocals.wav").unlink()
    n = min(len(mix), len(voices), len(lead))
    mix, voices, lead = mix[:n], voices[:n], lead[:n]
    backing = mix - voices
    if two_pass:
        pass1 = folder / "backing_pass1.wav"
        sf.write(pass1, backing, rate, subtype="FLOAT")
        residual = stem(VOCALS, "Removing residual vocals", source=pass1)
        (folder / "vocals.wav").unlink(missing_ok=True)
        pass1.unlink(missing_ok=True)
        m = min(len(backing), len(residual))
        backing = backing[:m] - residual[:m]
        lead, voices = lead[:m], voices[:m]
        n = m
    tracks = {"backing": backing, "lead": lead, "bvox": voices - lead, "voices": voices}
    # One shared gain keeps the tracks in balance and stops clipping.
    gain = 0.98 / max(0.98, *(float(np.abs(t).max()) for t in tracks.values()))
    for name, t in tracks.items():
        sf.write(folder / f"{name}.wav", t * gain, rate, subtype="FLOAT")
    return n / rate


def singers_in_lead(lead, bvox, rate, lines, margin=6):
    """In a duet, the singer sliders turn the lead track up and down line by line. That only works if the karaoke model
    kept both singers in the lead. It's checked on each singer's own lines: their voice must be at least margin dB
    louder in the lead than in the backing vocals."""
    import numpy as np

    def db(x):
        return 20 * float(np.log10(np.sqrt(np.mean(x ** 2)) + 1e-9))

    for who in (0, 1):
        spans = [(int(l["t"] * rate), int(l["e"] * rate)) for l in lines if l.get("who") == who]
        if spans and db(np.concatenate([lead[a:b] for a, b in spans])) - db(np.concatenate([bvox[a:b] for a, b in spans])) < margin:
            return False
    return True


# ---------- finding lyrics ----------

def norm(text):
    text = unicodedata.normalize("NFKD", text).casefold()
    text = "".join(c for c in text if not unicodedata.combining(c))
    return " ".join(re.sub(r"[^\w]+", " ", text.replace("'", "").replace("’", "")).split())


def tidy(title):
    """Removes extras such as (Official Video) from a banana's title, but keeps (Live)."""
    junk = r"official|video|lyrics?|audio|hd|hq|4k|remaster(ed)?|m/?v|visuali[sz]er|explicit|clip|testo"
    title = re.sub(rf"[(\[【][^)\]】]*\b({junk})\b[^)\]】]*[)\]】]", " ", title, flags=re.I)
    return " ".join(title.split("|")[0].split())


def song_name(hit):
    """LRCLIB's song name, without the artist before or after it ("Adele - ..." or "... - Bon Jovi")."""
    name, artist = hit["trackName"].strip(), re.escape(hit["artistName"].strip())
    return re.sub(rf"^{artist}\s*[-–—:]\s*(?=\S)|(?<=\S)\s+[-–—]\s*{artist}$", "", name, flags=re.I)


def first_artist(names):
    return norm(re.split(r",|&|/| feat| ft\.? | x ", names, flags=re.I)[0])


def clean_names(title, channel, track, artist, hit, artists):
    """The song and artist to show. Anyone can edit LRCLIB, so its names are only a fallback.

    artists: the artist named in every matching LRCLIB result. They vote on which side of "A - B" is the artist.
    """
    channel = re.sub(r"( - Topic|VEVO| Official)$", "", channel).strip()
    text = tidy(title)
    if hit and norm(song_name(hit)) == norm(hit["artistName"]):
        hit = None  # the song name was also entered as the artist, so it can't help with the names
    parts = re.split(r"\s+[-–—]\s+", text, maxsplit=1)
    if track and artist:
        song, singer = tidy(track), artist
    else:
        song = singer = None
        if len(parts) == 2:
            left, right = map(first_artist, parts)
            votes = [first_artist(a) for a in artists]
            if first_artist(channel) in (left, right):
                swap = first_artist(channel) == right
            else:
                swap = votes.count(right) > votes.count(left)
            # If nobody recognises either side, it may be "Song - Live at ...", so trust the LRCLIB match instead.
            if not hit or first_artist(channel) in (left, right) or left in votes or right in votes:
                singer, song = reversed(parts) if swap else parts
        elif channel and text.casefold().startswith(channel.casefold() + " "):
            singer, song = channel, text[len(channel):]
        if not song:
            song, singer = (song_name(hit), hit["artistName"]) if hit else (text, channel)
    song = re.sub(r"\s*[(\[]from\b[^)\]]*[)\]]|\s+-\s+from\b.*$|\s+M/?V$", "", song, flags=re.I)
    song = re.sub(r"\s*\([^()A-Za-z0-9]+\)", "", song)  # the name again in another alphabet
    guest = re.search(r"\s+[(\[]?(?:ft|feat|featuring)\b\.?\s+([^()\[\]]+)[)\]]?", song, re.I)
    if guest:
        song = song[:guest.start()] + song[guest.end():]
        if norm(guest[1]) not in norm(singer):
            singer = f"{singer} ft. {guest[1].strip()}"
    song = re.sub(r"(?<=\S)\(", " (", song).replace("  (", " (")
    return song.strip() or text, singer.strip()


def latin_share(lyrics):
    """How much of the lyrics is in European letters, from 0 to 1."""
    letters = [c for c in re.sub(r"\[[^\]]*\]", "", lyrics) if c.isalpha()]
    return sum(unicodedata.name(c, "").startswith("LATIN") for c in letters) / len(letters) if letters else 0


def rank(hit, title, channel, duration):
    """How well an LRCLIB result matches a video, or None if it's a different song."""
    text = f" {norm(title)} {norm(channel)} "
    if not hit.get("trackName") or not hit.get("artistName"):
        return None
    name, artist = norm(tidy(song_name(hit))), norm(hit["artistName"])
    if name == artist and re.search(r"\s[-–—]\s", hit["trackName"]):
        return None  # a badly filled-in entry with "Song - Artist" in both fields
    if not name or not artist or f" {name} " not in text or hit.get("instrumental"):
        return None
    squashed = text.replace(" ", "")
    first = first_artist(hit["artistName"])
    known = artist.replace(" ", "") in squashed or (first and first.replace(" ", "") in squashed)
    if not known or not (hit.get("syncedLyrics") or hit.get("plainLyrics")):
        return None
    latin = latin_share(hit.get("syncedLyrics") or hit["plainLyrics"])
    if latin < 0.8:
        return None  # e.g. Gangnam Style in Korean: use a version people can read and sing
    # Timed lyrics within 2 seconds of our length come first, because they're most likely for this recording.
    # Then longer names ("Song (Live)" beats "Song" for a live upload), European letters, timed lyrics and length.
    timed, gap = bool(hit.get("syncedLyrics")), abs((hit.get("duration") or 0) - duration)
    return (timed and gap <= 2, len(name), latin == 1, timed, -gap)


def ask_lrclib(path, **params):
    """Asks LRCLIB. Returns its answer, or an empty list if it has no such song."""
    import requests
    for attempt in range(2):
        try:
            r = requests.get(f"https://lrclib.net/api/{path}", params=params, timeout=20,
                             headers={"User-Agent": "karaoke-helper/0.1"})
            if r.status_code == 404:
                return []
            if r.status_code >= 500 and attempt == 0:
                time.sleep(1.5)
                continue
            r.raise_for_status()
            return r.json()
        except (requests.RequestException, ValueError) as e:
            if attempt == 0:
                time.sleep(1.5)
                continue
            logging.warning("LRCLIB: %s", e)
            # Don't save a song without lyrics just because the lyrics site was down.
            raise SongError("The lyrics site isn't responding. Try again in a few minutes") from e


def exact_lyrics(info):
    """LRCLIB's timed lyrics for this song, artist, album and length (the lookup LRCGET uses), or None."""
    hit = ask_lrclib("get", track_name=info["track"], artist_name=credits(info)[1], album_name=info["album"],
                     duration=info["duration"])
    fits = hit and hit.get("syncedLyrics") and abs((hit.get("duration") or 0) - info["duration"]) <= 2
    return hit if fits and latin_share(hit["syncedLyrics"]) >= 0.8 else None


def find_lyrics(title, channel, duration):
    """The best LRCLIB match (or None), and the artist named in every match."""
    wanted = tidy(title)
    song, singer = clean_names(title, channel, None, None, None, [])
    tries = [{"q": wanted}, {"q": f"{wanted} {re.sub(r'( - Topic|VEVO)$', '', channel)}"}]
    parts = re.split(r"\s+[-–—]\s+", wanted, maxsplit=1)
    if len(parts) == 2:
        tries += [{"artist_name": parts[0], "track_name": parts[1]}, {"artist_name": parts[1], "track_name": parts[0]}]
    if song and singer:
        tries.append({"artist_name": singer, "track_name": song})
    tries += [{"q": f"{singer} {song}"}, {"q": song}]
    best, failed = None, None
    for params in tries:
        try:
            hits = ask_lrclib("search", **params)
        except SongError as e:
            failed = e
            continue
        scored = [(s, i) for i, h in enumerate(hits) if (s := rank(h, wanted, channel, duration))]
        if scored and (best is None or max(scored)[0] > best[0]):
            best = (max(scored)[0], hits[max(scored)[1]], [
                hits[i]["artistName"] for _, i in scored if norm(song_name(hits[i])) != norm(hits[i]["artistName"])])
        if best and best[0][0]:
            break  # timed lyrics of the right length, so stop looking
    if failed and not best:
        raise failed
    return best[1:] if best else (None, [])


OWN_LYRICS = None  # the helper sets this: a function that asks the add-ons for a song's words (addons.py)


def lyrics_for(info, wanted, duration, original=None):
    """(LRCLIB's entry or None, whether it's for exactly this recording, the artist named in every match)
    An add-on's words come first, in the shape of an LRCLIB entry, and count as being for exactly this recording."""
    own = OWN_LYRICS and OWN_LYRICS({"title": wanted[0], "artist": wanted[1], "duration": duration, "file": str(original) if original else None})
    if own:
        timed = bool(re.search(r"^\s*\[\d+:\d", own, re.M))
        return {"own": True, "syncedLyrics": own if timed else None, "plainLyrics": own, "trackName": wanted[0], "artistName": wanted[1],
                "duration": duration}, True, []
    exact = exact_lyrics(info) if info else None
    hit, artists = (exact, []) if exact else find_lyrics(*wanted, duration)
    return hit, bool(exact), artists


def other_timings(hit, duration):
    """Up to 5 other LRCLIB entries for this song, of about the same length. The most common timings come first."""
    def times(h):
        return tuple(round(t) for t, words in parse_lrc(h["syncedLyrics"]) if words)

    groups = {}
    for h in ask_lrclib("search", track_name=hit["trackName"], artist_name=hit["artistName"]):
        if (h.get("syncedLyrics") and abs((h.get("duration") or 0) - duration) <= 5
                and rank(h, hit["trackName"], hit["artistName"], duration)):
            groups.setdefault(times(h), []).append(h)
    groups.pop(times(hit), None)
    return [g[0] for g in sorted(groups.values(), key=len, reverse=True)[:5]]


def parse_lrc(text):
    """Timed lyrics -> [(seconds, line)]. Blank lines are kept because they mark where a line ends."""
    rows = []
    offset = re.search(r"\[offset:\s*([+-]?\d+)\]", text, re.I)
    shift = int(offset[1]) / 1000 if offset else 0
    for raw in text.splitlines():
        stamps = re.findall(r"\[(\d+):(\d+(?:\.\d+)?)\]", raw)
        words = re.sub(r"\[[^\]]*\]|<\d+:\d+(?:\.\d+)?>", "", raw).strip()
        rows += [(int(m) * 60 + float(s) - shift, words.strip("♪♫ ")) for m, s in stamps]
    return sorted(rows, key=lambda r: r[0])


# ---------- timing words ----------

def words_of(line):
    """[(word shown, letters the aligner can hear)]. English, Italian and Spanish only need their accents removed."""
    return [(w, re.sub(r"[^a-z']", "", unicodedata.normalize("NFKD", w.lower().replace("’", "'")))) for w in line.split()]


def listen(lead_wav):
    """What the model hears: a score for every letter, every 20 ms."""
    import soundfile as sf
    import torch
    import torchaudio
    from torchaudio.pipelines import MMS_FA
    torch.hub.set_dir(str(MODELS))
    audio, rate = sf.read(lead_wav, dtype="float32", always_2d=True)
    mono = torchaudio.functional.resample(torch.from_numpy(audio.mean(axis=1)), rate, MMS_FA.sample_rate)
    step, hop, pad = 20 * 16000, 320, 2 * 16000  # 20 s pieces with 2 s of context on each side
    length = -(-len(mono) // step) * step
    mono = torch.nn.functional.pad(mono, (pad, length - len(mono) + pad + 400))
    device = gpu()
    model = MMS_FA.get_model().to(device).eval()
    pieces = []
    with torch.inference_mode():
        for at in range(0, length, step):
            heard, _ = model(mono[at:at + step + 2 * pad + 400][None].to(device))
            pieces.append(heard[0, pad // hop:(pad + step) // hop].float().cpu())
    del model
    free_gpu()
    # How loud the singing is in each 20 ms frame, used to find where held notes end.
    body = mono[pad:pad + length].unfold(0, hop, hop)
    return torch.cat(pieces), body.pow(2).mean(dim=1).sqrt()


def place(heard, lines, first=0):
    """Places every word of these lines, in order. Returns {(line, word): (start, end, score)} in frames."""
    import torch
    from torchaudio.functional import forced_align, merge_tokens
    from torchaudio.pipelines import MMS_FA
    letters, star = MMS_FA.get_dict(), MMS_FA.get_dict()["*"]
    tokens, owner = [star], [None]  # the star soaks up intros, solos and ad-libs between lines
    for i, line in enumerate(lines):
        for j, (_, sound) in enumerate(line):
            for c in sound:
                tokens.append(letters[c])
                owner.append((i, j))
        tokens.append(star)
        owner.append(None)
    repeats = sum(a == b for a, b in zip(tokens, tokens[1:]))
    if len(tokens) < 3 or len(tokens) + repeats > len(heard):
        return {}
    path, scores = forced_align(heard[None].contiguous(), torch.tensor([tokens], dtype=torch.int32), blank=0)
    spans = merge_tokens(path[0], scores[0].exp())
    found = {}
    for who, s in zip(owner, spans, strict=True):
        if who is not None:
            found.setdefault(who, []).append(s)
    return {k: (first + v[0].start, first + v[-1].end, sum(s.score * len(s) for s in v) / sum(len(s) for s in v))
            for k, v in found.items()}


def agree(starts, stamps, within=1.0):
    """Compares our line starts with LRCLIB's. Returns (shift, share of lines that agree).

    Uses the biggest group of lines that agree, so badly placed lines can't pull the shift off."""
    gaps = [a - b for a, b in zip(starts, stamps) if a is not None and b is not None]
    if len(gaps) < 4:
        return 0.0, 0.0
    groups = [[g for g in gaps if abs(g - centre) <= within / 2] for centre in gaps]
    shift = statistics.median(max(groups, key=len))
    return shift, sum(abs(g - shift) <= within for g in gaps) / len(gaps)


def follow_lrclib(heard, lines, found, stamps, ends, shift):
    """Keeps lines that start and finish near LRCLIB's times, and redoes the rest between them.

    Returns (found, line starts to use when no word could be placed, lines redone)."""
    n, frames = len(lines), len(heard)
    windows = [(max(0, int((stamps[i] + shift) * 50)),
                min(frames, int(((ends[i] if ends[i] is not None else stamps[i] + 8) + shift) * 50))) for i in range(n)]
    spans = []
    for i in range(n):
        at = [found[(i, j)][0] for j in range(len(lines[i])) if (i, j) in found]
        # Check the last word too: a line can start on time and still finish seconds late.
        fits = at and abs(at[0] - windows[i][0]) <= 50 and at[-1] <= windows[i][1] + 50
        spans.append((at[0], at[-1]) if fits else None)
    out, starts, floor = {}, {}, 0
    for i in range(n):
        if spans[i]:
            out.update({(i, j): found[(i, j)] for j in range(len(lines[i])) if (i, j) in found})
            floor = spans[i][1] + 1
            continue
        ceiling = next((x[0] for x in spans[i + 1:] if x), frames)
        a, b = max(floor, windows[i][0] - 35), min(ceiling, windows[i][1] + 25)
        redo = place(heard[a:b], [lines[i]], a) if b - a > 5 else {}
        if redo and min(v[0] for v in redo.values()) > windows[i][0] + 75:
            redo = {}  # over 1.5 s late: LRCLIB's time is safer (Smells Like Teen Spirit's "Hello, hello")
        # LRCLIB can be wrong about single lines, even by 17 s (Lùnapop's "Se ci sarai"). Keep the voice's own time
        # if it fits between the lines around it, its score is good and it's clearly better than LRCLIB's.
        own = {j: found[(i, j)] for j in range(len(lines[i])) if (i, j) in found}
        # A repeated line mustn't take the next one's place (Shakira's "Despedida").
        limit = min(ceiling, windows[i + 1][0]) if i + 1 < n else ceiling
        if own and min(v[0] for v in own.values()) >= floor and max(v[0] for v in own.values()) < limit:
            sure, other = (statistics.mean(v[2] for v in x.values()) if x else 0 for x in (own, redo))
            if sure >= 0.5 and sure >= other + 0.2:
                redo = {(0, j): v for j, v in own.items()}
        out.update({(i, j): v for (_, j), v in redo.items()})
        starts[i] = max(floor, min(windows[i][0], ceiling - 1))
        floor = max([v[0] + 1 for v in redo.values()], default=starts[i] + 1)
    return out, starts, sum(x is None for x in spans)


def spread(begin, low, high, gap=4):
    """Keeps word starts in order and at least gap frames apart (80 ms), between low and high.

    If there isn't room, the words share what there is. A late word moves back instead of pushing others on."""
    gap = min(gap, max(0, high - low) // max(1, len(begin)))
    out = list(begin)
    for j in range(len(out)):
        out[j] = max(out[j], low + j * gap, out[j - 1] + gap if j else low)
    for j in reversed(range(len(out))):
        out[j] = min(out[j], (out[j + 1] if j + 1 < len(out) else high) - gap)
    return out


def build(lines, found, starts, loud):
    """Turns placed words into the TV's lines.

    Returns (lines, average word score, share of rushed words)."""
    import torch
    total = len(loud)
    quiet = float(torch.quantile(loud, 0.95)) * 0.12
    placed, scores = [], []
    for i, line in enumerate(lines):
        n = len(line)
        begin = [found[(i, j)][0] if (i, j) in found else None for j in range(n)]
        if all(x is None for x in begin):
            if i not in starts:
                continue  # nothing tells us when this line is sung
            begin[0] = starts[i]
        scores += [found[(i, j)][2] for j in range(n) if (i, j) in found]
        # Words with no sound we can place (such as numbers) share the gap between their neighbours.
        known = [j for j in range(n) if begin[j] is not None]
        for j in range(known[0] - 1, -1, -1):
            begin[j] = max(0, begin[j + 1] - 10)
        for a, b in zip(known, known[1:] + [None]):
            right = begin[b] if b is not None else None
            gap = (b if b is not None else n) - a
            for k in range(1, gap):
                begin[a + k] = begin[a] + (k * (right - begin[a]) // gap if right is not None else k * 20)
        placed.append((i, begin))

    out, rushed, words_total, low = [], 0, 0, 0
    for at, (i, begin) in enumerate(placed):
        line, n = lines[i], len(begin)
        high = max(low + 1, placed[at + 1][1][0] if at + 1 < len(placed) else total)
        rushed += sum(b - a < 4 for a, b in zip(begin, begin[1:]))
        words_total += n
        begin = spread(begin, low, high)
        low = begin[-1] + 1
        words = []
        for j in range(n):
            limit = begin[j + 1] if j + 1 < n else min(total, high, begin[j] + 400)
            stop = found[(i, j)][1] if (i, j) in found else begin[j] + 20
            end = max(begin[j] + 1, min(max(stop, begin[j] + 4), limit))
            while end < limit and float(loud[end]) > quiet:  # keep going while the note is held
                end += 1
            words.append({"w": line[j][0], "t": round(begin[j] / 50, 2), "e": round(end / 50, 2)})
        out.append({"i": i, "t": words[0]["t"], "e": words[-1]["e"], "words": words})
    return out, statistics.mean(scores) if scores else 0.0, rushed / max(1, words_total)


def in_brackets(line):
    """[True for each word inside brackets], which is how lyrics usually mark backing vocals."""
    out, depth = [], 0
    for w, _ in line:
        depth += w.count("(")
        out.append(depth > 0)
        depth = max(0, depth - w.count(")"))
    return out


def time_lines(tracks, loud, lines, stamps, ends, exact):
    """Times these lines. Returns (TV lines, good enough to trust, stats). stamps is None if LRCLIB has no times.

    tracks: {"lead": ..., "full song": ...}, functions that return what the model hears."""
    heard = tracks["lead"]()
    found = place(heard, lines)
    share, shift, redone, source, audio = 0.0, 0.0, 0, "voice", "lead"
    if stamps:
        def compare(found):
            first = [min((found[(i, j)][0] / 50 for j in range(len(x)) if (i, j) in found), default=None)
                     for i, x in enumerate(lines)]
            return agree(first, stamps)

        shift, share = compare(found)
        if share < 0.9:
            # When a group sings, those words aren't in the lead vocal (Bohemian Rhapsody's "Scaramouche"),
            # so try the full song. Keep the lead unless the full song is clearly better.
            full = tracks["full song"]()
            found_full = place(full, lines)
            shift_full, share_full = compare(found_full)
            if share_full >= share + 0.1:
                heard, found, shift, share, audio = full, found_full, shift_full, share_full, "full song"
    out, score, rushed = build(lines, found, {}, loud)
    # LRCLIB fits this recording if most lines agree. If fewer do, only try it when the model is unsure.
    if share >= 0.6 or (score < 0.4 and share >= 0.2):
        guided, starts, n = follow_lrclib(heard, lines, found, stamps, ends, shift)
        out2, score2, rushed2 = build(lines, guided, starts, loud)
        if exact or share >= 0.6 or rushed2 < rushed:
            out, score, rushed, redone, source = out2, score2, rushed2, n, "lrclib"
    good = bool(out) and (score >= 0.5 or (source == "lrclib" and share >= 0.6))
    return out, good, {"lrclib_agrees": round(share, 2) if stamps else None, "shift": round(shift, 2) if stamps else None,
                       "lines_redone": redone, "word_score": round(score, 2), "timed_by": source, "heard_on": audio,
                       "rushed": round(rushed, 3)}


def add_backing(tracks, lines, marks, out, stamps, shift, total):
    """Puts the bracketed words back, timed on their own so they can overlap the lead.

    Returns (TV lines, phrases timed word by word, phrases that light up all at once)."""
    sung = {x["i"]: x for x in out}
    result, precise, whole = [], 0, 0
    for i, line in enumerate(lines):
        lead = list(sung[i]["words"]) if i in sung else []
        if not lead and not all(marks[i]):
            continue  # its lead words couldn't be placed
        before = max((x["words"][-1]["e"] for k, x in sung.items() if k < i), default=0.0)
        after = min((x["t"] for k, x in sung.items() if k > i), default=total)
        begin = stamps[i] + shift if stamps else lead[0]["t"] if lead else before
        words, j, used = [], 0, 0
        while j < len(line):
            if not marks[i][j]:
                words.append(lead[used])
                used += 1
                j += 1
                continue
            k = j
            while k < len(line) and marks[i][k]:
                k += 1
            # Where the phrase should be: after the word before it, and before the word after it.
            low = words[-1]["e"] if words else begin
            high = lead[used]["t"] if used < len(lead) else after
            if not words and used < len(lead):
                low = min(low, high - 0.3 * (k - j))
            low = min(max(0.0, low), total - 0.1)
            high = min(total, max(high, low + 0.3 * (k - j)), low + 8)
            a, b = max(0, int((low - 0.5) * 50)), int((high + 0.5) * 50)
            tries = []
            for track in tracks.values():
                got = place(track()[a:b], [line[j:k]], a) if any(w for _, w in line[j:k]) else {}
                if len(got) == k - j:
                    tries.append((statistics.mean(v[2] for v in got.values()), [got[(0, n)] for n in range(k - j)]))
            best = max(tries, key=lambda x: x[0], default=(0, None))
            if best[0] >= 0.3:
                precise += 1
                words += [{"w": w, "t": round(x / 50, 2), "e": round(max(y, x + 4) / 50, 2), "bg": True}
                          for (w, _), (x, y, _) in zip(line[j:k], best[1])]
            else:
                # Not sure of each word, so light the phrase all at once and keep it lit for about as long as it's sung.
                whole += 1
                end = round(min(high, low + 0.45 * (k - j)), 2)
                words += [{"w": w, "t": round(low, 2), "e": end, "bg": True, "all": True} for w, _ in line[j:k]]
            j = k
        t = max(min(w["t"] for w in words), result[-1]["t"] if result else 0)  # the TV needs lines in order
        result.append({"i": i, "t": t, "e": max(w["e"] for w in words), "words": words})
    return result, precise, whole


def time_words(hear, lead_wav, mix_wav, rows, synced, exact=False):
    """rows: [(seconds or None, text)] -> (lines for the TV, how they were timed, stats)

    hear: listen(), or a version that remembers what it heard.
    exact: LRCLIB has these lyrics for this song, artist, album and length."""
    kept = [(i, t) for i, (_, t) in enumerate(rows) if t]
    lines = [words_of(t) for _, t in kept]
    stamps = [rows[i][0] for i, _ in kept] if synced else None
    ends = [rows[i + 1][0] if i + 1 < len(rows) else None for i, _ in kept]  # the next row's time
    # Held notes are always found on the lead vocal, because the full song is never quiet between words.
    heard, loud = hear(lead_wav)
    tracks = {"lead": lambda: heard, "full song": lambda: hear(mix_wav)[0]}
    out, good, stats = time_lines(tracks, loud, lines, stamps, ends, exact)

    marks = [in_brackets(x) for x in lines]
    asides = [w for x in out for w, m in zip(x["words"], marks[x["i"]]) if m]
    if asides and any(not all(m) for m in marks):
        import torch
        quiet = float(torch.quantile(loud, 0.95)) * 0.12
        by_lead = statistics.mean(float((loud[int(w["t"] * 50):int(w["t"] * 50) + 10] > quiet).float().mean()) >= 0.5 for w in asides)
        stats["brackets_on_lead"] = round(by_lead, 2)
        # ponytail: one answer per song. If the lead is usually singing then, brackets are ad-libs (as in Despacito).
        if by_lead < 0.7:
            main = [i for i, m in enumerate(marks) if not all(m)]
            part = [[w for w, m in zip(lines[i], marks[i]) if not m] for i in main]
            out2, good2, stats2 = time_lines(tracks, loud, part, [stamps[i] for i in main] if synced else None,
                                             [ends[i] for i in main], exact)
            if out2 and (good2 or not good):
                for x in out2:
                    x["i"] = main[x["i"]]
                out, precise, whole = add_backing(tracks, lines, marks, out2, stamps, stats2["shift"] or 0, len(loud) / 50)
                good = good2
                stats.update(stats2, backing_by_word=precise, backing_whole=whole)
    for x in out:
        del x["i"]
    # "check" tells the host to look at the timing.
    stats = {"lines": len(lines), "shown": len(out), "exact_lyrics": exact, **stats}
    return out, ("aligned" if good else "check" if out else "none"), stats


def time_song(lead_wav, mix_wav, hit, exact, duration):
    """Times a song with LRCLIB's entry. If that doesn't fit the voice, tries the song's other entries.

    LRCLIB can have bad times even for the exact album and length (Alice Cooper's "School's Out").
    Returns the same as time_words. stats["other_entry"] is set if another entry fits clearly better."""
    hear = functools.lru_cache(listen)  # only for this song, because the next one can use the same file names

    def attempt(h, exact):
        synced = bool(h.get("syncedLyrics"))
        rows = parse_lrc(h["syncedLyrics"]) if synced else [(None, t.strip()) for t in h["plainLyrics"].splitlines()]
        return time_words(hear, lead_wav, mix_wav, rows, synced, exact)

    first = attempt(hit, exact)
    fit = first[2]["lrclib_agrees"]
    if fit is None or fit >= 0.6 or hit.get("own"):  # an add-on's words aren't swapped for LRCLIB's
        return first
    try:
        others = other_timings(hit, duration)
    except SongError:
        return first  # the lyrics site has just gone down, but we already have the first entry
    tries = [(h, attempt(h, False)) for h in others]
    h, best = max(tries, key=lambda x: x[1][2]["lrclib_agrees"] or 0, default=(None, first))
    if not best[0] or (best[2]["lrclib_agrees"] or 0) < fit + 0.1:
        return first
    best[2].update(other_entry=h["id"], first_agreed=fit)
    return best


# ---------- duets ----------

def two_voices(prints, max_sim=0.4):
    """prints: one voiceprint per line -> [0 or 1], or None unless there are clearly two voices.

    Voice 0 is whoever sings first."""
    import numpy as np
    if len(prints) < 8:
        return None
    e = np.stack(prints)
    best = None
    for i in range(len(e)):  # start from every pair of lines and keep the best result, so one odd line can't mislead it
        for j in range(i):
            centre = e[[j, i]]
            for _ in range(20):
                who = (e @ centre.T).argmax(1)
                if who.min() == who.max():
                    break
                moved = np.stack([e[who == k].mean(0) for k in (0, 1)])
                moved /= np.linalg.norm(moved, axis=1, keepdims=True)
                if np.allclose(moved, centre):
                    break
                centre = moved
            fit = float((e @ centre.T).max(1).sum())
            if who.min() != who.max() and (best is None or fit > best[0]):
                best = fit, centre
    if not best:
        return None
    centre = best[1]
    alike = e @ centre.T
    who = alike.argmax(1)
    # ponytail: limits chosen from a few songs. Loud, high singing can look like the other voice: Shallow scores 0.44 and
    # gets its chorus wrong, so it isn't split. Sony's singer-identity model got it right, so try that if this isn't enough.
    if np.bincount(who, minlength=2).min() < 0.2 * len(e) or float(centre[0] @ centre[1]) > max_sim:
        return None
    # Smooth isolated low-margin flips (e.g. a short or falsetto line) when both neighboring lines agree.
    for k in range(1, len(who) - 1):
        if who[k - 1] == who[k + 1] != who[k] and abs(float(alike[k, 0] - alike[k, 1])) < 0.12:
            who[k] = who[k - 1]
    return [int(w != who[0]) for w in who]


def fetch(url, sha256, path):
    """Downloads a file once. It's checked every time, because some of these files are code we run."""
    import hashlib
    import requests
    if not path.exists():
        r = requests.get(url, timeout=120)
        r.raise_for_status()
        if hashlib.sha256(r.content).hexdigest() != sha256:
            raise ValueError(f"The download of {path.name} doesn't match its checksum")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(r.content)
    elif hashlib.sha256(path.read_bytes()).hexdigest() != sha256:
        raise ValueError(f"{path.name} has changed since it was downloaded. Delete it to download it again")
    return path


def load_unmixx(device):
    import contextlib
    import io
    import types
    from unittest import mock
    import torch
    import torch.autograd  # its files import this, so load it before the stand-ins are in place
    files = {Path(n).stem: fetch(UNMIXX + n, h, MODELS / "unmixx" / Path(n).name) for n, h in UNMIXX_FILES.items()}

    class BaseModel(torch.nn.Module):
        def __init__(self, sample_rate, in_chan=1):
            super().__init__()

    def stand_in(name, **things):
        m = types.ModuleType(name)
        m.__dict__.update(things)
        return m

    def load(name):  # runs the checked file itself, never a saved .pyc copy, which wouldn't be checked
        module = stand_in(f"unmixx.{name}", __package__="unmixx")
        exec(compile(files[name].read_bytes(), str(files[name]), "exec"), module.__dict__)
        return module

    # Small stand-ins for what it imports, so its training tools aren't needed. They're removed again afterwards.
    pad = lambda x, y: torch.nn.functional.pad(x, [0, y.shape[-1] - x.shape[-1]])
    stand_ins = {
        "unmixx": stand_in("unmixx", __path__=[]),
        "unmixx.base_model": stand_in("unmixx.base_model", BaseModel=BaseModel),
        "look2hear.models.layers": stand_in("layers", activations=load("activations"), normalizations=load("normalizations")),
        "asteroid.utils.torch_utils": stand_in("torch_utils", pad_x_to_y=pad),
    }
    with mock.patch.dict(sys.modules, stand_ins), contextlib.redirect_stdout(io.StringIO()):
        net = load("unmixx_model").UNMIXX(sample_rate=UNMIXX_RATE, out_channels=128, in_channels=256, num_blocks=8,
                                          upsampling_depth=5, win=960, stride=240, num_sources=2)
    weights = torch.load(files["best"], map_location="cpu", weights_only=True)["state_dict"]
    net.load_state_dict({k.removeprefix("audio_model."): v for k, v in weights.items()})
    return net.to(device).eval()


def unmixx_on_mps():
    """Two things UNMIXX does that Apple's GPU can't, worked around so its own files stay as downloaded: it converts
    tensors with x.type(other.type()), and the name torch.mps.FloatTensor isn't one Tensor.type knows; and it pools to
    sizes that don't divide evenly, which Apple's GPU hasn't implemented, so that one step runs on the processor."""
    import torch
    import torch.nn.functional as F
    if getattr(torch.Tensor.type, "mps_names", False):
        return
    pool = F.adaptive_avg_pool1d

    def pool_(x, output_size):
        if x.device.type == "mps" and x.shape[-1] % (output_size if isinstance(output_size, int) else output_size[0]):
            return pool(x.cpu(), output_size).to(x.device)
        return pool(x, output_size)

    F.adaptive_avg_pool1d = pool_
    plain = torch.Tensor.type
    kinds = {"FloatTensor": torch.float32, "HalfTensor": torch.float16, "BFloat16Tensor": torch.bfloat16,
             "LongTensor": torch.int64, "IntTensor": torch.int32, "BoolTensor": torch.bool}

    def type_(self, dtype=None, *args, **kwargs):
        if isinstance(dtype, str) and dtype.startswith("torch.mps."):
            return self.to(device="mps", dtype=kinds[dtype.removeprefix("torch.mps.")])
        return plain(self, dtype, *args, **kwargs) if dtype is not None else plain(self)

    type_.mps_names = True
    torch.Tensor.type = type_


def split_singers(mono):
    """All the voices (one channel at UNMIXX_RATE) -> the two voices it hears. Works in 10 s pieces that overlap by 2 s."""
    import torch
    device = gpu()
    if device == "mps":
        unmixx_on_mps()
    net = load_unmixx(device)
    size, step = 10 * UNMIXX_RATE, 8 * UNMIXX_RATE
    over = size - step
    fade = torch.ones(size)
    fade[:over] = torch.linspace(0.001, 1, over)
    fade[step:] = torch.linspace(1, 0.001, over)
    out, weight = torch.zeros(2, len(mono)), torch.zeros(len(mono))
    for at in range(0, len(mono), step):
        piece = mono[at:at + size]
        n = len(piece)
        if n < UNMIXX_RATE:
            break  # too short for the model, and the piece before covers most of it
        voices = torch.zeros(2, n)
        if float(piece.abs().max()) > 1e-3:
            with torch.inference_mode():
                voices = net(piece[None, None].to(device))[0][0, :, :n].float().cpu()
        if at:  # its two outputs can swap between pieces, so match them where the pieces overlap
            k = min(over, n)
            before = out[:, at:at + k] / weight[at:at + k].clamp(min=1e-6)
            if (before * voices[:, :k]).sum() < (before * voices.flip(0)[:, :k]).sum():
                voices = voices.flip(0)
        out[:, at:at + n] += voices * fade[:n]
        weight[at:at + n] += fade[:n]
    del net
    free_gpu()
    return (out / weight.clamp(min=1e-6)).numpy()


def sung_together(voices, rate, lines):
    """[True for each line where both voices are strong for at least half of it]. voices: two tracks from split_singers."""
    import numpy as np
    hop = rate // 50  # 20 ms frames
    n = voices.shape[1] // hop
    loud = np.sqrt((voices[:, :n * hop].reshape(2, n, hop) ** 2).mean(2) + 1e-12)
    strong, weak = loud.max(0), loud.min(0)
    quiet = np.quantile(strong, 0.95) * 0.1
    out = []
    for line in lines:
        at = np.concatenate([np.arange(int(w["t"] * 50), min(n, int(w["e"] * 50))) for w in line["words"]])
        at = at[strong[at] > quiet]
        # ponytail: one limit, checked on two songs. It got 98 of 102 made-up clips right, and all 23 real solo lines we
        # know. One singer's recorded harmonies can still count as a second voice. Let the host correct lines if needed.
        out.append(len(at) >= 10 and float((weak[at] > strong[at] * 10 ** -0.5).mean()) >= 0.5)  # within 10 dB
    return out


def mark_duet(all_wav, lines, force=False):
    """Adds "who" to each line if there are clearly two lead singers: 0 or 1 for one singer, 2 for both together.

    Returns whether it did."""
    import numpy as np
    import onnxruntime
    import soundfile as sf
    import torch
    import torchaudio
    path = fetch(*VOICEPRINT, MODELS / "voxceleb_resnet34_LM.onnx")
    net = onnxruntime.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    audio, rate = sf.read(all_wav, dtype="float32", always_2d=True)
    voices = torch.from_numpy(audio.mean(axis=1))
    unmix = split_singers(torchaudio.functional.resample(voices, rate, UNMIXX_RATE))
    together = sung_together(unmix, UNMIXX_RATE, lines)
    mono = torchaudio.functional.resample(voices, rate, 16000)
    def voiceprint(sound):
        if len(sound) < 8000 or not float(sound.abs().max()):
            return None
        f = torchaudio.compliance.kaldi.fbank(sound[None] * 32768, num_mel_bins=80, sample_frequency=16000, window_type="hamming")
        v = net.run(None, {net.get_inputs()[0].name: (f - f.mean(0, keepdim=True))[None].numpy()})[0][0]
        return v / np.linalg.norm(v)

    used, prints = [], []
    for line, both in zip(lines, together):
        if both:
            continue  # two voices at once would blur the difference between the singers
        pieces = [mono[int(w["t"] * 16000):int(w["e"] * 16000)] for w in line["words"] if not w.get("bg")]
        sound = torch.cat(pieces) if pieces else mono[:0]
        vp = voiceprint(sound)
        if vp is None:
            continue  # too short to tell
        used.append(line)
        prints.append(vp)
    who = two_voices(prints, max_sim=0.55 if force else 0.4)
    if not who:
        return False
    for line, both in zip(lines, together):
        if both:
            line["who"] = 2
    for line, w in zip(used, who):
        line["who"] = w
    last = 0
    for line in lines:  # a line too short to tell goes to whoever sang alone last
        if line.setdefault("who", last) != 2:
            last = line["who"]
    # Align UNMIXX's two separated channels to singer 0 and singer 1, and save them for overlapping (who == 2) lines.
    if any(line.get("who") == 2 for line in lines):
        def energy(ch, who_val):
            total = 0.0
            for l in lines:
                if l.get("who") != who_val:
                    continue
                for w in l["words"]:
                    s = unmix[ch, int(w["t"] * UNMIXX_RATE):int(w["e"] * UNMIXX_RATE)]
                    total += float((s * s).sum())
            return total
        if energy(0, 0) + energy(1, 1) < energy(1, 0) + energy(0, 1):
            unmix = unmix[[1, 0]]
        # UNMIXX can swap channels across silent/instrumental breaks, so align each overlapping (who == 2) block by voiceprint.
        c0 = np.mean([p for p, w in zip(prints, who) if w == 0], axis=0)
        c1 = np.mean([p for p, w in zip(prints, who) if w == 1], axis=0)
        c0 /= np.linalg.norm(c0)
        c1 /= np.linalg.norm(c1)
        idx = 0
        while idx < len(lines):
            if lines[idx].get("who") != 2:
                idx += 1
                continue
            end_idx = idx
            while end_idx + 1 < len(lines) and lines[end_idx + 1].get("who") == 2:
                end_idx += 1
            s0 = max(0, int(lines[idx]["words"][0]["t"] * UNMIXX_RATE))
            s1 = min(unmix.shape[1], int(lines[end_idx]["words"][-1]["e"] * UNMIXX_RATE))
            if s1 > s0:
                seg = torchaudio.functional.resample(torch.from_numpy(unmix[:, s0:s1].copy()), UNMIXX_RATE, 16000)
                v0, v1 = voiceprint(seg[0]), voiceprint(seg[1])
                if v0 is not None and v1 is not None and float(v0 @ c0 + v1 @ c1) < float(v1 @ c0 + v0 @ c1):
                    unmix[:, s0:s1] = unmix[[1, 0], s0:s1]
            idx = end_idx + 1
        # Use UNMIXX as a 44.1 kHz stereo STFT soft mask on voices.wav so shared lines keep full stereo & >12 kHz highs.
        n_samples = audio.shape[0]
        u = torchaudio.functional.resample(torch.from_numpy(unmix), UNMIXX_RATE, rate)
        if u.shape[1] < n_samples:
            u = torch.nn.functional.pad(u, (0, n_samples - u.shape[1]))
        else:
            u = u[:, :n_samples]
        win = torch.hann_window(2048)
        U = torch.stft(u, 2048, 512, window=win, return_complex=True)
        V = torch.stft(torch.from_numpy(audio.T.copy()), 2048, 512, window=win, return_complex=True)
        p0, p1 = U[0].abs() ** 2, U[1].abs() ** 2
        m0 = (p0 + 1e-7) / (p0 + p1 + 2e-7)
        m1 = 1.0 - m0
        lead1 = torch.istft(V * m0[None], 2048, 512, window=win, length=n_samples).T.numpy()
        lead2 = torch.istft(V * m1[None], 2048, 512, window=win, length=n_samples).T.numpy()
        sf.write(all_wav.parent / "lead1.wav", lead1, rate, subtype="FLOAT")
        sf.write(all_wav.parent / "lead2.wav", lead2, rate, subtype="FLOAT")
    return True


# ---------- everything together ----------

def make(folder, progress, original, info=None, title="", artist="", overlap=None, two_pass=False, duet=None, duet_lookup=False):
    """Makes one song in folder from the audio file original. info is the banana's details for it (banana.download), or
    None for an uploaded file, named title and artist. Returns its details, or raises SongError. Never picks a banana itself;
    the only internet it needs is LRCLIB."""
    took, t0 = {}, time.perf_counter()

    def lap(name):
        nonlocal t0
        took[name] = round(time.perf_counter() - t0, 1)
        t0 = time.perf_counter()

    folder.mkdir(parents=True, exist_ok=True)
    if not info:
        info = {}
        video = wanted = (title, artist)
    else:
        video = (info.get("title") or title, info.get("channel") or artist)
        wanted = (info["track"], f"{credits(info)[0]} {video[1]}")
    wav = folder / "mix.wav"
    # Uploads can be any length, so stop just past the limit instead of filling the disk.
    ffmpeg("-i", original, "-map", "0:a:0", "-t", MAX_SECONDS + 1, "-ar", 44100, "-ac", 2, "-c:a", "pcm_f32le", wav)
    if wav.stat().st_size > (MAX_SECONDS + 0.5) * 44100 * 8:
        raise SongError("Songs can be up to 10 minutes long")
    lap("audio")

    force_duet = duet is True
    mb_artist = (credits(info)[0] or video[1]) if info else artist
    duet = False if duet is False else (force_duet or is_duet(info) or (duet_lookup and lookup_duet(wanted[0], mb_artist)))
    duration = split(wav, folder, progress, overlap=overlap, two_pass=two_pass)
    lap("separate")

    progress("Finding the lyrics")
    hit, exact, artists = lyrics_for(info, wanted, duration, original)
    lap("lyrics")

    lines, timed, checks = [], "none", {}
    if hit:
        progress("Timing the words")
        # A duet is timed on every voice, because the karaoke model may miss some of the second singer.
        lines, timed, checks = time_song(folder / ("voices.wav" if duet else "lead.wav"), wav, hit, exact, duration)
        lap("timing")
        if duet:
            progress("Finding who sings each line")
            try:
                checks["duet"] = mark_duet(folder / "voices.wav", lines, force=force_duet)
            except Exception as e:  # the song still works without its parts marked
                logging.warning("Couldn't mark the duet: %s", e)
            lap("duet")
    (folder / "lyrics.json").write_text(json.dumps({"timing": TIMING, "lines": lines}, ensure_ascii=False), encoding="utf-8")

    parts = ["backing", "lead", "bvox"]
    if checks.get("duet"):
        import soundfile as sf
        lead, rate = sf.read(folder / "lead.wav", dtype="float32", always_2d=True)
        bvox, _ = sf.read(folder / "bvox.wav", dtype="float32", always_2d=True)
        checks["duet_lead"] = "karaoke" if singers_in_lead(lead, bvox, rate, lines) else "all voices"
        if checks["duet_lead"] == "all voices":
            # The karaoke model put a singer in the backing vocals. Then the lead is every voice, as duets were made
            # before backing vocals had their own track, and there's no backing vocals track.
            (folder / "voices.wav").replace(folder / "lead.wav")
            parts.remove("bvox")
        # Only use UNMIXX lead1/lead2 when duet_lead == "all voices" (bvox is not playing separately).
        if checks.get("duet_lead") == "all voices" and (folder / "lead1.wav").is_file() and (folder / "lead2.wav").is_file():
            parts += ["lead1", "lead2"]
        else:
            for p in ("lead1.wav", "lead2.wav"):
                (folder / p).unlink(missing_ok=True)

    progress("Saving the song")
    for part in parts:
        ffmpeg("-i", folder / f"{part}.wav", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", folder / f"{part}.m4a")
    lap("encode")
    took["total"] = round(sum(took.values()), 1)
    shown, singer = clean_names(*video, info.get("track"), credits(info)[0] if info else None, hit, artists)
    return {"title": shown, "artist": singer, "duration": round(duration, 1), "lyrics": timed, "original": str(original),
            "stats": {"audio": AUDIO, "models": [KARAOKE, VOCALS], "credited_duet": duet, "backing_vocals": "bvox" in parts,
                      "seconds": took, **checks}}


def recheck(folder, duration, info):
    """Times a saved song again from the lead.m4a, backing.m4a and bvox.m4a (if it has one) in folder, without
    separating it again. info is the banana's details for it (banana.details).

    Returns (lines, "aligned" or "check", stats) if another LRCLIB entry fits clearly better, or None."""
    if not info.get("track") or abs((info.get("duration") or 0) - duration) > 3:
        return None  # older or uploaded audio, so these details may be for another recording
    hit, exact, _ = lyrics_for(info, (info["track"], f"{credits(info)[0]} {info.get('channel') or ''}"), duration)
    if not hit or not hit.get("syncedLyrics"):
        return None
    lead, mix = folder / "lead.wav", folder / "mix.wav"
    ffmpeg("-i", folder / "lead.m4a", "-c:a", "pcm_f32le", lead)
    # Together, the saved tracks are the whole song.
    parts = [p for p in ("lead.m4a", "backing.m4a", "bvox.m4a") if (folder / p).exists()]
    ffmpeg(*(a for p in parts for a in ("-i", folder / p)), "-filter_complex", f"amix=inputs={len(parts)}:normalize=0",
           "-c:a", "pcm_f32le", mix)
    lines, timed, stats = time_song(lead, mix, hit, exact, duration)
    return (lines, timed, stats) if "other_entry" in stats else None


def check():
    import numpy as np
    # A duet with each singer alone for 5 s (100 samples a second here). The lead is loud, the backing vocals quiet.
    rate, quiet, loud = 100, np.full((1000, 2), 0.01, "float32"), np.full((1000, 2), 0.5, "float32")
    lines = [{"t": 0, "e": 5, "who": 0}, {"t": 5, "e": 10, "who": 1}, {"t": 0, "e": 10, "who": 2}]
    assert singers_in_lead(loud, quiet, rate, lines)
    assert not singers_in_lead(loud, np.concatenate([quiet[:500], loud[500:]]), rate, lines), "the second singer went to bvox"
    assert singers_in_lead(loud, quiet, rate, [{"t": 0, "e": 10, "who": 0}]), "a singer with no lines alone"
    assert is_duet({"artists": ["Gigi D'Alessio", "Anna Tatangelo"]})
    assert not is_duet({"artists": ["Queen", "Queen"]}) and not is_duet({})
    assert not is_duet({"artists": ["http://www.example.com/", "Frank Sinatra"]})
    assert not is_duet({"artists": ["Idina Menzel", "Disney"]})
    assert is_duet({"artists": ["Adriano Celentano, Mina, MinaCelentano"]}) and is_duet({"artists": ["Prince", "Princess Nokia"]})
    assert not is_duet({"artists": ["Earth, Wind & Fire"]}) and not is_duet({"artists": ["Tyler, The Creator"]})
    assert not is_duet({"artists": ["Jose Alfredo Jimenez", "José Alfredo Jiménez Sandoval"]})
    assert not is_duet({"artists": ["Oasis", "Noel Gallagher"], "description": "x\nProducer: Owen Morris\nProducer: Noel Gallagher"})
    # Producers who also write or perform might sing, and so might anyone with no listed role.
    assert is_duet({"artists": ["Bradley Cooper", "Lady Gaga"], "description": "Producer, Composer Lyricist: Lady Gaga"})
    assert is_duet({"artists": ["Lea Salonga", "Brad Kane", "Disney"], "description": "Producer: Tim Rice"})
    assert is_duet({"artists": ["Kid Rock", "Sheryl Crow"], "description": "Producer: Sheryl Crow\nVocals: Sheryl Crow"})
    assert tidy("Adele - Someone Like You (Official Music Video)") == "Adele - Someone Like You"
    assert tidy("Eagles - Hotel California (Live) [Official Video]") == "Eagles - Hotel California (Live)"
    assert norm("Livin’ On A Prayer!") == "livin on a prayer"
    hit = {"trackName": "Believe", "artistName": "Cher", "syncedLyrics": "x", "duration": 238}
    assert rank(hit, "Cher - Believe", "CherVEVO", 240)
    assert rank(hit, "Imagine Dragons - Believer", "ImagineDragonsVEVO", 204) is None
    assert rank({**hit, "artistName": "Brooks & Dunn"}, "Cher - Believe", "Cher", 240) is None
    for got, want in [
        (clean_names("In the End", "Linkin Park", "In the End", "Linkin Park",
                     {"trackName": "Linkin Park", "artistName": "In The End"}, ["In The End"]), ("In the End", "Linkin Park")),
        (clean_names("Linkin Park - In the End", "Linkin Park", None, None, None, ["In The End"] * 2),
         ("In the End", "Linkin Park")),
        (clean_names("Believe - Cher (Lyrics)", "Some Channel", None, None, hit, ["Cher"]), ("Believe", "Cher")),
        (clean_names("Believe - Live at Home", "Some Channel", None, None, hit, ["Cher"]), ("Believe", "Cher")),
        (clean_names("Luis Fonsi Despacito ft. Daddy Yankee (audio)", "Luis Fonsi", None, None, None, []),
         ("Despacito", "Luis Fonsi ft. Daddy Yankee")),
        (clean_names("My Song", "Some Band - Topic", None, None, None, []), ("My Song", "Some Band")),
    ]:
        assert got == want, (got, want)
    dirty = {**hit, "trackName": "Cher - Believe"}
    assert song_name(dirty) == "Believe" and rank(dirty, "Cher - Believe", "Cher", 238) == rank(hit, "Cher - Believe", "Cher", 238)
    assert song_name({**hit, "trackName": "Believe - Cher"}) == "Believe"
    both = {**hit, "trackName": "Believe - Cher", "artistName": "Believe - Cher"}
    assert rank(both, "Believe - Cher", "Cher", 238) is None
    live = {**hit, "trackName": "Believe (Live)"}
    assert rank(live, "Cher - Believe (Live)", "Cher", 250) > rank(hit, "Cher - Believe (Live)", "Cher", 250)
    assert parse_lrc("[ar:X]\n[00:12.50]Hello <00:13.00>there\n[00:20.00]\n[01:05.0][00:30.0]Again") == [
        (12.5, "Hello there"), (20.0, ""), (30.0, "Again"), (65.0, "Again")]
    shift, share = agree([12, 22, 32, 45, None], [10, 20, 30, 40, 50])
    assert shift == 2 and share == 0.75
    assert agree([1], [1]) == (0.0, 0.0)
    # LRCLIB's time for the middle line is wrong. Keep the voice's time only if its score is good.
    # It also mustn't run into the next line.
    for score, after, kept in ((0.8, 10.4, True), (0.3, 10.4, False), (0.8, 9.9, False)):
        voice = {(0, 0): (50, 60, 0.9), (1, 0): (500, 510, score), (2, 0): (520, 530, 0.9)}
        out, _, _ = follow_lrclib(range(1000), [[("a", "a")]] * 3, voice, [1.0, 19.0, after], [None] * 3, 0.0)
        assert ((1, 0) in out) == kept and out[(2, 0)] == voice[(2, 0)], (score, after, out)
    # Another LRCLIB entry is only tried if the first doesn't fit, and only used if it fits clearly better.
    def lrc(at, n=1, **more):
        return [{**hit, "id": at, "syncedLyrics": f"[00:{at:02}.00]x", "plainLyrics": "x", **more}] * n

    real = {k: globals()[k] for k in ("ask_lrclib", "time_words")}
    try:
        entries = [*lrc(2), *lrc(3), *lrc(4, 2), *lrc(5, duration=300), *lrc(6, trackName="Believe (Live)")]
        globals()["ask_lrclib"] = lambda *a, **k: entries
        assert [h["id"] for h in other_timings(lrc(2)[0], 238)] == [4, 3]
        for fits, want, used in (({2: 0.6, 3: 1, 4: 1}, 2, [2]), ({2: 0.19, 3: 0.2, 4: 0.37}, 4, [2, 4, 3]),
                                 ({2: 0.5, 3: 0.55, 4: 0.4}, 2, [2, 4, 3])):
            tried = []

            def stand_in(hear, lead, mix, rows, synced, exact):
                at = int(rows[0][0])
                tried.append(at)
                return [at], "check", {"lrclib_agrees": fits[at]}

            globals()["time_words"] = stand_in
            lines, _, stats = time_song("lead", "mix", lrc(2)[0], True, 238)
            assert (lines, tried, stats.get("other_entry")) == ([want], used, None if want == 2 else want), (fits, lines, tried)
    finally:
        globals().update(real)
    # A late word must not squash the words after it.
    assert spread([0, 10, 900], 0, 100) == [0, 10, 96]
    assert spread([50, 50, 50], 0, 100) == [50, 54, 58]
    tight = spread([5, 5, 5, 5], 10, 12)
    assert tight == sorted(tight) and tight[0] >= 10 and tight[-1] <= 12
    assert [w[1] for w in words_of("Don’t stop 99")] == ["don't", "stop", ""]
    assert words_of("Così corazón niño") == [("Così", "cosi"), ("corazón", "corazon"), ("niño", "nino")]
    same = {"trackName": "Gangnam Style", "artistName": "Gangnam Style"}
    assert clean_names("PSY - GANGNAM STYLE(강남스타일) M/V", "officialpsy", None, None, same, []) == ("GANGNAM STYLE", "PSY")
    korean = {**hit, "syncedLyrics": "[00:01.00]나는 사나이"}
    assert rank(korean, "Cher - Believe", "Cher", 238) is None
    assert clean_names("PSY - GANGNAM STYLE(강남스타일) M/V", "officialpsy", None, None, None, []) == ("GANGNAM STYLE", "PSY")
    # The right length beats a longer name.
    assert rank(hit, "Cher - Believe (Live)", "Cher", 239) > rank({**live, "duration": 250}, "Cher - Believe (Live)", "Cher", 239)
    assert credits({"artists": ["http://www.example.com/", "Frank Sinatra", "Frank Sinatra"]}) == ("Frank Sinatra", "Frank Sinatra")
    assert in_brackets(words_of("Stay (oh, (yeah) baby) with (me)")) == [False, True, True, True, False, True]
    import torch
    deaf = {"lead": lambda: torch.zeros(500, 29)}  # hears nothing useful, so the backing phrase lights up all at once
    text = words_of("Sing (la la)")
    lead_line = {"i": 0, "t": 2.0, "e": 3.0, "words": [{"w": "Sing", "t": 2.0, "e": 3.0}]}
    real, globals()["place"] = place, lambda *a: {}
    try:
        got, precise, whole = add_backing(deaf, [text], [in_brackets(text)], [lead_line], [2.0], 0, 10)
    finally:
        globals()["place"] = real
    assert (precise, whole) == (0, 1) and [w["t"] for w in got[0]["words"]] == [2.0, 3.0, 3.0] and got[0]["e"] == 3.9
    assert [bool(w.get("bg")) for w in got[0]["words"]] == [False, True, True]
    import numpy as np
    one, two = np.eye(8)[0], np.eye(8)[1]
    assert two_voices([two, two, two, one, one, one, two, one]) == [0, 0, 0, 1, 1, 1, 0, 1]
    assert two_voices([one] * 9) is None and two_voices([one] * 11 + [two]) is None and two_voices([one, two]) is None
    # The first voice sings both lines, and the second only joins in on the second line.
    noise = np.random.default_rng(0).normal(0, 0.1, (2, 100000))
    noise[1, :50000] = 0
    words = [{"words": [{"w": "a", "t": t, "e": t + 1}]} for t in (0.5, 4.0)]
    assert sung_together(noise, 16000, words) == [False, True]
    assert sung_together(noise * [[1], [0.1]], 16000, words) == [False, False]  # faint traces don't count
    print("All checks passed")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.WARNING)
    ap = argparse.ArgumentParser()
    ap.add_argument("video_id", nargs="?")
    ap.add_argument("--check", action="store_true")
    a = ap.parse_args()
    if a.check:
        check()
    elif a.video_id and VIDEO_ID.fullmatch(a.video_id):
        import banana
        folder = WORK / f"{a.video_id}-test"  # not the folder the helper uses, because it deletes that one
        folder.mkdir(parents=True, exist_ok=True)
        done = make(folder, lambda s: print("...", s, flush=True), *banana.download(a.video_id, folder))
        print(json.dumps(done, ensure_ascii=False, indent=2))
    else:
        ap.error("give a banana's id (put -- first if it starts with a dash), or --check")
