"""Add-ons: folders of code that give OpenSing more to do. It ships none, and works without any.
docs/addons.md is the guide for building one; this file is what loads and runs them.

An add-on is a folder with two files:

    addon.json   {"name": "hello", "title": "Hello", "description": "...", "version": "1.0.0", "api": 1}
    addon.py     def setup(opensing): ...

The app installs add-ons into the data folder (helper/addons/<name>) and keeps helper/addons.json, which says which
are switched off and which folders are loaded straight from disk while someone builds one. The helper loads each
add-on as it starts and calls its setup(opensing) once. There the add-on says what it offers:

    opensing.source(search, get, details=None)   somewhere songs come from
    opensing.store(find, fetch)                  somewhere finished songs are kept
    opensing.format(extensions, read, name)      a kind of file in the music folder that OpenSing can then play
    opensing.lyrics(find)                        somewhere a song's words come from, when one is made
    opensing.finish(function)                    a last step when a song is made, before it is saved
    opensing.maker(name, label, make)            somewhere else songs are made: another machine, or a service
    opensing.sound_card(match, inputs, outputs)  how a sound card is laid out: which inputs are microphones
    opensing.tv_look(css, logo)                  how the TV page looks: everything but the join code
    opensing.guest_card(title, note, fields, actions)  something more for guests to do, on their phones
    opensing.request_fields(fields)              more to fill in when someone asks for a song: a note, a dedication
    opensing.colours(colours)                    more colours for singers to choose from
    opensing.queue_button(label, run)            a button on each song in the queue, on the guests' phones
    opensing.label(qid, text)                    a few words on a song in the queue, for the host and the guests
    opensing.host_button(label, run)             a button for the host on each song in the queue, in admin
    opensing.host_card(title, note, fields, actions)  a card for the host on the Live tab, also on their phone
    opensing.show(where, text)                   words for everybody: "guests", "tv", or "host"
    opensing.burst(text, by)                     something that floats up the TV and fades: a reaction
    opensing.join_address(url), opensing.door    another way in for guests than this Wi-Fi, which the add-on brings
    opensing.effect(name, label, create, tip)    an effect on the microphones, with a slider of its own
    opensing.preset(name, amounts)               a ready-made mix of effects
    opensing.on(event, function)                 ready, song_made, song_requested, song_started, song_ended, singer_joined, queue_changed
    opensing.now_buttons(labels, run, title)     a few choices on the song being sung, on the guests' phones: a rating
    opensing.helper                              the folder of OpenSing's own helper, for a maker that runs its code elsewhere
    opensing.card(note, fields, actions, status) its card in the Add-ons tab, drawn by the app

One add-on may offer any number of these: they are parts to build with, not kinds of add-on.
    opensing.settings, opensing.secrets          its own saved values, and the computer's keychain
    opensing.server, opensing.auth               OpenSing on this computer, once "ready"
    opensing.Problem("words for the host")       raise it when something goes wrong
    opensing.log("for the helper's log")         and, while it is being built, its card

An add-on that fails is switched off for this run, with the reason on its card, and the party carries on.

    python addons.py --check                     tests this file with the example add-on
    python addons.py new <folder> <parts...>     starts an add-on: a working one with the parts you name
    python addons.py try <folder> [...]          tries an add-on from its folder, without the app (docs/addons.md);
                                                 several steps in one go with --then between them
    python addons.py run <name> <action>         what the app runs for a card's button (the card's values on stdin)
"""
import copy
import functools
import importlib.util
import inspect
import json
import logging
import sys
import tempfile
import time
from collections import deque
from pathlib import Path

import make

API = 1  # goes up when an add-on written for this file would no longer work
ROOT = make.DATA / "addons"
STATE = make.DATA / "addons.json"
NAME = __import__("re").compile(r"[a-z0-9][a-z0-9-]{0,39}")
Problem = make.SongError  # its text is shown to the host or the guest as it is
loaded = {}
outbox = None  # the helper sets this: a function that sends the party a message, for opensing.label
kept = {}  # for each add-on being built, by name: its recent log lines and how long each part last took. Kept when it
           # is loaded again, so its card still shows what happened before the change


class Settings:
    """A few values the add-on wants kept, in a file of its own in the data folder."""

    turn = __import__("threading").RLock()  # in this program, one reader or writer of settings at a time

    def __init__(self, name):
        self.file = make.DATA / "addon-settings" / f"{name}.json"

    def all(self, sure=False):
        # On Windows a file being swapped in by a writer can't be read for an instant. That must never look like
        # "nothing saved": a reader would get defaults, and a writer would save over everything else. So it is tried
        # again for a second, and a writer (sure) gives up rather than write over what it couldn't read.
        import time
        for _ in range(20):
            try:
                with Settings.turn:
                    return json.loads(self.file.read_text(encoding="utf-8"))
            except FileNotFoundError:
                return {}
            except (OSError, ValueError):  # another program (a card's button) is writing it this instant
                time.sleep(0.05)
        if sure:
            raise OSError(f"{self.file.name} can't be read just now")
        return {}

    def get(self, key, default=None):
        return self.all().get(key, default)

    def set(self, key, value):
        # The whole file is read, changed and swapped in, so a reader never sees half a file. Two writers at the same
        # moment (the helper and a card's button) can still lose one of the two changes.
        import time
        self.file.parent.mkdir(parents=True, exist_ok=True)
        fresh = self.file.with_suffix(f".{__import__('os').getpid()}.{__import__('threading').get_ident()}.tmp")
        with Settings.turn:
            fresh.write_text(json.dumps({**self.all(sure=True), key: value}, indent=1), encoding="utf-8")
            for attempt in range(40):
                try:
                    return fresh.replace(self.file)
                except PermissionError:  # another program is reading it this instant
                    time.sleep(0.05)
            fresh.replace(self.file)


class Secrets:
    """Passwords and passes, kept by the operating system (Windows Credential Manager, the Mac's Keychain)."""
    PART = 1000  # Windows keeps at most 1280 characters under one name, so a long value is kept in parts
    trying = None  # only under `try` on a Python without the keychain library: a plain file to keep them in
    used = False

    def _file(self, change=None):
        Secrets.used = True
        try:
            kept = json.loads(Secrets.trying.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            kept = {}
        if change:
            change(kept.setdefault(self.service, {}))
            Secrets.trying.write_text(json.dumps(kept), encoding="utf-8")
        return kept.get(self.service, {})

    def __init__(self, name):
        self.service = f"OpenSing add-on: {name}"

    def get(self, key):
        if Secrets.trying:
            return self._file().get(key, "")
        import keyring
        parts = []
        while (part := keyring.get_password(self.service, f"{key}.{len(parts)}")):
            parts.append(part)
        return "".join(parts)

    def set(self, key, value):
        if Secrets.trying:
            return self._file(lambda mine: mine.update({key: value}))
        import keyring
        self.delete(key)
        for i in range(0, len(value), self.PART):
            keyring.set_password(self.service, f"{key}.{i // self.PART}", value[i:i + self.PART])

    def delete(self, key):
        if Secrets.trying:
            return self._file(lambda mine: mine.pop(key, None))
        import keyring
        n = 0
        while keyring.get_password(self.service, f"{key}.{n}"):
            keyring.delete_password(self.service, f"{key}.{n}")
            n += 1


class Addon:
    """What setup(opensing) is given. One per add-on."""
    Problem = Problem

    def __init__(self, folder, about, built=False):
        self.folder, self.name = folder, about["name"]
        # Loaded from a folder where someone is building it: its card shows its own log and how long each part took.
        self.built = built
        self._log, self._took = kept.setdefault(self.name, (deque(maxlen=20), {})) if built else (None, None)
        self.title, self.version = str(about.get("title") or self.name)[:60], str(about.get("version") or "")[:20]
        self.settings, self.secrets = Settings(self.name), Secrets(self.name)
        self.server, self.auth = None, None
        self.error = ""
        self.closed = False  # True once this add-on has been loaded again: a thread it started should then stop
        self._source, self._store, self._handlers, self._card = None, None, {}, None
        self._formats, self._lyrics, self._finish, self._effects, self._presets = [], [], [], [], {}
        self._makers, self._cards, self._looks, self._guest, self._request, self._colours, self._queue = [], [], [], None, [], [], None
        self._styles, self._timers = [], {}
        self._host_button, self._host_card, self._now = None, None, None

    def source(self, search, get, details=None):
        """Somewhere songs come from. search(text) returns a list of {"id", "title", "artist", "duration"}, or
        {"items": that list, "note": "a line shown above them"}. An id is 11 letters, digits, - or _.
        get(id, folder) saves the song's audio in folder and returns (its path, details or None).
        details(id) returns those details alone: what make.py reads to find the song's lyrics."""
        self._source = {"search": self._timed("search", search), "get": self._timed("get", get), "details": self._timed("details", details)}

    def store(self, find, fetch, original=None):
        """Somewhere finished songs are kept. find(text) returns songs it has that this computer may not:
        {"id", "title", "artist", "duration", "kind"}, kind being audio, cdg or video.
        fetch(id, folder, progress) writes one song's finished files into folder and returns
        {"title", "artist", "duration", "lyrics", "stats", "files": [their names]}, or None if it hasn't got it.
        original(id, folder), if the store keeps original recordings: writes that song's into folder and returns its
        path, or None. It is asked when the host presses Make again on a song whose original isn't on this computer."""
        self._store = {"find": self._timed("find", find), "fetch": self._timed("fetch", fetch), "original": self._timed("original", original)}

    def format(self, extensions, read, name, about=None):
        """A kind of file in the host's music folder. extensions: [".xyz"]. name: what to call it in the list.
        read(path, folder, progress) writes a finished song's files into folder and returns the same as a store's
        fetch. about(path), optional, returns {"title", "artist", "duration"} for the list; without it the file's
        name is used."""
        self._formats.append({"extensions": [str(e).lower() for e in extensions], "read": self._timed("read", read), "name": str(name)[:30], "about": about})

    def lyrics(self, find):
        """Somewhere a song's words come from. When a song is made on this computer, find(song) is asked before
        OpenSing looks elsewhere. song is {"title", "artist", "duration", "file": the audio's path}. Return the words
        as text, one line of the song per line, timed ("[01:02.50] words", the LRC way) or not; or None to pass."""
        self._lyrics.append(self._timed("lyrics", find))

    def finish(self, function):
        """A last step when a song is made on this computer. function(folder, song) is called with the song's
        finished files in folder (backing.m4a, lead.m4a, lyrics.json, and bvox.m4a if it has one) and
        song = {"id", "title", "artist", "duration", "lyrics"}. It may change those files in place."""
        self._finish.append(self._timed("last step", function))

    def maker(self, name, label, make, ready=None):
        """Somewhere songs are made, besides this computer: another machine, or a service. It becomes a choice under
        Making songs in Settings. name: lower-case letters, digits and hyphens.
        make(folder, progress, original, info, title, artist) is given the song's audio (original, a path) and what
        is known about it (info: a dict or None; title and artist: text, maybe empty). It writes backing.m4a, lead.m4a
        and lyrics.json into folder (and bvox.m4a if it separates backing vocals), and returns
        {"title", "artist", "duration", "lyrics", "stats"}: the same as OpenSing's own maker does.
        ready(), if given, says whether it can be used now: True, or a line saying why not ("Paste your key
        first"). While it can't, the choice is greyed out with that line, and songs are made on this computer."""
        if not NAME.fullmatch(str(name)) or name == "computer":
            raise Problem("A maker's name must be lower-case letters, digits and hyphens, and not computer")
        self._makers.append({"id": name, "label": str(label)[:30], "make": self._timed("make", make), "ready": ready})

    def sound_card(self, match, inputs=None, outputs=None, latency=None, blocksize=None, rate=None):
        """How a sound card is laid out, for the voice mix. match: text in the card's name, in any case.
        inputs: the card's input numbers that are microphones, counted from 1 as printed on it, four at most
        (without this, its first four). outputs: the output numbers the voices are sent to (without this, 1 and 2).
        latency, blocksize, rate: what the card needs to open with a low delay, if the usual tries don't work:
        latency is "low", "high" or seconds; blocksize is samples, 0 for the card's own choice; rate is in Hz."""
        self._cards.append({"match": str(match).lower(), "inputs": [int(n) for n in inputs or []][:4], "outputs": [int(n) for n in outputs or []][:8],
                            "latency": latency, "blocksize": blocksize, "rate": rate, "from": self.title})

    def guest_card(self, title, note="", fields=(), actions=()):
        """Something more for guests to do, on their phones: a vote, a dedication, a request to the bar. The guests'
        page gets a More tab with this card on it, drawn by OpenSing in its own look; no code of the add-on runs
        on the phones. fields: as for card(), "text" or "choice". actions: [{"name", "label", "run", "primary"}].
        run(values, guest) is called in the helper when a guest presses the button, with the fields as a dict and
        guest = {"name": the name they joined with}. It returns a line to show that guest, or raises
        opensing.Problem. Guests can press often: be quick, and don't trust what they type."""
        self._guest = {"title": str(title)[:40], "note": str(note)[:300], "fields": list(fields)[:6], "actions": list(actions)[:4]}

    def queue_button(self, label, run):
        """A button on each song waiting in the queue, on the guests' phones: a vote, a cheer, "me too".
        run(entry, guest) is called in the helper when a guest presses it, with
        entry = {"qid", "song", "title", "artist", "singer"} and guest = {"name"}. It returns a line to show that
        guest, or raises opensing.Problem. qid is that place in the queue: use it with opensing.label."""
        self._queue = {"label": str(label)[:20], "run": run}

    def label(self, qid, text):
        """A few words on a song in the queue ("3 votes"), shown to the host in admin and to the guests in the
        queue. "" takes it off. The host decides what to do about it: the queue's order stays theirs.
        Only from the helper (an event, a guest's press): a card's own actions run elsewhere and can't."""
        if outbox:
            outbox({"type": "label", "addon": self.name, "qid": qid, "text": str(text)[:30]})

    @property
    def helper(self):
        """The folder of OpenSing's own helper, as a path. For a maker that runs OpenSing's own song making somewhere
        else: make.py (make.make is what makes a song here), firstrun.py (the models) and requirements.txt are in
        it. They are OpenSing's, and change with it: read them, don't change them."""
        return Path(__file__).resolve().parent

    def now_buttons(self, labels, run, title=""):
        """A few choices on the song being sung, on the guests' phones: a rating from 1 to 5, a cheer or a boo.
        labels: the buttons' words, twelve at most. title: a few words before them ("Rate this singer").
        run(entry, guest, choice) is called in the helper when a guest presses one, with entry =
        {"qid", "song", "title", "artist", "singer"}, guest = {"name", "id"}, and choice the label pressed. It
        returns a line to show that guest, or raises opensing.Problem."""
        self._now = {"labels": [str(x)[:12] for x in list(labels)[:12]], "title": str(title)[:40], "run": run}

    def host_button(self, label, run):
        """A button for the host on each song in the queue, in admin (on their phone too). run(entry) is called in
        the helper with entry = {"qid", "song", "title", "artist", "singer"} and returns a line to show the host,
        or raises opensing.Problem."""
        self._host_button = {"label": str(label)[:20], "run": run}

    def host_card(self, title, note="", fields=(), actions=()):
        """A card for the host to use during the party, on the Live tab, and so also in admin on their phone.
        (The add-on's card in the Add-ons tab is for setting it up, on the computer.) fields: "text" or "choice".
        actions: [{"name", "label", "run", "primary"}]; run(values) is called in the helper and returns a line to
        show the host, or raises opensing.Problem. opensing.show("host", text) puts words on the card."""
        self._host_card = {"title": str(title)[:40], "note": str(note)[:300], "fields": list(fields)[:6], "actions": list(actions)[:4]}

    def show(self, where, text, seconds=None):
        """Words for everybody, drawn by OpenSing, until changed. "" takes them away.
        where: "guests": a line at the top of every guest's page;
               "tv": a box on the TV, up to six short lines (separate them with a new line): a score, a tally;
               "more": words on this add-on's guest card, for every guest: up to twenty lines, a table of scores;
               "host": words on this add-on's host card, up to twenty lines;
               "card": a line on this add-on's own row in the Add-ons tab: a count, what it is doing now.
        seconds: take it away again by itself after that long (an end-of-song total, a "well done").
        Text that is too long is cut. From anywhere in the helper once it is ready (an event, a press, a maker at
        work, a thread of the add-on's own); not from the Add-ons tab's card actions, which run elsewhere."""
        if where not in ("guests", "tv", "host", "more", "card"):
            raise Problem('show() goes to "guests", "tv", "more", "host" or "card"')
        if old := self._timers.pop(where, None):
            old.cancel()
        if outbox:
            outbox({"type": "show", "addon": self.name, "where": where, "text": str(text)[:1000]})
            if seconds and text and not TRY:
                import threading
                self._timers[where] = t = threading.Timer(float(seconds), lambda: self._timers.get(where) is t and self.show(where, ""))
                t.daemon = True
                t.start()
            elif seconds and text:
                outbox({"type": "note", "text": f"  (taken away after {seconds:g} seconds)"})

    @property
    def door(self):
        """The address of OpenSing's door for add-ons, on this computer (http://127.0.0.1:port), or None when OpenSing
        isn't running. An add-on that brings guests in another way (a tunnel, a relay, a server of its own) sends
        them here. Everyone who comes through is a guest from outside: they need the party's code like any guest,
        and the host's controls can't be reached this way. How they get to the door, and how that is secured, is the
        add-on's own business."""
        return __import__("os").environ.get("OPENSING_DOOR") or None

    def join_address(self, url, shown=None):
        """Where guests join, in place of this computer's address on the Wi-Fi. url is a whole address
        ("https://party.example.com/tonight"): it is what the QR code opens. shown is what the TV and admin write
        for it ("party.example.com"); without it, the address itself, less its https://. "" for url gives the Wi-Fi
        address back. The address must lead to opensing.door.
        Only from the helper (the "ready" event, a host's press), not from the Add-ons tab's card."""
        if outbox:
            outbox({"type": "join", "addon": self.name, "url": str(url)[:200], "shown": str(shown or "")[:60]})

    def tv_css(self, css):
        """Styles added to the TV page whatever look it wears, from every add-on that brings some: what a scene looks
        like and how it moves, how this add-on's bursts look. Prefix your own names with the add-on's. The rules of a
        look apply: no scripts, and the join code must stay as easy to scan, or the TV takes all added styles off."""
        if not isinstance(css, str) or len(css) > 100_000:
            raise Problem("tv_css must be text, 100,000 characters at most")
        self._styles[:] = [css]

    def scene(self, name, seconds=5, text="", solid=False):
        """An animation of this add-on's own on the TV, over everything but the join code, for a few seconds: fireworks
        when a song ends, a curtain when one starts. OpenSing puts an empty layer on the page and takes it away again;
        your tv_css draws and moves it. The layer is <div class="scene scene-NAME"> holding <b>text</b> (if any) and
        forty empty <i> elements to style as sparks, confetti, hands: i:nth-of-type(n) tells them apart.
        solid=True makes it a screen of its own: what the page was showing (the song that ended, who is next) is
        covered for those seconds, and comes back after. Without it the scene is drawn over the page, which shows through.
        name: lower-case letters, digits and hyphens. seconds: 30 at most. From anywhere in the helper."""
        if not NAME.fullmatch(str(name)):
            raise Problem("A scene's name is lower-case letters, digits and hyphens")
        if outbox:
            outbox({"type": "scene", "addon": self.name, "name": name, "seconds": max(1, min(30, float(seconds))), "text": str(text)[:60], "solid": bool(solid)})

    def burst(self, text, by=None, where="right", phones=False):
        """Something that floats up the TV and fades away in a few seconds, like a reaction in a video call: an
        emoji, a word or two (eight characters at most). by: a name to write small beside it, if you like.
        OpenSing draws and moves it, clear of the lyrics and the join code, and keeps the screen readable: with
        too many at once, the extra ones are dropped. Nothing is kept: a TV that opens later doesn't see old ones.
        where: "right" (the strip beside the lyrics), "left", or "across" the whole width.
        phones: True shows it on every guest's phone too, floating up their page.
        From anywhere in the helper."""
        if where not in ("right", "left", "across"):
            raise Problem('burst() goes "right", "left" or "across"')
        if outbox:
            outbox({"type": "burst", "addon": self.name, "text": str(text)[:8], "by": str(by or "")[:14], "where": where, "phones": bool(phones)})

    def now_buttons_on(self, on):
        """Shows or hides this add-on's now_buttons on the guests' phones, for a host's off switch."""
        if outbox:
            outbox({"type": "nowOn", "addon": self.name, "on": bool(on)})

    def keep(self, song, again=False):
        """Brings a song this add-on's store has into this computer's library now, without anyone asking for it: for a
        store that wants its whole collection here, listed under Songs and ready when the internet isn't. The helper
        takes them one at a time, when it isn't making a song, through the store's own fetch(). One that is here
        already is left alone, unless again=True: then the store's copy replaces it (a newer one, made again
        elsewhere). fetch() may return "made_at" ("YYYY-MM-DD HH:MM:SS", UTC) so the song keeps the time it was made.
        From anywhere in the helper."""
        if outbox:
            outbox({"type": "keep", "addon": self.name, "song": str(song), "again": bool(again)})

    def songs(self):
        """The songs in this computer's library: [{"id", "title", "artist", "duration", "lyrics", "made_at", "stats",
        "old"}]. made_at is when it was made ("YYYY-MM-DD HH:MM:SS", UTC). old is True for a song made by an earlier
        generation of song making than this OpenSing's: one worth making again (Make again, under Songs). From the helper, once it is ready."""
        import requests
        r = requests.get(f"{self.server}/api/songs?full=1", headers=self.auth, timeout=30)
        r.raise_for_status()
        return r.json()  # the party says which are old, as it does for the Songs tab

    def remove(self, song):
        """Takes a song out of this computer's library, files and all: for a store whose host threw it away on another
        computer. A song in the queue or being sung is left alone. This is not passed back as a song_removed event."""
        if outbox:
            outbox({"type": "removeSong", "id": str(song)})

    def lists(self):
        """The lists the host made under Songs (not the built-in charts), as they are now:
        [{"name", "songs": [ids], "hidden"}]. The lists_changed event says when the host changes them."""
        return [dict(x) for x in lists_now]

    def set_lists(self, lists):
        """Replaces the host's own lists with these ([{"name", "songs": [ids], "hidden"}]): for an add-on that keeps
        them somewhere several computers share. The built-in charts stay. This is not passed back as lists_changed."""
        global lists_now
        lists_now = [{"name": str(x.get("name", ""))[:40], "songs": list(x.get("songs", [])), "hidden": bool(x.get("hidden"))} for x in lists]
        if outbox:
            outbox({"type": "setLists", "lists": lists_now})

    def refresh(self):
        """Asks OpenSing to look at this add-on again now: its card's status() and its makers' ready() are asked
        afresh and admin is told. For when something changed by itself (a connection dropped, a download ended).
        Only from the helper; at most once every few seconds."""
        if outbox:
            outbox({"type": "refresh"})

    def request_fields(self, fields):
        """More to fill in when someone asks for a song, on the guests' phones: a note for the host, a dedication,
        the key they want. fields: [{"name", "label", "placeholder"}], "text" or "choice" as for card(). What a guest
        fills in is kept with their request: the host sees it on that song in the queue, and the "song_requested"
        event carries it."""
        self._request = [dict(f) for f in list(fields)[:4]]

    def colours(self, colours):
        """More colours for singers to choose from, wherever the colours are offered and shown: the guests' phones,
        the queue, the TV. colours: [{"name": "Hot pink", "c": "#ff4fa3", "deep": "#3a0a22", "pale": "#ffe6f2"}]:
        the colour itself, a dark shade of it for backgrounds, and a pale one for text on that dark."""
        hexa = __import__("re").compile(r"#[0-9a-fA-F]{6}")
        for c in colours:
            if not all(isinstance(c.get(k), str) and hexa.fullmatch(c[k]) for k in ("c", "deep", "pale")) or not str(c.get("name", "")).strip():
                raise Problem('A colour needs a "name", and "c", "deep" and "pale" as #rrggbb')
        self._colours = [{"name": str(c["name"])[:24], "c": c["c"], "deep": c["deep"], "pale": c["pale"]} for c in list(colours)[:6]]

    def tv_look(self, css, logo=None):
        """How the TV page looks, wherever it is shown: the TV window, a Chromecast, admin's preview. There is no
        setting for it: the TV wears the look while this add-on is on. css is added to the page after its own
        styles, so it can change anything: colours, type, where things are, the lyrics, the logo (docs/addons.md
        lists the page's parts). logo, if given, is the words shown in place of "OpenSing".
        Use opensing.image("file.png") to put a picture from the add-on's folder into the css.
        The join code is the one thing that stays: it is drawn where the css can't reach, and if a look hides it,
        covers it or shrinks it, the TV goes back to its own look and the add-on's row says why.
        One look at a time: with several add-ons that bring one, the first is worn."""
        if not isinstance(css, str) or len(css) > 300_000:
            raise Problem("A look's css must be text, 300,000 characters at most")
        self._looks[:] = [{"id": self.name, "from": self.title, "css": css, "logo": str(logo or "")[:60]}]

    def image(self, file):
        """A picture in the add-on's folder, as an address to use in css:  background: url("...")."""
        import base64
        path = self.folder / file
        kind = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml", ".webp": "image/webp", ".gif": "image/gif"}.get(path.suffix.lower())
        if not kind:
            raise Problem(f"{file} isn't a picture OpenSing can use (png, jpg, svg, webp or gif)")
        return f"data:{kind};base64,{base64.b64encode(path.read_bytes()).decode()}"

    def effect(self, name, label, create, tip=""):
        """An effect on the microphones. It gets a slider on every microphone, under Effects in the Sound tab.
        name: lower-case letters, digits and hyphens. create(rate) is called once for each microphone and returns
        process(samples, amount): samples is a numpy float32 array, one small block of that microphone's sound,
        and amount is the slider, above 0 and up to 1. It returns an array of the same length. It runs many times a
        second while people sing, so it must be quick: one that fails or is too slow is switched off."""
        if not NAME.fullmatch(str(name)):
            raise Problem("An effect's name must be lower-case letters, digits and hyphens")
        self._effects.append({"name": name, "label": str(label)[:30], "tip": str(tip)[:200], "create": create})

    def preset(self, name, amounts):
        """A ready-made mix for the Sound tab's preset list. amounts: {effect: 0 to 100}, with the built-in effects
        rev, echo, retro, bass and treble (those two are flat at 50), and the names of add-ons' effects."""
        self._presets[str(name)[:30]] = {str(k): max(0, min(100, int(v))) for k, v in dict(amounts).items()}

    def on(self, event, function):
        """song_removed(song): the host deleted a song from the library: {"id", "title", "artist"}.
        lists_changed(lists): the host changed their lists under Songs; lists is what opensing.lists() now returns.
        party_started(): the host began a new party: the queue, the singers and what add-ons were showing are
        gone. The moment to clear scores and votes.
        song_started(entry): a song has begun to play. entry is {"qid", "song", "title", "artist", "singer",
        "singer_id"}; singer_id is the singer's guest id, the same as guest["id"] when that guest presses something.
        song_ended(entry): it is over; entry also has "how": "sung" or "skipped".
        singer_joined(singer): someone new is at the party: {"singer", "singer_id"}. A guest joining from their phone,
        or a name the host or a guest added a song for. Not sent when a phone comes back.
        queue_changed(queue): a song was added, removed or moved, or one left the queue to be sung. queue is the songs
        waiting, in order: [{"qid", "song", "title", "artist", "singer"}], without anyone's id. Also sent
        when the helper starts, and it can come again with the same queue.
        song_requested(request): someone asked for a song. request is {"song", "title", "artist", "singer", "by",
        "notes": {field: text}}, with what they filled in for this add-on's request_fields.
        ready(): the helper has started, and opensing.server and opensing.auth are set.
        song_made(song): a song was just made or added on this computer, also one a store supplied. song is
        {"id", "title", "artist", "duration", "lyrics"}, and its files can be read from opensing.server."""
        self._handlers.setdefault(event, []).append(self._timed(event, function))

    def card(self, note="", fields=(), actions=(), status=None, guide=None, steps=(), **newer):
        """The add-on's card, in the Add-ons tab. The app draws it; no code of the add-on runs in the page.
        fields: [{"name", "label", "kind"}], kind being "text" (the usual; with "placeholder"), "secret" (a password),
        "choice" (with "options": ["a", "b"] or [{"value", "label"}]), "switch" (on or off), or "slider" (with
        "min", "max", "step"). run(values) gets text for the first three, True or False, or a number.
        actions: [{"name", "label", "run": function, "primary": True for the main one}]. run(values) gets the
        fields as a dict and returns a line to show, or raises opensing.Problem.
        A field or an action with "advanced": True is kept under an Advanced heading that is closed until the host
        opens it: the manual way, the rarely needed. guide: an https address of instructions, shown as a link.
        steps: how to set it up, a line each, shown as a numbered list under "How to set it up", closed until opened.
        Keep note to a sentence or two on what the add-on does. (What a newer OpenSing's card takes and this one
        doesn't know is left out, so an add-on written for the newer one still loads.)
        status() returns {"text": a line, "values": {field: text}, "hide": [action names], "labels": {action: label},
        "attention": {"text": ..., "action": name}}, all optional. attention is shown when OpenSing opens."""
        self._card = {"note": str(note), "fields": list(fields), "actions": list(actions), "status": status, "guide": str(guide or ""), "steps": [str(x) for x in steps]}

    def log(self, text):
        logging.warning("%s: %s", self.title, text)
        if self.built:
            for line in str(text).splitlines() or [""]:
                self._note(line)

    def _note(self, line):
        self._log.append(f"{time.strftime('%H:%M:%S')} {line}"[:200])  # the deque keeps the newest 20

    def _timed(self, part, function):
        """For an add-on being built: the function, timed each time it is called, and its failures kept for its card.
        Only how long it took and the name of what it raised are kept, never what it was given or the error's text
        (which can hold it). One that returns a generator is timed until the generator is done or closed."""
        if not self.built or not callable(function):
            return function

        def through(items, began):
            try:
                return (yield from items)
            except Exception as e:  # not GeneratorExit: closing it early isn't a failure
                self._note(f"{part} failed: {type(e).__name__}")
                raise
            finally:
                self._took[part] = round(time.perf_counter() - began, 3)

        @functools.wraps(function)
        def timed(*args, **kwargs):
            began = time.perf_counter()
            try:
                out = function(*args, **kwargs)
            except Exception as e:
                self._note(f"{part} failed: {type(e).__name__}")
                self._took[part] = round(time.perf_counter() - began, 3)
                raise
            if inspect.isawaitable(out) or inspect.isasyncgen(out):
                return out  # not awaited here, so it has no time to keep
            if inspect.isgenerator(out):  # one already started elsewhere isn't ours to time
                return through(out, began) if inspect.getgeneratorstate(out) == inspect.GEN_CREATED else out
            self._took[part] = round(time.perf_counter() - began, 3)
            return out
        return timed


def folders():
    """Each add-on's folder: those installed, then those loaded from where they are being built. Not the ones off."""
    try:
        state = json.loads(STATE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        state = {}
    found = [p for p in sorted(ROOT.glob("*")) if p.is_dir()] + [Path(p) for p in state.get("local", [])]
    return [p for p in found if (p / "addon.json").is_file()], set(state.get("off", []))


def load_folder(folder, off=(), only=None):
    """Loads the add-on in one folder, unless it's loaded, off, or not the one wanted. Returns it, or None."""
    try:
        about = json.loads((folder / "addon.json").read_text(encoding="utf-8"))
        name = about.get("name")
        if not isinstance(name, str) or not NAME.fullmatch(name):
            raise ValueError("its name must be lower-case letters, digits and hyphens")
    except (OSError, ValueError, AttributeError) as e:
        logging.warning("The add-on in %s has no usable addon.json: %s", folder, e)
        return None
    if name in loaded or name in off or (only and name != only):
        return None
    addon = loaded[name] = Addon(folder, about, built=folder.parent != ROOT)  # not installed: loaded from where it is built
    try:
        if about.get("api") != API:
            raise Problem(f"It was made for another version of OpenSing (add-on API {about.get('api')}, this is {API})")
        spec = importlib.util.spec_from_file_location(f"opensing_addon_{name.replace('-', '_')}", folder / "addon.py")
        module = importlib.util.module_from_spec(spec)
        sys.path.append(str(folder))  # so the add-on can keep code in files of its own next to addon.py
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        module.setup(addon)
    except Exception as e:
        addon.error = str(e)[:200] or type(e).__name__
        addon._source = addon._store = addon._card = None
        addon._handlers, addon._formats, addon._lyrics, addon._finish, addon._effects, addon._presets = {}, [], [], [], [], {}
        addon._makers, addon._cards, addon._looks, addon._guest, addon._request, addon._colours, addon._queue = [], [], [], None, [], [], None
        addon._styles = []
        addon._host_button, addon._host_card, addon._now = None, None, None
        logging.warning("The %s add-on didn't load: %s", name, e)
    return addon


def load(only=None):
    """Loads the add-ons that aren't loaded yet. Returns them all, by name."""
    found, off = folders()
    for folder in found:
        load_folder(folder, off, only)
    return loaded


def signature(settings=False):
    """Changes whenever a file of any add-on does (and, if asked, any add-on's saved settings): the helper and the
    voice mix look at it every second, and load the add-ons again when it has changed."""
    found, _ = folders()
    files = [p for folder in found for p in folder.iterdir() if p.is_file()]
    if settings:
        files += list((make.DATA / "addon-settings").glob("*.json"))
    seen = []
    for p in files:
        try:
            seen.append((str(p), p.stat().st_mtime_ns, p.stat().st_size))
        except OSError:  # being written at this moment: the next look sees it
            pass
    return sorted(seen)


def reload():
    """Loads every add-on afresh, from its files as they are now. What the old ones registered is dropped. A thread
    an old one started carries on, so it should watch opensing.closed and stop when that is True."""
    found, _ = folders()
    for a in loaded.values():
        a.closed = True
    for name, module in list(sys.modules.items()):  # the add-ons' own code, so it is read again
        file = getattr(module, "__file__", None)
        if name.startswith("opensing_addon_") or (file and any(Path(file).parent == folder for folder in found)):
            del sys.modules[name]
    loaded.clear()
    return load()


def sources():
    return [a._source for a in loaded.values() if a._source]


def stores():
    return any(a._store for a in loaded.values())


def find(query):
    """Songs from every add-on's store."""
    items = []
    for a in loaded.values():
        if a._store:
            try:
                items += a._store["find"](query) or []
            except Exception as e:
                logging.warning("%s: its search failed: %s", a.title, e)
    return items


def fetch(song, folder, progress):
    """The first store that has this song supplies its files. None if no store has it."""
    for a in loaded.values():
        if a._store:
            try:
                ready = a._store["fetch"](song, folder, progress)
            except Problem:  # the store has it but can't hand it over: the host is told why, in its words
                raise
            except Exception as e:
                logging.warning("%s: couldn't supply %s: %s", a.title, song, e)
                continue
            if ready:
                return ready
    return None


def original(song, folder):
    """A song's original recording, from the first store that keeps it: its path in folder, or None."""
    for a in loaded.values():
        if a._store and a._store.get("original"):
            try:
                path = a._store["original"](song, folder)
            except Exception as e:
                logging.warning("%s: couldn't supply the original of %s: %s", a.title, song, e)
                continue
            if path:
                return Path(path)
    return None


def formats():
    """Every kind of file add-ons can read, by extension. The first add-on to name an extension has it."""
    found = {}
    for a in loaded.values():
        for f in a._formats:
            for ext in f["extensions"]:
                found.setdefault(ext, f)
    return found


def lyrics(song):
    """A song's words from the first add-on that has them, as text; or None."""
    for a in loaded.values():
        for find in a._lyrics:
            try:
                words = find(song)
            except Exception as e:
                logging.warning("%s: couldn't look for the words: %s", a.title, e)
                continue
            if isinstance(words, str) and words.strip():
                return words
    return None


def finish(folder, song):
    """Every add-on's last step, in turn. One that fails is skipped; the song is saved as it is by then."""
    for a in loaded.values():
        for function in a._finish:
            try:
                function(folder, song)
            except Exception as e:
                logging.warning("%s: its last step failed: %s", a.title, e)


def answered(ask, seconds=8):
    """What an add-on answers to a question OpenSing asks while it says hello to the party (is your maker ready? how
    is your card?), without letting a slow answer hold the helper up: a keychain that puts a question on the screen
    can take as long as the host does. One that hasn't answered in time is asked again when it has."""
    import threading
    got = {}

    def work():
        try:
            got["value"] = ask()
        except Exception as e:
            got["error"] = e
    t = threading.Thread(target=work, daemon=True)
    t.start()
    t.join(seconds)
    if t.is_alive():
        threading.Thread(target=lambda: (t.join(), outbox and outbox({"type": "refresh"})), daemon=True).start()
        raise TimeoutError("it hasn't answered yet. If this computer is asking to use its keychain, answer that")
    if "error" in got:
        raise got["error"]
    return got["value"]


def maker_list():
    """For admin: each maker, and whether it can be used now."""
    found = []
    for name, m in makers().items():
        try:
            said = answered(m["ready"]) if m["ready"] else True
        except Exception as e:
            said = f"It couldn't say whether it is ready: {e}"
        found.append({"id": name, "label": m["label"], "ready": said is True, "why": "" if said is True else str(said or "It isn't ready")[:120]})
    return found


def makers():
    """Every place add-ons can make songs, by id. The first add-on to use an id has it."""
    found = {}
    for a in loaded.values():
        for m in a._makers:
            found.setdefault(m["id"], m)
    return found


def host_buttons():
    return [{"id": name, "label": a._host_button["label"]} for name, a in loaded.items() if a._host_button]


def host_cards():
    return [{"id": name, "title": a._host_card["title"], "note": a._host_card["note"],
             "fields": [{k: f[k] for k in ("name", "label", "placeholder", "kind", "options") if k in f} for f in a._host_card["fields"]],
             "actions": [{k: x[k] for k in ("name", "label", "primary") if k in x} for x in a._host_card["actions"]]}
            for name, a in loaded.items() if a._host_card]


def host_run(name, action, values, entry):
    """The host pressed an add-on's button: on a song in the queue (entry), or on its host card (action, values)."""
    addon = loaded.get(name)
    todo = None
    if addon and entry:
        todo = addon._host_button and (lambda: addon._host_button["run"](entry))
    elif addon and addon._host_card:
        run = next((x["run"] for x in addon._host_card["actions"] if x["name"] == action), None)
        todo = run and (lambda: run(values))
    if not todo:
        return False, "That isn't there any more."
    try:
        return True, str(todo() or "Done.")[:300]
    except Problem as e:
        return False, str(e)[:300]
    except Exception as e:
        logging.warning("%s: the host's press failed: %s", addon.title, e)
        if TRY:
            faulted.append(f"it failed: {e!r}")
        return False, "That didn't work."


def now_buttons():
    return [{"id": name, "title": a._now["title"], "labels": a._now["labels"]} for name, a in loaded.items() if a._now]


def now_run(name, entry, guest, choice):
    """A guest chose one of an add-on's buttons on the song being sung."""
    addon = loaded.get(name)
    if not addon or not addon._now or choice not in addon._now["labels"]:
        if TRY:
            faulted.append(f"it has no choice {choice!r}")
        return False, "That isn't there any more."
    try:
        return True, str(addon._now["run"](entry, guest, choice) or "Done.")[:300]
    except Problem as e:
        return False, str(e)[:300]
    except Exception as e:
        logging.warning("%s: a guest's choice on the song failed: %s", addon.title, e)
        if TRY:
            faulted.append(f"it failed: {e!r}")
        return False, "That didn't work."


def queue_buttons():
    return [{"id": name, "label": a._queue["label"]} for name, a in loaded.items() if a._queue]


def queue_run(name, entry, guest):
    """A guest pressed an add-on's button on a song in the queue. Returns (whether it worked, the line to show)."""
    addon = loaded.get(name)
    if not addon or not addon._queue:
        return False, "That isn't there any more."
    try:
        return True, str(addon._queue["run"](entry, guest) or "Done.")[:300]
    except Problem as e:
        return False, str(e)[:300]
    except Exception as e:
        logging.warning("%s: a guest's press on the queue failed: %s", addon.title, e)
        if TRY:
            faulted.append(f"it failed: {e!r}")
        return False, "That didn't work."


def request_fields():
    """What add-ons ask for with a song request. A field's name is prefixed with its add-on's, so two can't clash."""
    return [{"name": f"{name}.{f['name']}", **{k: f[k] for k in ("label", "placeholder", "kind", "options") if k in f}}
            for name, a in loaded.items() for f in a._request if isinstance(f.get("name"), str)]


def colours():
    return [c for a in loaded.values() for c in a._colours]


def requested(request):
    """A guest asked for a song. Each add-on is told, with only what was filled in for its own fields."""
    notes = request.get("notes") or {}
    for name, a in loaded.items():
        mine = {k.split(".", 1)[1]: v for k, v in notes.items() if k.startswith(f"{name}.")}
        for function in a._handlers.get("song_requested", []):
            try:
                function({**request, "notes": mine})
            except Exception as e:
                logging.warning("%s: song_requested failed: %s", a.title, e)


def guest_cards():
    """What add-ons put on the guests' phones: only what a page needs to draw each card."""
    return [{"id": name, "title": a._guest["title"], "note": a._guest["note"],
             "fields": [{k: f[k] for k in ("name", "label", "placeholder", "kind", "options") if k in f} for f in a._guest["fields"]],
             "actions": [{k: x[k] for k in ("name", "label", "primary") if k in x} for x in a._guest["actions"]]}
            for name, a in loaded.items() if a._guest]


def guest_run(name, action, values, guest):
    """A guest pressed a button on an add-on's card. Returns (whether it worked, the line to show them)."""
    addon = loaded.get(name)
    todo = next((x["run"] for x in (addon._guest or {}).get("actions", []) if x["name"] == action), None) if addon else None
    if not todo:
        return False, "That isn't there any more."
    try:
        return True, str(todo(values, guest) or "Done.")[:300]
    except Problem as e:
        return False, str(e)[:300]
    except Exception as e:
        logging.warning("%s: a guest's %s failed: %s", addon.title, action, e)
        if TRY:
            faulted.append(f"it failed: {e!r}")
        return False, "That didn't work."


TRY = False  # under `try`, what would be shown is printed and nothing waits
faulted = []  # under `try`, a press that failed or was never there, as opposed to a refusal with opensing.Problem


def worn():
    """What the TV wears, as the party is told: the first look, with every add-on's tv_css after it."""
    look = next(iter(looks()), None)
    more = [(name, css) for name, a in loaded.items() for css in a._styles]
    if not look and not more:
        return []
    look = look or {"id": more[0][0], "from": loaded[more[0][0]].title, "css": "", "logo": ""}
    return [{**look, "css": "\n".join([look["css"], *(css for _, css in more)])}]


def looks():
    """The looks add-ons bring for the TV page, in the order they were loaded. The TV wears the first."""
    return [look for a in loaded.values() for look in a._looks]


def sound_cards():
    """Every sound card layout add-ons know, in the order they were loaded. The first that matches a card is used."""
    return [c for a in loaded.values() for c in a._cards]


def effects():
    """Every effect add-ons offer, as {"id", "label", "tip", "create"}. The first add-on to use a name has it."""
    found = {}
    for a in loaded.values():
        for e in a._effects:
            found.setdefault(e["name"], {"id": f"fx-{e['name']}", "label": e["label"], "tip": e["tip"], "create": e["create"]})
    return list(found.values())


def presets():
    """Add-ons' ready-made mixes, with their effects' names turned into the ids the Sound tab uses."""
    own, found = {e["id"][3:] for e in effects()}, {}
    for a in loaded.values():
        for name, amounts in a._presets.items():
            found.setdefault(name, {(f"fx-{k}" if k in own else k): v for k, v in amounts.items()})
    return found


lists_now = []  # the host's own lists, as the party last said them (opensing.lists())


def emit(event, *args):
    for a in loaded.values():
        for function in a._handlers.get(event, []):
            try:
                function(*copy.deepcopy(args))  # a copy each, so one add-on changing what it was given can't change it for the next
            except Exception as e:
                logging.warning("%s: %s failed: %s", a.title, event, e)


def ready(server, auth):
    for a in loaded.values():
        a.server, a.auth = server, auth
    emit("ready")


def adds(a):
    """What an add-on brings, in a few words each, so its card can say."""
    return ([("somewhere to find songs")] if a._source else []) + (["somewhere to keep songs"] if a._store else []) \
        + [f"{f['name']} files ({', '.join(f['extensions'])})" for f in a._formats] + (["a place to find lyrics"] if a._lyrics else []) \
        + (["a last step when a song is made"] if a._finish else []) \
        + [f"{m['label']}, a place to make songs (choose it under Making songs, in Settings)" for m in a._makers] \
        + [f"the layout of sound cards named {c['match']}" for c in a._cards] \
        + ["a look for the TV, worn while this add-on is on" for x in a._looks] + ["styles for the TV" for x in a._styles] \
        + ([f"{a._guest['title']}, on the guests' phones (under More)"] if a._guest else []) \
        + ([f"{', '.join(str(f.get('label') or f['name']) for f in a._request)}, to fill in when asking for a song"] if a._request else []) \
        + ([f"the colours {', '.join(c['name'] for c in a._colours)}"] if a._colours else []) \
        + ([f"a {a._queue['label']} button on each song in the queue, on the guests' phones"] if a._queue else []) \
        + ([f"a {a._host_button['label']} button for you on each song in the queue"] if a._host_button else []) \
        + ([f"{a._now['title'] or 'buttons'} on the song being sung, on the guests' phones ({', '.join(a._now['labels'])})"] if a._now else []) \
        + ([f"{a._host_card['title']}, a card for you on the Live tab"] if a._host_card else []) + [f"the effect {e['label']} (in the Sound tab, under each microphone's Effects)" for e in a._effects] \
        + [f"the preset {name} (in the Sound tab's preset list)" for name in a._presets]


def newest(items, limit):
    """items without the oldest, until they take at most limit characters as sent (the server drops a message over 32,000).
    A newest line too long on its own is shortened to fit."""
    while len(items) > 1 and len(json.dumps(items)) > limit:
        items = items[1:]
    while items and len(json.dumps(items)) > limit:
        items = [items[0][:-1]] if isinstance(items[0], str) and items[0] else []
    return items


def report():
    """For admin: each add-on's card and what it says now. Only text, numbers and yes or no leave here."""
    out = {}
    # The built add-ons' logs and timings share about 12,000 characters, so even many of them leave the hello room.
    # With so many that a share is too small to say anything, none of them shows a log.
    each = 12_000 // max(1, sum(a.built for a in loaded.values()))
    for name, a in loaded.items():
        says = {"title": a.title, "version": a.version, "error": a.error, "adds": adds(a), "look": bool(a._looks or a._styles)}
        if a._card:
            c = a._card
            says["note"] = c["note"][:1000]
            says["fields"] = [{k: f[k] for k in ("name", "label", "placeholder", "secret", "kind", "options", "min", "max", "step", "advanced") if k in f}
                              for f in c["fields"][:12]]
            says["actions"] = [{k: x[k] for k in ("name", "label", "primary", "advanced") if k in x} for x in c["actions"][:6]]
            if c.get("steps"):
                says["steps"] = [x[:300] for x in c["steps"][:10]]
            if c.get("guide", "").startswith("https://"):
                says["guide"] = c["guide"][:300]
            try:
                says["status"] = (answered(c["status"]) if c["status"] else None) or {}
            except Exception as e:
                says["status"] = {"text": f"It couldn't say how it is: {e}"[:200]}
        if a.built and each >= 150:  # for its card's Advanced section, while it is being built
            took = newest([(str(k)[:40], v) for k, v in list(a._took.items())[-20:]], each // 4)
            says["took"], says["log"] = dict(took), newest(list(a._log), each - len(json.dumps(took)))
        out[name] = says
    return out


def run_action(addon, action, values, progress=None):
    todo = next((x["run"] for x in (addon._card or {}).get("actions", []) if x["name"] == action), None)
    if not todo:
        raise Problem("That add-on can't do that")
    # One that takes two things is given a way to say how far it has got, for work that takes minutes.
    return todo(values, progress or (lambda *a, **k: None)) if len(inspect.signature(todo).parameters) >= 2 else todo(values)


def run(name, action, values):
    """A card's button. Returns the line to show. What it says on the way is printed for the app, a line each."""
    addon = load(only=name).get(name)
    if not addon or addon.error:
        raise Problem(addon.error if addon else "That add-on isn't installed or is switched off")

    def progress(text, done=None, total=None):
        print(json.dumps({"progress": str(text)[:200], "done": done, "total": total}), flush=True)
    return run_action(addon, action, values, progress)


SONG_ID = __import__("re").compile(r"[A-Za-z0-9_-]{11}")


def faults_in_songs(items, kinds=False):
    """What's wrong with a list of songs from search or find, in words for whoever is building the add-on."""
    if not isinstance(items, list):
        return [f"it must return a list, not {type(items).__name__}"]
    faults = []
    for n, x in enumerate(items):
        if not isinstance(x, dict):
            faults.append(f"result {n} must be a dict")
            continue
        if not isinstance(x.get("id"), str) or not SONG_ID.fullmatch(x["id"]):
            faults.append(f"result {n}: \"id\" must be exactly 11 letters, digits, - or _ (got {x.get('id')!r})")
        for key in ("title", "artist"):
            if not isinstance(x.get(key), str):
                faults.append(f"result {n}: \"{key}\" must be text")
        if not isinstance(x.get("duration"), (int, float)):
            faults.append(f"result {n}: \"duration\" must be a number of seconds")
        if kinds and x.get("kind") not in ("audio", "cdg", "video"):
            faults.append(f"result {n}: \"kind\" must be audio, cdg or video")
    return faults


def faults_in_song(ready, folder):
    """What's wrong with what a store's fetch returned and wrote."""
    if not isinstance(ready, dict):
        return [f"it must return a dict or None, not {type(ready).__name__}"]
    faults = [f"\"{key}\" is missing" for key in ("title", "artist", "duration", "lyrics", "files") if key not in ready]
    faults += [f"\"{key}\" must be text" for key in ("title", "artist") if key in ready and not isinstance(ready[key], str)]
    if "duration" in ready and (not isinstance(ready["duration"], (int, float)) or isinstance(ready["duration"], bool)):
        faults.append("\"duration\" must be a number of seconds")
    if "lyrics" in ready and ready["lyrics"] not in ("aligned", "check", "none", "cdg", "video"):
        faults.append(f"\"lyrics\" must be aligned, check, none, cdg or video (got {ready['lyrics']!r})")
    if "stats" in ready and not isinstance(ready["stats"], dict):
        faults.append("\"stats\" must be a dict")
    names = ready.get("files") if isinstance(ready.get("files"), list) else []
    allowed = ("backing.m4a", "lead.m4a", "bvox.m4a", "lyrics.json", "video.mp4", "graphics.cdg")
    faults += [f"\"files\" has {name!r}, which isn't one of {', '.join(allowed)}" for name in names if name not in allowed]
    faults += [f"\"files\" must have {name}: every song has it" for name in ("backing.m4a", "lead.m4a", "lyrics.json") if name not in names]
    faults += [f"{name} is in \"files\" but wasn't written into the folder" for name in names if not (folder / name).is_file()]
    if (folder / "lyrics.json").is_file():
        try:
            words = json.loads((folder / "lyrics.json").read_text(encoding="utf-8"))
            for n, line in enumerate(words["lines"]):
                if not all(isinstance(line.get(k), (int, float)) for k in ("t", "e")) or not isinstance(line.get("words"), list):
                    faults.append(f"lyrics.json: line {n} needs \"t\", \"e\" (seconds) and \"words\"")
                elif not all(isinstance(w.get("w"), str) and isinstance(w.get("t"), (int, float)) and isinstance(w.get("e"), (int, float)) for w in line["words"]):
                    faults.append(f"lyrics.json: each word of line {n} needs \"w\" (text), \"t\" and \"e\" (seconds)")
        except (ValueError, KeyError, TypeError, AttributeError) as e:
            faults.append(f"lyrics.json can't be read: it must be {{\"lines\": [...]}} ({e})")
    return faults


def values_from(args):
    """A card's values from the command line: field=value words (easy in any shell), or one JSON object."""
    args = [args] if isinstance(args, str) else list(args or [])
    if not args:
        return {}
    if len(args) == 1 and args[0].lstrip().startswith("{"):
        try:
            return json.loads(args[0])
        except ValueError:
            raise ValueError("That isn't JSON as this shell passed it on. Write the values as field=value instead, "
                             "for example:  greeting=Ciao") from None
    if not all("=" in a for a in args):
        raise ValueError("Write the card's values as field=value, for example:  greeting=Ciao")
    return dict(a.split("=", 1) for a in args)


def hear_effect(effect, rate, block, np):
    """Runs a made-up voice through an effect, says in numbers what it did, and saves it to listen to: three seconds
    as it was, then the same three seconds through the effect with its slider at the top."""
    import wave
    t = np.arange(rate * 3) / rate
    # Something like a sung note: a low tone with overtones, in four "syllables".
    voice = sum(np.sin(2 * np.pi * 165 * n * t) / n for n in range(1, 9)) * (0.5 + 0.5 * np.sin(2 * np.pi * 1.3 * t) ** 2)
    voice = (0.25 * voice / np.abs(voice).max()).astype(np.float32)
    process = effect["create"](rate)
    wet = np.concatenate([np.asarray(process(voice[i:i + block], 1.0), np.float32) for i in range(0, len(voice) - block + 1, block)])
    dry = voice[:len(wet)]
    loud = lambda x: float(np.sqrt(np.mean(x ** 2)))
    change = loud(wet - dry) / loud(dry)
    tenths = [loud(wet[i:i + rate // 10]) / max(loud(dry[i:i + rate // 10]), 1e-6) for i in range(0, len(wet) - rate // 10, rate // 10)]
    lines = [f"With its slider at the top it changes the sound by {change:.0%}: overall {loud(wet) / loud(dry):.0%} as loud, "
             f"from {min(tenths):.0%} to {max(tenths):.0%} over time."]
    file = Path(tempfile.gettempdir()) / f"opensing-try-{effect['name']}.wav"
    with wave.open(str(file), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes((np.clip(np.concatenate([dry, np.zeros(rate // 2, np.float32), wet]), -1, 1) * 32767).astype("<i2").tobytes())
    lines.append(f"Listen: {file}  (three seconds as it was, a pause, then through the effect)")
    faults = [f"{effect['name']}: with its slider at the top the sound comes back unchanged, so it does nothing"] if change < 0.02 else []
    if np.abs(wet).max() > 4 * np.abs(dry).max():
        faults.append(f"{effect['name']}: it makes the voice more than four times louder, which will distort")
    return {"lines": lines, "faults": faults}


def try_steps(folder, words):
    """Tries several things in one go, split by --then:  event singer_joined singer=Ann --then queue as=Bob
    They run in order on the add-on loaded once, so what it keeps carries over, as at a party. One step is try_out."""
    steps = [[]]
    for w in words:
        steps.append([]) if w == "--then" else steps[-1].append(w)
    if len(steps) == 1:
        return try_out(folder, words[0] if words else None, words[1:])
    if not all(steps):
        return ["Each step needs something to try: --then goes between two steps, not at either end or twice."], False
    out, right = [], True
    try:
        for n, step in enumerate(steps, 1):
            faulted.clear()
            # The heading never shows a value, as one may be a password: field=••• and {…} for a whole JSON argument.
            shown = ["{…}" if w.lstrip().startswith(("{", "[")) else w.split("=")[0] + "=•••" if "=" in w else w for w in step]
            lines = []  # what the step printed before any failure is kept
            try:
                lines, ok = try_out(folder, step[0], step[1:], again=n > 1, out=lines)
            except Exception as e:  # the next steps still run
                lines, ok = lines + [f"WRONG: it failed: {e!r}"], False
            if faulted:
                lines = [x for x in lines if x != "That has the right shape."] + [f"WRONG: {fault}" for fault in faulted]
            out += [f"Step {n}: {' '.join(shown)}"] + lines
            right = right and ok and not faulted
    finally:
        for addon in loaded.values():  # so a thread it started, waiting on opensing.closed, stops
            addon.closed = True
    return out, right


def try_out(folder, what=None, arg=None, again=False, out=None):
    """Loads the add-on in a folder and tries one thing, checking the answer's shape. For building an add-on without
    the app: nothing here needs OpenSing to be running. Returns the lines to print; the last says whether it's right.
    again=True goes on with the add-on as an earlier try left it, instead of loading it afresh. out: a list to print
    into, so what was printed before a failure can still be shown."""
    folder = Path(folder).resolve()
    sys.dont_write_bytecode = True  # no __pycache__ left in the add-on's folder
    if not (folder / "addon.json").is_file() or not (folder / "addon.py").is_file():
        return [f"{folder} isn't an add-on: it needs addon.json and addon.py"], False
    if not again:
        loaded.clear()
    logging.disable(logging.WARNING)
    addon = next(iter(loaded.values()), None) if again else load_folder(folder)
    if not addon:
        return ["addon.json can't be used: it needs a \"name\" of lower-case letters, digits and hyphens"], False
    if addon.error:
        return [f"It didn't load: {addon.error}"], False
    text = arg if isinstance(arg, str) else " ".join(arg or [])  # what was typed after search, find, get or fetch
    out, faults = [] if out is None else out, []
    if importlib.util.find_spec("keyring") is None:  # OpenSing has it; a plain Python may not
        Secrets.trying = Path(tempfile.gettempdir()) / "opensing-try-secrets.json"
    # What the add-on shows and labels is printed, since nothing is there to draw it.
    global outbox, TRY
    TRY = True
    outbox = lambda m: out.append("refresh()" if m["type"] == "refresh" else f"keep({m['song']!r}" + (", again=True)" if m.get("again") else ")") if m["type"] == "keep" else f"remove({m['id']!r})" if m["type"] == "removeSong"
                                  else f"set_lists({json.dumps(m['lists'], ensure_ascii=False)[:200]})" if m["type"] == "setLists" else f"burst({m['text']!r}" + (f", by={m['by']!r}" if m["by"] else "") + ("" if m["where"] == "right" else f", where={m['where']!r}") + (", phones=True)" if m["phones"] else ")") if m["type"] == "burst"
                                  else m["text"] if m["type"] == "note" else f"scene({m['name']!r}, seconds={m['seconds']:g}" + (f", text={m['text']!r}" if m["text"] else "") + (", solid=True)" if m.get("solid") else ")") if m["type"] == "scene"
                                  else f"now_buttons_on({m['on']})" if m["type"] == "nowOn" else f"show({m['where']!r}): {m['text']}" if m["type"] == "show" else f"label({m['qid']!r}): {m['text']}" if m["type"] == "label"
                                  else f"join_address: {m['url']} (shown as {m['shown'] or 'the address'})" if m["type"] == "join" else str(m))
    words = [arg] if isinstance(arg, str) else list(arg or [])
    who = {"name": "A guest", "id": "g1"}
    for w in [w for w in words if w.startswith(("as=", "id="))]:  # try it as another guest:  as=Bob  (id=... for a namesake)
        who = {"name": w[3:], "id": "g-" + w[3:].lower()} if w.startswith("as=") else {**who, "id": w[3:]}
        words.remove(w)
    arg, text = words, " ".join(words)
    entry = {"qid": 1, "song": "AAAAAAAAAAA", "title": "A Song", "artist": "An Artist", "singer": "Ann"}

    def given(pairs):  # singer=Bob qid=7 ...: qid is a number, as it is at a party
        found = values_from(pairs)
        if "qid" in found:
            found["qid"] = int(found["qid"])
        return found
    show = lambda value: out.append(json.dumps(value, indent=2, ensure_ascii=False))
    actions = [x["name"] for x in (addon._card or {}).get("actions", [])]
    if not what:
        out.append(f"{addon.title} {addon.version} loaded. It offers: " + (", ".join(
            [k for k, v in (("a source", addon._source), ("a store", addon._store), ("a card", addon._card)) if v]
            + adds(addon)[bool(addon._source) + bool(addon._store):] + [f"a handler for {e}" for e in addon._handlers]) or "nothing yet"))
        for m in maker_list():  # whether each maker can be used now, as admin would be told
            out.append(f"The maker {m['label']} says it is ready." if m["ready"] else f"The maker {m['label']} says it isn't ready: {m['why']}")
        out.append("Try: " + ", ".join((["search <text>", "get <id>"] if addon._source else []) + (["find <text>", "fetch <id>"] if addon._store else [])
                                        + (["guest", "guest <action> field=value [as=Name]"] if addon._guest else []) + (["host", "host <action> field=value"] if addon._host_card else []) \
            + (["now <choice> [singer=Name] [qid=2] [as=Name]"] if addon._now else []) + (["queue [singer=Name] [qid=2] [as=Name]"] if addon._queue else []) \
            + (["host-button [singer=Name] [qid=2]"] if addon._host_button else []) + [f"event {e} [singer=Name] " + ("[songs=3]" if e == "queue_changed" else "[qid=2]") for e in addon._handlers] + (["look"] if addon._looks else []) + (["make <audio file>"] if addon._makers else []) + (["read <file>"] if addon._formats else []) + (["lyrics <audio file>"] if addon._lyrics else []) + (["effect"] if addon._effects else []) + (["card"] + [f"{a} [field=value ...]" for a in actions] if addon._card else [])))
    elif what in ("search", "find"):
        have = addon._source if what == "search" else addon._store
        if not have:
            return [f"This add-on has no {'source' if what == 'search' else 'store'}, so there's no {what}"], False
        found = have[what](text)
        show(found)
        faults = faults_in_songs(found["items"] if what == "search" and isinstance(found, dict) and "items" in found else found, kinds=what == "find")
    elif what in ("get", "fetch"):
        have = addon._source if what == "get" else addon._store
        if not have:
            return [f"This add-on has no {'source' if what == 'get' else 'store'}, so there's no {what}"], False
        if not SONG_ID.fullmatch(text):
            out.append(f"Note: {text!r} isn't a song's id (11 letters, digits, - or _), so OpenSing would never ask for it.")
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            got = have[what](text, tmp) if what == "get" else have[what](text, tmp, lambda step: out.append(f"progress: {step}"))
            wrote = sorted(f"{p.name} ({p.stat().st_size} bytes)" for p in tmp.iterdir())
            if what == "fetch":
                show(got)
                faults = faults_in_song(got, tmp) if got is not None else []
                out.append("It has that song. It wrote: " + ", ".join(wrote) if got is not None else "None: it doesn't have that song, so OpenSing would make it")
            else:
                ok = isinstance(got, tuple) and len(got) == 2 and Path(got[0]).is_file() and (got[1] is None or isinstance(got[1], dict))
                show([str(got[0]), got[1]] if ok else repr(got))
                faults = [] if ok else ["it must return (the path of the audio file it saved in the folder, details or None)"]
                out.append("It wrote: " + ", ".join(wrote))
    elif what == "read":
        path = Path(text)
        kind = next((f for f in addon._formats if path.suffix.lower() in f["extensions"]), None)
        if not kind or not path.is_file():
            return [f"There's no such file, or this add-on doesn't read {path.suffix or 'files without an extension'}"], False
        if kind["about"]:
            out.append(f"In the list: {kind['about'](path)}")
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            try:
                got = kind["read"](path, tmp, lambda step: out.append(f"progress: {step}"))
            except Problem as e:
                return out + [f"It refused, in its own words: {e}", "That has the right shape."], True
            show(got)
            faults = faults_in_song(got, tmp)
            out.append("It wrote: " + ", ".join(sorted(f"{p.name} ({p.stat().st_size} bytes)" for p in tmp.iterdir())))
    elif what in ("now", "queue", "host-button"):  # a press on a song: singer=Bob changes whose song it is
        part, runner = {"now": (addon._now, lambda: now_run(addon.name, entry, who, words[0] if words else "")),
                        "queue": (addon._queue, lambda: queue_run(addon.name, entry, who)),
                        "host-button": (addon._host_button, lambda: host_run(addon.name, None, None, entry))}[what]
        if not part:
            return [f"This add-on has nothing of that kind ({what})"], False
        entry.update(given([w for w in words if "=" in w]))
        entry.setdefault("singer_id", "g-" + str(entry["singer"]).lower())  # so as=Ann singer=Ann is the singer themself
        words = [w for w in words if "=" not in w]
        ok, said = runner()
        out.append(("It answered: " if ok else "It refused, in its own words: ") + said)
    elif what == "host":  # a button on its card for the host
        if not addon._host_card:
            return ["This add-on has no card for the host"], False
        names = [x["name"] for x in addon._host_card["actions"]]
        if not words:
            show(host_cards()[0])
        elif words[0] not in names:
            return [f"Its host card has no {words[0]!r}. It has: {', '.join(names)}"], False
        else:
            ok, said = host_run(addon.name, words[0], values_from(words[1:]), None)
            out.append(("It answered: " if ok else "It refused, in its own words: ") + said)
    elif what == "event":  # as if it happened at the party:  event song_started singer=Bob
        if not words or words[0] not in addon._handlers:
            return [f"It listens for: {', '.join(addon._handlers) or 'nothing'}"], False
        more = given(words[1:])
        if words[0] == "song_requested":
            data = {"song": "AAAAAAAAAAA", "title": "A Song", "artist": "An Artist", "singer": more.pop("singer", "Ann"), "by": more.pop("by", "Ann"), "notes": more}
        elif words[0] == "song_made":
            data = {"id": "AAAAAAAAAAA", "title": "A Song", "artist": "An Artist", "duration": 200, "lyrics": "aligned", **more}
        elif words[0] == "singer_joined":
            data = {"singer": more.get("singer", "Ann"), "singer_id": "g-" + str(more.get("singer", "Ann")).lower()}
        elif words[0] == "queue_changed":  # songs=3: that many waiting, all for singer=
            songs = int(more["songs"]) if str(more.get("songs", "")).isdigit() else 2
            data = [{**entry, "qid": n, "singer": more.get("singer", entry["singer"])} for n in range(1, songs + 1)]
        else:
            data = {**entry, "singer_id": "g-" + str(more.get("singer", entry["singer"])).lower(), **({"how": "sung"} if words[0] == "song_ended" else {}), **more}
        for function in addon._handlers[words[0]]:
            function(*([] if words[0] in ("ready", "party_started") else [data]))
        out.append(f"{words[0]} was sent to it" + ("" if words[0] in ("ready", "party_started") else f": {json.dumps(data, ensure_ascii=False)}"))
    elif what == "guest":
        if not addon._guest:
            return ["This add-on puts nothing on the guests' phones"], False
        words = [arg] if isinstance(arg, str) else list(arg or [])
        if not words:
            show(guest_cards()[0])
        elif words[0] not in [x["name"] for x in addon._guest["actions"]]:
            return [f"Its guest card has no {words[0]!r}. It has: {', '.join(x['name'] for x in addon._guest['actions'])}"], False
        else:
            ok, said = guest_run(addon.name, words[0], values_from(words[1:]), who)
            out.append(("It answered: " if ok else "It refused, in its own words: ") + said)
    elif what == "look":
        if not addon._looks:
            return ["This add-on has no look for the TV"], False
        for x in addon._looks:
            out.append(f"Its look: {len(x['css']):,} characters of css" + (f", and the logo says {x['logo']!r}" if x["logo"] else ""))
            if x["css"].count("{") != x["css"].count("}"):
                faults.append(f"its css has {x['css'].count('{')} opening braces and {x['css'].count('}')} closing ones")
        out.append("Whether the join code still shows can only be seen on the TV page: add this add-on in OpenSing and open the TV.")
    elif what == "make":
        path = Path(text)
        mine = next(iter(addon._makers), None)
        if not mine or not path.is_file():
            return ["There's no such audio file, or this add-on has no maker"], False
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            try:
                got = mine["make"](tmp, lambda step: out.append(f"progress: {step}"), path, None, path.stem, "")
            except Problem as e:
                return out + [f"It refused, in its own words: {e}", "That has the right shape."], True
            if got is None:
                return out + ["WRONG: make returned None. A maker has no way to pass: it returns the song, or raises opensing.Problem"], False
            show(got)
            wrote = sorted(p.name for p in tmp.iterdir())
            faults = faults_in_song({**got, "files": [n for n in wrote if n.endswith((".m4a", ".json", ".mp4", ".cdg"))]} if isinstance(got, dict) else got, tmp)
            out.append("It wrote: " + ", ".join(wrote))
    elif what == "lyrics":
        if not addon._lyrics:
            return ["This add-on has no place to find lyrics"], False
        path = Path(text) if text else None
        words = next((w for w in (find({"title": path.stem if path else "", "artist": "", "duration": 0, "file": str(path) if path else None})
                                  for find in addon._lyrics) if w), None)
        if words is not None and not isinstance(words, str):
            faults.append(f"it must return text or None, not {type(words).__name__}")
        else:
            out.append("None: it passes, so OpenSing would look the words up" if words is None else words[:600])
    elif what == "effect":
        mine = [e for e in addon._effects if e["name"] == text or not text]
        if not mine:
            return [f"This add-on has no effect{' called ' + repr(text) if text else ''}"], False
        try:
            import numpy as np
        except ImportError:
            return ["Trying an effect needs numpy in this Python:  pip install numpy"], False
        import time
        rate, block = 48000, 128  # the smallest blocks the voice mix uses, so the hardest case
        for e in mine:
            worst = 0.0
            try:
                process = e["create"](rate)
                rng = np.random.default_rng(1)
                for amount in (0.05, 0.5, 1.0):
                    for _ in range(rate // block // 3):
                        x = (rng.standard_normal(block) * 0.2).astype(np.float32)
                        began = time.perf_counter()
                        y = np.asarray(process(x, amount))
                        worst = max(worst, time.perf_counter() - began)
                        if y.shape != x.shape:
                            faults.append(f"{e['name']}: it was given {block} samples and returned {y.shape}; it must return as many")
                        elif not np.isfinite(y).all():
                            faults.append(f"{e['name']}: it returned something that isn't a number (nan or inf)")
                        if faults:
                            break
                    if faults:
                        break
            except Exception as err:
                faults.append(f"{e['name']}: it failed: {err!r}")
            share = worst / (block / rate)
            out.append(f"{e['label']}: its slowest block took {worst * 1000:.2f} ms, {share:.0%} of the time a block lasts.")
            if not faults:  # does it do anything, and what does it sound like?
                heard = hear_effect(e, rate, block, np)
                out += heard["lines"]
                faults += heard["faults"]
            if share > 0.5:
                faults.append(f"{e['name']}: too slow for live sound. A block must take under half the time it lasts, or the effect is switched off")
    elif what == "card":
        said = report()[addon.name]
        show(said)
        if str(said.get("status", {}).get("text", "")).startswith("It couldn't say how it is"):
            faults.append("its status() failed, so its card would show that error to the host")
    elif what in actions:
        try:
            values = values_from(arg)
            for f in addon._card["fields"]:  # typed here as text; the app sends a switch as yes or no and a slider as a number
                if f["name"] in values and f.get("kind") == "switch":
                    values[f["name"]] = str(values[f["name"]]).lower() in ("1", "true", "yes", "on")
                elif f["name"] in values and f.get("kind") == "slider":
                    values[f["name"]] = float(values[f["name"]])
            said = lambda words, done=None, total=None: out.append(f"progress: {words}" + (f" ({done} of {total})" if total else ""))
            out.append(str(run_action(addon, what, values, said)))
        except Problem as e:
            out.append(f"It refused, in its own words: {e}")
        except ValueError as e:
            return [str(e)], False
    else:
        return [f"There's no {what!r} to try. Without anything after the folder, it lists what this add-on offers."], False
    outbox = None
    if Secrets.trying and Secrets.used:
        out.append(f"Note: this Python has no keychain library, so under try secrets were kept in a plain file, {Secrets.trying}. Use made-up ones.")
    out += [f"WRONG: {fault}" for fault in faults]
    if what and not faults:
        out.append("That has the right shape.")
    return out, not faults


def check():
    global ROOT, STATE
    import types
    example = Path(__file__).resolve().parent.parent / "examples" / "addons" / "hello"
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        for name, about, code in [
            ("broken", '{"name": "broken", "api": 1}', "def setup(opensing):\n    raise RuntimeError('no')\n"),
            ("newer", '{"name": "newer", "api": 99}', "def setup(opensing):\n    pass\n"),
            ("off", '{"name": "off", "api": 1}', "def setup(opensing):\n    pass\n"),
            ("Bad Name", '{"name": "Bad Name", "api": 1}', "def setup(opensing):\n    pass\n"),
            ("sloppy", '{"name": "sloppy", "api": 1}', "def setup(opensing):\n    opensing.store(lambda q: [{'id': 'short', 'title': 1}], lambda s, f, p: {'files': ['x.mp3']})\n"),
        ]:
            (tmp / "addons" / name).mkdir(parents=True)
            (tmp / "addons" / name / "addon.json").write_text(about)
            (tmp / "addons" / name / "addon.py").write_text(code)
        ROOT, STATE = tmp / "addons", tmp / "addons.json"
        STATE.write_text(json.dumps({"off": ["off", "sloppy"], "local": [str(example)]}))
        make.DATA = tmp
        loaded.clear()
        logging.disable(logging.WARNING)
        assert sorted(load()) == ["broken", "hello", "newer"], sorted(loaded)
        assert loaded["broken"].error == "no" and "another version" in loaded["newer"].error and not loaded["hello"].error
        hello = loaded["hello"]
        assert [s["title"] for s in find("say hello")] == ["Hello"] and find("zzz") == [] and sources() == []
        assert fetch("AAAAAAAAAAA", tmp, print) is None, "a song no store has"
        (tmp / "song").mkdir()
        got = fetch("hello-addon", tmp / "song", lambda text: None)
        assert got["files"] == ["backing.m4a", "lead.m4a", "lyrics.json"] and faults_in_song(got, tmp / "song") == [], "the example's song is a whole song"
        said = report()["hello"]
        assert said["title"] == "Hello" and said["fields"][0]["name"] == "greeting" and said["actions"][0] == {"name": "save", "label": "Save", "primary": True}
        assert said["status"]["text"].startswith("It says: Hello.") and "run" not in json.dumps(report())
        assert run("hello", "save", {"greeting": "Ciao"}) == "Saved." and report()["hello"]["status"]["values"] == {"greeting": "Ciao"}
        assert hello.settings.get("greeting") == "Ciao" and Settings("hello").file.parent == tmp / "addon-settings"
        for bad in (("hello", "nothing"), ("broken", "save"), ("missing", "save")):
            try:
                run(*bad, {})
                raise AssertionError(bad)
            except Problem:
                pass
        ready("http://127.0.0.1:1", {})
        emit("song_made", {"id": "AAAAAAAAAAA", "title": "A", "artist": "B", "duration": 1, "lyrics": "none"})
        assert hello.server == "http://127.0.0.1:1" and hello.settings.get("made") == 1
        # Trying an add-on from its folder says what's right and what's wrong with its answers.
        for args, right, has in [((example,), True, "It offers: a store, a card, a handler for song_made"), ((example, "find", "hello"), True, "right shape"),
                                 ((example, "fetch", "hello-addon"), True, "It wrote: backing.m4a"), ((example, "fetch", "AAAAAAAAAAA"), True, "OpenSing would make it"),
                                 ((example, "save", '{"greeting": ""}'), True, "Type a greeting first."), ((example, "search", "x"), False, "no source"),
                                 ((example, "save", ["greeting=Ciao bella"]), True, "Saved."), ((example, "save", "{greeting: x}"), False, "field=value"),
                                 ((tmp / "addons" / "sloppy", "find", "x"), False, 'WRONG: result 0: "id" must be exactly 11'),
                                 ((tmp / "addons" / "sloppy", "fetch", "x"), False, "WRONG: \"files\" must have lead.m4a"),
                                 ((tmp / "addons" / "sloppy", "fetch", "AAAAAAAAAAA"), False, "WRONG: \"title\" is missing"),
                                 ((tmp / "addons" / "broken",), False, "It didn't load: no"), ((tmp,), False, "isn't an add-on")]:
            lines, ok = try_out(*args)
            assert ok is right and has in "\n".join(lines), (args[1:], ok, lines)
        # The second example: an effect, a preset that uses it, and a slider on its card.
        tremolo = example.parent.parent.parent / "addons" / "tremolo"
        lines, ok = try_out(tremolo)
        assert ok and "the effect Tremolo (in the Sound tab" in lines[0] and "the preset Wobbly" in lines[0], lines
        assert try_out(tremolo, "save", ["speed=8"])[0][0].startswith("Saved.")
        assert loaded["tremolo"].settings.get("speed") == 8.0 and report()["tremolo"]["fields"][0]["kind"] == "slider"
        assert effects()[0]["id"] == "fx-tremolo" and presets() == {"Wobbly": {"rev": 20, "fx-tremolo": 60}}
        # Two more events: bananas for each new singer, and a count of the songs waiting.
        banana = example.parent.parent.parent / "addons" / "banana-welcome"
        lines, ok = try_out(banana, "event", ["singer_joined", "singer=Ann"])
        assert ok and lines[0] == "burst('🍌', by='Ann', where='across')" and lines[1].startswith("singer_joined was sent"), lines
        assert try_out(banana, "event", ["queue_changed", "songs=1"])[0][0] == "show('tv'): 🍌 1 song in the bunch"
        assert try_out(banana, "event", ["queue_changed", "songs=0"])[0][0].strip() == "show('tv'):", "an empty queue takes the count away"
        lines, ok = try_steps(banana, ["event", "singer_joined", "singer=Bob", "--then", "event", "queue_changed", "songs=2"])  # a party moment
        assert ok and lines[0] == "Step 1: event singer_joined singer=•••" and lines[1] == "burst('🍌', by='Bob', where='across')", lines
        assert "Step 2: event queue_changed songs=•••" in lines and "show('tv'): 🍌 2 songs in the bunch" in lines, lines
        # Steps: no value is shown, a choice that isn't there or a press that crashes is wrong, and the rest still run.
        (tmp / "addons" / "steps").mkdir()
        (tmp / "addons" / "steps" / "addon.json").write_text('{"name": "steps", "api": 1}')
        (tmp / "addons" / "steps" / "addon.py").write_text(
            "def setup(o):\n"
            "    o.card('', [{'name': 'pass', 'label': 'Pass', 'kind': 'secret'}], [{'name': 'save', 'label': 'Save', 'run': lambda v: 'Saved.'}])\n"
            "    o.now_buttons(['1'], lambda entry, guest, choice: 1 / 0)\n"
            "    o.on('song_ended', lambda entry: (o.show('tv', 'Ending'), 1 / 0))\n"
            "    o.on('song_started', lambda entry: None)\n")
        steps = tmp / "addons" / "steps"
        lines, ok = try_steps(steps, ["save", "pass=dummy-pass", "note=hi", "--then", "save", '{"pass": "dummy-pass"}', "--then", "card"])
        assert ok and lines[0] == "Step 1: save pass=••• note=•••" and "Step 2: save {…}" in lines and "dummy-pass" not in "\n".join(lines), lines
        (tmp / "addons" / "unset").mkdir()
        (tmp / "addons" / "unset" / "addon.json").write_text('{"name": "unset", "api": 1}')
        (tmp / "addons" / "unset" / "addon.py").write_text("def setup(o):\n    raise RuntimeError('no')\n")
        lines, ok = try_steps(tmp / "addons" / "unset", ["save", "pass=dummy-pass", "--then", "card"])
        assert not ok and lines[0] == "Step 1: save pass=•••" and "dummy-pass" not in "\n".join(lines), lines
        lines, ok = try_steps(steps, ["now", "bogus", "--then", "event", "song_started"])
        assert not ok and "WRONG: it has no choice 'bogus'" in lines and "Step 2: event song_started" in lines, lines
        lines, ok = try_steps(steps, ["now", "1", "--then", "event", "song_ended", "--then", "event", "song_started"])
        assert not ok and "WRONG: it failed: ZeroDivisionError('division by zero')" in lines and lines[-1] == "That has the right shape.", lines
        assert len([x for x in lines if "ZeroDivisionError" in x]) == 2 and loaded["steps"].closed, lines
        ended = lines.index("Step 2: event song_ended")
        assert lines[ended + 1:ended + 3] == ["show('tv'): Ending", "WRONG: it failed: ZeroDivisionError('division by zero')"], lines
        empty = try_steps(steps, ["card", "--then"])
        assert not empty[1] and empty == try_steps(steps, ["--then", "card"]) == try_steps(steps, ["card", "--then", "--then", "card"]), empty
        # The third: a file type, a place to find lyrics and a last step, around .lrc files.
        import shutil
        lrc = example.parent.parent.parent / "addons" / "lrc-songs"
        assert "music with .lrc words files (.lrc), a place to find lyrics, a last step when a song is made" in try_out(lrc)[0][0]
        music = tmp / "music"
        music.mkdir()
        shutil.copyfile(example / "hello-backing.m4a", music / "Test Artist - Tune.m4a")
        (music / "Test Artist - Tune.lrc").write_text("[ti:Tune]\n[ar:Test Artist]\n[00:01.00]Sing a line\n[00:05.50]and another one\n")
        assert formats()[".lrc"]["name"] == "music with .lrc words"
        assert lyrics({"title": "Tune", "artist": "", "duration": 12, "file": str(music / "Test Artist - Tune.m4a")}).startswith("[ti:Tune]")
        assert lyrics({"title": "Other", "artist": "", "duration": 12, "file": str(music / "Other.m4a")}) is None
        if shutil.which("ffmpeg"):
            lines, ok = try_out(lrc, "read", str(music / "Test Artist - Tune.lrc"))
            assert ok and "It wrote: backing.m4a" in "\n".join(lines) and '"title": "Tune"' in "\n".join(lines), lines
            (music / "Alone.lrc").write_text("[00:01.00]no music here\n")
            assert "There is no music next to Alone.lrc" in "\n".join(try_out(lrc, "read", str(music / "Alone.lrc"))[0])
        (tmp / "made").mkdir()
        shutil.copyfile(example / "hello-lyrics.json", tmp / "made" / "lyrics.json")
        made = {"id": "AAAAAAAAAAA", "title": "Made", "artist": "Me", "duration": 12, "lyrics": "aligned", "file": str(music / "Made.mp3")}
        finish(tmp / "made", made)
        assert not (music / "Made.lrc").exists(), "nothing is written until the host turns it on"
        loaded["lrc-songs"].settings.set("write", True)
        finish(tmp / "made", made)
        assert (music / "Made.lrc").read_text(encoding="utf-8").splitlines()[:3] == ["[ti:Made]", "[ar:Me]", "[00:01.00]Hello from an add-on"]
        # An add-on whose file changes is loaded again as it is now, and the old one is told it has been replaced.
        loaded.clear()
        (tmp / "addons" / "live").mkdir()
        (tmp / "addons" / "live" / "addon.json").write_text('{"name": "live", "api": 1}')
        (tmp / "addons" / "live" / "addon.py").write_text("def setup(o):\n    o.store(lambda q: [1], lambda s, f, p: None)\n")
        STATE.write_text(json.dumps({"off": ["off", "sloppy", "broken", "newer", "idle"]}))
        before, old = signature(), load()["live"]
        assert find("x") == [1] and signature() == before and not old.closed
        (tmp / "addons" / "live" / "addon.py").write_text("def setup(o):\n    o.store(lambda q: [1, 2], lambda s, f, p: None)\n")
        assert signature() != before and reload()["live"] is not old and old.closed and find("x") == [1, 2]
        assert signature(settings=True) != signature() or not list((tmp / "addon-settings").glob("*.json"))
        STATE.write_text(json.dumps({"off": ["off", "sloppy"], "local": [str(example), str(banana)]}))
        loaded.clear()
        load()
        # One being built (loaded from a folder) keeps its own log and how long each part last took, for its card.
        # One installed keeps neither: its lines go to the helper's log only.
        kept.pop("banana-welcome", None)
        emit("singer_joined", {"singer": "Ann", "singer_id": "g-ann"})
        emit("queue_changed", None)  # it can't count nothing: the failure is kept with the rest
        loaded["banana-welcome"].log("Peeled <b>one</b>")
        loaded["live"].log("Not kept")
        find("x")
        said = report()
        assert sorted(said["banana-welcome"]["took"]) == ["queue_changed", "singer_joined"], said["banana-welcome"]
        assert "queue_changed failed: TypeError" in said["banana-welcome"]["log"][0] and said["banana-welcome"]["log"][1].endswith(" Peeled <b>one</b>")
        assert "find" in said["hello"]["took"] and "log" not in said["live"] and "took" not in said["live"], said["live"]
        for n in range(30):
            loaded["banana-welcome"].log("x" * 500)
        assert len(loaded["banana-welcome"]._log) == 20 and 0 < len(json.dumps(report()["banana-welcome"]["log"])) <= 6000, "the newest that fit"
        b = loaded["banana-welcome"]
        assert newest(["old", "the newest, too long"], 14) == ["the newest"], "shortened to fit, not dropped"
        b.log("one\ntwo")
        assert [x[9:] for x in report()["banana-welcome"]["log"][-2:]] == ["one", "two"], "a line each"

        def leaky(query):  # a generator that fails half-way: timed to the end, and only the error's name is kept
            yield 1
            raise ValueError(f"no {query}")
        try:
            list(b._timed("details", leaky)("private words"))
            raise AssertionError("it should have raised")
        except ValueError as e:
            assert str(e) == "no private words"
        assert "details" in b._took and b._log[-1].endswith(" details failed: ValueError") and "private" not in json.dumps(report())

        def gives():
            yield 1
            yield 2
            return "done"
        g = b._timed("get", gives)()
        assert next(g) == 1 and next(g) == 2
        try:
            next(g)
            raise AssertionError("it should have finished")
        except StopIteration as e:
            assert e.value == "done", "what the generator returns comes through"
        del b._took["get"]
        lines = list(b._log)
        g = b._timed("get", gives)()
        next(g)
        g.close()
        assert "get" in b._took and list(b._log) == lines, "closed early: timed, and not a failure"
        next(g := gives())
        assert b._timed("get", lambda: g)() is g, "one already started is passed on untouched"

        async def later():
            pass

        @types.coroutine
        def older():
            yield
        b._timed("original", later)().close()
        assert inspect.isawaitable(b._timed("lyrics", older)()), "an old-style coroutine stays awaitable"
        assert "original" not in b._took and "lyrics" not in b._took, "a coroutine isn't run, so it has no time"
        # 20 add-ons being built at once, with full logs, then 100 (too many for any to show a log): the hello carrying
        # them stays inside the server's 32,000.
        for count in (20, 100):
            many = {f"many-{n}": copy.copy(b) for n in range(count - sum(a.built for a in loaded.values()))}
            for name, a in many.items():
                a.name = name
            loaded.update(many)
            built = [a for a in loaded.values() if a.built]
            was = [(a._log, a._took) for a in built]
            for a in built:
                a._log, a._took = deque(maxlen=20), {}
                for n in range(30):
                    a.log(f"line {n} " + "y" * 300 + "\nand a second line")
                    a._took[f"part-{n}-" + "z" * 40] = 1.234
            hello = json.dumps({"type": "hello", "role": "helper", "key": "k" * 64, "busy": False, "gpu": "g" * 100, "maker": 2,
                                "search": "on" if sources() else "", "stores": stores(), "makers": maker_list(), "now": now_buttons(),
                                "guest": guest_cards(), "queue": queue_buttons(), "hostButtons": host_buttons(), "host": host_cards(),
                                "request": request_fields(), "colours": colours(), "addons": report()})
            said = report()
            assert len(built) == count and len(hello) < 32_000, (count, len(hello))
            if count == 20:
                assert all(said[a.name]["log"] and said[a.name]["log"][-1].endswith(" and a second line") for a in built), said[b.name]
            else:
                assert not any("log" in said[a.name] or "took" in said[a.name] for a in built), said[b.name]
            for name in many:
                del loaded[name]
            for a, (a_log, a_took) in zip(built, was):
                a._log, a._took = a_log, a_took
        # A maker and a sound card's layout, from an add-on made here.
        (tmp / "addons" / "wide").mkdir()
        (tmp / "addons" / "wide" / "addon.json").write_text('{"name": "wide", "title": "Wide", "api": 1}')
        (tmp / "addons" / "wide" / "addon.py").write_text(
            "import shutil, pathlib\n"
            "def make(folder, progress, original, info, title, artist):\n"
            "    progress('Sending it away')\n"
            "    for n in ('backing.m4a', 'lead.m4a', 'lyrics.json'):\n"
            f"        shutil.copyfile(pathlib.Path(r'{example}') / ('hello-' + n), folder / n)\n"
            "    return {'title': title, 'artist': artist, 'duration': 12, 'lyrics': 'aligned', 'stats': {}}\n"
            "def setup(o):\n"
            "    o.maker('far-away', 'Far away', make)\n"
            "    o.sound_card('BIG Desk', inputs=[9, 10], outputs=[3, 4], latency='low', blocksize=64)\n")
        lines, ok = try_out(tmp / "addons" / "wide", "make", str(example / "hello-backing.m4a"))
        assert ok and "progress: Sending it away" in lines and "It wrote: backing.m4a, lead.m4a, lyrics.json" in lines, lines
        assert list(makers()) == ["far-away"] and sound_cards()[0] == {"match": "big desk", "inputs": [9, 10], "outputs": [3, 4], "latency": "low",
                                                                       "blocksize": 64, "rate": None, "from": "Wide"}
        assert "Far away, a place to make songs" in try_out(tmp / "addons" / "wide")[0][0]
        # Something for guests to do: the page gets a description, and a press runs in the helper.
        (tmp / "addons" / "vote").mkdir()
        (tmp / "addons" / "vote" / "addon.json").write_text('{"name": "vote", "title": "Vote", "api": 1}')
        (tmp / "addons" / "vote" / "addon.py").write_text(
            "def setup(o):\n"
            "    def cheer(values, guest):\n"
            "        if not values.get('for'): raise o.Problem('Say who for.')\n"
            "        return f\"{guest['name']} cheers for {values['for']}\"\n"
            "    o.guest_card('Cheer', 'Cheer for a singer.', [{'name': 'for', 'label': 'Who'}], [{'name': 'cheer', 'label': 'Cheer', 'run': cheer, 'primary': True}])\n")
        assert "Cheer, on the guests' phones" in try_out(tmp / "addons" / "vote")[0][0]
        assert guest_cards() == [{"id": "vote", "title": "Cheer", "note": "Cheer for a singer.", "fields": [{"name": "for", "label": "Who"}],
                                  "actions": [{"name": "cheer", "label": "Cheer", "primary": True}]}]
        assert guest_run("vote", "cheer", {"for": "Nonna"}, {"name": "Ale"}) == (True, "Ale cheers for Nonna")
        assert guest_run("vote", "cheer", {}, {"name": "Ale"}) == (False, "Say who for.") and guest_run("vote", "nope", {}, {})[0] is False
        assert try_out(tmp / "addons" / "vote", "guest", ["cheer", "for=Nonna"])[0] == ["It answered: A guest cheers for Nonna", "That has the right shape."]
        # Places on the guests' page: more to fill in with a request, and more colours.
        (tmp / "addons" / "extras").mkdir()
        (tmp / "addons" / "extras" / "addon.json").write_text('{"name": "extras", "title": "Extras", "api": 1}')
        (tmp / "addons" / "extras" / "addon.py").write_text(
            "def setup(o):\n"
            "    o.request_fields([{'name': 'note', 'label': 'A note for the host'}])\n"
            "    o.colours([{'name': 'Hot pink', 'c': '#ff4fa3', 'deep': '#3a0a22', 'pale': '#ffe6f2'}])\n"
            "    o.on('song_requested', lambda r: o.settings.set('last', [r['singer'], r['notes']]))\n")
        assert "A note for the host, to fill in when asking for a song, the colours Hot pink" in try_out(tmp / "addons" / "extras")[0][0]
        assert request_fields() == [{"name": "extras.note", "label": "A note for the host"}] and colours()[0]["c"] == "#ff4fa3"
        requested({"song": "AAAAAAAAAAA", "title": "T", "artist": "A", "singer": "Ann", "by": "Ann", "notes": {"extras.note": "for Bob", "other.x": "no"}})
        assert loaded["extras"].settings.get("last") == ["Ann", {"note": "for Bob"}]
        # Voting on who sings next: a button on each song in the guests' queue, and a label the host sees.
        global outbox
        sent = []
        outbox = sent.append
        (tmp / "addons" / "votes").mkdir()
        (tmp / "addons" / "votes" / "addon.json").write_text('{"name": "votes", "title": "Votes", "api": 1}')
        (tmp / "addons" / "votes" / "addon.py").write_text(
            "votes = {}\n"
            "def setup(o):\n"
            "    def vote(entry, guest):\n"
            "        mine = votes.setdefault(entry['qid'], set())\n"
            "        if guest['name'] in mine: raise o.Problem('You voted for this one already.')\n"
            "        mine.add(guest['name'])\n"
            "        o.label(entry['qid'], f'{len(mine)} vote' + ('s' if len(mine) > 1 else ''))\n"
            "        return 'Voted for ' + entry['singer']\n"
            "    o.queue_button('Vote', vote)\n")
        assert "a Vote button on each song in the queue" in try_out(tmp / "addons" / "votes")[0][0]
        outbox = sent.append  # trying an add-on takes the outbox for itself, and gives it back empty
        entry = {"qid": 7, "song": "AAAAAAAAAAA", "title": "T", "artist": "A", "singer": "Nonna"}
        assert queue_buttons() == [{"id": "votes", "label": "Vote"}]
        assert queue_run("votes", entry, {"name": "Ann"}) == (True, "Voted for Nonna") and queue_run("votes", entry, {"name": "Bob"})[0]
        assert queue_run("votes", entry, {"name": "Ann"}) == (False, "You voted for this one already.")
        lines = try_steps(tmp / "addons" / "votes", ["queue", "as=Ann", "--then", "queue", "as=Ann"])[0]  # what it keeps carries over between steps
        assert "It answered: Voted for Ann" in lines and lines[-2:] == ["It refused, in its own words: You voted for this one already.", "That has the right shape."], lines
        outbox = sent.append
        assert sent == [{"type": "label", "addon": "votes", "qid": 7, "text": "1 vote"}, {"type": "label", "addon": "votes", "qid": 7, "text": "2 votes"}]
        # For the host: a button on each song, a card on the Live tab, and words for everybody.
        sent.clear()
        (tmp / "addons" / "quiz").mkdir()
        (tmp / "addons" / "quiz" / "addon.json").write_text('{"name": "quiz", "title": "Quiz", "api": 1}')
        (tmp / "addons" / "quiz" / "addon.py").write_text("def setup(o):\n    def announce(values):\n        if not values.get('say'): raise o.Problem('Say what.')\n        o.show('guests', values['say']); o.show('tv', values['say']); o.show('host', 'Announced.')\n        return 'Everyone can see it.'\n    o.host_card('Announce', 'Tell everyone something.', [{'name': 'say', 'label': 'What'}], [{'name': 'go', 'label': 'Announce', 'run': announce, 'primary': True}])\n    o.host_button('Star', lambda entry: 'Starred ' + entry['title'])\n")
        assert "a Star button for you on each song in the queue, Announce, a card for you on the Live tab" in try_out(tmp / "addons" / "quiz")[0][0]
        outbox = sent.append  # trying an add-on takes the outbox for itself, and gives it back empty
        assert host_buttons() == [{"id": "quiz", "label": "Star"}] and host_cards()[0]["actions"] == [{"name": "go", "label": "Announce", "primary": True}]
        assert host_run("quiz", None, None, {"qid": 1, "title": "T"}) == (True, "Starred T")
        assert host_run("quiz", "go", {"say": "Bar is open"}, None) == (True, "Everyone can see it.") and host_run("quiz", "go", {}, None) == (False, "Say what.")
        assert [(m["where"], m["text"]) for m in sent] == [("guests", "Bar is open"), ("tv", "Bar is open"), ("host", "Announced.")]
        outbox = None
        # A new add-on from the template, with every part, loads, and each part answers in the right shape.
        import addon_template
        assert addon_template.write(tmp / "My New One", list(addon_template.PARTS))[1] and not addon_template.write(tmp / "x", ["nonsense"])[1]
        fresh = tmp / "My New One"
        assert "Fuzz" in try_out(fresh)[0][0] and json.loads((fresh / "addon.json").read_text())["name"] == "my-new-one"
        for args in (("search", "x"), ("find", "x"), ("fetch", "AAAAAAAAAAA"), ("lyrics", "a.mp3"), ("card",), ("save", ["note=hi"])):
            assert try_out(fresh, *args)[1], args
        try:
            import numpy
        except ImportError:
            numpy = None  # this Python has no numpy: the effect itself is checked where the voice mix runs
        if numpy and "--quick" not in sys.argv:  # effects are timed: by hand only, as a busy computer can be too slow
            assert try_out(fresh, "effect")[1], "the template's effect"
            lines, ok = try_out(tremolo, "effect", "tremolo")
            assert ok and "of the time a block lasts" in lines[0] and "it changes the sound by" in lines[1] and "Listen:" in lines[2], lines
            (tmp / "addons" / "idle").mkdir()
            (tmp / "addons" / "idle" / "addon.json").write_text('{"name": "idle", "api": 1}')
            (tmp / "addons" / "idle" / "addon.py").write_text("def setup(o):\n    o.effect('idle', 'Idle', lambda rate: lambda x, amount: x)\n")
            lines, ok = try_out(tmp / "addons" / "idle", "effect")
            assert not ok and "so it does nothing" in "\n".join(lines), lines
    print("addons.py: ok")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    if "--check" in sys.argv:
        raise SystemExit(check())
    if len(sys.argv) < 2 or (sys.argv[1] in ("run",) and len(sys.argv) < 4):
        raise SystemExit("python addons.py new <folder> <parts...>   start an add-on\n"
                         "python addons.py try <folder> [...]         try one without the app\n"
                         "python addons.py --check                    test this file\n"
                         "docs/addons.md says more.")
    if sys.argv[1:2] == ["new"]:
        import addon_template
        lines, right = addon_template.write(Path(sys.argv[2]), sys.argv[3:]) if len(sys.argv) > 2 else (["Say where:  new my-addon card effect"], False)
        print("\n".join(lines))
        raise SystemExit(0 if right else 1)
    if sys.argv[1:2] == ["try"]:
        lines, right = try_steps(sys.argv[2], sys.argv[3:])
        print("\n".join(lines))
        raise SystemExit(0 if right else 1)
    try:
        print(run(sys.argv[2], sys.argv[3], json.loads(sys.stdin.readline() or "{}")) or "Done.")
    except Problem as e:
        raise SystemExit(f"{e}")
