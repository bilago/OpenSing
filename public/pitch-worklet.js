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
    this.bypassed = true;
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
      RubberBandOption.RubberBandOptionPitchHighConsistency |
      RubberBandOption.RubberBandOptionChannelsTogether |
      RubberBandOption.RubberBandOptionFormantPreserved |
      RubberBandOption.RubberBandOptionTransientsCrisp;
    const scale = 2 ** (semitones / 12);
    this.state = rb.rubberband_new(sampleRate, channels, opts, 1.0, scale);
    rb.rubberband_set_max_process_size(this.state, 128);
    this.channels = channels;
    this.lastSemitones = semitones;
    this.inPtrs = rb.malloc(channels * 4);
    this.outPtrs = rb.malloc(channels * 4);
    this.inCh = [];
    this.outCh = [];
    for (let c = 0; c < channels; c++) {
      const ip = rb.malloc(128 * 4);
      const op = rb.malloc(128 * 4);
      this.inCh.push(ip);
      this.outCh.push(op);
      rb.memWritePtr(this.inPtrs + c * 4, ip);
      rb.memWritePtr(this.outPtrs + c * 4, op);
    }
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input?.length || !output?.length) return true;
    const semitones = parameters.semitones[0] ?? 0;
    const channels = Math.min(input.length, output.length);
    const len = output[0].length;

    if (!this.rb || Math.abs(semitones) < 0.01) {
      if (this.state && !this.bypassed) {
        this.rb.rubberband_reset(this.state);
        this.bypassed = true;
      }
      for (let c = 0; c < channels; c++) {
        output[c].set(input[c]);
      }
      return true;
    }

    if (!this.state || this.channels !== channels) {
      this.setupState(channels, semitones);
    } else if (this.bypassed) {
      this.rb.rubberband_reset(this.state);
    }
    this.bypassed = false;

    if (semitones !== this.lastSemitones) {
      this.rb.rubberband_set_pitch_scale(this.state, 2 ** (semitones / 12));
      this.lastSemitones = semitones;
    }

    const rb = this.rb;
    for (let c = 0; c < channels; c++) {
      rb.memWrite(this.inCh[c], input[c]);
    }
    rb.rubberband_process(this.state, this.inPtrs, len, 0);

    if (rb.rubberband_available(this.state) >= len) {
      rb.rubberband_retrieve(this.state, this.outPtrs, len);
      for (let c = 0; c < channels; c++) {
        output[c].set(rb.memReadF32(this.outCh[c], len));
      }
    } else {
      for (let c = 0; c < channels; c++) {
        output[c].fill(0);
      }
    }
    return true;
  }
}

registerProcessor('pitch-shift', PitchShiftProcessor);
