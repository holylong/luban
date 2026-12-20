import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { gzipSync, gunzipSync } from "node:zlib";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ear, FRAME, createSpotter } from "./voice-worker.cjs";
import { recognize, synthesize, parseResult, packet } from "./doubao.cjs";
import { voiceKey } from "./voice-key.cjs";
import { installVoice } from "./voice-host.cjs";
import { DriveBridge } from "./drive.cjs";
import bot from "./bot.cjs";

test("the bundled keyword spotter loads and rejects silence", () => {
  const native = createSpotter();
  assert.equal(native.detect(new Float32Array(24000)), false);
  native.reset();
});

test("reports the missing wake file before initializing native code", () => {
  const dir = mkdtempSync(join(tmpdir(), "luban-missing-kws-"));
  try {
    assert.throws(() => createSpotter(dir), { code: "KWS_FILE", message: /encoder\.onnx/ });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the Electron host uses JSON and preserves PCM in both directions across Node versions", () => {
  const handlers = new Map();
  const ipcMain = { handle: (name, cb) => handlers.set(name, cb), on: (name, cb) => handlers.set(name, cb) };
  const sent = [], received = [];
  const page = { mainFrame: {}, isDestroyed: () => false, send: (_, message) => received.push(message) };
  const event = { sender: page, senderFrame: page.mainFrame };
  const worker = Object.assign(new EventEmitter(), {
    connected: true, kill() { this.connected = false; },
    send(message, cb) { sent.push(JSON.parse(JSON.stringify(message))); cb(); },
  });
  const previous = process.env.LUBAN_DOUBAO_API_KEY;
  process.env.LUBAN_DOUBAO_API_KEY = "test-only";
  try {
    const app = Object.assign(new EventEmitter(), { getPath: () => tmpdir() });
    installVoice({
      app, ipcMain, safeStorage: {}, window: () => ({ webContents: page }), changed() {},
      forkWorker(_, args, options) {
        assert.equal(options.serialization, "json");
        assert.equal(options.env.LUBAN_DOUBAO_API_KEY, undefined);
        return worker;
      },
    });
    handlers.get("creator:voice-start")(event);
    assert.equal(sent[0].type, "init");
    worker.emit("message", { type: "ready" });
    const pcm = Buffer.from(Array.from({ length: 2 * FRAME }, (_, i) => i % 256));
    handlers.get("creator:voice-frame")(event, new Uint8Array(pcm));
    assert.deepEqual(sent[1], { type: "pcm", audio: pcm.toString("base64") });
    worker.emit("message", { type: "audio", id: 7, audio: sent[1].audio });
    assert.deepEqual(received[1], { type: "audio", id: 7, audio: pcm });
    worker.emit("exit", 1);
    assert.match(received[2].message, /退出码 1/);
    assert.doesNotMatch(received[2].message, /模型|test-only/);
  } finally {
    if (previous === undefined) delete process.env.LUBAN_DOUBAO_API_KEY;
    else process.env.LUBAN_DOUBAO_API_KEY = previous;
  }
});

test("only a wake followed by speech emits a bounded utterance, silence times out locally", () => {
  let trigger = false;
  const events = [];
  const ear = new Ear({ reset() {}, detect: () => trigger }, event => events.push(event));
  const noise = Buffer.alloc(FRAME * 2, 0x14);
  const quiet = Buffer.alloc(FRAME * 2);
  const feed = (frame, count) => { for (let i = 0; i < count; i++) ear.feed(frame); };
  feed(noise, 200);
  assert.equal(events.length, 0);
  trigger = true;
  ear.feed(quiet);
  trigger = false;
  feed(quiet, 90);
  assert.deepEqual(events.map(e => e.type), ["wake", "silence"]);
  trigger = true;
  ear.feed(quiet);
  trigger = false;
  feed(noise, 10);
  feed(quiet, 30);
  assert.deepEqual(events.map(e => e.type), ["wake", "silence", "wake", "utterance"]);
  assert.ok(events.at(-1).audio.length <= 28 * FRAME * 2);
  ear.arm(true);
  feed(noise, 250);
  assert.equal(events.at(-1).type, "error");
  assert.equal(ear.mode, "standby");
});

test("ASR V3 uses gzip, signed sequence and only accepts a final transcription", async () => {
  const packets = [];
  const frame = (text, seq) => {
    const encoded = packet(9, seq, Buffer.from(JSON.stringify({ result: { text } })));
    encoded[2] = 0x11;
    return encoded;
  };
  class Fake extends EventEmitter {
    constructor(url, options) {
      super();
      assert.match(url, /sauc\/bigmodel_nostream$/);
      assert.equal(options.headers["X-Api-Key"], "secret");
      queueMicrotask(() => this.emit("open"));
    }
    send(bytes) {
      packets.push(bytes);
      if (bytes.readInt32BE(4) < 0) {
        this.emit("message", frame("半句", 1));
        this.emit("message", frame("完整指令 secret", -2));
      }
    }
    terminate() { this.emit("close"); }
  }
  assert.equal(await recognize("secret", Buffer.alloc(13000), new AbortController().signal, Fake), "完整指令 已省略");
  assert.deepEqual(packets.map(p => p.readInt32BE(4)), [1, 2, 3, -4]);
  assert.equal(packets.at(-1)[1], 0x23);
  assert.equal(JSON.parse(gunzipSync(packets[0].subarray(12))).audio.rate, 16000);
  assert.throws(() => parseResult(frame("尾包", -1).subarray(0, 15)), /不完整/);
  const failure = Buffer.alloc(8);
  failure.set([0x11, 0xf0, 0x10, 0]);
  failure.writeUInt32BE(45000000, 4);
  assert.throws(() => parseResult(failure), /45000000/);
});

test("ASR cancellation closes the socket without replaying a partial command", async () => {
  const controller = new AbortController();
  let closed = false;
  class Fake extends EventEmitter { terminate() { closed = true; } }
  const result = recognize("secret", Buffer.alloc(128), controller.signal, Fake);
  controller.abort();
  await assert.rejects(result, /取消/);
  assert.equal(closed, true);
});

test("SSE survives split packets, streams PCM before completion, and redacts service errors", async () => {
  const chunks = [];
  const request = async (url, options) => {
    assert.match(url, /unidirectional\/sse$/);
    assert.equal(options.headers["X-Api-Key"], "secret");
    assert.equal(JSON.parse(options.body).req_params.text, "测试 已省略 已省略");
    assert.equal(JSON.parse(options.body).req_params.audio_params.format, "pcm");
    return { ok: true, body: (async function* () {
      yield Buffer.from('event: 352\r\ndata: {"code":0,"data":"A');
      yield Buffer.from('QI="}\r\n\r\ndata: {"code":0,"data":"AwQ="}\n\n');
      assert.equal(chunks.length, 2);
      yield Buffer.from('data: {"code":20000000}\n\n');
    })() };
  };
  const signal = new AbortController().signal;
  await synthesize("secret", "测试 secret secret", signal, b => chunks.push(b), request);
  assert.deepEqual([...Buffer.concat(chunks)], [1, 2, 3, 4]);
  await assert.rejects(synthesize("secret", "测试", signal, () => {}, async () =>
    new Response('data: {"code":45000000,"message":"secret"}\n\n')), { message: "TTS 错误 45000000" });
});

test("camera bytes stay out of drive events and untrusted file paths are refused", () => {
  const bridge = new DriveBridge({});
  const sent = [];
  bridge.child = { stdin: { writable: true, write: line => sent.push(JSON.parse(line)) } };
  assert.equal(bridge.say("看看", { voice: true, camera: "file:///a.jpg" }), false);
  assert.equal(bridge.say("看看", { voice: true, camera: "/9j/AA==" }), true);
  assert.equal(sent[0].camera, "/9j/AA==");
  assert.equal(bridge.events[0].camera, true);
  assert.doesNotMatch(JSON.stringify(bridge.snapshot()), /9j/);
});

test("the key is encrypted separately, never passed to drive, and insecure backends fail closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "luban-voice-"));
  try {
    const storage = { isEncryptionAvailable: () => true, encryptString: value => gzipSync(value), decryptString: bytes => gunzipSync(bytes).toString() };
    const key = voiceKey(dir, storage, {});
    key.save("example-token");
    assert.equal(key.read(), "example-token");
    assert.equal(readFileSync(join(dir, "doubao.key")).includes("example-token"), false);
    assert.equal(bot.nodeEnv({ LUBAN_DOUBAO_API_KEY: "example-token" }).LUBAN_DOUBAO_API_KEY, undefined);
    assert.throws(() => voiceKey(dir, { ...storage, getSelectedStorageBackend: () => "basic_text" }, {}).save("example-token"), /密钥库/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
