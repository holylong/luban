import micUrl from "./creator-mic.js?url&no-inline";

function release(stream?: MediaStream): void {
  stream?.getTracks().forEach(track => track.stop());
}

/** Acquire one frame, including when the tray window is hidden. Closing voice
 * mode or dismissing a slow permission prompt must never leave a camera on. */
export async function captureFrame(signal: AbortSignal): Promise<string> {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  let stream: MediaStream | undefined;
  const stop = (): void => { release(stream); video.srcObject = null; };
  try {
    timeout.throwIfAborted();
    const ready = new Promise<void>((resolve, reject) => {
      timeout.addEventListener("abort", () => { stop(); reject(timeout.reason); }, { once: true });
      navigator.mediaDevices.getUserMedia({ audio: false, video: { width: { ideal: 1280 }, height: { ideal: 720 } } })
        .then(async camera => {
          stream = camera;
          if (timeout.aborted) { stop(); return; }
          video.srcObject = camera;
          await video.play();
          resolve();
        }).catch(reject);
    });
    await ready;
    timeout.throwIfAborted();
    if (!video.videoWidth || !video.videoHeight) throw new Error("摄像头没有画面");
    const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法采集画面");
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const jpeg = canvas.toDataURL("image/jpeg", 0.82).split(",")[1];
    if (!jpeg || jpeg.length > 2_000_000) throw new Error("摄像头画面异常");
    return jpeg;
  } finally { stop(); }
}

export class VoiceAudio {
  private context?: AudioContext;
  private stream?: MediaStream;
  private mic?: AudioWorkletNode;
  private closed = false;
  private playing = new Set<AudioBufferSourceNode>();
  private next = 0;
  private drained?: () => void;

  async open(frame: (pcm: Uint8Array) => void, disconnected: () => void): Promise<void> {
    const context = this.context = new AudioContext({ sampleRate: 16000 });
    await context.audioWorklet.addModule(micUrl);
    if (this.closed) return;
    const stream = this.stream = await navigator.mediaDevices.getUserMedia({
      video: false, audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (this.closed) { release(stream); return; }
    stream.getAudioTracks()[0].onended = disconnected;
    const mic = this.mic = new AudioWorkletNode(context, "creator-mic");
    mic.onprocessorerror = disconnected;
    mic.port.onmessage = event => { if (!this.closed) frame(event.data); };
    context.createMediaStreamSource(stream).connect(mic).connect(context.destination);
    await context.resume();
  }

  tone(): void {
    const ctx = this.context;
    if (!ctx || this.closed) return;
    const tone = ctx.createOscillator();
    const gain = ctx.createGain();
    const t = ctx.currentTime;
    tone.frequency.value = 830;
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(0.055, t + 0.014);
    gain.gain.linearRampToValueAtTime(0, t + 0.09);
    tone.connect(gain).connect(ctx.destination);
    tone.start(t);
    tone.stop(t + 0.1);
  }

  play(bytes: Uint8Array): void {
    const ctx = this.context;
    if (!ctx || this.closed || !bytes.length) return;
    const pcm = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const audio = ctx.createBuffer(1, bytes.length / 2, 24000);
    const samples = audio.getChannelData(0);
    for (let i = 0; i < samples.length; i++) samples[i] = pcm.getInt16(i * 2, true) / 32768;
    const source = ctx.createBufferSource();
    source.buffer = audio;
    source.connect(ctx.destination);
    this.playing.add(source);
    source.onended = () => {
      this.playing.delete(source);
      if (!this.playing.size) this.drained?.();
    };
    const start = Math.max(this.next, ctx.currentTime + 0.025);
    source.start(start);
    this.next = start + audio.duration;
  }

  afterPlayback(callback: () => void): void {
    if (!this.playing.size) callback();
    else this.drained = () => { this.drained = undefined; callback(); };
  }

  interrupt(): void {
    this.drained = undefined;
    this.next = 0;
    for (const source of this.playing) { source.onended = null; source.stop(); }
    this.playing.clear();
  }

  close(): void {
    this.closed = true;
    this.interrupt();
    release(this.stream);
    this.mic?.port.close();
    this.mic?.disconnect();
    void this.context?.close();
  }
}
