import type { FleetDirectory } from "../web/fleet-pair.js";
import type { FleetPeer } from "./mesh/fleet-send.js";
import { guardTool } from "./tool-validation.js";
import type { LubanConfig, ToolDefinition } from "./types.js";

export type TerminalFleet = FleetPeer | FleetDirectory;

/** Explicit --fleet narrows the session to one peer. Normal TUI sessions can
 * name only aliases pinned to local grants at startup. No tool can create a
 * grant, choose a relay, view a key, supply a command or select an output. */
export function fleetTools(config: LubanConfig, target: TerminalFleet): ToolDefinition[] {
  const directory = "devices" in target ? target : undefined;
  const fixed = "call" in target ? target : undefined;
  const tools: ToolDefinition[] = [];
  function checkNetwork() {
    if (config.sandbox?.allowNetwork === false) throw new Error("网络访问已禁用");
  }
  if (directory) tools.push(guardTool({
    name: "fleet_devices", risk: "network", approvalLocalOnly: true,
    description: "List this Relay account's locally paired computers by alias, online state, platform, canRun and returnsArtifact for a requested cross-device task.",
    approvalReason: "查询已配对电脑的本机别名、在线状态、平台与预设能力。不传文件。",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_args, signal) {
      checkNetwork();
      return JSON.stringify(await directory.devices(signal));
    },
  }));
  for (const build of fixed && !fixed.canRun ? [false] : [false, true]) {
    tools.push(guardTool({
      name: build ? "fleet_build" : "fleet_send", risk: "network",
      description: "Only on explicit user request: incrementally send one workspace file or the current project over encrypted Relay to "
        + (fixed ? `paired receiver ${fixed.id}` : "a paired computer by exact alias (see fleet_devices)")
        + (build ? ", run its owner-approved preset (build or test) and automatically fetch its designated artifact if configured. No separate send needed." : " without running anything.")
        + " No arbitrary commands. Report the receipt, including the saved path and SHA-256 when present.",
      approvalOnceOnly: true, approvalLocalOnly: true,
      approvalReason: `仅本次加密发送到${fixed ? ` ${fixed.id}` : "下方已配对设备"}。路径 . 表示整个项目，包含未忽略的未跟踪文件。`
        + (build ? "请求执行对方预设的命令，有指定产物则取回。" : "只传文件，不执行。"),
      parameters: { type: "object", properties: {
        ...(directory && { peer: { type: "string", minLength: 1, maxLength: 32, pattern: "^[\\p{L}\\p{N}][\\p{L}\\p{N}_-]*$", description: "Exact paired alias; never an IP address, receiver id or credential" } }),
        path: { type: "string", minLength: 1, maxLength: 512, pattern: "^[^\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]*$", description: "One workspace-relative file or . for the whole project" },
      }, required: directory ? ["peer", "path"] : ["path"], additionalProperties: false },
      async execute(args, signal, context) {
        checkNetwork();
        const peer = fixed ?? await directory!.connect(String(args.peer), signal);
        if (build && !peer.canRun) throw new Error("对方只接收文件，未开启构建");
        const [{ fleetSnapshot }, { sendFleet }] = await Promise.all([import("./mesh/fleet-snapshot.js"), import("./mesh/fleet-send.js")]);
        context?.progress?.(`Fleet · ${peer.id} · 扫描文件`);
        const snapshot = await fleetSnapshot(config.workspace, String(args.path), config.mesh.syncIgnore, signal);
        const result = await sendFleet(peer, snapshot, config.workspace, build, signal, text => context?.progress?.(`Fleet · ${peer.id} · ${text}`));
        return JSON.stringify({ peer: peer.id, ...result });
      },
    }));
  }
  return tools;
}
