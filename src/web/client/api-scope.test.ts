import { afterEach, expect, it, vi } from "vitest";
import { api, setNodeScope } from "./api";

import { clearPairings, pairDevice, unlockDevices } from "./mobile-pairing";
import { RelayEndpoint } from "../relay-endpoint";
import { BOX_TYPE, DATA, END, HEAD } from "../relay-protocol";
import { randomBytes } from "node:crypto";

afterEach(() => { clearPairings(); setNodeScope(undefined); vi.unstubAllGlobals(); });

it("pins session requests to the selected computer and rejects late responses after a switch", async () => {
  let complete!: (value: Response) => void;
  const fetcher = vi.fn((_url: string) => new Promise<Response>(resolve => { complete = resolve; }));
  vi.stubGlobal("fetch", fetcher);
  setNodeScope("win-testbox");
  const pending = api.sessions("timeagent-cpp");
  expect(fetcher.mock.calls[0]?.[0]).toBe("/api/sessions?project=timeagent-cpp&limit=60&node=win-testbox");
  setNodeScope("linux");
  const rejected = expect(pending).rejects.toMatchObject({ status: 409 });
  complete(new Response("[]"));
  await rejected;
});

it("discards both stale job replay and history even if the transport finishes after abort", async () => {
  const controller = new AbortController();
  const fetcher = vi.fn(async () => Response.json({ id: "stale" }));
  vi.stubGlobal("fetch", fetcher);
  const replay = api.job("j/1", 0, controller.signal);
  const history = api.workbenchSession("s", "my project", controller.signal);
  controller.abort();
  expect(fetcher).toHaveBeenCalledWith("/api/jobs/j%2F1?since=0", expect.objectContaining({ signal: controller.signal }));
  expect(fetcher).toHaveBeenCalledWith("/api/sessions/s?project=my+project&view=workbench", expect.objectContaining({ signal: controller.signal }));
  await Promise.all([replay, history].map(response => expect(response).rejects.toMatchObject({ name: "AbortError" })));
});

it("pins requests to the signed-in account even if a different account uses the same device id", async () => {
  const root = randomBytes(32);
  const pc = new RelayEndpoint(root, "pc-test");
  const device = { id: pc.device, online: true, e2ee: 1, epoch: pc.epoch,
    snapshot: pc.snapshot({ name: "laptop", workspace: "/work", projects: {} }) };
  await unlockDevices("alice", [device]);
  await pairDevice("alice", device, root.toString("base64url"));
  await unlockDevices("alice", [device]);
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    const request = pc.accept(String(init.body));
    expect(request.path).toBe("/api/node");
    return new Response(request.record(HEAD, Buffer.from('{"status":200}')) + request.record(DATA, Buffer.from('{"id":"old"}'))
      + request.record(END), { headers: { "content-type": BOX_TYPE } });
  });
  vi.stubGlobal("fetch", fetcher);
  setNodeScope(pc.device, "alice");
  const request = api.node();
  setNodeScope(pc.device, "bob");
  await expect(request).rejects.toMatchObject({ status: 409 });
  expect(fetcher).toHaveBeenCalledWith("/api/e2ee?node=pc-test&relay_account=alice", expect.objectContaining({ method: "POST", redirect: "error" }));
  await expect(api.node()).rejects.toThrow(/配对/u);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("returns transcripts from the requested device and project", async () => {
  const detail = { id: "s", messages: [{ role: "user", content: "hello" }] };
  const fetcher = vi.fn(async (_url: string) => new Response(JSON.stringify(detail)));
  vi.stubGlobal("fetch", fetcher);
  setNodeScope("win-testbox");
  expect(await api.session("s", "timeagent-cpp")).toEqual(detail);
  expect(fetcher.mock.calls[0]?.[0]).toBe("/api/sessions/s?project=timeagent-cpp&node=win-testbox");
});
