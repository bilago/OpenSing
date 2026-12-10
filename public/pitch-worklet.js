import { RubberBandInterface, RubberBandOption } from '/vendor/rubberband.esm.js';

class PitchShiftProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'semitones', defaultValue: 0, minValue: -12, maxValue: 12, automationRate: 'k-rate' }];
  }

  constructor(options) {
    super();
    this.rb = null;
    this.state = 0;
    this.channels = 0;
    this.inPtrs = 0;
    this.outPtrs = 0;
    this.inCh = [];
    this.outCh = [];
    this.lastSemitones = 0;
    this.ring = [];
    this.ringHead = 0;
    this.ringLen = 0;
    this.ringCap = 16384;
    const wasmModule = options?.processorOptions?.wasmModule;
    if (wasmModule) {
      RubberBandInterface.initialize(wasmModule).then((rb) => {
        this.rb = rb;
      }).catch(() => {});
    }
  }

  setupState(channels, semitones) {
    const rb = this.rb;
    if (this.state) {
      rb.rubberband_delete(this.state);
      rb.free(this.inPtrs);
      rb.free(this.outPtrs);
      for (const p of this.inCh) rb.free(p);
      for (const p of this.outCh) rb.free(p);
    }
    const opts =
      RubberBandOption.RubberBandOptionProcessRealTime |
      RubberBandOption.RubberBandOptionEngineFiner |
      RubberBandOption.RubberBandOptionPitchHighQuality |
      RubberBandOption.RubberBandOptionChannelsTogether;
    const scale = 2 ** (semitones / 12);
    this.state = rb.rubberband_new(sampleRate, channels, opts, 1.0, scale);
    rb.rubberband_set_max_process_size(this.state, 128);
    this.channels = channels;
    this.lastSemitones = semitones;
    this.inPtrs = rb.malloc(channels * 4);
    this.outPtrs = rb.malloc(channels * 4);
    this.inCh = [];
    this.outCh = [];
    this.ringCap = 16384;
    this.ring = Array.from({ length: channels }, () => new Float32Array(this.ringCap));
    this.ringHead = 0;
    // Pre-buffer 4096 samples (~85 ms) so Rubber Band's STFT hop bursts never underrun the output.
    this.ringLen = 4096;
    for (let c = 0; c < channels; c++) {
      const ip = rb.malloc(128 * 4);
      const op = rb.malloc(128 * 4);
      this.inCh.push(ip);
      this.outCh.push(op);
      rb.memWritePtr(this.inPtrs + c * 4, ip);
      rb.memWritePtr(this.outPtrs + c * 4, op);
    }
    this.port.postMessage({ type: 'latency', seconds: (4096 + rb.rubberband_get_start_delay(this.state)) / sampleRate });
  }

  pushRing(c, data, count) {
    const buf = this.ring[c];
    const start = (this.ringHead + this.ringLen) % this.ringCap;
    const first = Math.min(count, this.ringCap - start);
    buf.set(data.subarray(0, first), start);
    if (count > first) buf.set(data.subarray(first, count), 0);
  }

  popRing(c, out, count) {
    const buf = this.ring[c];
    const first = Math.min(count, this.ringCap - this.ringHead);
    out.set(buf.subarray(this.ringHead, this.ringHead + first), 0);
    if (count > first) out.set(buf.subarray(0, count - first), first);
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input?.length || !output?.length) return true;
    const semitones = parameters.semitones[0] ?? 0;
    const channels = Math.min(input.length, output.length);
    const len = output[0].length;

    if (!this.rb) {
      for (let c = 0; c < channels; c++) {
        output[c].set(input[c]);
      }
      return true;
    }

    // Keep Rubber Band active even at 0 semitones so key changes never reset/drop audio or shift latency.
    if (!this.state || this.channels !== channels) {
      this.setupState(channels, semitones);
    }

    if (semitones !== this.lastSemitones) {
      this.rb.rubberband_set_pitch_scale(this.state, 2 ** (semitones / 12));
      this.lastSemitones = semitones;
    }

    const rb = this.rb;
    for (let c = 0; c < channels; c++) {
      rb.memWrite(this.inCh[c], input[c]);
    }
    rb.rubberband_process(this.state, this.inPtrs, len, 0);

    let avail = rb.rubberband_available(this.state);
    while (avail > 0) {
      const chunk = Math.min(128, avail, this.ringCap - this.ringLen);
      if (chunk <= 0) break;
      rb.rubberband_retrieve(this.state, this.outPtrs, chunk);
      for (let c = 0; c < channels; c++) {
        this.pushRing(c, rb.memReadF32(this.outCh[c], chunk), chunk);
      }
      this.ringLen += chunk;
      avail -= chunk;
    }

    if (this.ringLen >= len) {
      for (let c = 0; c < channels; c++) {
        this.popRing(c, output[c], len);
      }
      this.ringHead = (this.ringHead + len) % this.ringCap;
      this.ringLen -= len;
    } else {
      for (let c = 0; c < channels; c++) {
        output[c].fill(0);
      }
    }
    return true;
  }
}

registerProcessor('pitch-shift', PitchShiftProcessor);
