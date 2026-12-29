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
export function sessionPage(session: SessionRecord, limit: number, before?: number) {
  const source = session.messages.filter(message => message.role !== "system");
  const total = source.length;
  const end = Math.min(before ?? total, total);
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
  if (before === undefined && !messages.some(message => message.role === "user")) {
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
