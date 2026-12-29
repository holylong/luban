import { afterEach, expect, it, vi } from "vitest";
import { api, setNodeScope } from "./api";

afterEach(() => { setNodeScope(undefined); vi.unstubAllGlobals(); });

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
  const fetcher = vi.fn(async () => Response.json({ id: "old" }));
  vi.stubGlobal("fetch", fetcher);
  setNodeScope("pc", "alice");
  const request = api.node();
  setNodeScope("pc", "bob");
  expect(fetcher).toHaveBeenCalledWith("/api/node?node=pc&relay_account=alice", expect.objectContaining({ redirect: "error" }));
  await expect(request).rejects.toMatchObject({ status: 409 });
});

it("returns transcripts from the requested device and project", async () => {
  const detail = { id: "s", messages: [{ role: "user", content: "hello" }] };
  const fetcher = vi.fn(async (_url: string) => new Response(JSON.stringify(detail)));
  vi.stubGlobal("fetch", fetcher);
  setNodeScope("win-testbox");
  expect(await api.session("s", "timeagent-cpp")).toEqual(detail);
  expect(fetcher.mock.calls[0]?.[0]).toBe("/api/sessions/s?project=timeagent-cpp&node=win-testbox");
});
