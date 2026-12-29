package dev.luban.app;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** The chat displays only answers. Keep the underlying calls, output and edits
 * separate so opening a long log never adds views to the conversation. */
final class OperationLog {
    static final class Entry {
        final String title;
        final StringBuilder detail = new StringBuilder();
        String state = "";

        Entry(String title, String text) {
            this.title = title;
            detail.append(text);
        }

        void finish(String status, String output) {
            state = status;
            if (output.isEmpty()) return;
            if (detail.length() > 0) detail.append("\n\n");
            detail.append(output);
        }
    }

    private final List<Entry> saved = new ArrayList<>();
    private final List<Entry> live = new ArrayList<>();
    private final Map<String, Entry> pending = new HashMap<>();
    private final StringBuilder answer = new StringBuilder();
    private Entry thought;
    private String error = "";

    boolean hasReplay() { return !live.isEmpty(); }
    int size() { return saved.size() + live.size(); }
    Entry get(int index) { return index < saved.size() ? saved.get(index) : live.get(index - saved.size()); }
    String answer() { return answer.toString(); }
    String error() { return error; }

    static boolean hasCalls(JSONObject message) {
        JSONArray calls = message.optJSONArray("tool_calls");
        return calls != null && calls.length() > 0;
    }

    private static String value(JSONObject object, String key) {
        return object.isNull(key) ? "" : object.optString(key);
    }

    private static String arguments(JSONObject args) {
        if (args == null) return "";
        // File contents already have a line-numbered preview. Don't duplicate
        // them or print the full JSON wrapper in front of the change.
        if (args.has("command")) return value(args, "command");
        if (args.has("path")) return value(args, "path");
        JSONArray plan = args.optJSONArray("plan");
        if (plan == null) return args.length() == 0 ? "" : args.toString();
        StringBuilder text = new StringBuilder();
        for (int i = 0; i < plan.length(); i++) {
            JSONObject step = plan.optJSONObject(i);
            if (step == null) continue;
            String state = step.optString("status");
            if (text.length() > 0) text.append('\n');
            text.append("completed".equals(state) ? "✓ " : "in_progress".equals(state) ? "▶ " : "○ ")
                    .append(step.optString("step"));
        }
        return text.toString();
    }

    /** A paged response never splits a tool call from its results. Pair parallel
     * calls by id, not output order. A baseline refresh preserves the live log. */
    void history(JSONObject page, boolean prepend) {
        if (!prepend) saved.clear();
        JSONArray messages = page.optJSONArray("messages");
        if (messages == null) return;
        List<Entry> rows = new ArrayList<>();
        Map<String, Entry> calls = new HashMap<>();
        Map<String, String> previews = new HashMap<>();
        JSONArray edits = page.optJSONArray("edits");
        for (int i = 0; edits != null && i < edits.length(); i++) {
            JSONObject edit = edits.optJSONObject(i);
            if (edit != null) previews.put(edit.optString("id"), value(edit, "preview"));
        }
        for (int i = 0; i < messages.length(); i++) {
            JSONObject message = messages.optJSONObject(i);
            if (message == null) continue;
            String role = message.optString("role");
            if ("assistant".equals(role) && hasCalls(message)) {
                String text = value(message, "content");
                if (!text.trim().isEmpty()) rows.add(new Entry("步骤说明", text));
                JSONArray tools = message.optJSONArray("tool_calls");
                for (int j = 0; j < tools.length(); j++) {
                    JSONObject call = tools.optJSONObject(j);
                    JSONObject fn = call == null ? null : call.optJSONObject("function");
                    if (fn == null) continue;
                    String args = value(fn, "arguments");
                    try { args = arguments(new JSONObject(args)); }
                    catch (org.json.JSONException ignored) { /* Older calls may store plain text. */ }
                    Entry entry = new Entry(fn.optString("name", "工具"), args);
                    rows.add(entry);
                    calls.put(call.optString("id"), entry);
                }
            } else if ("tool".equals(role)) {
                String id = message.optString("tool_call_id");
                Entry entry = calls.remove(id);
                if (entry == null) {
                    entry = new Entry(message.optString("name", "工具输出"), "");
                    rows.add(entry);
                }
                String preview = value(message, "editPreview");
                if (preview.isEmpty()) preview = previews.getOrDefault(id, "");
                entry.finish("", preview.isEmpty() ? value(message, "content") : preview);
            }
        }
        saved.addAll(0, rows);
    }

    /** Terminal snapshots replace the whole replay, including coalesced deltas. */
    void resetReplay() {
        live.clear();
        pending.clear();
        answer.setLength(0);
        thought = null;
        error = "";
    }

    /** Project one incremental job event. A streamed preamble is narration only
     * once a tool starts; an ordinary answer stays visible as it streams. */
    void accept(JSONObject event) {
        String kind = event.optString("kind");
        String text = value(event, "text");
        if (!"thinking".equals(kind)) thought = null;
        switch (kind) {
            case "delta": answer.append(text); break;
            case "error": error = text; break;
            case "thinking":
                if (thought == null) {
                    thought = new Entry("思考过程", "");
                    live.add(thought);
                }
                thought.detail.append(text);
                break;
            case "status":
                if (!event.optBoolean("progress") && !text.trim().isEmpty()) live.add(new Entry("进度", text));
                break;
            case "tool-start": {
                if (answer.length() > 0) {
                    live.add(new Entry("步骤说明", answer.toString()));
                    answer.setLength(0);
                }
                String args = arguments(event.optJSONObject("args"));
                Entry call = new Entry(event.optString("name", "工具"), args.isEmpty() ? value(event, "summary") : args);
                call.state = "执行中";
                pending.put(event.optString("callId"), call);
                live.add(call);
                break;
            }
            case "tool-end": {
                Entry call = pending.remove(event.optString("callId"));
                // A bounded replay can begin with an end event.
                if (call == null) {
                    call = new Entry(event.optString("name", "工具输出"), "");
                    live.add(call);
                }
                String edit = value(event, "editPreview");
                call.finish(event.optBoolean("ok") ? "完成" : "失败", edit.isEmpty() ? value(event, "preview") : edit);
                break;
            }
        }
    }
}
