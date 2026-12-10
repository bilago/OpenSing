# Add-ons: the roadmap

OpenSing can't know every sound card, every karaoke file type, or every effect someone wants on their voice. Add-ons
are how those get supported without waiting for us: someone who has the card, the files or the idea builds it, and
anyone who trusts them installs it.

The aim goes further than that. **OpenSing should be a platform: every part of the working app is something an add-on
can change or add to.** Wherever the app has a fixed list today (of effects, file types, places songs come from, rules
for whose turn it is, things on the TV), that list becomes open. The end state is that OpenSing's own features are
built on the same parts add-ons use, so there is nothing we can do that an add-on can't.

This page is the plan for getting there. [The guide](addons.md) says what works today.

## Where add-ons can run

OpenSing is four programs working together, and each needs its own way in. Today add-ons run in the first only.

| Place | What it does | What an add-on there can change | Way in |
|---|---|---|---|
| **The helper** (Python) | Finds and makes songs, reads files | Songs: where they come from, how they are made and kept | Built: `setup(opensing)` |
| **The voice mix** (Python, live sound) | Mixes the microphones with the song | Effects, sound cards, where sound goes | Built for effects; the rest in stage 2 |
| **The party** (the server) | The queue, turns, requests, settings | The rules of the party | Stage 4 |
| **The pages** (TV, phones, admin) | Everything people see | Looks, lyrics, extra screens and controls | Stage 4, in a box of its own |

## Three weights of add-on

Not everything needs code, and what needs no code needs no trust.

| Weight | What it is | Examples | Trust |
|---|---|---|---|
| **A pack** | Data only: a file of values | Effect presets, song lists, TV colours, translations, settings for a sound card | None needed: it can't do anything |
| **Helper code** | Python on the host's computer | Sources, stores, file types, effects, steps in making a song | Full: it runs with OpenSing's access |
| **Page code** | Code shown on a screen | TV overlays, admin tabs, games on the phones | Boxed in: it sees only what it is given |

Packs come first wherever they are enough, because anyone can make one and nobody has to be warned about installing it.

These are weights, not kinds. **An add-on is not one slice of the app**: it is built from parts, and one add-on can
change how songs are made, what the music folder holds, the microphones and Settings together. OpenSing's side of
the bargain is to stay neutral: it provides the parts and the places to plug them in, and has no opinion about what
gets built from them.

## The map

Every part of the app, what is fixed in it today, and what opens up. "Built" is in 0.2, and described in
[the guide](addons.md).

### Songs

| Part | Fixed today | What an add-on adds | Stage |
|---|---|---|---|
| Where songs come from | The music folder, uploaded files | A **source**: search, and a song's audio | Built |
| Where finished songs are kept | This computer | A **store**: find and fetch. One that keeps two computers the same can also be handed each song as it is made, list what it holds, and remove a song | Built |
| Karaoke file types | Audio files, CD+G discs, karaoke videos | A **file type**: read a file into a song OpenSing plays | Built |
| Song lists | The built-in lists by country, and the host's own | An add-on can read the host's lists and set them, so they can be shared between computers. A list **pack**, with no code; later, a list that updates itself | Reading and setting built; packs in 2 |
| Reading names from files | Tags, then the file's name | A **namer**: title and artist from a collection's own naming | 3 |

### Making a song

A song is made in steps: get the audio, separate the voices, find the lyrics, time the words, mark who sings. Each
step is one fixed method today.

| Part | Fixed today | What an add-on adds | Stage |
|---|---|---|---|
| Finding lyrics | One lyrics service | A **place to find lyrics**, asked first | Built |
| Where songs are made | This computer | A **maker**: another machine or service that does the work | Built |
| Separating voices | The built-in models | A **separator**: another model | 3 |
| Timing the words | The built-in method | A **timer** | 3 |
| After a song is made | Nothing | A **last step**: change the key or tempo, add a count-in, write other files | Built |

### Sound

| Part | Fixed today | What an add-on adds | Stage |
|---|---|---|---|
| Voice effects | Reverb, Echo, Retro, Bass, Treble | An **effect**: one more slider on every microphone | Built |
| Effect presets | Six built-in | A **preset**, from code; as a pack with no code | Built; packs in 2 |
| Sound cards | The first four inputs, the first two outputs | A card's **layout**: which inputs are microphones, where the voices go. Then a **driver**, for cards the sound library can't open | Layout built; driver in 2 |
| Where the song plays | This computer, a TV | An **output**: other speakers, other rooms | 3 |
| Listening to the singer | Nothing | A **listener**: pitch, scoring, applause | 3 |

### The party

| Part | Fixed today | What an add-on adds | Stage |
|---|---|---|---|
| Things that happen | None | **Events**: ready, a song made, requested, started, ended and removed, a new party, the lists changed, a singer joins, the queue changes. Each guest's phone has an id of its own, sent with what they do | Built |
| Whose turn it is | One song per singer per round | A **turn rule** | 4 |
| What a request carries | A song and a singer | **More to fill in**: a note, a dedication | Built |
| Voting on who sings next | Nothing | A **button** on each song in the guests' queue and a **label** the host sees. The order stays the host's | Built |
| Who may ask for a song | Open, ask the host, closed | A **request rule**: tickets, limits | 4 |
| Between songs | A break of a set length | A **break**: what happens, and for how long | 4 |
| Telling the outside world | Nothing | Events to lights, chat, a scoreboard | 2, with the events |
| How guests reach the party | This computer's address on the Wi-Fi | **Another way in**: the add-on brings guests to a door OpenSing opens for it, and says what address to show. How it gets them there is its own | Built |

### Screens

| Part | Fixed today | What an add-on adds | Stage |
|---|---|---|---|
| How the TV looks | One look | A **look**: CSS for everything but the join code, which always stays. No setting of ours: it is worn while its add-on is on | Built |
| How lyrics are shown | Lines with a wipe | A **lyric style** | 4 |
| On top of the TV | The join code | A **box of words** an add-on shows: scores, a tally. **Bursts**: an emoji or a word that floats up and fades, a reaction. **Scenes**: an animation of the add-on's own for a few seconds, drawn by its CSS | Built |
| Between songs on the TV | Who's next | A **between-songs screen** | 4 |
| Admin | Live, Songs, Sound, Add-ons | An add-on's **card** in the Add-ons tab, a **card for the host** on the Live tab (and so on their phone), a **button** on each song in the queue. In OpenSing's own look | Built; buttons in Songs in 4 |
| Phones | Queue and search | In the page's own places: fields on the request, colours, a button and a label on each song, a **line for everybody** at the top; and a **card** under a More tab. In OpenSing's own look | Built |
| Language | English | A translation **pack** | 4 |

### Settings

| Part | Fixed today | What an add-on adds | Stage |
|---|---|---|---|
| An add-on's own card, in the Add-ons tab | Text boxes, passwords, choices, switches, sliders, buttons, a guide, steps to follow, and a part kept under Advanced. An add-on can ask for its card to be drawn again | A folder picker, a list | Built; more in 2 |
| The built-in cards | Written by hand | Described the same way as an add-on's, so an add-on can add a field or a choice to any of them | 4 |
| What a setting applies to | The whole party | A setting per singer, per song, or per microphone | 4 |

## The stages

Each stage ends with real add-ons using it, a documented API, and an example that is checked on every build.

### Stage 1: songs, and the first parts everywhere else. Built, in 0.2

- Songs: sources, stores, file types.
- Making a song: a place to find lyrics, and a last step.
- Sound: voice effects, watched so a bad one can't spoil the singing, and presets.
- Settings: a card with text, passwords, choices, switches, sliders and buttons, which also says what its add-on adds.
- Events: ready, a song made, requested, started, ended and removed, a new party, and the lists changed.
- Stores that keep computers the same: handed each new song, listing what they hold, removing a song, and reading and
  setting the host's lists.
- Choices on the song being sung, for guests: a rating.
- Marketplaces, installing with fingerprints, loading an add-on from a folder, and a command to try every part
  without the app.
- Where songs are made: a maker, chosen in Settings like the built-in ones.
- Sound cards: a layout, for cards wired unlike ours.
- The TV: a look, which restyles everything but the join code; a box of words, bursts that float up, and scenes of
  the add-on's own for a few seconds. Bursts and scenes show in admin's preview too.
- Admin: a card for the host on the Live tab, and a button on each song in the queue.
- Another way in for guests: an add-on brings them to a door OpenSing opens for it.
- A notice in the app when an installed add-on has a newer version in its marketplace.
- Guests' phones, in the page's own places: more to fill in with a request, more colours, a button and a label on
  each song in the queue. And a card of the add-on's own under a More tab, for what fits nowhere else. The guests' page and admin keep OpenSing's look: an
  add-on describes what it wants there, and OpenSing draws it.
- An example to learn from, and OpenSing's own add-ons, one of which changes four parts of the app at once.

### Stage 2: the things we can't test ourselves

The reason add-ons exist: support what we don't own and haven't seen.

- **Effects on the whole mix**, not only on one microphone: a limiter, a different reverb for everyone, the song
  itself through an effect.
- **File types that need making.** Today a file type hands over a finished song. Next, it can hand over music and
  words and let OpenSing take the singer out and time them.
- **Sound cards.** First as packs: the driver, buffer and channels that work for a card, so a host with that card
  gets a low delay without tuning. Then drivers, for devices the built-in library can't open.
- **Packs**, as a kind of add-on with no code: presets, song lists, sound-card settings. No warning to install.

### Stage 3: making songs, and where sound goes

Makers, separators, timers, outputs, listeners. The making of a song becomes a list of steps with a name each, and
an add-on can replace a step or add one, as it can already for the lyrics and the last step. The built-in steps are
the defaults.

This is where the helper's own code (`make`, `library`) stops being something add-ons borrow: what they need from it
becomes part of `opensing`, with the same promise as the rest.

### Stage 4: the party and the screens

The two places add-ons can't reach yet.

- **A box for page code.** An add-on's page code runs in a frame of its own. It gets the party's state as messages and
  can ask for a small set of things. It can't read the host's key, other add-ons, or the rest of the page. Overlays,
  tabs and panels are built on that.
- **Party rules.** A rule is a small function that answers one question (whose turn is next? may this guest ask for a
  song?) from the state it is handed, and can't do anything else. It runs with the party, boxed in the same way.
- **Themes, lyric styles and translations** as packs.
- **Settings described one way.** The built-in cards are rebuilt on the parts add-ons' cards use.

### Stage 5: the platform

- OpenSing's own optional features move onto the add-on API and ship as built-in add-ons that can be switched off:
  CD+G as a format, each effect as an effect. Modal already has: it is the `modal-maker` add-on. If we need something the API can't do, the API grows.
- **A promise about the API.** A version of the API keeps working for a stated time after a newer one is out, and
  OpenSing says on an add-on's card when it needs updating.
- **What an add-on asks for, said up front.** An add-on lists what it uses (the internet, files, the keychain, the
  microphones). The host sees that before installing, and OpenSing holds page code and rules to it.
- **Marketplaces grow up.** A marketplace can sign its list, and each release of OpenSing is tried against the
  add-ons of the marketplaces that ask for it.

## How a new point is added

1. Someone has a real add-on that needs it. We don't add a point for an add-on nobody is building.
2. It is built into the helper, the voice mix, the party or the pages, documented in [the guide](addons.md) and
   [the page for AI assistants](addons-for-assistants.md), and the example add-on or a new one uses it, with a check
   that runs it.
3. If add-ons written for the old API would stop working, the API number goes up, and OpenSing says so on the card
   of any add-on that needs updating.

## What stays the same

- OpenSing's own marketplace holds only add-ons built on the public parts, and can be removed like any other. The
  host adds the others they trust.
- Nothing installs or updates by itself, and every downloaded file is checked against its marketplace's list.
- An add-on that fails is left out, and the party carries on.
- OpenSing works with no add-ons at all.
