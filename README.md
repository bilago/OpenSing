<h1 align="center">OpenSing</h1>

<p align="center">
  <a href="https://github.com/a-streetcoder/OpenSing/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/a-streetcoder/OpenSing?color=f5b82e&label=release"></a>
  <a href="https://github.com/a-streetcoder/OpenSing/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/a-streetcoder/OpenSing/total?color=f5b82e&label=downloads"></a>
  <a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/github/license/a-streetcoder/OpenSing?color=f5b82e"></a>
  <img alt="Windows and macOS" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-142520">
  <a href="https://github.com/a-streetcoder/OpenSing/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/a-streetcoder/OpenSing?color=f5b82e"></a>
</p>

<p align="center"><b><a href="https://opensing.app">opensing.app</a></b></p>

<p align="center">
  <a href="https://opensing.app"><img src="site/poster.jpg" width="820" alt="Two friends singing a duet at a party. Watch the 60-second video on opensing.app."></a>
  <br><a href="https://opensing.app">▶ Watch the 60-second video</a>
</p>

Karaoke parties from your own music. OpenSing turns the songs in your music folder into karaoke songs: it takes out the lead vocal, finds the lyrics and times every word. Guests join from their phones on the same Wi-Fi, and the words show on your TV.

## Download

Get the newest version from [Releases](https://github.com/a-streetcoder/OpenSing/releases/latest).

- **Windows 10 or 11** (64-bit). An NVIDIA graphics card makes songs much faster.
- **Mac with Apple silicon.** Open the download and drag OpenSing to Applications.

The first start downloads about 4 GB. OpenSing updates itself, on Windows and on a Mac.

## Add-ons

OpenSing can be extended with add-ons: another place to find songs, somewhere to keep finished ones, and more to come
(voice effects, karaoke file types, sound cards). None is installed to begin with. The Add-ons tab offers
OpenSing's own (the [`addons`](addons) folder: making songs on Modal, a link for guests anywhere, live reactions),
and is for adding marketplaces you trust, or loading an add-on from a folder while you build it.

- [How to build an add-on](docs/addons.md), with an example in `examples/addons/hello`
- [The roadmap](docs/addons-roadmap.md)

## Build

Node 22, then `npm install` and `npm run dist` (Windows) or `npm run dist:mac` (on a Mac).

## Licence

MIT, see [LICENSE](LICENSE). The bundled programs keep their own licences: see [THIRD_PARTY.md](THIRD_PARTY.md).

---

<p align="center">Made with 🍌 while bored</p>
