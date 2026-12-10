// The sound. The host chooses where it plays (set.out): in admin, on the computer connected to the speakers, or
// on a TV page, for a TV with its own speakers or a Chromecast. The other pages follow this player's reports.
// Only one page may play: it connects with the "tv" role, and a newer one takes over. Chrome only allows sound
// after a click on the page, so it waits for one when it must (a cast page needs none).
import { connect, voices } from '/party.js';

export function soundPlayer(key, changed) {
  let party, state = null, ac, master, leadGain, lead1Gain, lead2Gain, bvoxGain, fader, bgGain, bgSource = null, bgBuffer = null, bgMeta = null, bgOffset = 0, bgStartedAt = 0, bgAbort = null, bgPreload = null, bgList = '', bgNonce = 0, bgWant = false, bgPlaying = false, bgFadeTimer = null, pitchNode = null, pitchReady = null, dryDelay = null, dryGain = null, wetGain = null, sources = [], loadedBuffers = null, startAt = 0, length = 0, loading = 0;
  // off (not started), waiting (for a click), idle, loading, playing, paused, error, or moved (another page took over)
  let phase = 'off';
  let myTake = null; // the take this page has loaded
  let ended = false; // this take has finished, but the server may not know yet
  let fading = false; // true while ending early with a fade-out
  let problem = '', reported = false, parts = [], duet = false, bvox = false, splitDuet = false, gap = null, pitchDelay = 0, backingLufs = null, preloaded = null, posTimer = null;
  const on = () => phase === 'playing' || phase === 'paused';

  // The time being heard. Chrome's audio clock moves in small jumps, so follow the smooth system clock
  // and correct it gradually. Jump straight to the audio clock when paused or more than 0.1 s out.
  function heardTime() {
    const now = performance.now() / 1000;
    const heard = ac.currentTime - (ac.outputLatency || 0) - pitchDelay;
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

  // Approximate integrated loudness (LUFS) of active audio blocks, skipping silence.
  function measureLufs(buffer) {
    const sr = buffer.sampleRate, block = Math.max(1, Math.floor(sr * 0.4));
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
    let sumSq = 0, count = 0;
    for (let pos = 0; pos + block <= buffer.length; pos += block) {
      let bSum = 0, samples = 0;
      for (const ch of channels) {
        for (let i = 0; i < block; i += 16) { const s = ch[pos + i]; bSum += s * s; samples++; }
      }
      const mean = bSum / Math.max(1, samples);
      if (mean >= 0.00001) { sumSq += mean; count++; }
    }
    if (!count) return null;
    return 10 * Math.log10(sumSq / count) - 0.691;
  }

  function stopBgAudio(clearBuffer = false, keepPreload = false) {
    bgAbort?.abort();
    bgAbort = null;
    if (clearBuffer && !keepPreload) { bgPreload?.abort.abort(); bgPreload = null; }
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
    const fade = Math.max(0.5, state?.set?.bgFade ?? 2);
    bgGain.gain.cancelScheduledValues(now);
    bgGain.gain.setValueAtTime(0, now);
    bgGain.gain.linearRampToValueAtTime((state.set.bgVolume ?? 35) / 100, now + fade);
    bgStartedAt = now;
    src.start(now, Math.max(0, offset));
    bgSource = src;
    bgPlaying = true;
    report();
  }

  function syncBg() {
    if (!ac || !bgGain || !state) return;
    const list = state.set.bgOn !== false ? (state.set.bgPlaylist || '') : '';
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
      const fade = Math.max(0.5, state?.set?.bgFade ?? 2);
      const resume = state.set.bgResume !== false;
      if (bgWant) {
        bgWant = false;
        bgGain.gain.cancelScheduledValues(now);
        bgGain.gain.setValueAtTime(bgGain.gain.value, now);
        bgGain.gain.linearRampToValueAtTime(0, now + fade);
        clearTimeout(bgFadeTimer);
        const fadingBuf = bgBuffer;
        bgFadeTimer = setTimeout(() => {
          if (!bgWant) stopBgAudio(!resume && bgBuffer === fadingBuf, true);
        }, Math.round(fade * 1000) + 100);
        if (list && (!resume || !bgBuffer || bgOffset >= bgBuffer.duration - 2)) preloadBgTrack(list);
      } else if (list && (bgList !== list || !bgBuffer || bgOffset >= bgBuffer.duration - 2)) {
        preloadBgTrack(list);
      }
    }
  }

  async function fetchBgTrack(list, signal) {
    const shuffle = state?.set?.bgShuffle === false ? 0 : 1;
    const r = await fetch(`/api/bg/next?list=${encodeURIComponent(list)}&token=${encodeURIComponent(key)}&n=${++bgNonce}&shuffle=${shuffle}`, { signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const title = decodeURIComponent(r.headers.get('X-Bg-Title') || '');
    const artist = decodeURIComponent(r.headers.get('X-Bg-Artist') || '');
    const buf = await ac.decodeAudioData(await r.arrayBuffer());
    return { buf, meta: title ? { title, artist } : null };
  }

  function preloadBgTrack(list) {
    if (!list || !ac || bgPreload?.list === list) return;
    bgPreload?.abort.abort();
    const abort = new AbortController();
    const entry = { list, abort, promise: null };
    entry.promise = fetchBgTrack(list, abort.signal)
      .then((res) => {
        if (bgPreload !== entry || abort.signal.aborted) return null;
        bgPreload = null;
        bgList = list;
        bgBuffer = res.buf;
        bgMeta = res.meta;
        bgOffset = Math.min(state?.set?.bgSkipIntro ?? 0, Math.max(0, res.buf.duration - 5));
        return res;
      })
      .catch(() => {
        if (bgPreload === entry) bgPreload = null;
        return null;
      });
    bgPreload = entry;
  }

  async function loadBgTrack() {
    if (!bgWant || !bgList || !ac) return;
    bgAbort?.abort();
    bgAbort = new AbortController();
    const { signal } = bgAbort;
    try {
      await ac.resume();
      const pending = bgPreload?.list === bgList ? bgPreload.promise : null;
      const res = pending ? await pending : await fetchBgTrack(bgList, signal);
      if (!bgWant || signal.aborted) return;
      if (!res) return loadBgTrack();
      bgBuffer = res.buf;
      bgMeta = res.meta;
      const intro = Math.min(state?.set?.bgSkipIntro ?? 0, Math.max(0, res.buf.duration - 5));
      bgOffset = intro;
      startBgBuffer(res.buf, intro);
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
    const normGain = state.set.normalize && backingLufs !== null
      ? Math.pow(10, Math.max(-12, Math.min(12, (state.set.normalizeTarget ?? -14) - backingLufs)) / 20)
      : 1;
    master.gain.setTargetAtTime((state.set.volume / 100) * normGain, ac.currentTime, 0.03);
    bvoxGain.gain.setTargetAtTime(state.set.bvox / 100, ac.currentTime, 0.03);
    const keyShift = state.current?.key ?? 0;
    const param = pitchNode?.parameters?.get('semitones');
    if (param) param.setValueAtTime(keyShift, ac.currentTime);
    if (dryGain && wetGain) {
      const wet = Math.abs(keyShift) >= 0.01 ? 1 : 0;
      dryGain.gain.setTargetAtTime(1 - wet, ac.currentTime, 0.015);
      wetGain.gain.setTargetAtTime(wet, ac.currentTime, 0.015);
    }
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

  async function fetchSong(song) {
    const sound = (name, optional) => getFile(song, name, optional).then((r) => r && r.arrayBuffer()).then((b) => b && ac.decodeAudioData(b));
    // Backing vocals have their own track in songs made since 2026-12-01. In older ones they're in backing.m4a.
    const [backing, lead, words, backingVocals, lead1, lead2] = await Promise.all([
      sound('backing.m4a'),
      sound('lead.m4a'),
      getFile(song, 'lyrics.json').then((r) => r.json()),
      sound('bvox.m4a', true),
      sound('lead1.m4a', true),
      sound('lead2.m4a', true),
    ]);
    return {
      buffers: { backing, lead, backingVocals, lead1, lead2 },
      words,
      length: audibleEnd(backing),
      lufs: measureLufs(backing),
    };
  }

  function preloadNext() {
    if (!ac || !state?.rest || state.current || !state.queue?.length) {
      if (!state?.current) preloaded = null;
      return;
    }
    const next = state.queue[0];
    if (!next || state.jobs?.[next.song]) return;
    if (preloaded?.song === next.song) return;
    const entry = { song: next.song, data: null, promise: null };
    entry.promise = fetchSong(next.song)
      .then((d) => { if (preloaded === entry) entry.data = d; return d; })
      .catch(() => { if (preloaded === entry) preloaded = null; return null; });
    preloaded = entry;
  }

  async function playCurrent(initialOffset = 0) {
    const cur = state.current, mine = ++loading;
    myTake = state.take;
    ended = false;
    fading = false;
    loadedBuffers = null;
    parts = []; duet = false; bvox = false; splitDuet = false; length = 0; backingLufs = null;
    mix();
    setPhase('loading');
    try {
      await ac.resume();
      await pitchReady;
      const pre = preloaded?.song === cur.song ? preloaded : null;
      preloaded = null;
      const [loaded] = await Promise.all([
        pre ? (pre.data ? Promise.resolve(pre.data) : pre.promise.then((d) => d || fetchSong(cur.song))) : fetchSong(cur.song),
        initialOffset > 0 || !state.playing ? Promise.resolve() : new Promise((r) => setTimeout(r, 2500)), // time for the singer to get ready
      ]);
      if (mine !== loading) return; // another song was started while this one loaded
      duet = loaded.words.lines.some((l) => l.who !== undefined);
      parts = duet ? voices(loaded.words.lines) : [];
      splitDuet = duet && !!(loaded.buffers.lead1 && loaded.buffers.lead2);
      length = loaded.length;
      backingLufs = loaded.lufs;
      bvox = !!loaded.buffers.backingVocals;
      loadedBuffers = loaded.buffers;
      startSources(initialOffset);
      if (!state.playing) {
        await ac.suspend();
        if (mine !== loading) return;
        setPhase('paused');
      } else {
        setPhase('playing');
      }
      follow(); // it may have been paused or resumed while loading
    } catch (e) {
      if (mine === loading) setPhase('error', `Couldn’t play this song: ${e.message}`);
    }
  }

  // The host ended the song early. Stopping the audio then ends the song as usual.
  function fadeOut() {
    if (phase !== 'playing' || fading || fader.gain.value < 1) return; // not playing, or already fading
    fading = true;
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
      if (state.current && (state.playing || (state.resumePos ?? 0) > 0)) return playCurrent(state.resumePos || 0);
      myTake = null;
      loadedBuffers = null;
      ended = false;
      fading = false;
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
    if (m.type === 'seek' && m.take === myTake && !fading && loadedBuffers && on() && Number.isFinite(m.pos)) {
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
    preloadNext();
    syncBg();
    if (!reported) report();
  }

  function linked(up, code) {
    reported = false;
    if (code !== 4000) return;
    silence();
    loading++;
    preloaded = null;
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
      const limiter = ac.createDynamicsCompressor();
      limiter.threshold.value = -1;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.05;
      bgGain = ac.createGain();
      bgGain.gain.value = 0;
      bgGain.connect(ac.destination);
      master.connect(fader);
      fader.connect(limiter);
      limiter.connect(ac.destination);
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
        dryDelay = ac.createDelay(1);
        dryGain = ac.createGain();
        wetGain = ac.createGain();
        dryGain.gain.value = 1;
        wetGain.gain.value = 0;
        pitchNode.port.onmessage = (e) => {
          if (e.data?.type === 'latency') {
            pitchDelay = e.data.seconds;
            dryDelay.delayTime.setValueAtTime(pitchDelay, ac.currentTime);
          }
        };
        master.disconnect(fader);
        master.connect(dryDelay);
        dryDelay.connect(dryGain);
        dryGain.connect(fader);
        master.connect(pitchNode);
        pitchNode.connect(wetGain);
        wetGain.connect(fader);
        mix();
      })().catch(() => {});
      ac.onstatechange = () => { if (phase === 'waiting' && ac.state === 'running') take(); };
    }
    if (ac.state === 'running') return take();
    phase = 'waiting';
    changed();
    ac.resume();
  }
  const savePos = () => { if (on()) party?.send({ type: 'pos', take: myTake, pos: position() }); };
  const onUnload = () => savePos();

  function take() {
    phase = 'idle';
    clearInterval(posTimer);
    posTimer = setInterval(() => { if (phase === 'playing') savePos(); }, 5000);
    addEventListener('pagehide', onUnload);
    party = connect(() => ({ role: 'tv', key }), receive, linked);
    changed();
  }

  // The host moved the sound to another kind of page.
  function stop() {
    if (phase === 'off') return;
    clearInterval(posTimer);
    posTimer = null;
    removeEventListener('pagehide', onUnload);
    bgWant = false;
    clearTimeout(bgFadeTimer);
    stopBgAudio(true);
    silence();
    loading++;
    preloaded = null;
    myTake = null;
    ended = false;
    party?.close();
    party = null;
    phase = 'off';
    changed();
  }

  return { start, stop, get phase() { return phase; } };
}
