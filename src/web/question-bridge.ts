import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { liveSessions } from "../core/live-session.js";
import { decodeFrames, encodeFrame, sendRpc } from "../core/mesh/protocol.js";
import { generateToken, tokenMatches } from "./auth.js";
import { daemonPaths, processAlive } from "./daemon.js";
import type { QuestionBroker, QuestionRequestView } from "./question.js";

// Desktop, terminal and the phone daemon have separate brokers. Advertise only
// a one-question capability, never the Desktop's web token or the prompt/answer.
const directory = (home: string) => join(daemonPaths(home).dir, "questions");
const questionId = /^question-[a-f0-9]{12}$/u;
const loopback = "127.0.0.1";

// The daemon registers real paths; a window can open the same directory via
// a symlink (including /var vs /private/var on macOS).
function workspaceRoot(path: string): string {
  try { return realpathSync.native(path); } catch { return resolve(path); }
}

function withSession(home: string, view: QuestionRequestView) {
  const run = liveSessions.runningSummary(home).find(item => (item.jobId ?? item.id) === view.job_id);
  const question = run ? { ...view, session_id: run.id, project_id: run.project } : view;
  // Only for local RPC: unrelated folders can have the same project name,
  // and a terminal's own question (no job) is not a phone task.
  return { question, jobWorkspace: run?.jobId ? workspaceRoot(run.workspace) : undefined };
}

type QuestionAudience = "all" | "computer";
export function publishQuestions(home: string, broker: QuestionBroker, scope: QuestionAudience | ((jobId: string) => QuestionAudience) = "all"): () => void {
  const active = new Set<() => void>();
  const detach = broker.onOpen((view, closed) => {
    const audience = typeof scope === "function" ? scope(view.job_id) : scope;
    const { question, jobWorkspace } = withSession(home, view);
    if (!question.session_id || !question.project_id || (audience === "computer" && !jobWorkspace)) return;
    const key = generateToken();
    const path = join(directory(home), view.id);
    const server = createServer(socket => {
      socket.on("error", () => socket.destroy());
      socket.setTimeout(2000, () => socket.destroy());
      let bytes: Buffer = Buffer.alloc(0);
      socket.on("data", chunk => {
        // One bounded request per connection, with room for escaped UTF-16.
        if (bytes.length + chunk.length > 16_384) return socket.destroy();
        bytes = Buffer.concat([bytes, chunk]);
        try {
          const request = decodeFrames(bytes).messages[0];
          if (!request) return;
          socket.pause();
          if (!active.has(close) || request.id !== view.id || typeof request.key !== "string" || !tokenMatches(key, request.key)) {
            return socket.destroy();
          }
          // Enforce scope on both reads and answers. LAN and explicit relay
          // jobs must not be forwarded again by a different phone backend.
          if ((audience === "computer" || request.workspace !== undefined) && request.workspace !== jobWorkspace) {
            socket.end(encodeFrame({ ok: false }));
          } else if (request.answer === undefined) socket.end(encodeFrame({ question, jobWorkspace }));
          else socket.end(encodeFrame({ ok: typeof request.answer === "string" && broker.answer(view.id, request.answer) }));
        } catch { socket.destroy(); }
      });
    });
    let advertised = false;
    function close(): void {
      if (!active.delete(close)) return;
      server.close();
      if (advertised) {
        try { rmSync(path, { force: true }); } catch { /* The endpoint is already closed. */ }
      }
    }
    active.add(close);
    void closed.then(close, close);
    server.on("error", close);
    server.unref();
    server.listen(0, loopback, () => {
      // A local answer or cancellation can beat the asynchronous bind.
      if (!active.has(close)) { server.close(); return; }
      const address = server.address();
      if (!address || typeof address === "string") return close();
      try {
        mkdirSync(directory(home), { recursive: true, mode: 0o700 });
        writeFileSync(path, JSON.stringify({ pid: process.pid, port: address.port, key }), { flag: "wx", mode: 0o600 });
        advertised = true;
      } catch { close(); } // Sharing is optional; never break the local dialog.
    });
  });
  return () => { detach(); for (const close of active) close(); };
}

async function contact(home: string, id: string, workspace?: string, answer?: string) {
  if (!questionId.test(id)) return;
  const path = join(directory(home), id);
  const data = await readFile(path, "utf8").catch(() => undefined);
  if (!data) return;
  const { pid, port, key } = JSON.parse(data);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof key !== "string" || !key) return;
  if (!processAlive(pid)) {
    try { rmSync(path, { force: true }); } catch { /* stale registration */ }
    return;
  }
  try { return await sendRpc(loopback, port, { id, key, workspace, answer }, 1500); }
  catch (error) {
    // A competing answer can close the endpoint between discovery and send.
    // Only a withdrawn registration is a settled prompt, not a transport error.
    const gone = await readFile(path, "utf8").catch((cause: NodeJS.ErrnoException) => {
      if (cause.code !== "ENOENT") throw error;
      return undefined;
    });
    if (gone === undefined) return;
    throw error;
  }
}

/** Computer windows only follow jobs in their directory, even if their job
 * files are in another instance's private store. Phones can follow all runs. */
export async function sharedQuestions(home: string, local: QuestionRequestView[], workspace?: string): Promise<QuestionRequestView[]> {
  const ids = await readdir(directory(home)).catch(() => []);
  if (!ids.length && !local.length) return [];
  const root = workspace === undefined ? undefined : workspaceRoot(workspace);
  const remote = await Promise.all(ids.filter(id => !local.some(item => item.id === id)).map(async id => {
    const reply = await contact(home, id, root).catch(() => undefined);
    if (root && reply?.jobWorkspace !== root) return;
    const question = reply?.question as QuestionRequestView | undefined;
    return question?.id === id ? question : undefined;
  }));
  const own = local.map(item => withSession(home, item)).filter(item => !root || item.jobWorkspace === root);
  return [...own.map(item => item.question), ...remote.filter((item): item is QuestionRequestView => Boolean(item))]
    .sort((a, b) => a.created_at - b.created_at);
}

/** A successful POST means the *owner* accepted it, not merely that it was sent. */
export async function answerSharedQuestion(home: string, id: string, answer: string, workspace?: string): Promise<boolean> {
  const root = workspace === undefined ? undefined : workspaceRoot(workspace);
  // Check older owners before sending them any answer text.
  if (root && (await contact(home, id, root))?.jobWorkspace !== root) return false;
  return (await contact(home, id, root, answer))?.ok === true;
}
