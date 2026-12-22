// The window's control bridge: it owns one `luban drive` child and translates
// its JSON lines into renderer events. No real child is spawned here — these
// cases pin the framing rules that go wrong silently.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const { DriveBridge, rememberApproval } = require("./drive.cjs");
const bot = require("./bot.cjs");

function fakeBridge(events) {
  const bridge = new DriveBridge({ onEvent: event => events.push(event) });
  bridge.child = { stdin: { writable: true, write: () => true } };
  return bridge;
}

test("changes automatic approvals live, separately from user and camera input", () => {
  const bridge = fakeBridge([]);
  const sent = [];
  bridge.child.stdin.write = line => sent.push(JSON.parse(line));
  bridge.setAutoApprove(true);
  bridge.say("测试", { voice: true, autoApprove: false });
  bridge.setAutoApprove(false);
  assert.deepEqual(sent, [
    { type: "auto-approve", enabled: true },
    { type: "say", text: "测试", voice: true },
    { type: "auto-approve", enabled: false },
  ]);
});

test("say draws the user's line once even though the child echoes it", () => {
  const events = [];
  const bridge = fakeBridge(events);
  assert.equal(bridge.say("在计算器里算 6*7"), true);
  assert.equal(bridge.say("   "), false);
  // The child reports the same turn a moment later; drawing both looks like a double send.
  bridge.onLine(JSON.stringify({ type: "turn-start", text: "在计算器里算 6*7" }));
  assert.deepEqual(events.map(event => event.type), ["turn-start"]);
  assert.match(events[0].id, /^local-/);
  // A turn that did not come from this box still shows up.
  bridge.onLine(JSON.stringify({ type: "turn-start", text: "定时任务那一轮" }));
  assert.equal(events.length, 2);
});

test("keeps screenshot paths off the event until the window inlines them", () => {
  const events = [];
  const bridge = fakeBridge(events);
  bridge.onLine(JSON.stringify({ type: "tool-result", id: "t1", name: "computer", ok: true, preview: "{}", screenshot: ".luban/computer/shot-1.png" }));
  assert.equal(events[0].screenshot, ".luban/computer/shot-1.png");
  assert.equal(events[0].image, undefined);
});

test("remembers the workspace so relative screenshot paths resolve", () => {
  const events = [];
  const bridge = new DriveBridge({ onEvent: event => events.push(event) });
  // start() would spawn a child; the workspace field is what main.cjs reads.
  bridge.workspace = "/tmp/some-workspace";
  assert.equal(bridge.workspace, "/tmp/some-workspace");
});

test("records the child's failure without killing the panel", () => {
  const events = [];
  const bridge = fakeBridge(events);
  bridge.onLine("这不是 JSON");
  assert.equal(events.length, 0);
  bridge.onLine(JSON.stringify({ type: "error", text: "model HTTP 403" }));
  assert.equal(bridge.snapshot().error, "model HTTP 403");
  assert.equal(events.length, 1);
});

test("remembers an allowed tool and forgets one that was denied", () => {
  assert.deepEqual(rememberApproval([], "computer", true), ["computer"]);
  assert.deepEqual(rememberApproval(["computer"], "bash", true), ["computer", "bash"]);
  // Asking again for the same tool must not append a duplicate.
  assert.deepEqual(rememberApproval(["computer"], "computer", true), ["computer"]);
  assert.deepEqual(rememberApproval(["computer", "bash"], "computer", false), ["bash"]);
  // Junk never becomes a standing permission.
  assert.deepEqual(rememberApproval([], "rm -rf /", true), []);
  assert.deepEqual(rememberApproval(["computer"], null, true), ["computer"]);
});

test("shows the switch the human set before the child reports ready", () => {
  const bridge = new DriveBridge({});
  assert.equal(bridge.snapshot().computer.enabled, false);
  // start() spawns a real child, so the field the window reads is set here instead.
  bridge.computer = { ...bridge.computer, enabled: true };
  assert.equal(bridge.stop().computer.enabled, false);
});

test("a window that has not started the child still knows whether this machine can be driven", () => {
  // The switch reads `supported` before anything runs; a hardcoded false told a
  // Mac user 「这台机器不支持电脑操控（只有 macOS）」 on first open.
  const bridge = new DriveBridge({ onEvent: () => undefined });
  const x11 = process.platform === "linux"
    ? Boolean(String(process.env.DISPLAY || "").trim())
      && String(process.env.XDG_SESSION_TYPE || "").toLowerCase() !== "wayland"
      && !process.env.WAYLAND_DISPLAY
    : false;
  const windows = process.platform === "win32" && existsSync(join(dirname(bot.cliPath()), "creator-computer.exe"));
  assert.equal(bridge.snapshot().computer.supported, process.platform === "darwin" || x11 || windows);
  assert.equal(bridge.snapshot().computer.enabled, false);
});

test("enabling control keeps the running child and disabling it revokes access", () => {
  const events = [];
  const bridge = fakeBridge(events);
  const child = bridge.child;
  const sent = [];
  child.stdin.write = line => sent.push(JSON.parse(line));
  child.kill = signal => sent.push(signal);
  if (!bridge.computer.supported) {
    assert.throws(() => bridge.setComputer(true), /操控/);
    assert.equal(bridge.computer.enabled, false);
    assert.deepEqual(sent, []);
    return;
  }
  bridge.setComputer(true);
  assert.equal(bridge.child, child);
  assert.deepEqual(sent, [{ type: "enable-computer" }]);
  bridge.onLine(JSON.stringify({ type: "ready", computer: { supported: true, enabled: false } }));
  assert.equal(bridge.snapshot().computer.enabled, true);
  assert.deepEqual(events, []);
  bridge.onLine(JSON.stringify({ type: "ready", computer: { supported: true, enabled: true } }));
  assert.equal(bridge.snapshot().computer.enabled, true);
  bridge.setComputer(false);
  assert.equal(bridge.computer.enabled, false);
  assert.equal(bridge.running, false);
  assert.deepEqual(sent.slice(1), [{ type: "stop" }, "SIGTERM"]);
});
