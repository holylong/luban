// A dedicated Node process isolates the native decoder from Electron. All
// standby audio stays here. One frame = 80 ms of 16 kHz mono PCM16LE.
const { statSync } = require("node:fs");
const { join } = require("node:path");
const { recognize, synthesize } = require("./doubao.cjs");
const FRAME = 1280;

function createSpotter(directory = join(__dirname, "kws")) {
  for (const file of ["encoder.onnx", "decoder.onnx", "joiner.onnx", "tokens.txt", "keywords.txt"]) {
    const stat = statSync(join(directory, file), { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) {
      throw Object.assign(new Error("唤醒模型文件缺失或为空：" + file), { code: "KWS_FILE" });
    }
  }
  const { KeywordSpotter } = require("sherpa-onnx-node");
  const spotter = new KeywordSpotter({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: join(directory, "encoder.onnx"), decoder: join(directory, "decoder.onnx"), joiner: join(directory, "joiner.onnx") },
      tokens: join(directory, "tokens.txt"), provider: "cpu", numThreads: 1, debug: 0,
    },
    keywordsFile: join(directory, "keywords.txt"), numTrailingBlanks: 1,
  });
  let stream = spotter.createStream();
  return {
    reset() { stream = spotter.createStream(); },
    detect(samples) {
      stream.acceptWaveform({ sampleRate: 16000, samples });
      while (spotter.isReady(stream)) {
        spotter.decode(stream);
        if (spotter.getResult(stream).keyword) return true;
      }
      return false;
    },
  };
}

class Ear {
  constructor(spotter, notify) {
    this.spotter = spotter;
    this.notify = notify;
    this.noise = 0.002;
    this.arm();
  }

  arm(listen = false) {
    this.spotter.reset();
    this.mode = listen ? "listening" : "standby";
    this.chunks = [];
    this.voiced = this.quiet = this.frames = 0;
  }

  feed(pcm) {
    if (this.mode === "waiting" || !Buffer.isBuffer(pcm) || pcm.length !== 2 * FRAME) return;
    const samples = new Float32Array(FRAME);
    let energy = 0;
    for (let i = 0; i < FRAME; i++) {
      samples[i] = pcm.readInt16LE(i * 2) / 32768;
      energy += samples[i] * samples[i];
    }
    const rms = Math.sqrt(energy / FRAME);
    this.chunks.push(pcm);
    if (this.mode === "standby") {
      // The decoder needs lookahead. Retain a bounded tail for users who say
      // "你好鲁班，..." in one breath. It can never trigger an upload on its own.
      if (this.chunks.length > 7) this.chunks.shift();
      this.noise += (Math.min(rms, 0.012) - this.noise) * (rms < this.noise ? 0.15 : 0.01);
      if (this.spotter.detect(samples)) {
        this.mode = "listening";
        this.notify({ type: "wake" });
      }
      return;
    }
    this.frames++;
    if (rms >= Math.max(0.008, this.noise * 3)) {
      this.voiced++;
      this.quiet = 0;
    } else {
      this.quiet++;
      if (this.voiced < 2 && this.quiet >= 3) this.voiced = 0;
    }
    // If the speaker waited for the cue, discard the old wake tail and
    // silence. Keep a short lead-in for the first syllable of the command.
    if (!this.voiced && this.quiet >= 4 && this.chunks.length > 4) this.chunks = this.chunks.slice(-4);
    if (this.voiced < 2 && this.frames >= 80) {
      this.arm();
      this.notify({ type: "silence" });
    } else if (this.frames >= 250) {
      // Never let an incomplete sentence become an instruction.
      this.arm();
      this.notify({ type: "error", message: "说话超过 20 秒，请分成两句再说" });
    } else if (this.voiced >= 2 && this.quiet >= 11) {
      this.mode = "waiting";
      const audio = Buffer.concat(this.chunks);
      this.chunks = [];
      this.notify({ type: "utterance", audio });
    }
  }
}

function start() {
  const send = event => { if (process.connected) process.send(event); };
  let key;
  let pending;
  const cancel = () => { pending?.abort(); pending = undefined; };
  let spotter;
  try { spotter = createSpotter(); }
  catch (error) {
    const message = error.code === "KWS_FILE" ? error.message
      : ["MODULE_NOT_FOUND", "ERR_DLOPEN_FAILED"].includes(error.code) ? "无法加载 sherpa-onnx 运行库，请修复 Creator 安装"
      : "本地唤醒模型初始化失败，请检查模型文件和读取权限";
    return send({ type: "failed", message });
  }
  const ear = new Ear(spotter, event => {
    if (event.type === "wake") cancel();
    if (event.type !== "utterance") return send(event);
    send({ type: "recognizing" });
    void cloud("ASR", async signal => {
      const text = await recognize(key, event.audio, signal);
      if (!signal.aborted) { ear.arm(); send({ type: "heard", text }); }
    });
  });
  async function cloud(kind, task) {
    cancel();
    const controller = pending = new AbortController();
    try { await task(controller.signal); }
    catch (error) {
      if (controller.signal.aborted) return;
      ear.arm();
      const message = /^(ASR|TTS) (HTTP \d+|错误 \d+|超时|音频不完整|连接失败)$/u.test(error.message)
        ? error.message : kind + " 请求失败";
      send({ type: "error", message: message + "，请检查网络、密钥及语音服务权限" });
    } finally { if (controller === pending) pending = undefined; }
  }
  process.on("message", message => {
    if (message.type === "pcm") return ear.feed(Buffer.from(message.audio, "base64"));
    if (message.type === "init") {
      key = message.key;
      send({ type: "ready" });
    } else if (message.type === "arm") {
      cancel();
      ear.arm(message.listen);
    } else if (message.type === "speak") {
      const id = message.id;
      ear.arm();
      void cloud("TTS", async signal => {
        await synthesize(key, message.text, signal, audio => send({ type: "audio", id, audio: audio.toString("base64") }));
        if (!signal.aborted) send({ type: "spoken", id });
      });
    }
  });
  process.on("disconnect", () => process.exit(0));
}

if (require.main === module) start();
module.exports = { createSpotter, Ear, FRAME };
