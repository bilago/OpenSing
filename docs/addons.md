# Add-ons

An add-on gives OpenSing more to do: another place to find songs, somewhere to keep finished ones, something that
happens when a song is made. OpenSing ships none and works without any. This page is for people who want to build one.

What an add-on can reach today is listed under [What an add-on can offer](#what-an-add-on-can-offer). Where this is
going (sound cards, file types, voice effects, and in time every part of the app) is in the [roadmap](addons-roadmap.md).

Building one with an AI assistant? Give it [this page](addons-for-assistants.md): everything on one page, written for it.

## Before you start: what an add-on is allowed to do

Everything. An add-on is Python code that runs inside OpenSing's helper, on the host's computer, with the same access
as OpenSing itself: files, the internet, the keychain. There is no sandbox. That is why OpenSing installs none by itself, asks before installing one, and checks every downloaded file against a fingerprint. Tell your users what
yours does, and keep it readable.

## Who is in charge: the host

Add-ons are the host's. Only the host adds, switches off, updates or removes one, and only in the OpenSing app on
their own computer: not from admin on another device, and never from a guest's phone.

So when this guide says an add-on changes a page, it means the host chose an add-on that does. A guest can't add
anything to the guests' page, and nobody can add anything to the TV from the TV. Guests only see and use what the
host's add-ons put in front of them: a card under More, a different look on the TV.

## Try the example

Each of these is a complete add-on:

| Example | What it shows |
|---|---|
| `examples/addons/hello` | A card with a setting, a store with one short song, an event |
| `addons/fireworks` | Applause when a song starts and fireworks when it ends: events, bursts, an animation of its own on the TV |
| `addons/banana-welcome` | A banana for every new singer and a count of the songs waiting: `singer_joined`, `queue_changed`, words on the TV |
| `addons/tremolo` | A voice effect, a preset that uses it, a slider on its card |
| `addons/lrc-songs` | Several parts in one: a file type, a place to find lyrics, a last step, two switches |

Start with `hello`.

In OpenSing:

1. Open the **Add-ons** tab.
2. Choose **Add one from a folder** and pick `examples/addons/hello`.
3. Hello appears under "On their own". Click it to open it, type a greeting and choose Save.
4. Open Add a song, search for "hello", and add the result. It plays, with its words.

A folder loaded this way is read from where it is, and OpenSing watches it: save a change to any of its files and
the add-on is loaded again within a second or two, with nothing restarted. Its card redraws, and an effect changes
while the microphones stay on. If the change breaks it, its card says why, and mending the file brings it back.

While you build it, its card also keeps, under **Advanced**, how long each of its parts last took (a search, its details, a find,
a fetch, an original, a file read, the last step, each event) and its last 20 log lines, as many as fit in its share
of about 12,000 characters, split among the add-ons being built: what it passed to `opensing.log`, a line each, and each part that failed, with the error's name
but not its text. They are as they were when the helper last told admin about its add-ons: when one is loaded again, or
calls `opensing.refresh()`. Add `addons/banana-welcome` this way, join the party from a phone, then save any of its
files: its card shows how long `singer_joined` took. An add-on installed from a marketplace shows neither; its lines
go to the helper's log only.

Without the app, from a copy of this repo. Any Python 3.10 or later will do (add `pip install requests` if your add-on
uses it); nothing else of OpenSing needs to be installed or running:

```
python helper/addons.py try examples/addons/hello                       what it offers
python helper/addons.py try examples/addons/hello find hello            a store's search
python helper/addons.py try examples/addons/hello fetch hello-addon     a store's song, written to a temporary folder
python helper/addons.py try examples/addons/hello card                  its card, as admin gets it
python helper/addons.py try examples/addons/hello save greeting=Ciao             one of its card's buttons
python helper/addons.py try addons/tremolo effect                       a voice effect, timed on small blocks
python helper/addons.py try addons/lrc-songs read "Artist - Song.lrc"   a file type
python helper/addons.py try addons/lrc-songs lyrics "Artist - Song.mp3" a place to find lyrics
python helper/addons.py try my-addon guest vote for=Ann as=Bob                   a guests' card button, as the guest Bob
python helper/addons.py try my-addon host go say=Hello                           a host card button
python helper/addons.py try my-addon now 5 singer=Ann as=Bob                     a choice on the song being sung
python helper/addons.py try my-addon event song_started singer=Ann               as if it happened at the party
python helper/addons.py try addons/banana-welcome event singer_joined singer=Ann --then event queue_changed songs=1
```

The last runs two steps in one go: put `--then` between them. They run in order on the add-on loaded once, so what it
keeps in memory carries over from one step to the next, as at a party, and each step's result is printed under its
number.

A source has `search <text>` and `get <id>` in the same way. Each one prints what the add-on answered and checks its
shape: a line starting `WRONG:` says what to fix, and the command then ends with an error. `try` doesn't start
OpenSing, so `opensing.server` is not set and the `ready` event doesn't happen. The add-on's settings are real under
`try` and stay between runs (`helper/addon-settings/<name>.json`).

## Start one

```
python helper/addons.py new my-addon card effect
```

writes a working add-on into a new folder `my-addon`, with the parts you name: any of `card`, `effect`, `format`,
`lyrics`, `finish`, `store`, `source`, `maker`, `soundcard`, `look`, `request`, `colours`, `vote`, `guest`,
`host`, `wayin`, `events`. Each part is a few lines, ready to change. Then try it:

```
python helper/addons.py try my-addon
python helper/addons.py try my-addon effect
```

Trying an effect tells you how long it takes, how much it changes the sound (one that changes nothing is reported as
wrong), and saves a short sound file to listen to: a voice as it was, then through the effect.

## The two files

```
my-addon/
  addon.json
  addon.py
```

`addon.json`:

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

| Field | What it is |
|---|---|
| `name` | Lower-case letters, digits and hyphens, up to 40. It identifies the add-on, so don't change it. |
| `title`, `description` | What the host sees. |
| `version` | Any text. A marketplace offers an update when its version differs from the installed one. |
| `api` | `1`. OpenSing refuses an add-on written for another number, and says so on its card. |
| `needs` | Optional. Python packages to install with pip: a name, with extras and a version if you want. |

`addon.py` has one function, which OpenSing calls once when the helper starts:

```python
def setup(opensing):
    ...
```

Inside it you tell OpenSing what the add-on offers. You can keep more code in other files next to `addon.py` and
import them as usual.

## What an add-on can offer

These are parts to build with, not kinds of add-on. One add-on may offer any number of them, and the best ones do:
`addons/lrc-songs` is a file type, a place to find lyrics, a last step in making a song and two settings,
all around one idea. Its card says what it adds.

| Part | What it changes |
|---|---|
| [A source](#a-source-somewhere-songs-come-from) | Where songs come from |
| [A store](#a-store-somewhere-finished-songs-are-kept) | Where finished songs are kept |
| [A file type](#a-file-type-a-kind-of-file-in-the-music-folder) | What the music folder can hold |
| [A place to find lyrics](#a-place-to-find-lyrics) | How a song is made |
| [A last step](#a-last-step-when-a-song-is-made) | How a song is made |
| [A maker](#somewhere-else-to-make-songs) | Where songs are made |
| [A sound card's layout](#a-sound-cards-layout) | Which inputs are microphones |
| [A look for the TV](#a-look-for-the-tv) | Everything on the TV but the join code |
| [Another way in](#another-way-in-for-guests) | Where guests join, and what the TV writes for it |
| [More to fill in with a request](#more-to-fill-in-with-a-request), [more colours](#more-colours), [a button](#a-button-on-each-song-in-the-queue) and [a label](#a-label-on-a-song-in-the-queue) in the queue, [a card](#something-more-for-guests-to-do) | The guests' page, in its own places |
| [A voice effect](#a-voice-effect) and [a preset](#a-preset) | The microphones |
| [Events](#events) | Things that happen at the party |
| [A card](#a-card) | Its own settings |

### A source: somewhere songs come from

```python
opensing.source(search, get, details=None)
```

- `search(text)` returns a list of `{"id", "title", "artist", "duration"}`. An `id` is exactly 11 letters, digits,
  `-` or `_`. To show a line above the results, return `{"items": [...], "note": "..."}`.
- `get(id, folder)` saves that song's audio in `folder` and returns `(path, details)`. OpenSing then removes the
  vocals and times the lyrics as it does for any file. `details` may be `None`, or a dict with what you know
  (`title`, `artist`, `album`, `duration`), which helps find the lyrics.
- `details(id)`, optional, returns those details without the audio.

One source is used at a time: the first one loaded.

### A store: somewhere finished songs are kept

```python
opensing.store(find, fetch)
```

- `find(text)` returns songs the store has: `{"id", "title", "artist", "duration", "kind"}`, with `kind` one of
  `audio`, `cdg` or `video`. It is called as the host types (at least 2 characters), so keep it fast. Its results
  are added to what Add a song finds, after the music folder's, and OpenSing leaves out the songs this computer
  already has. A store works with or without a music folder chosen.
- `fetch(id, folder, progress)` writes a finished song's files into `folder` and returns
  `{"title", "artist", "duration", "lyrics", "stats", "files": [names]}`, or `None` if it doesn't have that song, and
  OpenSing makes it as usual. Call `progress("a few words")` to say what is happening. If the store has the song
  but can't hand it over, raise `opensing.Problem` with the reason, and the host sees it.

Several stores can be installed at once: all are searched, and the first that has a song supplies it. A store that
keeps original recordings can pass `original=` too: it is asked when the host presses Make again on a song whose
original isn't on this computer.

A song from a store comes to this computer when someone asks for it. A store that wants them all here, listed
under Songs and playable without the internet, calls `opensing.keep(id)` for each: the helper brings them in one
at a time, through `fetch`, when it isn't making a song.

A store shared by several computers can keep them the same. `opensing.songs()` says when each song here was
made, `opensing.keep(id, again=True)` replaces one with the store's newer copy, the `song_removed` event and
`opensing.remove(id)` pass a deletion on, and `opensing.lists()`, the `lists_changed` event and
`opensing.set_lists()` do the same for the host's lists.

[A finished song](#a-finished-song) says what those files are. The simplest store keeps the files OpenSing made,
unchanged, and gets them from [OpenSing on this computer](#opensing-on-this-computer).

### A file type: a kind of file in the music folder

```python
opensing.format([".xyz"], read=read, name="XYZ karaoke", about=about)
```

- `read(path, folder, progress)` writes a finished song into `folder` and returns the same as a store's `fetch`
  ([A finished song](#a-finished-song)). Raise `opensing.Problem` if the file can't be used.
- `about(path)`, optional, returns `{"title", "artist", "duration"}` for the list in Add a song. Without it, or for
  any it leaves out, the file's name is used ("Artist - Title").
- `name` is shown next to each such file in the list.

Files with those extensions in the host's music folder are then listed, and adding one calls `read` instead of making
the song. The first add-on to name an extension has it.

### A place to find lyrics

```python
opensing.lyrics(find)
def find(song):   # {"title", "artist", "duration", "file": the audio's path or None}
    return "[00:12.40] Hello from an add-on\n[00:16.00] the second line"   # or plain lines, or None to pass
```

When a song is made on this computer, each add-on's `find` is asked before OpenSing looks the words up itself. Return
the song's words as text, one line of the song per line. With times (`[mm:ss.xx]` before a line, as in an `.lrc`
file) OpenSing uses your line times as its guide and finds each word by listening; without, it times everything
itself. Your words are never swapped for ones it looks up.

### A last step when a song is made

```python
opensing.finish(function)
def function(folder, song):   # song: {"id", "title", "artist", "duration", "lyrics", "file": where it came from, or None}
    ...
```

Called when a song has been made on this computer and before it is saved, with its finished files in `folder`
(`backing.m4a`, `lead.m4a`, `lyrics.json`, and `bvox.m4a` if it has one). It may change those files in place: write
the new file beside the old one and swap it in, so a failure leaves the song whole. Not called for songs that a
store or a file type supplied.

### Somewhere else to make songs

```python
opensing.maker("my-server", label="My server", make=make, ready=ready)
def make(folder, progress, original, info, title, artist):
    ...
def ready():          # optional
    return True if opensing.secrets.get("key") else "Paste your key first"
```

OpenSing makes songs on this computer. A maker is another choice: a machine of your own, a service that rents
graphics cards. It appears under Making songs in Settings, and gets each new song while it is chosen.

- `ready()` says whether it can be used now: `True`, or a line saying why not. While it can't, the choice is greyed
  out with that line, and songs are made on this computer.
- When a song fails, admin offers "Try again on" each maker that is ready, as well as on this computer.
- `opensing.helper` is the folder of OpenSing's own helper, for a maker that runs OpenSing's own song making
  somewhere else: `make.py`, `firstrun.py` and `requirements.txt` are in it.

`make` is given the song's audio (`original`, a path), what is known about it (`info`, a dict or `None`; `title` and
`artist`, which may be empty), and `progress("a few words")`. It writes the finished song into `folder`
(`backing.m4a`, `lead.m4a`, `lyrics.json`, and `bvox.m4a` if it separates backing vocals: see
[A finished song](#a-finished-song)) and returns `{"title", "artist", "duration", "lyrics", "stats"}`. Raise
`opensing.Problem` if it can't. If the add-on is removed, songs are made on this computer again.

### A sound card's layout

```python
opensing.sound_card("UMC1820", inputs=[9, 10], outputs=[3, 4])
```

The voice mix takes a card's first four inputs as microphones and sends the voices to its first two outputs. That is
wrong for many cards: the microphones are on other inputs, or the speakers on other outputs. A layout says how a card
is wired, for anyone who has that card:

- `match`: text in the card's name as the Sound tab lists it, in any case.
- `inputs`: the input numbers that are microphones, counted from 1 as printed on the card, four at most.
- `outputs`: the output numbers the voices go to.
- `latency`, `blocksize`, `rate`, optional: what the card needs to open with a low delay, when the usual tries
  don't manage it.

The Sound tab says when a layout is in use and which add-on it came from. One that names an input or output the card
doesn't have is left unused. A card that the system's sound library can't open at all needs more than a layout: that
is on the [roadmap](addons-roadmap.md).

### A look for the TV

```python
opensing.tv_look(css=css, logo="Neon Bar")
```

A look is CSS that is added to the TV page after its own, so it can change anything: colours, type, sizes, where
things are, the lyrics, the logo. `logo`, if given, replaces the word "OpenSing".

OpenSing has no setting for this, on purpose: its own look is the only one it offers. A look exists because someone
built an add-on for it, and the TV wears it for as long as that add-on is on, wherever the TV page is shown: the TV
window, a Chromecast, and the preview in admin. If the add-on wants to offer a choice (two colour schemes, say), it
does that with fields on its own card and builds its CSS from them. With several add-ons that bring a look, the
first is worn, and the others' rows say so.

The admin page and the guests' page can't be restyled: those keep OpenSing's own look. To use a picture from the add-on's folder, put `opensing.image("logo.png")` into the CSS:
`f'#logo {{ background: url("{opensing.image("logo.png")}") }}'`.

**The join code is the one thing that stays.** The QR code is drawn where a look's CSS can't reach. If, with the look
on, it is hidden, off the screen, faded, filtered, covered, or much smaller than it would otherwise be, the TV goes
back to its own look and the add-on's row in the Add-ons tab says why. It is tried again once the add-on changes.

The page's parts:

| Part | What it is |
|---|---|
| `body` | The background |
| `#logo` | The logo, in the footer |
| `#lyrics` | The lines of the song. Each word is a `.w`; a backing-vocal word is `.w.bg`. A word fills with `--fill` as it is sung |
| `#stage` | The middle of the screen. `#now` and `#after` are who sings now and next between songs; `#label` and `#clock` sit above and below |
| `#count` | The countdown before a line ("Sing in 6") |
| `#guide` | The duet colours: 1, 2, Together |
| `footer`, `#singer`, `#song` | Who is singing, and what |
| `#bar` | The progress bar at the bottom |
| `#join` | The join box: `#joinAt` and `#joinCode` can be restyled; `#qr` must stay visible |
| `.box` | The boxed labels, with their offset shadow |
| `--gel`, `--gel2`, `--both`, `--deep`, `--pale` | The colours: singer 1, singer 2, both, the dark ground, the pale text. Set on `:root` |

`body:has(.singing)` is true while a song plays, when the join box moves to its corner; `.duet` is on during a duet.
A look reloads on the TV as soon as its add-on's file is saved.

### More to fill in with a request

```python
opensing.request_fields([{"name": "note", "label": "A note for the host", "placeholder": "Anything to say?"}])
opensing.on("song_requested", lambda request: ...)   # {"song", "title", "artist", "singer", "by", "notes": {"note": "..."}}
```

When a guest asks for a song, the sheet that asks who is singing also has these fields (`text` or `choice`, four at
most). What they fill in is kept with the request: the host sees it on that song in the queue, the guest who asked
sees it too, and `song_requested` carries it to the add-on.

### More colours

```python
opensing.colours([{"name": "Hot pink", "c": "#ff4fa3", "deep": "#3a0a22", "pale": "#ffe6f2"}])
```

Singers choose a colour, and it follows them to the queue and the TV. An add-on can add to OpenSing's six: `c` is the
colour, `deep` a dark shade of it for backgrounds, `pale` a light one for text on that dark. A colour stays once a
party has it, even if the add-on goes, because singers may be wearing it.

### A button on each song in the queue

```python
opensing.queue_button("Vote", vote)
def vote(entry, guest):     # entry: {"qid", "song", "title", "artist", "singer"}; guest: {"name", "id"}
    return f"Voted for {entry['singer']}"
```

On the guests' phones, each song waiting in the queue gets the button. A press calls `run` in the helper, and what it
returns is shown to that guest. `qid` is that song's place in the queue: it stays the same while the song waits.
A guest's `id` is theirs for the whole party, which their name need not be: count "one each" by `id`. An entry's
`singer_id` is the singer's id, so a guest is the singer when the two are equal.

### Choices on the song being sung

```python
opensing.now_buttons(["1", "2", "3", "4", "5"], rate, title="Rate this singer")
def rate(entry, guest, choice):
    return f"You gave {entry['singer']} {choice}."
```

While someone sings, every guest's page shows these buttons with the singer's name: a rating, a cheer or a boo.
With `song_started` and `song_ended`, that is everything a "rate the performance" add-on needs.
`opensing.now_buttons_on(False)` hides them, for a host's off switch.

### A label on a song in the queue

```python
opensing.label(entry["qid"], "3 votes")     # "" takes it off
```

A few words on a song in the queue, shown to the host in admin and to the guests. Together with the button, that is
a vote on who sings next: guests press, the add-on counts and labels, and the host moves a song up if they agree.
The order of the queue stays the host's: an add-on can inform it, not change it.

### A button for the host on each song

```python
opensing.host_button("Star", run)
def run(entry):      # {"qid", "song", "title", "artist", "singer"}
    return f"Starred {entry['title']}"
```

In admin, each song in the queue gets the button, next to the host's own. What `run` returns is shown to the host.

### A card for the host, on the Live tab

```python
opensing.host_card("Quiz", note="Run a quiz between songs.",
                   fields=[{"name": "question", "label": "Question"}],
                   actions=[{"name": "ask", "label": "Ask everyone", "run": ask, "primary": True}])
def ask(values):
    opensing.show("guests", values["question"])
    return "Asked."
```

A card for the host to use during the party. It is on the Live tab, so it is also in admin on the host's phone,
which the add-on's card in the Add-ons tab is not: that one is for setting the add-on up, on the computer.

### Words for everybody

```python
opensing.show("guests", "Voting closes in 2 minutes")   # a line at the top of every guest's page
opensing.show("tv", "Votes\nNonna 3\nLuca 1")           # a box on the TV, six short lines at most
opensing.show("host", "12 votes so far")                # words on this add-on's host card: up to twenty lines
opensing.show("more", "Ann 14\nBob 9")                  # words on this add-on's guests' card, for every guest
opensing.show("card", "3 songs made")                   # a line on this add-on's row in the Add-ons tab
opensing.show("tv", "")                                 # takes it away
```

```python
opensing.burst("🔥", by="Ann")    # floats up the TV and fades in a few seconds, like a reaction in a video call
```

```python
opensing.burst("👏", where="across", phones=True)   # anywhere across the TV (or "left"), and on every phone too
opensing.show("tv", "Ann: 42 reactions", seconds=8)  # words that go away by themselves
```

### An animation of your own on the TV

```python
opensing.tv_css(css)                                     # in setup: styles for the TV, on top of any look
opensing.scene("fireworks", seconds=5, text="Bravo!")    # when the moment comes
```

A scene is an empty layer OpenSing puts over the TV for a few seconds: `<div class="scene scene-fireworks">` with
the text in a `<b>` and forty empty `<i>` elements. Your styles turn those into sparks, confetti or a curtain and
move them with CSS animations. Nothing of the add-on's runs on the TV but CSS, and the join code stays on top: a
scene that covers it takes the add-on's styles off. With `solid=True` the scene is a screen of its own for those
seconds, covering what the page was showing: the way to say something when a song ends, before the page says who
is next. `addons/fireworks` shows the whole thing.

`burst` is for what happens in the moment: a reaction, a cheer. OpenSing draws and moves it, clear of the lyrics,
and drops the extra ones when too many come at once, so the screen stays readable.

Other add-ons may be showing things too. OpenSing lays out every shared place, gives each add-on a part of its own
and cuts what doesn't fit (on the TV: six lines for one add-on, three each when several share the box), so nothing
ever sits on top of anything else. Put what matters first.

`show` is how an add-on tells everyone something that stays: a score, a tally, the question of a quiz. OpenSing draws it, and it stays
until the add-on changes it or is switched off. Call it from anywhere in the helper: an event, a press, a maker at
work, a thread of your own. On the TV the box sits clear of the lyrics and the join code, and a
[look](#a-look-for-the-tv) can restyle it as `#extra`.

### Something more for guests to do

```python
opensing.guest_card("Cheer", note="Cheer for whoever is singing.",
                    fields=[{"name": "for", "label": "Who for"}],
                    actions=[{"name": "cheer", "label": "Cheer", "run": cheer, "primary": True}])

def cheer(values, guest):     # values: the fields; guest: {"name": the name they joined with}
    return f"{guest['name']} cheers for {values['for']}!"
```

When what you want doesn't belong in one of the page's own [places](#places-on-the-pages), the guests' page gets a
**More** tab with the card on it: a request to the bar, a quiz, a sign-up. A
field is `text` or `choice`. When a guest presses a button, `run` is called in the helper, and what it returns is
shown to that guest alone. Raise `opensing.Problem` to refuse.

The guests' page and the admin page keep OpenSing's own look: an add-on describes what it wants there and OpenSing
draws it. That is the hook for adding features to those two pages. On the guests' page it is this card; on the admin
page it is [the add-on's own card](#a-card), with its fields, buttons and status. Neither page can be restyled, and no
code of an add-on runs on them.

Guests are whoever has the party's code: treat what they type as you would anything from a stranger, and keep `run`
quick, because many can press at once.

### Another way in for guests

```python
def setup(opensing):
    def open_up():
        address = start_my_tunnel(opensing.door)      # yours to write: a tunnel, a relay, a server of your own
        opensing.join_address(address, shown="party.example.com")
    opensing.on("ready", open_up)
```

Guests join over the host's Wi-Fi, at this computer's own address. An add-on can bring them in another way, from
anywhere it likes, and say where:

- `opensing.door` is an address on this computer (`http://127.0.0.1:` and a port) that OpenSing opens for this. The
  add-on sends its guests there, by whatever means it has.
- `opensing.join_address(url, shown=None)` tells OpenSing where guests now join. `url` is the whole address: the QR
  code on the TV opens it. `shown` is what the TV and admin write for it, if you want something shorter or friendlier
  than the address itself. `""` gives the Wi-Fi address back.

What OpenSing does on its side: everyone who comes through the door is a guest from outside. They need the party's
code like any guest. Nobody can be admin through it, not with the host's key and not with the password for admin on
another device, and the host's pages aren't served there. Wrong guesses at the code are limited for each visitor;
send the header `X-OpenSing-Guest` with each guest's address so they are told apart. Everything else is the add-on's: how guests
get to the door, who can, and how that connection is kept safe. Say so plainly on its card, because whoever installs
it is opening their party beyond their Wi-Fi and is trusting you with that.

### A voice effect

```python
opensing.effect("chorus", label="Chorus", create=create, tip="Thickens the voice, like two people singing.")

def create(rate):                      # once for each microphone, when the microphones are turned on
    def process(samples, amount):      # samples: a numpy float32 array, one small block; amount: above 0, up to 1
        return samples * (1 - amount / 2)
    return process
```

The effect gets a slider on every microphone, under Effects in the Sound tab, after the built-in ones. Keep what the
effect must remember between blocks (a delay line, a phase) in `create`, so each microphone has its own.

`process` runs hundreds of times a second while someone sings, in the voice mix, which is a separate program from the
helper. So:

- Be quick. Use numpy on the whole block; don't loop over samples in Python, read files, or call `opensing.settings`
  inside `process` (read settings once, in `create`).
- If it raises, returns a different number of samples, or takes more than half the time a block lasts ten times in a
  row, it is switched off for every microphone, and its slider says why. It comes back when its add-on's files
  change or OpenSing starts again.
- When the add-on's settings change, `create` is called again for each microphone, so a setting read there takes
  effect at once, without the microphones going off.
- While an effect is turned up and its microphone hears something, the Sound tab shows "working" beside it, or
  "no change heard" if what it returns is the same as what it was given.
- It shares nothing with the add-on's code in the helper except `settings` and `secrets`.

### A preset

```python
opensing.preset("Wobbly", {"rev": 20, "tremolo": 60})
```

A ready-made mix in the Sound tab's preset list: amounts from 0 to 100 for the built-in effects (`rev`, `echo`,
`retro`, and `bass` and `treble`, which are flat at 50) and for add-ons' effects by name. One it doesn't name is flat.

### Events

```python
opensing.on("ready", lambda: ...)            # the helper has started; opensing.server and opensing.auth are set
opensing.on("party_started", lambda: ...)        # the host began a new party: clear scores and votes
opensing.on("song_started", lambda entry: ...)   # a song has begun: {"qid", "song", "title", "artist", "singer", "singer_id"}
opensing.on("song_ended", lambda entry: ...)     # it is over; entry also has "how": "sung" or "skipped"
opensing.on("singer_joined", lambda singer: ...) # someone new: {"singer", "singer_id"}; not a phone coming back
opensing.on("queue_changed", lambda queue: ...)  # added, removed, moved, or gone up to sing: the songs waiting, in order
# queue is [{"qid", "song", "title", "artist", "singer"}], without anyone's id
opensing.on("song_requested", lambda request: ...)   # a guest asked for one (see the request, below)
opensing.on("song_made", lambda song: ...)   # a song was just made, or supplied by a store
# song is {"id", "title", "artist", "duration", "lyrics"}; its files can be read from opensing.server now
```

Handlers run in the helper's own threads, so start a thread of your own for anything slow.

A name the host added who later joins from their own phone is a second `singer_joined`, as the party keeps them as
two. A singer who joins while the helper is off isn't told again later.

### A card

Each add-on has a row in the Add-ons tab that opens to show its card: what it is, its settings and its buttons.

```python
opensing.card(
    note="What this add-on is, in a sentence or two.",
    fields=[{"name": "address", "label": "Address", "placeholder": "example.com"},
            {"name": "password", "label": "Password", "kind": "secret"},
            {"name": "quality", "label": "Quality", "kind": "choice", "options": ["small", {"value": "big", "label": "Big files"}]},
            {"name": "backup", "label": "Back up new songs", "kind": "switch"},
            {"name": "keep", "label": "Days to keep", "kind": "slider", "min": 1, "max": 30, "step": 1}],
    actions=[{"name": "save", "label": "Save", "run": save, "primary": True}],
    status=status,
)
```

OpenSing draws the card; none of your code runs in the page, and everything you return is shown as plain text.

A field's `kind` is `text` (the usual), `secret`, `choice`, `switch` or `slider`. An action gets text for the first
three, `True` or `False` for a switch, and a number for a slider.

- An action's `run(values)` gets the fields as a dict and returns a line to show. It runs in a process of its own, so
  it may take minutes (waiting for someone to sign in, say), and it shares nothing with the helper except
  `settings` and `secrets`. When it succeeds, the helper starts again and loads the add-on afresh, so `ready`
  happens again.
- `opensing.refresh()` has `status()` asked again now, for when something changed by itself.
- `status()` runs when the helper connects to the party: as OpenSing starts and after an action that succeeded.
  Keep it quick. For something that changes by itself, `opensing.show("card", "...")` puts a line under it that
  you can change at any time.
- An action that takes minutes can say how far it has got: write it as `run(values, progress)` and call
  `progress("Getting the models ready", done=3, total=10)`. It shows under the card as it goes.
- `status()` returns a dict, every key optional:

| Key | What it does |
|---|---|
| `text` | The line under the note. |
| `values` | `{field: text}` to fill the fields with. |
| `hide` | Names of actions to leave out for now. |
| `labels` | `{action: label}` to rename a button for now. |
| `attention` | `{"text": ..., "action": name}`: shown in a box when OpenSing opens, with that action's button. For "you need to sign in again". |

A field or an action with `"advanced": True` waits under an **Advanced** heading, closed until the host opens it,
and `opensing.card(..., guide="https://...")` adds a link to your instructions. `steps=[...]` is how to set it up, a
line each, shown as a numbered list under **How to set it up**, also closed until opened. Use them to keep the card
to a short note and one main button: `addons/party-link` does.

### Saved values, secrets, and problems

```python
opensing.settings.get("key", default)      opensing.settings.set("key", value)     # a JSON file of the add-on's own
opensing.secrets.get("key")                opensing.secrets.set("key", "value")    # the computer's keychain
opensing.secrets.delete("key")
raise opensing.Problem("Words for the host.")     # shown as it is; anything else is logged and shown as a failure
opensing.log("for the helper's log")       # and, while you build it, its card (under Advanced)
```

Put passwords, tokens and passes in `secrets`, never in `settings`.

### The helper's own code

`addon.py` runs inside the helper, so it can import the helper's modules (`make`, `library`). They are not part of the
add-on API and change between versions. If you need something from them, say so in an issue, and it can become a
proper part of `opensing`.

## Places on the pages

An add-on isn't given a corner of a page to itself. Each page has places where an add-on can put something, and an
add-on uses whichever it needs. OpenSing draws what goes there, in its own look on the guests' page and in admin.

| Page | Place | What an add-on puts there | |
|---|---|---|---|
| Guests' phones | The song being sung | [Choices](#choices-on-the-song-being-sung): a rating, a cheer | Built |
| | The request, when someone asks for a song | [More to fill in](#more-to-fill-in-with-a-request): a note, a dedication | Built |
| | The colours to choose from | [More colours](#more-colours) | Built |
| | Each song in the queue | [A button](#a-button-on-each-song-in-the-queue): a vote, a cheer | Built |
| | Each song in the queue | [A label](#a-label-on-a-song-in-the-queue): "3 votes" | Built |
| | A tab of its own, More | [A card](#something-more-for-guests-to-do): anything else to do, and [words it keeps there](#words-for-everybody) | Built |
| | The top of the page | [A line for everybody](#words-for-everybody) | Built |
| | The song lists | A list of songs | Later |
| Admin | Each song in the queue | What was filled in with the request, and add-ons' labels | Built |
| | The Add-ons tab | [The add-on's own card](#a-card) | Built |
| | Settings, Making songs | [A maker](#somewhere-else-to-make-songs) as one more choice | Built |
| | The Sound tab, each microphone | [An effect](#a-voice-effect)'s slider, [a preset](#a-preset) | Built |
| | Each song in the queue | [A button for the host](#a-button-for-the-host-on-each-song) | Built |
| | The Live tab, and admin on a phone | [A card for the host](#a-card-for-the-host-on-the-live-tab) to use during the party | Built |
| | Each song in Songs | A button | Later |
| The TV | The whole page but the join code | [A look](#a-look-for-the-tv) | Built |
| | The join address and its QR code | [Another way in](#another-way-in-for-guests), written as the add-on likes | Built |
| | Colours of the singers | [More colours](#more-colours) | Built |
| | On top of the page | [A box of words](#words-for-everybody): scores, a tally | Built |
| | On top of the page | Pictures, or anything that moves | Later |

If the place you need isn't here, that is worth an issue: places are added as real add-ons need them.

## A finished song

A song is a folder of files with fixed names. A store's `fetch` writes them, and lists the ones it wrote in `files`.

| File | What it is | |
|---|---|---|
| `backing.m4a` | The music without the lead singer. AAC audio in an MP4 file. | Always |
| `lead.m4a` | The lead singer alone, the same length. The host can turn it up or down. With no singer to offer, write a silent track of the song's length. | Always |
| `lyrics.json` | The words and when each is sung (below). | Always |
| `bvox.m4a` | Backing vocals alone. | If the song has them |
| `lead1.m4a`, `lead2.m4a` | The two singers separated for lines they sing together (optional). | Duets with shared lines |
| `video.mp4` | A karaoke video's picture, H.264, without sound. Its sound is `backing.m4a`. | Karaoke videos |
| `graphics.cdg` | A karaoke disc's lyric pictures (CD+G). | Karaoke discs |

`lyrics.json`:

```json
{
  "timing": 2,
  "lines": [
    { "i": 0, "t": 12.4, "e": 15.9, "who": 0,
      "words": [ { "w": "Hello", "t": 12.4, "e": 12.9 }, { "w": "(hello)", "t": 13.0, "e": 13.4, "bg": true } ] }
  ]
}
```

- `lines` are in order. `t` and `e` are when a line, or a word, starts and ends, in seconds from the start of the song.
- `i` is the line's number in the original lyrics. `bg` marks a word sung by the backing vocals; it is shown smaller.
- `who` is only for duets: `0` or `1` for each singer, `2` for both. Leave it out of every line otherwise.
- `timing` is the version of OpenSing's timing rules that made the file. Write `2`, or copy what you were given.
- A karaoke video has `{"lines": [], "video": true}`, and a karaoke disc `{"lines": [], "graphics": true}`: their words
  are in the picture.
- A song with no words at all has `{"lines": []}`.

What `fetch` returns, besides `files`:

| Key | What it is |
|---|---|
| `title`, `artist` | Text. |
| `duration` | Seconds. |
| `lyrics` | How the words were made: `aligned` (timed, trusted), `check` (timed, but the host should look), `none`, `cdg` or `video`. |
| `stats` | Any small dict about how the song was made, kept with it. `{}` is fine. |

## OpenSing on this computer

Once `ready` has happened, `opensing.server` is the address of OpenSing's own server on this computer (such as
`http://127.0.0.1:8787`) and `opensing.auth` is the headers its requests need. Use any HTTP library; the helper has
`requests`.

| Request | Answer |
|---|---|
| `GET {server}/api/songs` | Every song on this computer: a list of `{"id", "title", "artist", "duration", "lyrics"}`. |
| `GET {server}/api/files/<id>/<name>` | One file of a song, by the names in the table above. Also `original`: the recording the song was made from, when it was kept. `404` if the song doesn't have that file, which is also how to find out which optional files it has. |

```python
import requests
songs = requests.get(f"{opensing.server}/api/songs", headers=opensing.auth, timeout=30).json()
audio = requests.get(f"{opensing.server}/api/files/{songs[0]['id']}/backing.m4a", headers=opensing.auth, timeout=120).content
```

These only answer on the host's own computer. Don't write to them: to add a song, be a source or a store, and let
OpenSing put the files in place.

## When something goes wrong

- An add-on that fails in `setup` is left out. Its card shows the reason.
- When an add-on is loaded again (its files changed), `setup` runs afresh and what the old one registered is dropped.
  A thread the old one started carries on: have it check `opensing.closed`, which becomes `True`, and stop.
- A source, store or event handler that fails is logged, and the party carries on without its answer.
- The helper's log (in the OpenSing window's error screen, or the terminal in a development copy) has the details.

Try your add-on from its folder as you build it, with the `try` commands under [Try the example](#try-the-example):
they check the shape of every answer. `python helper/addons.py --check` tests the loader itself with the example.

## Publishing: a marketplace

OpenSing's own marketplace is the [`addons`](../addons) folder of its repo, and is in the Add-ons tab from the start:
Modal as a place to make songs, a link for guests anywhere, live reactions, a banana party. Also fireworks on the TV, a tremolo for the
microphones and `.lrc` song files. They are built on the parts described here and nothing else, so each is also an
example to read; `examples/addons/hello` is the one that is only an example. `node addons/market.mjs` writes its list.

A marketplace is a file called `addons.json` that lists add-ons and the fingerprint (SHA-256) of each of their files.
Put it at the top of a GitHub repo, and hosts add your marketplace as `owner/repo`. Any `https` address of such a file
works too.

```json
{
  "name": "My add-ons",
  "addons": [
    {
      "name": "my-addon",
      "title": "My add-on",
      "description": "One line that says what it does.",
      "version": "1.0.0",
      "path": "my-addon",
      "files": {
        "addon.json": "<sha256 of the file>",
        "addon.py": "<sha256 of the file>"
      }
    }
  ]
}
```

- `path` is the add-on's folder, relative to `addons.json`. Files are plain names in that folder, up to 30 of them.
- `files` must list `addon.json` and `addon.py`, and any other file the add-on needs.
- The fingerprint is of the file exactly as it is downloaded. Git on Windows may change line endings, which changes
  the fingerprint: add a `.gitattributes` file with the line `* -text` to the repo, and compute fingerprints with
  `sha256sum` (or `Get-FileHash` in PowerShell) on the files you commit.
- To release a new version: change the files, the `version` in both `addon.json` and `addons.json`, and the
  fingerprints. Hosts are offered the update on the add-on's card; nothing updates by itself.

When a host installs your add-on, OpenSing downloads each file, refuses any that doesn't match its fingerprint,
installs what `needs` asks for, and puts the folder in its data folder. Removing the add-on deletes that folder.
