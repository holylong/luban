// Cache-prefix replay: rebuild the requests luban actually sends for a stored
// session and measure how much of each request is a prefix of the previous one.
// A provider only serves a cache hit on that shared prefix, so this number is
// the ceiling for the real hit rate.
//
//   npx tsx scripts/cache-replay.ts <session.json> [inputBudget] [--turns]
//
// --turns replays the desktop shape: every user turn is a new run (new
// AgentRunner), so the run-local semantic summary is rebuilt from scratch.
import { readFileSync } from "node:fs";
import { clipContextText, compactForRequest, estimateMessagesTokens } from "../src/core/context.js";
import { splitPrompt } from "../src/core/wire.js";
import type { ChatMessage } from "../src/core/types.js";

const file = process.argv[2];
if (!file) {
  console.error("usage: cache-replay.ts <session.json> [budget] [--turns]");
  process.exit(2);
}
const budgetArg = process.argv.slice(3).find(a => /^\d+$/.test(a));
const perTurn = process.argv.includes("--turns");
// --semantic mimics AgentRunner: whenever the drop count advances by 20 the
// summary is rewritten by a model, so its text (unlike the local template) is a
// fresh string and the provider cache stops at the summary.
const semantic = process.argv.includes("--semantic");
const session = JSON.parse(readFileSync(file, "utf8")) as {
  messages: ChatMessage[];
  performance?: { requests?: { purpose?: string; usage?: { input?: number; cached?: number } }[] };
};
const transcript = session.messages ?? [];
const budget = Number(budgetArg ?? 46_000);
const historyLimit = 60;

/** The exact JSON body the OpenAI-compatible clients post (minus max_tokens). */
function wire(messages: ChatMessage[]): string {
  const { head, conversation } = splitPrompt(messages);
  return JSON.stringify({ model: "replay", messages: [{ role: "system", content: head }, ...conversation] });
}
const tokens = (text: string) => Math.ceil(text.length / 3.5);
function sharedPrefix(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return tokens(b.slice(0, i));
}

let previous = "";
let requests = 0;
const shares: number[] = [];
let turnBreak = true;
let semanticSummary = "";
let semanticDropped = 0;
let rewrites = 0;
for (let i = 0; i < transcript.length; i += 1) {
  const message = transcript[i]!;
  if (message.role === "user") {
    turnBreak = true;
    if (perTurn) {
      semanticSummary = "";
      semanticDropped = 0;
    }
  }
  const request = compactForRequest(transcript.slice(0, i + 1), budget, historyLimit);
  const summary = request.messages.find(
    m => m.role === "system" && String(m.content).startsWith("[luban context summary]"),
  );
  if (semantic && summary && request.removed > 0) {
    if (!semanticSummary || request.removed - semanticDropped >= 20) {
      rewrites += 1;
      semanticSummary = `rewrite ${rewrites} of the dropped history`;
      semanticDropped = request.removed;
    }
    summary.content = `[luban context summary]\n${clipContextText(semanticSummary, Math.max(0, String(summary.content).length - 25))}`;
  }
  const body = wire(request.messages);
  const size = tokens(body);
  const reusable = previous ? sharedPrefix(previous, body) : 0;
  // A new desktop turn builds a new semantic summary, so the whole tail after
  // the system/tools head is a fresh string: only the head can be reused.
  const share = previous ? (perTurn && turnBreak ? Math.min(reusable, 0) : reusable) / Math.max(1, size) : 0;
  if (previous) shares.push(share);
  requests += 1;
  turnBreak = false;
  const compacted = estimateMessagesTokens(request.messages) < estimateMessagesTokens(transcript.slice(0, i + 1));
  if (previous) {
    console.log(
      String(i).padStart(3),
      message.role.padEnd(9),
      `${(size / 1000).toFixed(1)}k req`.padStart(11),
      `${((reusable / Math.max(1, size)) * 100).toFixed(0)}% step-prefix`.padStart(18),
      compacted ? "compacted" : "",
    );
  }
  previous = body;
}
const avg = shares.reduce((a, b) => a + b, 0) / Math.max(1, shares.length);
const mean = shares.reduce((a, b) => a + b, 0);
console.log(
  `\nrequests ${requests} · mean shared prefix ${(100 * avg).toFixed(0)}%` +
    ` · reusable tokens ${(mean * budget).toFixed(0)} of ${(shares.length * budget).toFixed(0)} possible`,
);
if (session.performance?.requests?.length) {
  const stored = session.performance.requests;
  const input = stored.reduce((a, q) => a + (q.usage?.input ?? 0), 0);
  const cached = stored.reduce((a, q) => a + (q.usage?.cached ?? 0), 0);
  console.log(`stored provider hit rate: ${((100 * cached) / Math.max(1, input)).toFixed(0)}% (${cached}/${input} tokens, ${stored.length} calls)`);
}
