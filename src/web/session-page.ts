import type { SessionRecord } from "../core/types.js";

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
  return { id, title, project, workspace, model, mode, updatedAt, createdAt, messages,
    page: { start, total }, edits: session.edits?.filter(edit => calls.has(edit.id)) };
}

export function transcriptText(value: string | null): string {
  const content = value ?? "";
  return content.length > 20_000 ? `${content.slice(0, 20_000)}\n… (${content.length - 20_000} more characters)` : content;
}
