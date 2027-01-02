import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { AgentRunner, initialMessages } from "./agent.js";
import { loadConfig } from "./config.js";
import { fleetReceiver } from "./mesh/fleet-receiver.js";

async function fixture() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "luban-fleet-agent-")));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const config = { ...loadConfig({ home, workspace: home, allow: true }), localModelConsent: true };
  const fleet = { id: "recv-test-window", canRun: true, call: vi.fn() };
  return { config, fleet };
}

it("limits paired capabilities to a local top-level agent with no model-selected destination or command", async () => {
  const { config, fleet } = await fixture();
  const runners = [new AgentRunner(config), new AgentRunner(config, undefined, undefined, 1, { fleet }),
    new AgentRunner({ ...config, localModelConsent: false }, undefined, undefined, 0, { fleet }),
    new AgentRunner({ ...config, phoneModelConsent: true }, undefined, undefined, 0, { fleet }),
    new AgentRunner(config, undefined, undefined, 0, { fleet, toolset: "chat" })];
  const local = new AgentRunner(config, undefined, undefined, 0, { fleet: { ...fleet, canRun: false } });
  try {
    for (const runner of runners) expect([...runner.tools.keys()].filter(name => name.startsWith("fleet_"))).toEqual([]);
    expect(local.tools.has("fleet_build")).toBe(false);
    const send = local.tools.get("fleet_send")!;
    expect(send).toMatchObject({ risk: "network", approvalOnceOnly: true, approvalLocalOnly: true });
    await expect(send.execute({ path: ".", command: "echo no", node: "other" }, new AbortController().signal)).rejects.toThrow();
    expect(fleet.call).not.toHaveBeenCalled();
  } finally { for (const runner of [...runners, local]) runner.close(); }
});

it("sends only the approved file through the paired tool and honors a network block", async () => {
  const { config, fleet } = await fixture();
  const signal = new AbortController().signal;
  const approve = vi.fn(async () => true);
  const handle = fleetReceiver({ parent: config.workspace, signal, sandbox: config.sandbox, approve, log: () => {} });
  fleet.call.mockImplementation(input => handle(Buffer.from(JSON.stringify(input))));
  await writeFile(join(config.workspace, "hello.txt"), "hello");
  await writeFile(join(config.workspace, "other.txt"), "private");
  const runner = new AgentRunner(config, undefined, undefined, 0, { fleet });
  try {
    const send = runner.tools.get("fleet_send")!;
    const result = await send.execute({ path: "hello.txt" }, signal);
    expect(JSON.parse(result)).toMatchObject({ files: 1, uploaded: 5 });
    const incoming = (await readdir(config.workspace)).find(name => name.startsWith("fleet-in-"))!;
    expect(await readdir(join(config.workspace, incoming))).toEqual(["hello.txt"]);
    expect(await readFile(join(config.workspace, incoming, "hello.txt"), "utf8")).toBe("hello");
    config.sandbox.allowNetwork = false;
    await expect(send.execute({ path: "." }, signal)).rejects.toThrow(/网络访问已禁用/u);
    expect(approve).toHaveBeenCalledOnce();
  } finally { runner.close(); }
});

it("admits only an exact paired alias and workspace path, never caller-defined execution or fallback", async () => {
  const { config, fleet } = await fixture();
  const signal = new AbortController().signal;
  const directory = { devices: vi.fn(async () => []), connect: vi.fn(async () => ({ ...fleet, canRun: false })) };
  const runner = new AgentRunner(config, undefined, undefined, 0, { fleet: directory });
  try {
    const build = runner.tools.get("fleet_build")!;
    const args = { peer: "编译机", path: "." };
    for (const invalid of [{ path: "." }, { ...args, command: "echo test" }, { ...args, peer: "192.0.2.1" },
      { ...args, path: "a\u202etxt" }, { ...args, artifact: "x" }, { ...args, relay: "https://other.example" }]) {
      await expect(build.execute(invalid, signal)).rejects.toThrow(/invalid arguments/u);
    }
    expect(directory.connect).not.toHaveBeenCalled();
    await expect(build.execute(args, signal)).rejects.toThrow(/只接收/u);
    expect(directory.connect).toHaveBeenCalledWith(args.peer, signal);
    expect(fleet.call).not.toHaveBeenCalled();
    config.sandbox.allowNetwork = false;
    await expect(runner.tools.get("fleet_devices")!.execute({}, signal)).rejects.toThrow(/已禁用/u);
    expect(directory.devices).not.toHaveBeenCalled();
  } finally { runner.close(); }
});

it("asks locally on each attempted build even in a trusted --yes session", async () => {
  const { config, fleet } = await fixture();
  let calls = 0;
  const runner = new AgentRunner(config, { async complete() {
    const id = String(++calls);
    return { content: calls > 2 ? "Stopped." : "", reasoning: "", usage: { input: 1, output: 1 }, toolCalls: calls > 2 ? [] : [
      { id, type: "function" as const, function: { name: "fleet_build", arguments: JSON.stringify({ path: `file${id}` }) } },
    ] };
  } }, undefined, 0, { fleet, allowAllCommands: true });
  const approve = vi.fn(async () => "deny" as const);
  try {
    runner.allowAllForSession();
    await runner.run([...initialMessages(config.workspace), { role: "user", content: "Build the files remotely" }],
      "agent", new AbortController().signal, () => {}, approve);
    expect(approve).toHaveBeenCalledTimes(2);
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ name: "fleet_build", approvalOnceOnly: true, approvalLocalOnly: true }), { path: "file1" });
    expect(fleet.call).not.toHaveBeenCalled();
  } finally { runner.close(); }
});
