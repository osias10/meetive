export class StreamingResampler {
  constructor(
    inputRate: number,
    outputRate?: number,
    emit?: (sample: number) => void,
  );
  readonly inputCount: number;
  readonly outputCount: number;
  push(samples: Float32Array): void;
  finish(): void;
}
