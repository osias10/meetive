// This module is deliberately self-contained: Vite serves it as an AudioWorklet asset.
// A windowed-sinc low-pass filter preserves continuity between browser render quanta.
export class StreamingResampler {
  constructor(inputRate, outputRate = 16000, emit = () => {}) {
    if (!(inputRate > 0) || !(outputRate > 0))
      throw new Error("Invalid sample rate");
    this.inputRate = inputRate;
    this.outputRate = outputRate;
    this.emit = emit;
    this.radius = 32;
    this.ring = new Float32Array(4096);
    this.inputCount = 0;
    this.outputCount = 0;
    this.cutoff = Math.min(1, outputRate / inputRate) * 0.94;
    this.finished = false;
  }

  push(samples) {
    if (this.finished) throw new Error("Resampler already finished");
    // Consume incrementally so arbitrarily sized test/offline input cannot overwrite history.
    for (let start = 0; start < samples.length; start += 128) {
      const end = Math.min(start + 128, samples.length);
      for (let i = start; i < end; i++) {
        this.ring[this.inputCount % this.ring.length] = Number.isFinite(
          samples[i],
        )
          ? samples[i]
          : 0;
        this.inputCount++;
      }
      while (
        (this.outputCount * this.inputRate) / this.outputRate + this.radius <
        this.inputCount
      ) {
        this.produce();
      }
    }
  }

  produce() {
    const position = (this.outputCount * this.inputRate) / this.outputRate;
    const center = Math.floor(position);
    let value = 0;
    let weight = 0;
    for (
      let index = center - this.radius + 1;
      index <= center + this.radius;
      index++
    ) {
      const distance = index - position;
      if (Math.abs(distance) >= this.radius) continue;
      const angle = Math.PI * this.cutoff * distance;
      const sinc = Math.abs(angle) < 1e-10 ? 1 : Math.sin(angle) / angle;
      const window =
        0.42 +
        0.5 * Math.cos((Math.PI * distance) / this.radius) +
        0.08 * Math.cos((2 * Math.PI * distance) / this.radius);
      const coefficient = this.cutoff * sinc * window;
      weight += coefficient;
      if (index >= 0 && index < this.inputCount)
        value += this.ring[index % this.ring.length] * coefficient;
    }
    this.emit(weight ? value / weight : 0);
    this.outputCount++;
  }

  finish() {
    if (this.finished) return;
    // Zero padding is filter context only; never emit samples beyond the recorded duration.
    const targetCount = Math.floor(
      (this.inputCount * this.outputRate) / this.inputRate,
    );
    while (this.outputCount < targetCount) this.produce();
    this.finished = true;
  }
}

const WorkletBase = globalThis.AudioWorkletProcessor || class {};

class MeetiveRecorder extends WorkletBase {
  constructor() {
    super();
    this.frame = new Int16Array(8000);
    this.frameLength = 0;
    this.stopped = false;
    this.levelSamples = 0;
    this.levelSquares = 0;
    this.resampler = new StreamingResampler(
      globalThis.sampleRate,
      16000,
      (value) => {
        const clipped = Math.max(-1, Math.min(1, value));
        this.frame[this.frameLength++] = Math.round(
          clipped < 0 ? clipped * 32768 : clipped * 32767,
        );
        if (this.frameLength === 8000) this.sendFrame();
      },
    );
    this.port.onmessage = (event) => {
      if (event.data?.type !== "flush" || this.stopped) return;
      this.stopped = true;
      this.resampler.finish();
      if (this.frameLength) this.sendFrame();
      this.port.postMessage({
        type: "flushed",
        totalSamples: this.resampler.outputCount,
      });
    };
  }

  sendFrame() {
    const pcm =
      this.frameLength === 8000
        ? this.frame
        : this.frame.slice(0, this.frameLength);
    this.port.postMessage({ type: "pcm", pcm: pcm.buffer }, [pcm.buffer]);
    this.frame = new Int16Array(8000);
    this.frameLength = 0;
  }

  process(inputs) {
    if (this.stopped) return false;
    const channels = inputs[0];
    if (!channels?.length || !channels[0]?.length) return true;
    const mono = new Float32Array(channels[0].length);
    for (let i = 0; i < mono.length; i++) {
      let sample = 0;
      for (const channel of channels) sample += channel[i] || 0;
      mono[i] = sample / channels.length;
      this.levelSquares += mono[i] * mono[i];
    }
    this.levelSamples += mono.length;
    this.resampler.push(mono);
    if (this.levelSamples >= globalThis.sampleRate / 5) {
      this.port.postMessage({
        type: "level",
        rms: Math.sqrt(this.levelSquares / this.levelSamples),
      });
      this.levelSamples = 0;
      this.levelSquares = 0;
    }
    return true;
  }
}

if (typeof globalThis.registerProcessor === "function") {
  globalThis.registerProcessor("meetive-recorder", MeetiveRecorder);
}
