import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { SessionStore } from "./core/session-store.js";

it("continues the Desktop transcript with --resume for both -p and stdin, scoped to its workspace", async () => {
  const home = await mkdtemp(join(tmpdir(), "luban-cli-resume-"));
  const workspace = join(home, "project"), other = join(home, "other", "project");
  const store = new SessionStore(home);
  const requests: string[][] = [];
  const tools: string[][] = [];
  const server = createServer(async (req, res) => {
    if (!req.url?.endsWith("/chat/completions")) { res.writeHead(404).end(); return; }
    let body = "";
    for await (const chunk of req.setEncoding("utf8")) body += chunk;
    const input = JSON.parse(body);
    requests.push(input.messages.filter((m: { role: string }) => m.role !== "system").map((m: { content: string }) => m.content));
    tools.push((input.tools ?? []).map((t: { function: { name: string } }) => t.function.name));
    const chunk = { choices: [{ index: 0, delta: { role: "assistant", content: `answer ${requests.length}` }, finish_reason: "stop" }] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  try {
    await mkdir(workspace);
    await mkdir(other, { recursive: true });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing model address");
    await writeFile(join(home, "config.json"), JSON.stringify({ model: { active: "local/test" },
      providers: { local: { base_url: `http://127.0.0.1:${address.port}/v1`, models: ["test"] } } }));
    const run = (folder: string, args: string[], stdin = "") => {
      const result = promisify(execFile)(process.execPath, ["--import", "tsx", "src/cli.tsx", folder, "--no-mesh", ...args], {
        timeout: 15_000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
          LUBAN_HOME: home, LUBAN_NO_DAEMON: "1", LUBAN_UPDATES: "off", LUBAN_USAGE_STATS: "off" },
      });
      result.child.stdin?.end(stdin);
      return result;
    };
    const session = store.create("project", workspace, "agent", "local/test", [
      { role: "user", content: "Desktop question" }, { role: "assistant", content: "Desktop answer" },
    ]);
    session.webMode = "read";
    await store.save(session);
    await expect(run(other, ["--resume", session.id, "-p", "wrong workspace"])).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("Session not found") });
    await run(workspace, ["--resume", session.id, "-p", "CLI question"]);
    await run(workspace, ["--resume"], "piped question\n");
    const first = ["Desktop question", "Desktop answer", "CLI question"];
    const second = [...first, "answer 1", "piped question"];
    expect(requests).toEqual([first, second]);
    expect(tools.flat()).not.toContain("write_file");
    const saved = await store.load(session.id, "project", workspace);
    expect(saved?.messages.map(m => m.content)).toEqual([...second, "answer 2"]);
    expect((await store.listSummaries("project")).map(row => row.id)).toEqual([session.id]);
  } finally {
    server.close();
    await rm(home, { recursive: true, force: true });
  }
}, 45_000);
