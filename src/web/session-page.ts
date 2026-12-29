import { createHash } from "node:crypto";
import type { SessionRecord } from "../core/types.js";

/** Restart uses absolute message indices, including hidden system/tool-call
 * rows. Keep the slots but not the harness, reasoning or raw tool arguments. */
export function workbenchSession(session: SessionRecord) {
  const { id, title, project, workspace, model, mode, updatedAt, createdAt, edits } = session;
  const messages = session.messages.map(message => {
    const { role, name, content, tool_calls, images, tool_call_id, editPreview } = message;
    if (role === "system") return { role, content: "" };
    if (tool_calls?.length) return { role, content: "", tool_calls: tool_calls.map(call => ({
      id: call.id, type: call.type, function: { name: call.function.name, arguments: "" },
    })) };
    return { role, name, tool_call_id, editPreview, content: transcriptText(content), images: images?.map(({ path }) => ({ path })) };
  });
  return { id, title, project, workspace, model, mode, webMode: session.webMode, preset: session.preset, updatedAt, createdAt, messages, edits };
}

/** Offset from the beginning (exclusive end), unaffected by new turns being appended.
 * Keep a batch of tool calls and its results together even across a page boundary. */
export function sessionPage(session: SessionRecord, limit: number, before?: number, cursor?: string | null) {
  const source = session.messages.filter(message => message.role !== "system");
  const total = source.length;
  const page = windowAt(session, source, limit, Math.min(before ?? total, total), before === undefined);
  if (before !== undefined) return page;

  // A timestamp or message count alone cannot detect an edited/restarted turn.
  // Validate the bounded window the phone saw, not the whole conversation.
  const revision = (value: typeof page) => value.page.total + "." + createHash("sha256")
    .update(JSON.stringify([session.id, session.project, value.page, value.messages, value.edits])).digest("base64url");
  const next = revision(page);
  const after = cursor && /^\d{1,10}\.[\w-]{43}$/u.test(cursor) ? Number(cursor.split(".")[0]) : -1;
  if (after >= page.page.start && after <= total &&
    cursor === (after === total ? next : revision(windowAt(session, source, limit, after, true)))) {
    // Always return current metadata and live state, including transitions to idle.
    return { ...page, messages: page.messages.slice(after - page.page.start), edits: after === total ? undefined : page.edits,
      page: { ...page.page, cursor: next, after } };
  }
  return { ...page, page: { ...page.page, cursor: next } };
}

function windowAt(session: SessionRecord, source: SessionRecord["messages"], limit: number, end: number, tail: boolean) {
  const total = tail ? end : source.length;
  let start = Math.max(0, end - Math.min(100, limit));
  while (start > 0 && source[start]?.role === "tool") start--;
  // No inputs, hidden reasoning or unrelated edit previews from other pages.
  const messages = source.slice(start, end).map(({ role, content, name, tool_calls, tool_call_id, editPreview }) => ({
    role, name, tool_calls, tool_call_id, editPreview, content: transcriptText(content),
  }));
  const calls = new Set(messages.flatMap(message => message.tool_calls?.map(call => call.id) ?? []));
  const { id, title, project, workspace, model, mode, updatedAt, createdAt } = session;
  // A long run can fill the whole phone page with tools. Carry the latest
  // question separately, without changing offsets or loading the whole run.
  let index = -1;
  if (tail && !messages.some(message => message.role === "user")) {
    index = start - 1;
    while (index >= 0 && source[index]!.role !== "user") index--;
  }
  const prompt = index >= 0 ? { index, text: transcriptText(source[index]!.content) } : undefined;
  return { id, title, project, workspace, model, mode, updatedAt, createdAt, messages,
    page: { start, total, prompt }, edits: session.edits?.filter(edit => calls.has(edit.id)) };
}

export function transcriptText(value: string | null): string {
  const content = value ?? "";
  return content.length > 20_000 ? `${content.slice(0, 20_000)}\n… (${content.length - 20_000} more characters)` : content;
}
