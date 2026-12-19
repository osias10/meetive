import { test } from "node:test";
import assert from "node:assert/strict";
import { StreamingResampler } from "./worklet.js";

function resample(
  input: Float32Array,
  inputRate: number,
  blockSize = 128,
): number[] {
  const output: number[] = [];
  const resampler = new StreamingResampler(inputRate, 16000, (sample) =>
    output.push(sample),
  );
  for (let index = 0; index < input.length; index += blockSize)
    resampler.push(input.subarray(index, index + blockSize));
  resampler.finish();
  resampler.finish(); // Finishing twice must not duplicate the tail.
  return output;
}

function tone(rate: number, frequency: number, seconds = 1): Float32Array {
  return Float32Array.from({ length: rate * seconds }, (_, index) =>
    Math.sin((2 * Math.PI * frequency * index) / rate),
  );
}

function rms(samples: number[]): number {
  const middle = samples.slice(100, -100);
  return Math.sqrt(
    middle.reduce((sum, sample) => sum + sample * sample, 0) / middle.length,
  );
}

test("44.1 and 48 kHz preserve exact output duration across non-aligned input blocks", () => {
  for (const rate of [44100, 48000]) {
    const input = new Float32Array(rate * 3 + 117).fill(0.4);
    const output = resample(input, rate, 137);
    assert.equal(output.length, Math.floor((input.length * 16000) / rate));
    assert.ok(Math.abs(rms(output) - 0.4) < 0.0001, "DC gain is preserved");
  }
});

test("resampling is independent of AudioWorklet quantum boundaries", () => {
  const input = tone(44100, 1733);
  assert.deepEqual(resample(input, 44100, 128), resample(input, 44100, 719));
});

test("anti-alias filter preserves speech-band tones and attenuates above-Nyquist energy", () => {
  const speech = rms(resample(tone(48000, 1000), 48000));
  const alias = rms(resample(tone(48000, 12000), 48000));
  assert.ok(
    speech > 0.69 && speech < 0.72,
    `Unexpected speech-band RMS: ${speech}`,
  );
  assert.ok(
    alias < 0.003,
    `12 kHz must not alias into the 4 kHz speech band: ${alias}`,
  );
});

test("empty and incomplete final input never creates a synthetic full frame", () => {
  assert.deepEqual(resample(new Float32Array(), 48000), []);
  assert.equal(resample(new Float32Array(17), 48000).length, 5);
  const output = resample(
    new Float32Array([NaN, Infinity, -Infinity, 0, 1, 0, -1]),
    16000,
  );
  assert.equal(output.length, 7);
  assert.ok(output.every(Number.isFinite));
});
