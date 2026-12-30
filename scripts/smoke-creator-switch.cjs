// electron scripts/smoke-creator-switch.cjs [--packaged]
// Exercise the real Creator window, IPC, drive process and Windows desktop
// check without sending a prompt, taking a screenshot or injecting input.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app } = require("electron");

const root = resolve(__dirname, "..");
const version = require("../package.json").version;
const packaged = process.argv.includes("--packaged");
const bundle = join(root, "release", ".stage", `luban-creator-${version}-win-x64`);
const creator = packaged ? join(bundle, "creator") : join(root, "apps", "creator");
const home = fs.mkdtempSync(join(tmpdir(), "creator-switch-"));
app.setPath("userData", home);
process.env.LUBAN_HOME = home;
process.env.LUBAN_CLI = join(packaged ? join(bundle, "app") : root, "dist", "cli.js");
if (packaged) process.env.LUBAN_NODE_BIN = join(bundle, "node.exe");
else delete process.env.LUBAN_NODE_BIN;
process.env.LUBAN_NO_UPDATE_CHECK = "1";
process.env.LUBAN_COMPUTER = "1"; // The off switch must win over the parent.
fs.writeFileSync(join(home, "config.json"), JSON.stringify({
  model: { active: "local/demo" },
  providers: { local: { base_url: "http://127.0.0.1:1/v1", api_key: "test", models: { demo: {} } } },
}));
require(join(creator, "bot.cjs")).ensureWorker = () => ({});

async function scenario(page) {
  const js = code => page.executeJavaScript(code);
  const state = () => js("window.creator.drive()");
  const start = () => js("window.creator.driveStart({ computer: true })"); // stale renderer
  const persisted = () => JSON.parse(fs.readFileSync(join(home, "creator.json"), "utf8")).computer;
  const checked = () => js('document.querySelector(".drive-tools .switch")?.getAttribute("aria-checked")');
  const wait = async (label, check) => {
    for (let i = 0; i < 240; i++) {
      if (await check()) return;
      await delay(100);
    }
    throw new Error(`${label}: ${JSON.stringify((await state()).computer)}`);
  };
  await wait("initial state", async () => await checked() === "false");
  await start();
  await wait("first session", async () => (await state()).ready);
  assert.equal((await state()).computer.enabled, false);
  await js('document.querySelector(".drive-tools .switch").click()');
  await wait("live switch", async () => (await state()).events.filter(e => e.type === "ready").length >= 2);
  const live = await state();
  assert.equal(live.running, true);
  assert.equal(live.computer.enabled, true, live.computer.note);
  assert.equal(live.events.some(e => e.type === "exit"), false);
  assert.equal(await checked(), "true");
  assert.equal(persisted(), false, "a live grant must never be saved for the next launch");
  await js("window.creator.driveStop()");
  const reloaded = new Promise(done => page.once("did-finish-load", done));
  page.reload();
  await reloaded;
  // Reloading the renderer is not a relaunch. The grant is still in memory.
  await wait("live setting after renderer reload", async () => await checked() === "true");
  await start();
  await wait("restored session", async () => (await state()).ready);
  assert.equal((await state()).computer.enabled, true);
  await js('document.querySelector(".side-foot .worker").click()');
  await wait("manual off", async () => !(await state()).running && await checked() === "false");
  assert.equal(persisted(), false);
  await start();
  await wait("next session", async () => (await state()).ready);
  assert.equal((await state()).computer.enabled, false);
  assert.equal(await checked(), "false");
  await js("window.creator.driveStop()");
  // The other path: enable before the first message, then let drive report ready.
  await js('document.querySelector(".drive-tools .switch").click()');
  await wait("enabled before startup", async () => await checked() === "true");
  assert.equal(persisted(), false);
  assert.equal((await state()).running, false);
  await start();
  await wait("enabled on startup", async () => (await state()).ready);
  assert.equal((await state()).computer.enabled, true);
  assert.equal(await checked(), "true");
  await js('document.querySelector(".drive-tools .switch").click()');
  await wait("final off", async () => !(await state()).running && !persisted());
  console.log(`Creator ${version} (${packaged ? "packaged" : "development"}) switch passed: off, live enable, reload, resume, revoke, restart, enable before first message`);
}

function fail(error) { console.error(error); app.exit(1); }
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);
app.once("browser-window-created", (_event, win) => {
  win.show = () => {};
  win.webContents.setBackgroundThrottling(false);
  win.webContents.once("did-finish-load", () => scenario(win.webContents).then(() => app.quit(), fail));
});
setTimeout(() => fail(new Error("Creator smoke timeout")), 90_000).unref();
require(join(creator, "main.cjs"));
