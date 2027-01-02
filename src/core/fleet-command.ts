import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { Command } from "commander";
import { VERSION } from "../version.js";
import { ensureDaemon, fleetStateLabel, probeDaemon, readDaemonState } from "../web/daemon.js";
import { fleetAccess, pairFleet, type FleetAccess } from "../web/fleet-client.js";
import { deviceLabel, fleetDirectory, pairByKey, receiveGrant } from "../web/fleet-pair.js";
import { backgroundPolicy, checkAlias, fleetStore } from "../web/fleet-store.js";
import { relayLaunchSettings } from "../web/relay-launch.js";
import { DEVICE_ID } from "../web/relay-protocol.js";
import { TunnelClient } from "../web/tunnel.js";
import { loadConfig, readFleetSettings } from "./config.js";
import { isNewer } from "./update.js";
import { fleetReceiver } from "./mesh/fleet-receiver.js";
import { sendFleet } from "./mesh/fleet-send.js";
import { checkManifest, fleetSnapshot } from "./mesh/fleet-snapshot.js";
import type { LubanConfig } from "./types.js";
import { openWorkspace } from "./workspace-switch.js";

type PromptHidden = (label: string) => Promise<string>;
const print = (message: string) => { process.stdout.write(`${message}\n`); };
function requireTerminal() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("请在本机交互终端操作，不要重定向或将密钥发给模型");
}

export async function unlockFleet(config: LubanConfig, id: string, hidden: PromptHidden) {
  requireTerminal();
  const relay = await fleetAccess(config);
  if (!id.startsWith("recv-")) {
    checkAlias(id);
    const { directory } = await fleetDirectory(config, relay);
    return directory.connect(id, AbortSignal.timeout(20_000));
  }
  if (!DEVICE_ID.test(id)) throw new Error("接收编号无效，请核对 luban fleet list");
  const secret = await hidden(`中继 ${relay.relayUrl}，接收编号 ${id}。输入本次接收密钥（不回显）：`);
  if (!secret) throw new Error("已取消配对");
  return pairFleet(relay, id, secret, AbortSignal.timeout(20_000));
}

interface ReceiveOptions { from?: string; command?: string; artifact?: string; allowNext?: boolean; background?: boolean }

// Status and revocation must work offline, including after remote.enabled or
// sandbox.allowNetwork has been switched off. Never contact the relay here.
function localStore(config: LubanConfig) {
  const relay = relayLaunchSettings({ remote: { ...config.remote, enabled: true } }, { remote: true });
  if (!relay?.deviceToken) throw new Error("找不到当前中继绑定");
  return fleetStore(config.home, relay);
}

async function backgroundStatus(config: LubanConfig) {
  const selected = await localStore(config).background();
  if (!selected) return print("本机未启用 Fleet 后台接收。");
  const { parent, revision, command, artifact } = selected.background;
  print(`Fleet 后台接收：${selected.alias} · ${command ? "自动执行预设命令" : "仅接收文件"}`);
  if (process.stdout.isTTY && process.stdin.isTTY) {
    print(`目录：${parent}`);
    if (command) print(`命令：${command}\n回传：${artifact ?? "无"}`);
  }
  if (!config.remote.enabled || !config.sandbox.allowNetwork) return print("已暂停：中继或网络权限已关闭。授权仍保留，运行 luban fleet stop 可移除。");
  const daemon = readDaemonState(config.home);
  if (!daemon || !await probeDaemon(daemon)) return print("常驻服务未运行或无响应，请检查 luban daemon status。启动服务后将恢复接收。");
  if (daemon.fleet?.revision !== revision) return print("常驻服务尚未载入此授权，请检查后台版本、登录和 luban daemon logs。");
  print(`状态：${fleetStateLabel[daemon.fleet.state]} · 关闭：luban fleet stop`);
}

async function enableBackground(config: LubanConfig, relay: FleetAccess, parent: string, options: ReceiveOptions) {
  if (options.allowNext) throw new Error("--background 是长期授权，不能与 --allow-next 同用");
  if (!options.from) throw new Error("--background 必须通过 --from 指定已配对的发送端");
  checkAlias(options.from);
  const store = fleetStore(config.home, relay);
  const grant = (await store.foreground()).find(g => g.alias === options.from && g.direction === "receive");
  if (!grant) throw new Error("请先在本机用 fleet receive --from <别名> 核对指纹完成配对，再开启后台接收");
  const policy = backgroundPolicy(parent, options.command, options.artifact);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  rl.once("SIGINT", cancel);
  rl.once("close", cancel);
  const ask = (text: string) => rl.question(text, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(300_000)]) });
  try {
    print(`中继：${relay.relayUrl}\n发送端：${grant.alias} · 指纹 ${grant.sender.slice(0, 12).toUpperCase()}\n目录：${parent}`);
    print("将替代前台接收窗口，持续自动保存新副本，不逐次询问。服务重启仍有效；luban fleet stop 关闭。");
    print("复用常驻服务，若未运行则从此目录启动（仅监听本机，按已有授权连接手机中继）。请定期清理磁盘。");
    if (!/^y(?:es)?$/iu.test((await ask("允许此设备长期自动发来文件？[y/N] ")).trim())) return print("已取消，未更改授权。");
    if (policy.command) {
      print(`命令：${policy.command}\n回传：${policy.artifact ?? "无"}`);
      print("警告：以后该设备可反复触发无人值守构建，项目代码能读写本机。独立目录不是安全沙箱！");
      const phrase = `授权 ${grant.alias}`;
      if ((await ask(`确认长期自动执行请输入「${phrase}」，否则取消全部设置：`)).trim() !== phrase) return print("已取消，未更改授权。");
    }
  } finally { rl.close(); }
  // Don't replace an old daemon or register another workspace with the phone.
  const { state } = await ensureDaemon(config.home, { workspace: parent, version: VERSION, host: "127.0.0.1", registerWorkspace: false });
  if (isNewer("2.16.17", state.version)) throw new Error("常驻服务版本过旧。请等任务结束后在原工作区用新版 CLI 执行 luban daemon stop 和 luban daemon start");
  if (!isDeepStrictEqual(relay, await fleetAccess(readFleetSettings(config.home))) || await openWorkspace(parent, parent, false) !== parent) {
    throw new Error("设备登录或接收目录已更改，未保存授权");
  }
  await store.setBackground(grant, policy);
  print(`已保存「${grant.alias}」的后台接收授权。`);
  // Wait only for the local handoff. An unreachable relay does not invalidate consent.
  for (let i = 0; i < 20; i++) {
    const fleet = readDaemonState(config.home)?.fleet;
    if (fleet?.revision === policy.revision && fleet.state !== "connecting") break;
    await delay(150);
  }
  await backgroundStatus(config);
}

async function receive(config: LubanConfig, dir: string, options: ReceiveOptions) {
  requireTerminal();
  const parent = await openWorkspace(config.workspace, dir, false);
  const relay = await fleetAccess(config);
  if (options.background) return enableBackground(config, relay, parent, options);
  const command = options.command?.trim();
  const artifact = options.artifact?.replaceAll("\\", "/");
  const controller = new AbortController();
  const { signal } = controller;
  async function approve(question: string, active: AbortSignal) {
    const answer = await rl.question(`\n${question} [y/N] `, { signal: AbortSignal.any([active, AbortSignal.timeout(300_000)]) });
    return /^y(?:es)?$/iu.test(answer.trim());
  }
  const grant = options.from !== undefined ? await receiveGrant(config, relay, options.from, signal, approve) : undefined;
  if (options.allowNext && !grant?.saved) throw new Error("--allow-next 仅限已配对的 --from 设备，请先完成一次配对");
  const key = grant?.key ?? randomBytes(32), deviceId = grant?.id ?? `recv-${randomBytes(8).toString("hex")}`;
  let shown = false;
  let watch: NodeJS.Timeout | undefined;
  let tunnel: TunnelClient | undefined;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const stop = () => controller.abort();
  rl.on("SIGINT", stop);
  rl.on("close", stop);
  process.once("SIGTERM", stop);
  try {
    let approvedUntil: number | undefined;
    if (options.allowNext) {
      const warning = command ? `可执行 ${command}，回传 ${artifact || "无"}。项目代码可读写本机，独立目录不是安全沙箱！` : "仅接收文件，不执行命令。";
      if (!await approve(`仅本次，预先同意「${options.from}」在 10 分钟内提交的下一个任务？\n目录：${parent}\n${warning}`, signal)) return;
      approvedUntil = Date.now() + 600_000;
    }
    const checkGrant = grant?.check ?? (async () => { await fleetStore(config.home, relay).foreground(); });
    const handle = fleetReceiver({ parent, command, artifact, sandbox: config.sandbox, log: print, signal,
      approve, approvedUntil, checkGrant });
    await checkGrant();
    watch = setInterval(() => void checkGrant().catch(() => { print("授权已更改，关闭接收窗口。"); stop(); }), 1000);
    tunnel = new TunnelClient({ ...relay, home: config.home, deviceId, localPort: 0, name: "", workspace: "", version: VERSION,
      fleet: { key, canRun: Boolean(command), returnsArtifact: Boolean(artifact), paired: Boolean(grant), handle: grant?.protect(handle) ?? handle },
      onState(state) {
        if (state === "offline") print("接收端离线，正在重连。请确认本机只开一个接收窗口，并检查网络、设备授权和中继版本。");
        if (state !== "online") return;
        print(`接收端在线：${deviceId} · ${relay.relayUrl} · ${parent} · ${command ? "可申请构建" : "仅接收"}`);
        if (grant) print(`指定发送端：${options.from} · ${grant.saved ? "已配对" : "请在发送端运行 luban fleet pair <接收端别名>"}`);
        if (!shown && !grant?.saved) print(`${grant ? "首次配对" : "本次接收"}密钥（仅在发送端本机输入，不要发到聊天中）：\n${key.toString("base64url")}`);
        shown = true;
      },
    });
    print("正在连接，按 Ctrl+C 关闭接收窗口。请只接收可信文件。");
    await tunnel.start();
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  } finally {
    clearInterval(watch);
    tunnel?.stop();
    rl.close();
    process.off("SIGTERM", stop);
    key.fill(0);
  }
}

export async function runFleet(args: string[], hidden: PromptHidden): Promise<number> {
  const cli = new Command().name("luban fleet").description("Mesh 经 Relay 同账号跨机协作：发现、配对、增量传输和执行预设任务");
  cli.command("list").description("列出同账号接收窗口和本机已保存的设备授权").action(async () => {
    const config = loadConfig();
    const { list, incoming, background } = await fleetDirectory(config, await fleetAccess(config));
    const { devices, unknown } = await list(AbortSignal.timeout(20_000));
    const lines = [...devices.map(deviceLabel), ...unknown.map(id => `${id} · 在线 · 未配对`),
      ...incoming.map(alias => `${alias} · ${alias === background ? "已授权后台接收（luban fleet status 查看状态）" : "已配对，需开启前台或后台接收"}`)];
    print(lines.join("\n") || "没有在线接收端，请先在另一台电脑运行 luban fleet receive");
  });
  cli.command("pair <alias>").description("首次输入对方密钥，核对指纹后在两机保存单向配对").action(async alias => {
    requireTerminal();
    checkAlias(alias);
    const config = loadConfig();
    const relay = await fleetAccess(config);
    const key = await hidden(`中继 ${relay.relayUrl}。输入对方 fleet receive --from 显示的密钥（不回显）：`);
    if (!key) throw new Error("已取消配对");
    await pairByKey(config, relay, alias, key, AbortSignal.timeout(65_000), print);
    print(`已保存「${alias}」。现在可打开 luban，直接说“把这个项目发到${alias}”。`);
  });
  cli.command("forget <alias>").description("在本机删除此别名和配对密钥，无需联网").action(async alias => {
    requireTerminal();
    checkAlias(alias);
    await localStore(loadConfig()).forget(alias);
    print(`已删除本机「${alias}」的配对及其后台授权。彻底撤销请在接收端也执行 forget。`);
  });
  cli.command("status").description("检查本机后台接收授权和常驻服务的连接状态").action(() => backgroundStatus(loadConfig()));
  cli.command("stop").description("关闭本机后台接收，保留配对和手机服务，无需联网").action(async () => {
    requireTerminal();
    const store = localStore(loadConfig());
    const selected = await store.background();
    if (!selected) return print("本机未启用 Fleet 后台接收。");
    await store.setBackground(selected);
    print(`已关闭「${selected.alias}」的后台接收，保留配对。已保存的副本不会删除。`);
  });
  cli.command("receive [directory]").description("在已有目录下接收独立副本（默认当前目录）")
    .option("--from <alias>", "仅允许指定发送设备，第一次使用时核对指纹并保存配对")
    .option("--background", "本机确认后交给常驻服务长期自动接收（仅限已配对的 --from，自动执行需另行确认）")
    .option("--allow-next", "仅前台，提前确认已配对设备十分钟内下一个任务的接收及预设执行")
    .option("--command <command>", "允许对方申请运行此本机命令，默认每次确认")
    .option("--artifact <path>", "仅回传构建成功后生成的这个相对路径文件")
    .action(async (dir = ".", options) => receive(loadConfig(), dir, options));
  cli.command("preview [file]").description("离线预览待发文件；省略文件表示当前项目").action(async (file = ".") => {
    const config = loadConfig();
    const { files } = await fleetSnapshot(config.workspace, file, config.mesh.syncIgnore, AbortSignal.timeout(120_000));
    for (const item of files) print(`${item.size}\t${item.path}`);
    print(`共 ${files.length} 个文件，${checkManifest(files)} 字节。未发送。`);
  });
  cli.command("send <peer> [file]").description("按别名或临时编号发送一个相对路径文件；省略文件表示当前项目")
    .option("--build", "申请对方预设的构建并取回产物")
    .action(async (id, file = ".", options) => {
      const config = loadConfig();
      const peer = await unlockFleet(config, id, hidden);
      if (options.build && !peer.canRun) throw new Error("对方只接收文件，未开启构建");
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once("SIGINT", stop);
      try {
        const snapshot = await fleetSnapshot(config.workspace, file, config.mesh.syncIgnore, controller.signal);
        const count = snapshot.files.length;
        print(snapshot.files.slice(0, 10).map(item => item.path).join("、") + (count > 10 ? "…（可用 fleet preview 查看全部）" : ""));
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        rl.on("SIGINT", stop);
        rl.once("close", stop);
        try {
          const question = `向 ${id} 发送${file === "." ? "整个项目的" : ""} ${count} 个文件（${checkManifest(snapshot.files)} 字节）${options.build ? "并请求构建" : ""}？[y/N] `;
          if (!/^y(?:es)?$/iu.test((await rl.question(question, { signal: controller.signal })).trim())) throw new Error("发送已取消");
        } finally { rl.off("close", stop); rl.close(); }
        const result = await sendFleet(peer, snapshot, config.workspace, Boolean(options.build), controller.signal, print);
        print(`已完成 ${result.id}，${result.files} 个文件，新增传输 ${result.uploaded} 字节${options.build ? "，构建成功" : ""}`);
        if ("artifact" in result) print(`产物：${result.artifact}\nSHA-256：${result.sha256}`);
      } finally { process.off("SIGINT", stop); }
    });
  try {
    await cli.parseAsync(args, { from: "user" });
    return 0;
  } catch (error) {
    process.stderr.write(`fleet：${error instanceof Error ? error.message : "操作失败"}\n`);
    return 1;
  }
}
