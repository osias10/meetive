import workletUrl from "./worklet.js?url";
import { PcmWriteQueue, type FrameWriter } from "./pcm-queue";

export class AudioCapture {
  private source: MediaStreamAudioSourceNode;
  private processor: AudioWorkletNode;
  private silence: GainNode;
  private queue: PcmWriteQueue | null = null;
  private failure: Error | null = null;
  private stopping: Promise<void> | null = null;
  private cancelDeviceSwitch: (() => void) | null = null;
  private flushed: (() => void) | null = null;
  private onInterrupted: (reason: string) => void = () => {};
  private started = false;

  private constructor(
    private media: MediaStream,
    private context: AudioContext,
  ) {
    this.source = context.createMediaStreamSource(media);
    this.processor = new AudioWorkletNode(context, "meetive-recorder", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    this.silence = context.createGain();
    this.silence.gain.value = 0;
  }

  static async prepare(deviceId?: string): Promise<AudioCapture> {
    const media = await AudioCapture.openMicrophone(deviceId);
    let context: AudioContext | undefined;
    try {
      context = new AudioContext();
      await context.audioWorklet.addModule(workletUrl);
      await context.resume();
      return new AudioCapture(media, context);
    } catch (error) {
      AudioCapture.releaseMedia(media);
      await context?.close();
      throw error;
    }
  }

  private static openMicrophone(deviceId?: string): Promise<MediaStream> {
    return navigator.mediaDevices.getUserMedia({
      audio: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      video: false,
    });
  }

  private static releaseMedia(media: MediaStream): void {
    media.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
  }

  private watchMicrophone(media: MediaStream): void {
    media.getAudioTracks().forEach((track) => {
      track.onended = () => {
        // An already queued event from the previous input must not stop its replacement.
        if (this.media === media)
          this.interrupt("마이크 연결이 끊어져 녹음을 중단했습니다.");
      };
    });
  }

  get inputRate(): number {
    return this.context.sampleRate;
  }

  start(
    write: FrameWriter,
    onLevel: (rms: number) => void,
    onInterrupted: (reason: string) => void,
  ): void {
    if (this.stopping)
      throw new Error("종료된 녹음은 다시 시작할 수 없습니다.");
    if (this.started) throw new Error("이미 녹음 중입니다.");
    if (
      !this.media.getAudioTracks().some((track) => track.readyState === "live")
    )
      throw new Error("마이크 연결을 확인해 주세요.");
    this.started = true;
    this.onInterrupted = onInterrupted;
    this.queue = new PcmWriteQueue(write, (error) => {
      this.failure = error;
      this.interrupt(error.message);
    });
    this.processor.port.onmessage = (event) => {
      const message = event.data;
      if (message.type === "level") onLevel(message.rms);
      if (message.type === "flushed") this.flushed?.();
      if (message.type === "pcm") this.queue?.append(message.pcm);
    };
    this.processor.onprocessorerror = () =>
      this.interrupt(
        "오디오 처리기가 중단되었습니다. 저장된 녹음은 보존됩니다.",
      );
    this.watchMicrophone(this.media);
    this.context.onstatechange = () => {
      if (this.context.state === "suspended" && !this.stopping) {
        this.interrupt(
          "오디오 장치가 일시 중단되었습니다. 저장된 녹음은 보존됩니다.",
        );
      }
    };
    this.source.connect(this.processor);
    this.processor.connect(this.silence);
    this.silence.connect(this.context.destination);
  }

  async switchDevice(deviceId?: string): Promise<void> {
    if (!this.started || this.stopping)
      throw new Error("녹음 중에만 마이크를 변경할 수 있습니다.");
    if (this.cancelDeviceSwitch)
      throw new Error("마이크를 변경하고 있습니다. 잠시 기다려 주세요.");

    let cancelled = false;
    let replacement: MediaStream | null = null;
    let replacementSource: MediaStreamAudioSourceNode | null = null;
    const cancellationError = new Error(
      "녹음이 중단되어 마이크 변경을 취소했습니다.",
    );
    const cancellation = new Promise<never>((_, reject) => {
      this.cancelDeviceSwitch = () => {
        cancelled = true;
        reject(cancellationError);
      };
    });
    try {
      const acquisition = AudioCapture.openMicrophone(deviceId).then(
        (media) => {
          // getUserMedia cannot be aborted. Release a late result after stop immediately.
          if (cancelled || this.stopping) {
            AudioCapture.releaseMedia(media);
            throw cancellationError;
          }
          replacement = media;
          return media;
        },
      );
      const media = await Promise.race([acquisition, cancellation]);
      if (cancelled || this.stopping) throw cancellationError;
      if (!media.getAudioTracks().some((track) => track.readyState === "live"))
        throw new Error("선택한 마이크를 사용할 수 없습니다.");

      replacementSource = this.context.createMediaStreamSource(media);
      // Keep the existing input until the replacement is connected successfully.
      // AudioContext converts the new device's rate to its existing sample rate;
      // the same worklet, resampler and PCM write queue continue without a reset.
      replacementSource.connect(this.processor);
      if (cancelled || this.stopping) throw cancellationError;
      if (!media.getAudioTracks().some((track) => track.readyState === "live"))
        throw new Error("선택한 마이크 연결이 끊어졌습니다.");

      const previousMedia = this.media;
      const previousSource = this.source;
      this.media = media;
      this.source = replacementSource;
      this.watchMicrophone(media);
      previousSource.disconnect();
      AudioCapture.releaseMedia(previousMedia);
    } catch (error) {
      if (replacementSource && replacementSource !== this.source)
        replacementSource.disconnect();
      if (replacement && replacement !== this.media)
        AudioCapture.releaseMedia(replacement);
      throw error;
    } finally {
      this.cancelDeviceSwitch = null;
    }
  }

  private interrupt(reason: string): void {
    if (this.stopping) return;
    // Closing the microphone must not depend on the UI or a responsive storage worker.
    void this.stop().catch(() => {});
    this.onInterrupted(reason);
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    // Assign the promise before shutdown starts, including synchronous/reentrant failures.
    this.stopping = Promise.resolve().then(() => this.finish());
    this.cancelDeviceSwitch?.();
    return this.stopping;
  }

  private async finish(): Promise<void> {
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    // Already captured worklet samples are flushed below; no new device input is accepted.
    AudioCapture.releaseMedia(this.media);
    this.source.disconnect();
    try {
      if (this.started) {
        await new Promise<void>((resolve) => {
          this.flushed = resolve;
          flushTimer = setTimeout(() => {
            this.failure ??= new Error(
              "오디오 종료 확인을 받지 못했습니다. 마지막 조각이 불완전할 수 있습니다.",
            );
            resolve();
          }, 3000);
          this.processor.port.postMessage({ type: "flush" });
        });
        clearTimeout(flushTimer);
      }
    } finally {
      clearTimeout(flushTimer);
      this.context.onstatechange = null;
      this.processor.disconnect();
      this.silence.disconnect();
      this.processor.port.close();
      if (this.context.state !== "closed") await this.context.close();
    }
    // Storage may still be draining, but the OS microphone indicator is already off.
    await this.queue?.finish();
    if (this.failure) throw this.failure;
  }
}
