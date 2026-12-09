// The sound. The host chooses where it plays (set.out): in admin, on the computer connected to the speakers, or
// on a TV page, for a TV with its own speakers or a Chromecast. The other pages follow this player's reports.
// Only one page may play: it connects with the "tv" role, and a newer one takes over. Chrome only allows sound
// after a click on the page, so it waits for one when it must (a cast page needs none).
import { connect, voices } from '/party.js';

export function soundPlayer(key, changed) {
  let party, state = null, ac, master, leadGain, lead1Gain, lead2Gain, bvoxGain, fader, bgGain, bgSource = null, bgBuffer = null, bgMeta = null, bgOffset = 0, bgStartedAt = 0, bgAbort = null, bgList = '', bgNonce = 0, bgWant = false, bgPlaying = false, bgFadeTimer = null, pitchNode = null, pitchReady = null, sources = [], loadedBuffers = null, startAt = 0, length = 0, loading = 0;
  // off (not started), waiting (for a click), idle, loading, playing, paused, error, or moved (another page took over)
  let phase = 'off';
  let myTake = null; // the take this page has loaded
  let ended = false; // this take has finished, but the server may not know yet
  let problem = '', reported = false, parts = [], duet = false, bvox = false, splitDuet = false, gap = null;
  const on = () => phase === 'playing' || phase === 'paused';

  // The time being heard. Chrome's audio clock moves in small jumps, so follow the smooth system clock
  // and correct it gradually. Jump straight to the audio clock when paused or more than 0.1 s out.
  function heardTime() {
    const now = performance.now() / 1000;
    const heard = ac.currentTime - (ac.outputLatency || 0);
    if (gap === null || ac.state !== 'running' || Math.abs(heard - now - gap) > 0.1) gap = heard - now;
    else gap += (heard - now - gap) * 0.05;
    return now + gap;
  }
  const position = () => (on() ? heardTime() - startAt : 0);

  // Admin and the TV pages see what's playing. Only changes are sent; the pages work out the time in between.
  function report() {
    reported = !!party?.send({ type: 'player', phase, take: myTake, pos: position(), dur: length, duet: on() && duet, bvox: on() && bvox, bgTrack: bgWant && bgPlaying ? bgMeta : null, error: problem });
  }
  function setPhase(next, error = '') {
    if (phase === next && problem === error) return;
    phase = next;
    problem = error;
    report();
    changed();
  }

  // Find where the music actually ends so trailing YouTube end-cards / silence are skipped cleanly.
  function audibleEnd(buffer) {
    const sr = buffer.sampleRate, step = Math.max(1, Math.floor(sr * 0.1));
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
    for (let pos = buffer.length - step; pos >= 0; pos -= step) {
      let sum = 0;
      for (const ch of channels) {
        for (let i = 0; i < step; i += 4) { const s = ch[pos + i]; sum += s * s; }
      }
      const rms = Math.sqrt(sum / (channels.length * (step / 4)));
      if (rms >= 0.004) {
        const end = (pos + step) / sr + 1.5;
        return end < buffer.duration - 4 ? Math.min(buffer.duration, end) : buffer.duration;
      }
    }
    return buffer.duration;
  }

  function stopBgAudio(clearBuffer = false) {
    bgAbort?.abort();
    bgAbort = null;
    if (bgSource) {
      if (!clearBuffer && bgPlaying && ac) bgOffset += Math.max(0, ac.currentTime - bgStartedAt);
      bgSource.onended = null;
      try { bgSource.stop(); } catch { /* already stopped */ }
      bgSource = null;
    }
    if (clearBuffer) { bgBuffer = null; bgMeta = null; bgOffset = 0; }
    bgPlaying = false;
    report();
  }

  function startBgBuffer(buf, offset = 0) {
    if (!bgWant || !ac || !buf) return;
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.connect(bgGain);
    src.onended = () => {
      if (bgSource === src) {
        bgSource = null; bgPlaying = false; bgBuffer = null; bgMeta = null; bgOffset = 0;
        report();
        if (bgWant) loadBgTrack();
      }
    };
    const now = ac.currentTime;
    bgGain.gain.cancelScheduledValues(now);
    bgGain.gain.setValueAtTime(0, now);
    bgGain.gain.linearRampToValueAtTime((state.set.bgVolume ?? 35) / 100, now + 2);
    bgStartedAt = now;
    src.start(now, Math.max(0, offset));
    bgSource = src;
    bgPlaying = true;
    report();
  }

  function syncBg() {
    if (!ac || !bgGain || !state) return;
    const list = state.set.bgPlaylist || '';
    const want = !!list && (phase === 'idle' || (!!state.rest && phase !== 'playing'));
    const targetVol = (state.set.bgVolume ?? 35) / 100;
    const now = ac.currentTime;
    if (want) {
      clearTimeout(bgFadeTimer);
      if (!bgWant || bgList !== list) {
        const sameList = bgList === list;
        bgWant = true;
        bgList = list;
        stopBgAudio(!sameList);
        if (sameList && bgBuffer && bgOffset < bgBuffer.duration - 2) {
          ac.resume().then(() => startBgBuffer(bgBuffer, bgOffset)).catch(() => {});
        } else {
          bgBuffer = null; bgOffset = 0;
          loadBgTrack();
        }
      } else if (bgPlaying) {
        bgGain.gain.setTargetAtTime(targetVol, now, 0.4);
      }
    } else {
      if (!bgWant) return;
      bgWant = false;
      bgGain.gain.cancelScheduledValues(now);
      bgGain.gain.setValueAtTime(bgGain.gain.value, now);
      bgGain.gain.linearRampToValueAtTime(0, now + 1.5);
      clearTimeout(bgFadeTimer);
      bgFadeTimer = setTimeout(() => { if (!bgWant) stopBgAudio(false); }, 1600);
    }
  }

  async function loadBgTrack() {
    if (!bgWant || !bgList || !ac) return;
    bgAbort?.abort();
    bgAbort = new AbortController();
    const { signal } = bgAbort;
    try {
      await ac.resume();
      const r = await fetch(`/api/bg/next?list=${encodeURIComponent(bgList)}&token=${encodeURIComponent(key)}&n=${++bgNonce}`, { signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const title = decodeURIComponent(r.headers.get('X-Bg-Title') || '');
      const artist = decodeURIComponent(r.headers.get('X-Bg-Artist') || '');
      const buf = await ac.decodeAudioData(await r.arrayBuffer());
      if (!bgWant || signal.aborted) return;
      bgBuffer = buf;
      bgMeta = title ? { title, artist } : null;
      bgOffset = 0;
      startBgBuffer(buf, 0);
    } catch (e) {
      if (e.name !== 'AbortError') {
        console.warn('Between-song music failed:', e);
        if (bgWant) setTimeout(() => bgWant && !bgPlaying && loadBgTrack(), 4000);
      }
    }
  }

  // Both tracks start on the same sample, so they can't drift apart.
  function mix() {
    if (!ac || !state) return;
    master.gain.setTargetAtTime(state.set.volume / 100, ac.currentTime, 0.03);
    bvoxGain.gain.setTargetAtTime(state.set.bvox / 100, ac.currentTime, 0.03);
    const param = pitchNode?.parameters?.get('semitones');
    if (param) param.setValueAtTime(state.current?.key ?? 0, ac.currentTime);
    const now = ac.currentTime, gain = leadGain.gain, g1 = lead1Gain.gain, g2 = lead2Gain.gain;
    gain.cancelScheduledValues(now);
    g1.cancelScheduledValues(now);
    g2.cancelScheduledValues(now);
    if (!parts.length) {
      g1.setTargetAtTime(0, now, 0.03);
      g2.setTargetAtTime(0, now, 0.03);
      return gain.setTargetAtTime(state.set.lead / 100, now, 0.03);
    }
    // Hybrid duet: solo lines use full-quality lead.m4a; overlapping (who=[0,1]) lines switch to separated lead1/lead2.
    const apply = (who, at) => {
      if (splitDuet && who.length > 1) {
        gain.setTargetAtTime(0, at, 0.03);
        g1.setTargetAtTime(state.set.lead1 / 100, at, 0.03);
        g2.setTargetAtTime(state.set.lead2 / 100, at, 0.03);
      } else {
        gain.setTargetAtTime(Math.max(...who.map((n) => state.set[`lead${n + 1}`])) / 100, at, 0.03);
        g1.setTargetAtTime(0, at, 0.03);
        g2.setTargetAtTime(0, at, 0.03);
      }
    };
    const past = parts.filter(([t]) => startAt + t <= now).length;
    apply(parts[Math.max(0, past - 1)][1], now);
    for (const [t, who] of parts.slice(past)) apply(who, startAt + t);
  }

  function silence() {
    for (const s of sources) { s.onended = null; try { s.stop(); } catch { /* not started */ } }
    sources = [];
  }

  // optional: null if the song doesn't have this file.
  async function getFile(song, name, optional = false) {
    const r = await fetch(`/api/files/${song}/${name}`, { headers: { Authorization: `Bearer ${key}` } });
    if (optional && r.status === 404) return null;
    if (!r.ok) throw new Error(`${name} (${r.status})`);
    return r;
  }

  function startSources(offset = 0) {
    if (!loadedBuffers || !ac) return;
    silence();
    const { backing, lead, backingVocals, lead1, lead2 } = loadedBuffers;
    const at = Math.min(Math.max(0, offset), Math.max(0, length - 0.15));
    const when = ac.currentTime + 0.05;
    startAt = when - at;
    mix();
    gap = null;
    fader.gain.cancelScheduledValues(0);
    fader.gain.setValueAtTime(1, ac.currentTime);
    if (length < backing.duration - 0.5) {
      const stopAt = startAt + length;
      fader.gain.setValueAtTime(1, Math.max(when, stopAt - 2));
      fader.gain.linearRampToValueAtTime(0, stopAt);
    }
    const dur = Math.max(0.05, length - at);
    for (const [buffer, out] of [[backing, master], [lead, leadGain], [backingVocals, bvoxGain], [lead1, lead1Gain], [lead2, lead2Gain]]) {
      if (!buffer) continue;
      const s = ac.createBufferSource();
      s.buffer = buffer;
      s.connect(out);
      s.start(when, at, dur);
      sources.push(s);
    }
    sources[0].onended = () => {
      silence();
      ended = true;
      setPhase('idle');
      tellEnded();
    };
  }

  async function playCurrent() {
    const cur = state.current, mine = ++loading;
    myTake = state.take;
    ended = false;
    loadedBuffers = null;
    parts = []; duet = false; bvox = false; splitDuet = false; length = 0;
    mix();
    setPhase('loading');
    try {
      await ac.resume();
      await pitchReady;
      const sound = (name, optional) => getFile(cur.song, name, optional).then((r) => r && r.arrayBuffer()).then((b) => b && ac.decodeAudioData(b));
      // Backing vocals have their own track in songs made since 2026-12-01. In older ones they're in backing.m4a.
      const [backing, lead, words, backingVocals, lead1, lead2] = await Promise.all([
        sound('backing.m4a'),
        sound('lead.m4a'),
        getFile(cur.song, 'lyrics.json').then((r) => r.json()),
        sound('bvox.m4a', true),
        sound('lead1.m4a', true),
        sound('lead2.m4a', true),
        new Promise((r) => setTimeout(r, 2500)), // time for the singer to get ready
      ]);
      if (mine !== loading) return; // another song was started while this one loaded
      duet = words.lines.some((l) => l.who !== undefined);
      parts = duet ? voices(words.lines) : [];
      splitDuet = duet && !!(lead1 && lead2);
      length = audibleEnd(backing);
      bvox = !!backingVocals;
      loadedBuffers = { backing, lead, backingVocals, lead1, lead2 };
      startSources(0);
      setPhase('playing');
      follow(); // it may have been paused while loading
    } catch (e) {
      if (mine === loading) setPhase('error', `Couldn’t play this song: ${e.message}`);
    }
  }

  // The host ended the song early. Stopping the audio then ends the song as usual.
  function fadeOut() {
    if (phase !== 'playing' || fader.gain.value < 1) return; // not playing, or already fading
    const end = ac.currentTime + 4;
    fader.gain.setValueAtTime(1, ac.currentTime);
    fader.gain.linearRampToValueAtTime(0, end);
    for (const s of sources) s.stop(end);
  }

  const tellEnded = () => party.send({ type: 'ended', take: myTake });

  // Makes the sound match what the server says.
  function follow() {
    if (!ac || phase === 'moved' || !state) return;
    if (!state.current || state.take !== myTake) {
      silence();
      loading++; // drops a song that's still loading
      if (state.current && state.playing) return playCurrent();
      myTake = null;
      loadedBuffers = null;
      ended = false;
      length = 0;
      setPhase('idle');
    } else if (ended) {
      tellEnded(); // the last message may have been lost
    } else if (on() && state.playing !== (phase === 'playing')) {
      if (state.playing) ac.resume(); else ac.suspend();
      setPhase(state.playing ? 'playing' : 'paused');
    }
  }

  function receive(m) {
    if (m.type === 'fade' && m.take === myTake) return fadeOut();
    if (m.type === 'seek' && m.take === myTake && loadedBuffers && on() && Number.isFinite(m.pos)) {
      startSources(m.pos);
      report();
      return;
    }
    if (m.type === 'skipBg') {
      if (bgWant && ac) {
        const now = ac.currentTime;
        bgGain.gain.cancelScheduledValues(now);
        bgGain.gain.setValueAtTime(bgGain.gain.value, now);
        bgGain.gain.linearRampToValueAtTime(0, now + 1.2);
        clearTimeout(bgFadeTimer);
        bgFadeTimer = setTimeout(() => { if (bgWant) { stopBgAudio(true); loadBgTrack(); } }, 1200);
      }
      return;
    }
    if (m.type !== 'state') return;
    state = m;
    mix();
    follow();
    syncBg();
    if (!reported) report();
  }

  function linked(up, code) {
    reported = false;
    if (code !== 4000) return;
    silence();
    loading++;
    myTake = null;
    phase = 'moved';
    changed();
  }

  // Takes the sound once Chrome allows it. Call it again from a click if it's waiting.
  // It also takes the sound back from another page.
  function start() {
    if (phase === 'waiting') return ac.resume();
    if (phase !== 'off' && phase !== 'moved') return;
    if (!ac) {
      ac = new AudioContext();
      master = ac.createGain();
      leadGain = ac.createGain();
      lead1Gain = ac.createGain();
      lead2Gain = ac.createGain();
      bvoxGain = ac.createGain();
      fader = ac.createGain();
      bgGain = ac.createGain();
      bgGain.gain.value = 0;
      bgGain.connect(ac.destination);
      master.connect(fader);
      fader.connect(ac.destination);
      leadGain.connect(master);
      lead1Gain.connect(master);
      lead2Gain.connect(master);
      bvoxGain.connect(master);
      pitchReady = (async () => {
        if (!ac.audioWorklet) return;
        const [wasmBytes] = await Promise.all([
          fetch('/vendor/rubberband.wasm').then((r) => r.arrayBuffer()),
          ac.audioWorklet.addModule('/pitch-worklet.js'),
        ]);
        const wasmModule = await WebAssembly.compile(wasmBytes);
        pitchNode = new AudioWorkletNode(ac, 'pitch-shift', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          processorOptions: { wasmModule },
        });
        master.disconnect(fader);
        master.connect(pitchNode);
        pitchNode.connect(fader);
        mix();
      })().catch(() => {});
      ac.onstatechange = () => { if (phase === 'waiting' && ac.state === 'running') take(); };
    }
    if (ac.state === 'running') return take();
    phase = 'waiting';
    changed();
    ac.resume();
  }
  function take() {
    phase = 'idle';
    party = connect(() => ({ role: 'tv', key }), receive, linked);
    changed();
  }

  // The host moved the sound to another kind of page.
  function stop() {
    if (phase === 'off') return;
    bgWant = false;
    clearTimeout(bgFadeTimer);
    stopBgAudio(true);
    silence();
    loading++;
    myTake = null;
    ended = false;
    party?.close();
    party = null;
    phase = 'off';
    changed();
  }

  return { start, stop, get phase() { return phase; } };
}
