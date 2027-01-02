import { isDeepStrictEqual } from "node:util";
import { readFleetSettings } from "../core/config.js";
import { fleetReceiver } from "../core/mesh/fleet-receiver.js";
import { openWorkspace } from "../core/workspace-switch.js";
import { VERSION } from "../version.js";
import { readDaemonState, writeDaemonState, type DaemonState } from "./daemon.js";
import { fleetAccess } from "./fleet-client.js";
import { fleetStore } from "./fleet-store.js";
import { TunnelClient } from "./tunnel.js";

/** No model, project settings, HTTP approval route or phone credentials. Reload
 * the enrollment as a unit: a changed token must never go to the old origin. */
async function binding(home: string) {
  const config = readFleetSettings(home);
  if (!config.remote.enabled || !config.sandbox.allowNetwork) return;
  const relay = await fleetAccess(config);
  const grant = await fleetStore(home, relay).background();
  if (grant) return { relay, grant, sandbox: config.sandbox };
}

type Binding = NonNullable<Awaited<ReturnType<typeof binding>>>;

/** One receiver per enrollment, independent of the phone tunnel. Only the
 * current daemon owns it; a displaced process cannot reclaim the relay slot. */
export function startFleetDaemon(home: string, log: (message: string) => void) {
  let active: { binding: Binding; close(): void } | undefined;
  let stopped = false, refreshing = false, warned = false;
  const ownsService = () => !stopped && readDaemonState(home)?.pid === process.pid;
  function publish(fleet?: DaemonState["fleet"]) {
    const state = readDaemonState(home);
    if (stopped || state?.pid !== process.pid || isDeepStrictEqual(fleet, state.fleet)) return;
    try { writeDaemonState(home, { ...state, fleet }); }
    catch { log("无法更新后台接收状态"); }
  }
  function disconnect() {
    active?.close();
    active = undefined;
  }
  function connect(current: Binding) {
    const { grant, sandbox, relay } = current;
    const { revision, parent, command, artifact, mode } = grant.background;
    const controller = new AbortController();
    const { signal } = controller;
    // The timer also cuts off long-running jobs, but never rely on its next
    // tick to authorize an RPC, a filesystem write or a command launch.
    async function checkGrant() {
      signal.throwIfAborted();
      if (!isDeepStrictEqual(current, await binding(home)) || !ownsService()) throw new Error("后台授权已更改");
      signal.throwIfAborted();
    }
    const receive = fleetReceiver({ parent, command, artifact, sandbox, signal, checkGrant,
      approve: async (_question, _signal, action) => action === "files" || mode === "build",
      log: () => {}, // No paths, filenames, command text or subprocess output in daemon.log.
      event: event => log({ saved: "已接收副本", built: "构建完成", denied: "已拒绝", failed: "任务失败或已中断" }[event]),
    });
    const key = Buffer.from(grant.key, "base64url");
    const tunnel = new TunnelClient({ ...relay, home, deviceId: grant.id, localPort: 0, name: "", workspace: "", version: VERSION,
      fleet: { key, paired: true, canRun: mode === "build", returnsArtifact: Boolean(artifact),
        async handle(body, sender) {
          // Never bootstrap or approve a new pairing in a background process.
          if (sender !== grant.sender) throw new Error("设备未获授权");
          await checkGrant();
          return receive(body);
        },
      },
      onState(state) { if (!signal.aborted) publish({ revision, state }); },
    });
    active = { binding: current, close() { controller.abort(); tunnel.stop(); key.fill(0); } };
    publish({ revision, state: "connecting" });
    void tunnel.start().catch(() => {
      if (!signal.aborted) { disconnect(); publish({ revision, state: "blocked" }); }
    });
  }
  async function refresh() {
    if (stopped || refreshing) return;
    refreshing = true;
    try {
      const current = ownsService() ? await binding(home) : undefined;
      if (!current || !ownsService()) { disconnect(); publish(); return; }
      if (!isDeepStrictEqual(current, active?.binding)) disconnect();
      const { parent, revision } = current.grant.background;
      // Do not create a missing destination or follow a replacement symlink.
      if (await openWorkspace(parent, parent, false).catch(() => undefined) !== parent) {
        disconnect(); publish({ revision, state: "blocked" }); return;
      }
      if (!active && ownsService()) connect(current);
      warned = false;
    } catch {
      disconnect();
      publish();
      if (!warned && !stopped) log("无法载入接收授权，请检查设备登录、证书和本机配对记录");
      warned = true;
    } finally { refreshing = false; }
  }
  const timer = setInterval(() => void refresh(), 1000);
  timer.unref();
  void refresh();
  return () => { stopped = true; clearInterval(timer); disconnect(); };
}
