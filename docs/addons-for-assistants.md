# Building an OpenSing add-on: one page for AI assistants

You are helping someone build an add-on for OpenSing, a karaoke app that makes karaoke songs from the host's own music.
This page is complete: you need nothing else to build one. The longer guide for people is [addons.md](addons.md).

## The rules

The parts below are things to build with, not kinds of add-on: one add-on may register any number of them.

Add-ons belong to the host. Only the host installs, switches or removes one, in the OpenSing app on their own
computer. Guests never can: a part that shows on the guests' page or the TV is the host's add-on changing that
page, not a way for the people using that page to add to it.

1. An add-on is a **folder** with `addon.json` and `addon.py`. Other files may sit next to them, in that folder only
   (no subfolders), with names made of letters, digits, `.`, `-` and `_`. Python's own `__pycache__` folder doesn't
   count: ignore it, and don't publish it.
2. `addon.py` defines `setup(opensing)`. OpenSing calls it once, when its helper starts. Everything the add-on offers
   is registered there, by calling methods on `opensing`. Do nothing slow in `setup`.
3. It is Python 3.10+, running inside OpenSing's helper process, on the host's computer, with full access. No sandbox.
4. It can only do what is listed under **The API**. It cannot add sound-card drivers, change the party's rules
   (turns, requests) or the order of the queue, run its own code on the TV, phone or admin pages, or restyle the phone and admin pages, which
   keep OpenSing's look. (It can restyle the TV page with CSS, add a card for guests on their phones, and has its
   own card in admin.) Those are on the
   [roadmap](addons-roadmap.md), not built. Say so if asked for one.
5. Check every change with the `try` command (**Check your work**). Don't say it works until `try` says
   `That has the right shape.`
6. Passwords, tokens and passes go in `opensing.secrets`, never in `opensing.settings`, a file, or the log.
7. To tell someone something went wrong, `raise opensing.Problem("Plain words.")` from any function you register:
   whoever was waiting sees those words. Any other exception is logged and treated as no answer: from `find`, no
   results; from `fetch`, as if the store didn't have the song; from an event handler, nothing; from a button, a
   plain "That didn't work".

## How it behaves (read this once)

- **Where your code runs.** `setup`, events, and every function you register for a source, store, file type, lyrics,
  last step, maker, guest card, host card and button run in OpenSing's **helper** process, in threads. A `card`
  action (the Add-ons tab) runs in a **separate process**. An effect runs in the **voice mix**, another process.
  They share nothing in memory: only `opensing.settings` and `opensing.secrets`.
- **`opensing.tv_css(css)` and `opensing.scene(name, seconds=5, text="", solid=False)`: an animation of your own on the TV.**
  `solid=True` makes the scene a screen of its own (the page beneath is covered while it shows): use it at
  `song_ended`, or the page's own "who is next" shows through your scene. Scenes and bursts show wherever the TV
  page is: the TV window, a Chromecast, and admin's preview.
  `tv_css` (call it in `setup`) adds styles to the TV page whatever look it wears; every add-on's are added. `scene`
  puts `<div class="scene scene-NAME">` over the page for `seconds` (30 at most), holding `<b>text</b>` when there
  is text and forty empty `<i>` elements (`i:nth-of-type(n)`), then takes it away. Your styles draw and move it:
  fireworks, confetti, a curtain. One scene at a time; a new one replaces the last. No scripts, as for a look, and
  the join code must stay clear: styles or a scene that cover it take all added styles off. Prefix your class and
  keyframe names with the add-on's name. `addons/fireworks` is one, with applause when a song starts.
- **`opensing.show(where, text, seconds=8)`** takes the words away again by itself after that long.
- **`opensing.burst(text, by=None, where="right", phones=False)`**: `where` is `"right"` (the strip beside the
  lyrics), `"left"` or `"across"` the whole width; `phones=True` floats it up every guest's phone too. It floats something up the TV that fades in about three seconds, like a reaction
  in a video call: `text` is an emoji or a word (8 characters at most), `by` a name written small under it (14).
  OpenSing draws and moves it, in a strip on the right clear of the lyrics. It passes on a dozen a second and shows
  thirty at once; the rest are dropped, so call it once for each tap and don't batch. Nothing is kept. A look can
  restyle it as `.burst`. Under `try` it prints `burst('🔥', by='Bob')`.
- **`opensing.now_buttons_on(False)`** hides this add-on's `now_buttons` on every phone, and `True` shows them
  again: a host's off switch. It lasts until changed, also across a restart and a new party.
- **OpenSing lays out every place add-ons share, and you can't change that.** Each add-on gets a part of its
  own there, in the order the add-ons were loaded, and parts never overlap: the host's cards on the Live tab are
  boxes in a grid (your words scroll inside yours past about eight lines); guests' cards are stacked under More;
  the guests' line shows two lines from each of four add-ons at most; the TV's box shows six lines from one add-on,
  or three lines each from up to three, and cuts the rest. So put what matters first, keep lines short, and don't
  count on being the only add-on. A crowd of add-ons is part of OpenSing's own checks.
- **All `show`, `label` and `burst` text is drawn as plain text.** Each `show` goes to every screen at once: keep
  it to a few a second. A guest's name is 20 characters at most. OpenSing only calls a `now_buttons` `run` with one
  of your labels (12 characters each; an emoji counts as its code points).
- **`show`, `label`, `burst` and `join_address` work from anywhere in the helper once it is `ready`**: an event handler, any
  `run`, a maker at work, a thread of your own, as often as you like. They do nothing in a `card` action or under a
  plain `try` (where `try` prints what would have been shown).
- **Who may `raise opensing.Problem`:** every function you register. Its words reach whoever was waiting: the host
  for a `card`, `host_card`, `host_button`, source, store, file type or maker; the guest for a `guest_card`,
  `queue_button` or `now_buttons`. A song whose maker or source raised it is marked failed, with Try again.
- **One of each per add-on:** `card`, `guest_card`, `host_card`, `queue_button`, `host_button`, `now_buttons`,
  `tv_look`, `request_fields` (one call, up to four fields). **As many as you like:** makers, effects, presets, file
  types, sound cards; `colours` takes up to six.
- **Fields** everywhere are dicts with `"name"`, `"label"`, and `"kind"`: `"text"` (default) or `"choice"` with
  `"options": [...]`, and on a `card` also `"secret"`, `"switch"`, `"slider"`. A choice sends the option's text. On
  a guest or host card it starts on the first option; on a request it starts empty.
- **A guest** is `{"name", "id"}`. Names are what guests typed and are not unique. `id` is theirs for the whole
  party: count "one vote each" by `id`.
- **`qid`** is a number, unique for the whole party and never reused. `label` on one that has left the queue does
  nothing.
- **An entry** (a song in the queue or being sung) is `{"qid", "song", "title", "artist", "singer", "singer_id"}`.
  `singer_id` is the singer's guest id: it equals `guest["id"]` when that guest is the one singing, so "no voting
  for yourself" is `guest["id"] == entry["singer_id"]`.
- **A new party** is the `party_started` event. Settings last until you clear them: clear scores there.
- **`needs`** are installed into the helper's own Python when the add-on is added from a marketplace, and
  `sys.executable -m <package>` then works in the helper and in card actions. They are *not* installed for an
  add-on loaded from a folder: install them yourself while building, or its card will show the import error. The helper already has `requests`,
  `websockets`, `keyring` and (in the voice mix) `numpy`.
- **`opensing.closed`** becomes `True` when the add-on is loaded again because its files changed. The old threads
  and the new `setup` overlap for a moment, so anything that must be single (a tunnel) should expect to be replaced.
  When OpenSing quits or the helper restarts, the process simply ends.
- **`opensing.refresh()`** asks OpenSing to look at the add-on again now: `status()` and every maker's `ready()`
  are asked afresh and admin redraws. Use it when something changed by itself (a link dropped, a download ended).
  From the helper only; calls closer than a few seconds apart are dropped.
- **`status()`** is asked when the helper connects: as OpenSing starts, and after a `card` action that succeeded
  (the helper restarts then). Not after one that raised. For anything that changes on its own, use
  `opensing.show("card", "...")`: a line on the add-on's row, updated whenever you call it.
- `opensing.settings.get` is fine in `setup`. "Nothing slow in `setup`" means no network and no long work.

## addon.json

```json
{
  "name": "my-addon",
  "title": "My add-on",
  "description": "One line that says what it does.",
  "version": "1.0.0",
  "api": 1,
  "needs": ["some-package==1.2.3"]
}
```

`name`: lower-case letters, digits, hyphens; starts with a letter or digit; at most 40. `api` must be `1`. `needs` is
optional: pip packages (a name, optional `[extras]`, optional `==`, `>=`, `<=` or `~=` version; nothing else). The
helper already has `requests`, so don't list it; but import it inside the functions that use it, not at the top of
`addon.py`, because `try` may run on a Python without it.

## The API

Everything is a method or attribute of the `opensing` object given to `setup`. Keep a reference to it.

### `opensing.source(search, get, details=None)`: somewhere songs come from

```python
def search(text):            # -> [{"id", "title", "artist", "duration"}]  or  {"items": [...], "note": "a line above the results"}
def get(song_id, folder):    # save the audio in folder (a pathlib.Path); -> (path_of_the_file, details_or_None)
def details(song_id):        # optional; -> {"title", "artist", "album", "duration"} without the audio
```

OpenSing then removes the vocals from that audio and finds and times the lyrics. Only the first source loaded is used.
`search` gets what the person typed, at least 2 characters, when they press the search button.

### `opensing.store(find, fetch, original=None)`: somewhere finished songs are kept

```python
def find(text):                       # -> [{"id", "title", "artist", "duration", "kind"}]   kind: "audio", "cdg" or "video"
def fetch(song_id, folder, progress): # write the song's files into folder; -> the dict below, or None if this store hasn't got it
```

`fetch` returns `{"title", "artist", "duration", "lyrics", "stats", "files"}`. `files` is the list of names it wrote.
`progress("a few words")` shows on screen. Return `None` for a song you don't have: OpenSing then makes it itself.

About `find`:

- It is called as the host types in Add a song, with what they have typed so far (at least 2 characters, never
  empty). Keep it fast: cache a catalogue; don't make a request per call.
- Matching is yours. The usual rule: every word typed appears in the title or the artist, ignoring case and accents.
- Return your best matches first. OpenSing shows the music folder's results, then every store's, 20 in all.
- You may return songs this computer already has: OpenSing leaves those out itself.
- `kind` is `"cdg"` for a song whose `lyrics` word is `cdg`, `"video"` for `video`, and `"audio"` for everything else.
- Several stores can be installed at once. All are searched, and for `fetch` the first that has the song supplies it.
- `original(song_id, folder)`, if you keep original recordings: write that song's into `folder` and return its path,
  or `None`. It is asked when the host presses Make again on a song whose original isn't on this computer.
- A song's `stats` may carry `"maker"`, the generation of song making that made it. Pass a song's `stats` on
  unchanged when you store and hand back a song, so every computer agrees on which songs were made the old way.
- **A store that several computers share** has what it needs to keep them the same:
  `opensing.songs()` lists this computer's songs with `made_at` ("YYYY-MM-DD HH:MM:SS", UTC), `stats` and `old`
  (made with other models than this OpenSing uses now); `opensing.keep(id, again=True)` replaces a song here with
  your store's copy, and your `fetch` may return `"made_at"` so it keeps the time it was made; the `song_removed`
  event says the host deleted one (`{"id", "title", "artist"}`) and `opensing.remove(id)` deletes one here (never
  one in the queue; not passed back as an event); `opensing.lists()` gives the host's own lists
  (`[{"name", "songs", "hidden"}]`), the `lists_changed` event their changes, and `opensing.set_lists(lists)`
  replaces them (not passed back). Deleting is for good: keep your own copy if the host may want it back.
- **`opensing.keep(song_id)`** brings one of your store's songs into this computer's library now, without anyone
  asking for it: for a store that wants its whole collection listed under Songs and playable with no internet. The
  helper takes them one at a time, through your `fetch`, and never while a song is being made; a song already here
  is left alone. Call it once for each song (from a thread started at `ready`, say), not on every pass.

### `opensing.format(extensions, read, name, about=None)`: a kind of file in the music folder

```python
opensing.format([".xyz"], read=read, name="XYZ karaoke", about=about)
def read(path, folder, progress):   # path: pathlib.Path of the file; write a finished song into folder; -> same dict as a store's fetch
def about(path):                    # optional; -> {"title", "artist", "duration"} for the list; missing keys come from the file's name
```

Files with those extensions in the host's music folder are listed in Add a song with `name` beside them, and adding
one calls `read` instead of making the song. `read` may raise `opensing.Problem`. `about` is called once per file
when the folder is scanned (results are cached), so it may open the file but should not be slow.

### `opensing.lyrics(find)`: where a song's words come from when it is made

```python
def find(song):   # {"title", "artist", "duration", "file": path of the audio or None}; -> text, or None to pass
```

Asked first, before OpenSing looks the words up. Return one line of the song per line of text. Lines may start with a
time, `[mm:ss.xx]` (the `.lrc` way): then OpenSing uses your line times as its guide and places each word by
listening to the singer. Without times it times the words itself. Only used for songs OpenSing makes itself on this
computer: not for a song an add-on's maker made.

### `opensing.finish(function)`: a last step when a song is made

```python
def function(folder, song):   # song: {"id", "title", "artist", "duration", "lyrics", "file": source path or None}
```

Called after a song is made on this computer and before it is saved. `folder` holds `backing.m4a`, `lead.m4a`,
`lyrics.json`, and `bvox.m4a` if the song has one. Change them in place if you want (write a new file, then replace
the old one). Not called for songs a store or a file type supplied. An exception is logged and the song is saved as
it is.

### `opensing.maker(name, label, make, ready=None)`: somewhere else songs are made

```python
def make(folder, progress, original, info, title, artist):   # original: pathlib.Path of the audio; info: dict or None
    # write backing.m4a, lead.m4a, lyrics.json (and bvox.m4a if you have it) into folder
    return {"title": title, "artist": artist, "duration": 215.0, "lyrics": "aligned", "stats": {}}
```

`name`: lower-case letters, digits, hyphens; not `computer` (OpenSing's own). It becomes a choice
under Making songs in Settings and gets every new song while chosen.

- `make` runs in the helper, in a thread, one song at a time, and may take minutes. It must write the three files
  and return the dict: there is no "pass". Extra keys in the dict are ignored. On failure raise `opensing.Problem`:
  the song is marked failed with those words, and the host can try again, here or on another maker.
- `ready()`, optional, returns `True` or a line saying why not (`"Paste your key first"`). While it isn't ready the
  choice is greyed out with that line and songs are made on this computer. It is asked when the helper connects
  (so after a `card` action that succeeded); keep it quick, like `status()`. If `make` fails while `ready()` says
  `True`, that song is marked failed with your words, and nothing else changes.
- For a failed song, admin offers "Try again on <label>" for every maker that is ready.
- `info` is whatever the song's source knew about it, or `None`: treat it as opaque and pass it on.
- `opensing.helper` is the folder of OpenSing's own helper (a `pathlib.Path`), for a maker that runs OpenSing's own
  song making somewhere else: `make.py` (`make.make(folder, progress, original, info, title=, artist=)` is what makes
  a song here), `firstrun.py` (the models) and `requirements.txt` are in it, as plain files, in the installed app
  too. Read them; don't change them.
- `finish` steps and `song_made` happen for a maker's songs too. `lyrics` providers don't: the maker finds its own.
- Try it with `try <folder> make <audio file>`.

### `opensing.sound_card(match, inputs=None, outputs=None, latency=None, blocksize=None, rate=None)`

`opensing.sound_card("UMC1820", inputs=[9, 10], outputs=[3, 4])`. Data only, no functions. `match` is text in the
card's name (any case). `inputs`: which input numbers are microphones, counted from 1, four at most (default: the
first four). `outputs`: where the voices go (default 1 and 2). The rest are optional opening settings: `latency`
("low", "high" or seconds), `blocksize` (samples; 0 lets the card choose), `rate` (Hz). It can't be tried without the
card: say so. It can't make a card work that the system's sound library can't open.

### `opensing.tv_look(css, logo=None)`: how the TV page looks

`css` is text (300,000 characters at most) added after the page's own styles. `logo` replaces the word "OpenSing".
One look per add-on. There is no setting for it: the TV (and a Chromecast, and admin's preview) wears it while the
add-on is switched on. For variants, put fields on the add-on's card, save them in `opensing.settings`, and build
the css from them in `setup`. Only the TV page can be restyled: never the admin page or the guests' page.
`opensing.image("file.png")` returns a `data:` address for a picture in the add-on's folder, to use in the css.

- `#qr` carries the class `.box`; `#join` does not. Restyling `.box` is fine (under a look the QR code brings its own
  white), as long as nothing hides or shrinks `#qr`.
- Parts to style: `body`, `#logo`, `#lyrics` (words are `.w`, backing-vocal words `.w.bg`, sung colour is `--fill`),
  `#stage`, `#now`, `#after`, `#label`, `#clock`, `#count`, `#guide`, `footer`, `#singer`, `#song`, `#bar`, `#join`,
  `#joinAt`, `#joinCode`, `.box`, `#extra` (the box `show("tv")` fills: between songs a row of its own at the bottom left, under the footer and above `#bar`, so it never covers the countdown; at the right while a song
  plays), `.burst`. With two add-ons that bring a look, the first is worn. Colours on `:root`: `--gel`, `--gel2`, `--both`, `--deep`, `--pale`.
  `body:has(.singing)` while a song plays; `.duet` during a duet.
- **Never hide, cover, fade, filter, clip or shrink `#qr` or `#join`.** The TV checks: if the QR code stops being
  clearly visible, or gets a third smaller than without the look, the look is removed and the host is told. The QR
  code's own squares can't be styled.
- No scripts: only CSS. Don't load anything from the internet in it (fonts, pictures): the TV may be offline. Embed
  pictures with `opensing.image`.
- `try <folder> look` checks the css is there; how it looks can only be seen on the TV page, with the add-on added
  in OpenSing. A problem with the join code shows on the add-on's row in the Add-ons tab.

### Places inside the guests' page and admin

Prefer these to a card: they put the feature where it belongs on the page.

```python
opensing.request_fields([{"name": "note", "label": "A note for the host"}])   # extra fields when a guest asks for a song (text or choice, 4 at most)
opensing.on("song_requested", handler)    # handler(request): {"song", "title", "artist", "singer", "by", "notes": {field: text}}
opensing.colours([{"name": "Hot pink", "c": "#ff4fa3", "deep": "#3a0a22", "pale": "#ffe6f2"}])   # more singer colours, all #rrggbb, 6 at most
opensing.queue_button("Vote", run)        # a button on each waiting song on guests' phones; run(entry, guest) -> a line for that guest
opensing.label(qid, "3 votes")            # a few words (30 characters) on a queue entry, for host and guests; "" removes it
```

```python
opensing.host_button("Star", run)         # a button for the host on each queue row in admin; run(entry) -> a line for the host
opensing.host_card("Quiz", note="...", fields=[...], actions=[{"name", "label", "run", "primary"}])
                                          # a card on admin's Live tab (also on the host's phone); run(values) -> a line for the host
opensing.show("guests", "text")           # a line at the top of every guest's page
opensing.show("tv", "line 1\nline 2")     # a box on the TV: 6 short lines at most
opensing.show("host", "text")             # words on this add-on's host_card: up to 20 lines
opensing.show("more", "text")             # words on this add-on's guest_card, for every guest: up to 20 lines
opensing.show("card", "text")             # a line on this add-on's own row in the Add-ons tab
opensing.now_buttons(["1", "2", "3", "4", "5"], run, title="Rate")   # choices on the song being sung, on guests' phones;
                                          # run(entry, guest, choice) -> a line for that guest. Twelve labels at most, 12 characters each.
```

- `show` text stays until changed (also across a restart of the helper); `""` removes it; it goes away when the
  add-on is switched off. Longer text is cut: 300 characters for `guests`, `tv` and `card`, 1000 for `host` and
  `more`. Each add-on has one line for guests; several add-ons' lines are shown together.
- Use `host_card` for what the host does during the party (it reaches their phone). Use `card` (the Add-ons tab,
  computer only) for setting the add-on up. Their actions differ: a `host_card` action runs in the helper; a `card`
  action runs in a separate process.
- `entry` is `{"qid", "song", "title", "artist", "singer", "singer_id"}`; `guest` is `{"name", "id"}`. `qid` is a number that
  identifies that request for the whole party.
- What a guest filled in for `request_fields` is shown to the host on that song in the queue automatically.
- To rate or react to the song being sung, use `now_buttons` (the guest sees them while someone sings) with
  `song_started` / `song_ended` to open and close the count. `queue_button` is for songs still waiting.
  The buttons don't show which one a guest pressed, and the singer sees them too: say so in your answer, and
  refuse a self-vote if you want to (`guest["id"] == entry["singer_id"]`). `run` is only called while
  that song is the one being sung. A song skipped before it started gets `song_ended` without a `song_started`.
- A guest card or host card may have no fields and no actions: then it is only its title, note and `show` words.
- Before `ready`, `show` and `label` do nothing (no error). Several add-ons' TV boxes are shown one under another.
- An add-on cannot reorder the queue, skip songs, or remove them: only the host can. To build "vote for who sings
  next", count presses in `run`, show the count with `label` (and a tally with `show("tv", ...)`), and let the
  host move the song.
- `run` is called from several threads at once: guard shared state with a `threading.Lock`.
- Colours are permanent for a party once added. `c` must be readable as text on `deep`, and `pale` on `deep`.

### `opensing.door` and `opensing.join_address(url, shown=None)`: another way in for guests

```python
opensing.door                                   # "http://127.0.0.1:18788" (None under try): send your guests' traffic here
opensing.join_address("https://party.example.com/tonight", shown="party.example.com")   # QR opens url; TV and admin write shown
opensing.join_address("")                       # back to this computer's Wi-Fi address
```

For add-ons that make the party reachable from somewhere other than the host's Wi-Fi (a tunnel, a relay, the
builder's own server). OpenSing only provides the door and shows the address; you build and secure the route to it.

- Forward plain HTTP and WebSocket traffic to `opensing.door`, keeping the `Host` header your guests used, port
  included (the page opens a WebSocket to the same host, and OpenSing refuses one whose `Origin` host differs from
  `Host`).
- What goes through the door: the guests' page (`/`, a few small files), `GET /api/songs` (the song list, JSON), and
  one WebSocket at `/api/party` carrying small JSON text messages, with no subprotocol. Guests never download audio.
  The page uses relative addresses and picks `wss:` when it was loaded over `https:`, so serving it over https
  while the door is plain http is fine. No cookies are used.
- Give `join_address` the address that reaches the door's `/`. OpenSing adds the party's code to the QR code itself
  (`<address>/#code=ABC123`).
- The party's code is 6 letters and digits, and wrong guesses are limited per visitor. Through the door all your
  guests look like one visitor unless you say who each is: add the header `X-OpenSing-Guest: <their address>` to
  what you forward, and each is limited on their own.
- Calling `join_address("")` when none is set is harmless. The Wi-Fi address keeps working while another is shown.
- Never forward to OpenSing's main port instead of the door: the door is what marks visitors as from outside.
  Through it nobody can be admin, a TV or the helper: not with the host key, and not with the password for admin
  on another device.
- Things the host deploys elsewhere (a Worker's source, a README) can't be subfolders of the add-on: put them
  flat next to `addon.py`, or in the repo beside the add-on's folder.
- Call `join_address` from the helper only (the `ready` event, a `host_card` action), with a whole `http(s)://`
  address. It is dropped when the add-on is switched off.
- Start your tunnel in a thread from `ready`; stop it when `opensing.closed` becomes true.
- State on the add-on's card, in plain words, that it opens the party beyond the Wi-Fi and how.

### `opensing.guest_card(title, note="", fields=(), actions=())`: more for guests to do, on their phones

```python
def cheer(values, guest):   # values: {field: text}; guest: {"name": "Ann", "id": "g1x2y3"}; -> a line shown to that guest only
    if not values.get("for"):
        raise opensing.Problem("Say who for.")
    return f"{guest['name']} cheers for {values['for']}!"

opensing.guest_card("Cheer", note="Cheer for whoever is singing.", fields=[{"name": "for", "label": "Who for"}],
                    actions=[{"name": "cheer", "label": "Cheer", "run": cheer, "primary": True}])
```

One per add-on. The guests' page shows it under a More tab, drawn by OpenSing. Fields: `text` (default) or `choice`
(with `options`: a list of strings); at most 6 fields and 4 actions; values arrive as text, 300 characters at most.
`run` executes in the helper (not a separate process, unlike the admin card's actions), in a thread, possibly for
several guests at once: keep it fast and thread-safe, and never trust the values. To keep words on the card for every
guest (standings, a table of scores), call `opensing.show("more", text)`: up to twenty lines.
Try it: `try <folder> guest` (the card) and `try <folder> guest <action> field=value`.

### `opensing.effect(name, label, create, tip="")`: a voice effect

```python
opensing.effect("chorus", label="Chorus", create=create, tip="One sentence for the tooltip.")
def create(rate):                    # once per microphone, each time the microphones are turned on
    state = ...                      # anything remembered between blocks lives here, per microphone
    def process(samples, amount):    # samples: numpy float32, 1-D, one block (often 128 samples); amount: 0 < amount <= 1
        return samples               # the same length, finite numbers
    return process
```

`name`: lower-case letters, digits, hyphens. The effect gets a slider on every microphone in the Sound tab.

- **`create` and `process` run in the voice mix, a different process from the helper.** `setup` runs there too, but
  `ready` doesn't, and nothing in memory is shared with the helper: use `opensing.settings`, read **in `create`**,
  never in `process`.
- `process` must be fast: vectorised numpy only, no Python loop over samples, no files, no network, no locks. It is
  switched off (until its files change or OpenSing restarts) if it raises, returns the wrong length or a non-finite value, or takes more
  than half a block's duration ten times running.
- `import numpy` inside `create`, not at the top of `addon.py`: the voice mix has numpy, `try` may not.
- `create` is called again for every microphone whenever the add-on's files or its `settings` change, with the
  microphones still on. So a setting read in `create` applies as soon as it is saved, and state kept in `create`
  starts again then.
- The Sound tab shows "working" next to an effect that is turned up and changing the voice, and "no change heard"
  when its output equals its input.

### `opensing.preset(name, amounts)`: a ready-made mix of effects

`opensing.preset("Wobbly", {"rev": 20, "tremolo": 60})`. Amounts are 0 to 100. Built-in effects: `rev`, `echo`,
`retro`, `bass`, `treble` (the last two are flat at 50). Add-ons' effects go by their `name`. Unnamed ones are flat.

### `opensing.on(event, function)`

| Event | Arguments | When |
|---|---|---|
| `"ready"` | none | The helper has started. `opensing.server` and `opensing.auth` are now set. |
| `"song_removed"` | `song`: `{"id", "title", "artist"}` | The host deleted a song from the library (Songs tab, Delete). Not sent for `opensing.remove()`. |
| `"lists_changed"` | `lists`: `[{"name", "songs", "hidden"}]` | The host changed their lists under Songs. Not sent for `opensing.set_lists()`. |
| `"party_started"` | none | The host began a new party: the queue, the singers and everything add-ons were showing are gone. Clear your scores and votes here. |
| `"song_started"` | `entry`: `{"qid", "song", "title", "artist", "singer", "singer_id"}` | A song has begun to play. Also sent when the helper starts in the middle of one, so the same `qid` can come twice: it is the same performance. |
| `"song_ended"` | `entry`, plus `"how"`: `"sung"` or `"skipped"` | It is over. |
| `"singer_joined"` | `singer`: `{"singer", "singer_id"}` | Someone new is at the party: a guest joining from their phone, or a name the host or a guest added a song for. Once per singer: not when a phone comes back. A new party starts the count again. |
| `"queue_changed"` | `queue`: `[{"qid", "song", "title", "artist", "singer"}]` | A song was added, removed or moved, or left the queue to be sung. `queue` is the songs waiting, in order, without anyone's id. Also sent when the helper starts, and it can come again with the same queue. A name the host added who later joins from their phone is a second `singer_joined`; one that comes while the helper is off isn't sent later. These two events and `party_started` arrive one at a time, in order, so the last queue is the queue now. |
| `"song_requested"` | `request`: `{"song", "title", "artist", "singer", "by", "notes"}` | A guest asked for a song. `singer` and `by` (who asked) are names. It has no `qid` yet. `notes` has what was filled in for this add-on's `request_fields`. |
| `"song_made"` | `song`: `{"id", "title", "artist", "duration", "lyrics"}` | A song was just made (here, or by an add-on's maker), or supplied by a store's `fetch` (your own included). Its files can be read from `opensing.server` now. It appears in `/api/songs` a moment later, so use the dict you are given. |

Handlers are called from the helper's threads. Start your own `threading.Thread(daemon=True)` for anything slow or
repeating.

### `opensing.card(note="", fields=(), actions=(), status=None)`: the add-on's card, in the Add-ons tab

```python
opensing.card(
    note="A sentence or two.",
    fields=[{"name": "address", "label": "Address", "placeholder": "example.com"},                # kind "text" is the default
            {"name": "password", "label": "Password", "kind": "secret"},
            {"name": "quality", "label": "Quality", "kind": "choice", "options": ["small", {"value": "big", "label": "Big files"}]},
            {"name": "backup", "label": "Back up new songs", "kind": "switch"},
            {"name": "keep", "label": "Days to keep", "kind": "slider", "min": 1, "max": 30, "step": 1}],
    actions=[{"name": "save", "label": "Save", "run": save, "primary": True}],
    status=status,
)
def save(values):   # {"address": "text", "password": "text", "quality": "big", "backup": True, "keep": 7}; -> a line to show, or raise opensing.Problem
def save(values, progress):   # or take a second argument for work that takes minutes: progress("Deploying", done=3, total=10)
                              # shows under the card as it goes; done and total are optional and may be None
def status():       # -> {"text", "values", "hide", "labels", "attention"}, every key optional
```

- An action's name is lower-case letters, digits and hyphens.
- **An action runs in a separate process**, not in the helper: `setup` is called again there, but `ready` is not, so
  `opensing.server` is `None` and module-level state from the helper is not there. Share state through
  `opensing.settings` and `opensing.secrets`. It may take minutes.
- The line an action returns is shown under the card. Then, if the action succeeded, the helper restarts: `setup`
  runs afresh and `ready` happens again, so a setting an action saved is picked up there. (If a song is being made
  at that moment the helper doesn't restart, and the change waits for the next start of OpenSing.)
- `status()` runs in the helper each time the helper connects to the party: when OpenSing starts, after a card
  action that succeeded, and after a lost connection. Not on a timer, and not after an action that raised. Keep it
  under a second (cache anything slow). `opensing.show("card", ...)` adds a second line under it that you can
  change at any time. Keys: `text` (the line under the note), `values`
  (`{field: text}` to fill the fields), `hide` (action names to leave out), `labels` (`{action: label}`),
  `attention` (`{"text": ..., "action": name}`, shown in a box when OpenSing opens).
- `"advanced": True` on a field or an action keeps it under an **Advanced** heading that is closed until the host
  opens it: the manual way, the rarely needed. `opensing.card(..., guide="https://...")` shows a link, Instructions
  (inside Advanced when there is one). `steps=["...", "..."]` is how to set it up, a line each: a numbered list
  under **How to set it up**, closed until opened (ten steps at most). Keep `note` to a sentence or two on what the
  add-on does, and the card's first view to what most hosts need: one main button.
- Everything is shown as plain text. Field kinds: `text`, `secret`, `choice`, `switch`, `slider`. In `status()`,
  `values` fills them: text for the first three, `True`/`False` for a switch, a number for a slider.
- The card also lists, by itself, what the add-on adds ("It adds: the effect Tremolo, …").

### The rest

```python
opensing.settings.get("key", default)     opensing.settings.set("key", value)    # JSON values, in a file of the add-on's own (see below)
opensing.secrets.get("key")               opensing.secrets.set("key", "text")    opensing.secrets.delete("key")   # the keychain
opensing.server      # e.g. "http://127.0.0.1:8787"; None until "ready"
opensing.auth        # headers for requests to opensing.server; None until "ready"
opensing.Problem     # the exception whose text is shown to the host
opensing.log("text") # the helper's log; also, for one loaded from a folder, its card under Advanced
opensing.name, opensing.title, opensing.version, opensing.folder   # from addon.json; folder is a pathlib.Path
opensing.closed      # True once this add-on has been loaded again: threads you started should stop
opensing.refresh()   # have status() and ready() asked again now
opensing.keep(song_id)   # bring one of your store's songs into this computer's library now (again=True replaces)
opensing.songs()         # this computer's songs, with made_at, stats and old
opensing.remove(song_id) # delete a song here
opensing.lists(); opensing.set_lists(lists)   # the host's own lists
opensing.burst("🔥", by="Ann")   # floats up the TV and fades; where="across", phones=True
opensing.tv_css(css)             # styles for the TV, on top of any look
opensing.scene("fireworks", seconds=5, text="Bravo!")   # your own animation, drawn by those styles
opensing.now_buttons_on(False)   # hide this add-on's now_buttons
opensing.helper      # the folder of OpenSing's own helper (see maker)
opensing.image("logo.png")   # a picture in the add-on's folder (png, jpg, svg, webp, gif) as a data: address, for css
```

`settings` re-reads its file on every `get` and rewrites the whole file on every `set`, so the helper and a card's
action see each other's changes. It is safe to call from threads, but two `set` calls at the same instant from two
processes can lose one of them: don't use it as a counter that both write.

## A song's id

Exactly 11 characters from `A-Z a-z 0-9 - _`. Every `id` you return must match, and must always mean the same song.
If your own ids are different, derive one: for example the first 11 characters of
`base64.urlsafe_b64encode(hashlib.sha256(your_id.encode()).digest()).decode()`.

## A finished song (what a store's `fetch` writes)

| File | What | Needed |
|---|---|---|
| `backing.m4a` | The music without the lead singer (AAC in MP4) | Always |
| `lead.m4a` | The lead singer alone, same length; a silent track if there is none | Always |
| `lyrics.json` | The words and their timing | Always |
| `bvox.m4a` | Backing vocals alone | Optional |
| `video.mp4` | A karaoke video's picture (H.264, no sound) | Karaoke videos |
| `graphics.cdg` | A karaoke disc's pictures (CD+G) | Karaoke discs |

```json
{ "timing": 2, "lines": [
  { "i": 0, "t": 12.4, "e": 15.9,
    "words": [ { "w": "Hello", "t": 12.4, "e": 12.9 }, { "w": "(hello)", "t": 13.0, "e": 13.4, "bg": true } ] } ] }
```

`t` and `e` are seconds from the start. `i` is the line's number. `bg: true` marks a backing-vocal word. For duets
only, each line has `"who"`: `0`, `1`, or `2` for both. A karaoke video's file is `{"lines": [], "video": true}`, a
disc's `{"lines": [], "graphics": true}`, and a song with no words `{"lines": []}`.

In what `fetch` returns, `lyrics` is one of `"aligned"`, `"check"`, `"none"`, `"cdg"`, `"video"`: the same word
`/api/songs` and `song_made` give for a song, so keep it and return it unchanged. `duration` is seconds. `stats` is
any small dict that is kept with the song for the record; the original can't be read back, so `{}` or
`{"from": "my store"}` is fine.

**The usual store keeps OpenSing's own files unchanged**: copy them out when a song is made, copy them back in
`fetch`. Then nothing needs converting, and you also keep each song's title, artist, duration and `lyrics` word (a
small JSON file of your own next to the song's files is the simple way).

## OpenSing on this computer (after `"ready"`)

```python
import requests
songs = requests.get(f"{opensing.server}/api/songs", headers=opensing.auth, timeout=30).json()
# -> [{"id", "title", "artist", "duration", "lyrics"}], every song on this computer
r = requests.get(f"{opensing.server}/api/files/{song_id}/{name}", headers=opensing.auth, timeout=120)
# name: one of the files above, or "original" (the recording it was made from). 404 if the song has no such file.
```

There is no list of which files a song has: ask for each optional name and treat `404` as "it has none".

Read only. Never write to these addresses.

## Start from the template

`python helper/addons.py new <folder> <parts...>` writes a working add-on with the parts named (`card`, `effect`,
`format`, `lyrics`, `finish`, `store`, `source`, `maker`, `soundcard`, `look`, `request`, `colours`, `vote`, `rate`,
`guest`, `host`, `wayin`, `events`). Start there and change it, so the shape is right from
the first line.

## Check your work

From a copy of the OpenSing repo, with any Python 3.10+ (OpenSing itself need not be installed or running):

```
python helper/addons.py try <your folder>                      what it offers; fails if setup() fails
python helper/addons.py try <your folder> search "some text"   a source
python helper/addons.py try <your folder> get <id>
python helper/addons.py try <your folder> find "some text"     a store
python helper/addons.py try <your folder> fetch <id>
python helper/addons.py try <your folder> read <a file>        a file type: what about() and read() give for that file
python helper/addons.py try <your folder> lyrics <audio file>  a place to find lyrics
python helper/addons.py try <your folder> make <audio file>    a maker: what it writes and returns
python helper/addons.py try <your folder> look                 a TV look: that its css is there
python helper/addons.py try <your folder> effect [name]        a voice effect: shape, time per block, how much it changes
                                                               the sound, and a .wav to listen to (needs numpy)
python helper/addons.py try <your folder> card                 the card and its status, as the app gets them
python helper/addons.py try <your folder> guest <action> field=value as=Bob      a guest card's button, as the guest Bob
python helper/addons.py try <your folder> host <action> field=value              a host card's button
python helper/addons.py try <your folder> now <choice> singer=Ann as=Bob         a choice on the song being sung
python helper/addons.py try <your folder> queue singer=Ann as=Bob                its button on a waiting song
python helper/addons.py try <your folder> host-button singer=Ann                 its button for the host on a song
python helper/addons.py try <your folder> event song_started singer=Ann qid=2    as if it happened (any event it listens for)

In these, `singer=`, `qid=` (default 1: give each song its own), `as=Name` (a guest; `id=` too, for two guests with
one name) and, for `song_ended`, `how=skipped` change what the add-on is told.
python helper/addons.py try <your folder> <action> field=value other="two words"
python helper/addons.py try <your folder> event singer_joined singer=Ann --then queue as=Ann --then queue as=Ann
```

Several steps go in one call with `--then` between them: they run in order on the add-on loaded once, so state kept in
memory carries over between them, and each step's result is printed under `Step 1: ...`, `Step 2: ...` (with no
values: `field=•••`, and `{…}` for JSON). A step that fails, a choice that isn't there, or a press that crashes
is wrong, the next steps still run, and the exit code is 1. A refusal with `opensing.Problem` is not wrong.

Each prints the add-on's answer and checks its shape. `WRONG: ...` lines say what to fix, and the exit code is 1.
An action that refuses with `opensing.Problem` prints its words and still counts as the right shape (exit code 0).

Each `try` is a fresh process: state kept only in memory is gone by the next one, so keep what must last in
`opensing.settings`. `try` prints every `show(...)`, `label(...)` and `join_address` the add-on calls, each `progress` line of a card
action or a maker, and (with nothing after the folder) whether each maker says it is ready. A `status()`
that fails, or an action name that doesn't exist, is reported as wrong.

Under `try`, the add-on's settings are real and stay between runs: they are in `helper/addon-settings/<name>.json` of
the repo copy (delete it to start clean). Secrets go to this computer's keychain if this Python has `keyring`;
otherwise `try` keeps them in a plain temporary file and says so. `try` writes nothing into the add-on's folder.
`try` does not start OpenSing: `"ready"` never happens, `opensing.server` is `None`, and `song_made` is never sent.
So code that needs the server can only be tried in the app: tell the person to open the Add-ons tab and choose **Add one
from a folder**. After that, saving a file reloads the add-on in the running app within a second or two; no restart.
Its card then shows under Advanced how long each part last took (search, get, details, find, fetch, original, read,
lyrics, last step, make, each event; a generator until it is done or closed) and its last 20 log lines (a line each, as many of
the newest as fit in its share of about 12,000 characters, split among the add-ons being built), failures included by the part and the error's name only, as of the last time admin was told (a reload or
`opensing.refresh()`). Installed add-ons don't show these.

`examples/addons/hello` is the one to read first (a card, a setting, a store, an event). OpenSing's own add-ons,
in the `addons` folder, are working examples of the rest:
`fireworks` (events, bursts, and a scene of its own on the TV), `banana-welcome` (`singer_joined`, `queue_changed` and words on the TV), `tremolo` (an effect, a preset, a slider field) and `lrc-songs` (a file type, lyrics, a last step and two switches in
one add-on). A last step (`finish`) and `song_made` can't be run by `try`: they need a song being made in the app.
Under `try`, a switch is given as `name=yes` or `name=no` and a slider as `name=7`.

## Common mistakes

- Doing network or disk work at import time or in `setup`. Do it in a handler, a thread, or lazily.
- An effect that changes nothing, or far too little to hear. `try ... effect` says by how much it changes the sound
  with the slider at the top: aim for something a person would notice, and tell the person to listen to the file.
- Returning ids that aren't 11 characters, or leaving `lead.m4a` out of a song.
- Expecting `opensing.server` inside a card action, or inside `try`. It is only set in the helper, after `"ready"`.
- Looking a new song up in `/api/songs` inside `song_made`. It may not be listed yet: use the dict the handler gets.
- Keeping state in module variables and expecting a card action to see it. Actions run in another process.
- A background thread that never ends. The add-on is loaded again whenever its files change, and each load would
  start another: loop `while not opensing.closed:`.
- Making a request on every `find` call.
- Subfolders in the add-on's folder, or files it writes there. Write to a folder the host chose, or keep small values
  in `opensing.settings`.
- Importing the helper's own modules (`make`, `library`) in `addon.py`. They work today and are not part of the
  API. (A maker that sends OpenSing's song-making files somewhere else to run is different, and supported: see
  `opensing.helper`.)

## Publishing

A marketplace is an `addons.json` at the top of a GitHub repo, which hosts add as `owner/repo`:

```json
{ "name": "My add-ons", "addons": [ {
  "name": "my-addon", "title": "My add-on", "description": "One line.", "version": "1.0.0", "path": "my-addon",
  "files": { "addon.json": "<sha256>", "addon.py": "<sha256>" } } ] }
```

`files` lists every file in the add-on's folder (at most 30, each under 5 MB) with the SHA-256 of its exact bytes as
downloaded. Add a `.gitattributes` containing `* -text` to the repo so git doesn't change line endings, and recompute
the fingerprints whenever a file changes. Raise `version` in both files to offer an update.
