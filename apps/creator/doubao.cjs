// Only the voice process contacts Volcengine. Keep credentials, server payloads,
// transcripts and request headers out of error messages and the drive log.
const { randomUUID } = require("node:crypto");
const { gunzipSync, gzipSync } = require("node:zlib");
const WebSocket = require("ws");

const ASR = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream";
const TTS = "https://openspeech.bytedance.com/api/v3/tts/unidirectional/sse";
const MAX_RESPONSE = 1024 * 1024;

function headers(key, resource) {
  return { "X-Api-Key": key, "X-Api-Resource-Id": resource, "X-Api-Request-Id": randomUUID() };
}

// Keep the credential in the authentication header only, even if a response
// echoes it or the caller accidentally includes it in the text to speak.
function redactKey(text, key) {
  return key ? text.replaceAll(key, "已省略") : text;
}

function packet(type, sequence, data) {
  const payload = gzipSync(data);
  const header = Buffer.from([0x11, type << 4 | (sequence < 0 ? 3 : 1), type === 1 ? 0x11 : 0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  header.writeInt32BE(sequence, 4);
  header.writeUInt32BE(payload.length, 8);
  return Buffer.concat([header, payload]);
}

function parseResult(frame) {
  const type = frame[1] >> 4;
  const flags = frame[1] & 15;
  let offset = (frame[0] & 15) * 4;
  if (offset < 4 || (frame[0] >> 4) !== 1) throw new Error("ASR 协议错误");
  if (type === 15) throw new Error("ASR 错误 " + frame.readUInt32BE(offset));
  if (type !== 9) throw new Error("ASR 响应类型错误");
  if (flags & 1) offset += 4;
  const size = frame.readUInt32BE(offset);
  const body = frame.subarray(offset + 4);
  if (size !== body.length || size > MAX_RESPONSE) throw new Error("ASR 响应不完整");
  const decoded = (frame[2] & 15) === 1 ? gunzipSync(body, { maxOutputLength: MAX_RESPONSE }) : body;
  const { result } = JSON.parse(decoded.toString("utf8"));
  return { final: Boolean(flags & 2), text: typeof result?.text === "string" ? result.text.trim() : "" };
}

/** A single utterance of 16 kHz mono signed PCM. Never send the standby stream. */
function recognize(key, pcm, signal, Socket = WebSocket) {
  return new Promise((resolve, reject) => {
    if (!pcm.length || pcm.length > 32_000 * 22 || pcm.length % 2) throw new Error("无效录音");
    signal.throwIfAborted();
    const ws = new Socket(ASR, {
      headers: headers(key, process.env.LUBAN_ASR_RESOURCE || "volc.seedasr.sauc.duration"),
      handshakeTimeout: 8000, maxPayload: MAX_RESPONSE, perMessageDeflate: false,
    });
    let done = false;
    const finish = (error, text) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      ws.terminate();
      if (error) reject(error);
      else resolve(text);
    };
    const cancel = () => finish(new Error("识别已取消"));
    const timer = setTimeout(() => finish(new Error("ASR 超时")), 22000);
    signal.addEventListener("abort", cancel, { once: true });
    ws.on("error", () => finish(new Error("ASR 连接失败")));
    ws.on("unexpected-response", (_request, response) => {
      response.resume();
      finish(new Error("ASR HTTP " + response.statusCode));
    });
    ws.on("close", () => finish(new Error("ASR 未返回最终结果")));
    ws.on("open", () => {
      const config = {
        user: { uid: "luban-creator" },
        audio: { format: "pcm", codec: "raw", rate: 16000, bits: 16, channel: 1 },
        request: { model_name: "bigmodel", enable_itn: true, enable_punc: true },
      };
      ws.send(packet(1, 1, Buffer.from(JSON.stringify(config))));
      const chunk = 6400; // 200 ms
      for (let offset = 0, seq = 2; offset < pcm.length; offset += chunk, seq++) {
        ws.send(packet(2, offset + chunk >= pcm.length ? -seq : seq, pcm.subarray(offset, offset + chunk)));
      }
    });
    ws.on("message", frame => {
      try {
        const result = parseResult(frame);
        if (result.final) finish(null, redactKey(result.text, key));
      } catch (error) {
        finish(new Error(/^ASR 错误 \d+$/.test(error.message) ? error.message : "ASR 响应异常"));
      }
    });
  });
}

/** SSE frames may span multiple HTTP reads, or share one. Audio is PCM16LE. */
async function synthesize(key, text, signal, onAudio, request = fetch) {
  const response = await request(TTS, {
    method: "POST", redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    headers: { ...headers(key, process.env.LUBAN_TTS_RESOURCE || "seed-tts-2.0"), "Content-Type": "application/json" },
    body: JSON.stringify({
      user: { uid: "luban-creator" },
      req_params: { text: redactKey(text, key), speaker: process.env.LUBAN_TTS_SPEAKER || "zh_female_vv_uranus_bigtts",
        audio_params: { format: "pcm", sample_rate: 24000 } },
    }),
  });
  if (!response.ok || !response.body) throw new Error("TTS HTTP " + response.status);
  let pending = "";
  let total = 0;
  const decoder = new TextDecoder();
  for await (const bytes of response.body) {
    signal.throwIfAborted();
    pending += decoder.decode(bytes, { stream: true });
    const lines = pending.split(/\r?\n/u);
    pending = lines.pop();
    if (pending.length > MAX_RESPONSE * 4) throw new Error("TTS 响应太大");
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const frame = JSON.parse(line.slice(5));
      if (frame.code === 20000000 && total > 0) return;
      if (frame.code !== 0) throw new Error("TTS 错误 " + Number(frame.code));
      if (typeof frame.data !== "string" || !frame.data) continue;
      const pcm = Buffer.from(frame.data, "base64");
      total += pcm.length;
      if (pcm.length % 2 || total > 24000 * 2 * 120) throw new Error("TTS 音频异常");
      onAudio(pcm);
    }
  }
  throw new Error("TTS 音频不完整");
}

module.exports = { recognize, synthesize, parseResult, packet };
