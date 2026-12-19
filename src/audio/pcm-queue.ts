export type FrameWriter = (pcm: ArrayBuffer) => Promise<void>;

/** A bounded, ordered handoff to local storage. No network or audio processing lives here. */
export class PcmWriteQueue {
  private frames: ArrayBuffer[] = [];
  private samples = 0;
  private draining: Promise<void> | null = null;
  private closed = false;
  private failure: Error | null = null;
  private write: FrameWriter;
  private onFailure: (error: Error) => void;
  private maxSamples: number;
  private timeoutMs: number;

  constructor(
    write: FrameWriter,
    onFailure: (error: Error) => void,
    maxSamples = 160_000,
    timeoutMs = 10_000,
  ) {
    this.write = write;
    this.onFailure = onFailure;
    this.maxSamples = maxSamples;
    this.timeoutMs = timeoutMs;
  }

  get pendingSamples(): number {
    return this.samples;
  }

  append(pcm: ArrayBuffer): boolean {
    if (this.closed || this.failure) return false;
    if (
      pcm.byteLength % 2 !== 0 ||
      pcm.byteLength === 0 ||
      pcm.byteLength > 16000
    ) {
      this.fail(new Error("잘못된 녹음 프레임을 받아 수집을 중단했습니다."));
      return false;
    }
    if (this.samples + pcm.byteLength / 2 > this.maxSamples) {
      this.fail(
        new Error(
          "로컬 저장 대기가 10초를 초과해 녹음을 중단했습니다. 마지막 일부 음성이 저장되지 않았을 수 있습니다.",
        ),
      );
      return false;
    }
    this.frames.push(pcm);
    this.samples += pcm.byteLength / 2;
    this.ensureDraining();
    return true;
  }

  private ensureDraining(): void {
    if (this.draining || this.failure || !this.frames.length) return;
    this.draining = this.drain().finally(() => {
      this.draining = null;
      // A frame can arrive after drain's last loop check but before this reaction.
      // Restart even after finish closes input so every accepted frame is persisted.
      this.ensureDraining();
    });
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.closed = true;
    this.onFailure(error);
  }

  private async drain(): Promise<void> {
    // A full queue stops capture but still drains all previously accepted frames in order.
    while (this.frames.length) {
      const frame = this.frames[0];
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.write(frame),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    "로컬 저장 작업자가 응답하지 않습니다. 앱을 다시 실행해 저장된 녹음을 확인해 주세요.",
                  ),
                ),
              this.timeoutMs,
            );
          }),
        ]);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
        return;
      } finally {
        clearTimeout(timer);
      }
      this.frames.shift();
      this.samples -= frame.byteLength / 2;
    }
  }

  async finish(): Promise<void> {
    this.closed = true;
    while (this.draining) await this.draining;
    if (this.failure) throw this.failure;
  }
}
