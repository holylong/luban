package dev.luban.app;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Offsets count non-system messages from the beginning, not from the moving tail. */
final class TranscriptPage {
    static final int SIZE = 30;

    static int start(JSONObject detail) {
        JSONObject page = detail.optJSONObject("page");
        return page == null ? 0 : page.optInt("start", 0);
    }

    static String cursor(JSONObject detail) {
        JSONObject page = detail == null ? null : detail.optJSONObject("page");
        return page != null && page.opt("cursor") instanceof String ? page.optString("cursor") : "";
    }

    /** Servers that don't know the cursor, or find an edited/truncated history,
     * return a normal page. Only splice a verified, contiguous tail for this session. */
    static JSONObject refresh(JSONObject previous, JSONObject detail) throws JSONException {
        JSONObject page = detail.optJSONObject("page");
        if (page == null || !page.has("after")) return normalize(detail, -1);
        int after = page.getInt("after"), start = page.getInt("start");
        JSONArray added = detail.getJSONArray("messages");
        if (cursor(previous).isEmpty() || cursor(detail).isEmpty()
                || !previous.getString("id").equals(detail.getString("id"))
                || !previous.getString("project").equals(detail.getString("project"))
                || after != previous.getJSONObject("page").getInt("total")
                || start < start(previous) || start > after || (long) after + added.length() != page.getInt("total")) {
            throw new JSONException("会话增量不匹配，请重新打开");
        }
        JSONArray prior = previous.getJSONArray("messages");
        JSONArray messages = new JSONArray();
        for (int i = start - start(previous); i < prior.length(); i++) messages.put(prior.get(i));
        for (int i = 0; i < added.length(); i++) messages.put(added.get(i));
        detail.put("messages", messages);
        if (added.length() == 0 && !detail.has("edits")) detail.put("edits", previous.optJSONArray("edits"));
        page.remove("after");
        return normalize(detail, -1);
    }

    /** Index of the first new message, or -1 when the visible rows must be replaced.
     * Old servers send a complete page even when only the last turn changed. */
    static int appendFrom(JSONObject previous, JSONObject detail) {
        if (previous == null) return -1;
        JSONObject live = previous.optJSONObject("live");
        if (live != null && live.optBoolean("running")) return -1;
        JSONArray old = previous.optJSONArray("messages"), next = detail.optJSONArray("messages");
        int shift = start(detail) - start(previous);
        if (old == null || next == null || old.length() == 0 || shift < 0 || shift >= old.length()) return -1;
        int overlap = old.length() - shift;
        if (overlap > next.length()) return -1;
        if (!cursor(previous).isEmpty() && cursor(previous).equals(cursor(detail))) return overlap;
        for (int i = 0; i < overlap; i++) {
            Object row = old.opt(i + shift);
            if (row != next.opt(i) && !String.valueOf(row).equals(String.valueOf(next.opt(i)))) return -1;
        }
        return overlap;
    }

    /** A tool-heavy tail may start after the current question. Never count
     * this extra context in page offsets or display the question twice. */
    static JSONObject prompt(JSONObject detail) {
        JSONObject page = detail.optJSONObject("page");
        JSONObject prompt = page == null ? null : page.optJSONObject("prompt");
        return prompt != null && prompt.optInt("index", -1) >= 0 && prompt.optInt("index") < start(detail) ? prompt : null;
    }

    /** Show only the history through this job's user turn. The replay owns its
     * answer. Never append the optimistic turn to the cached message array. */
    static JSONObject baseline(JSONObject detail, String instruction) throws JSONException {
        JSONArray source = detail.optJSONArray("messages");
        JSONArray messages = new JSONArray();
        int boundary = -1;
        JSONObject prompt = prompt(detail);
        boolean outsidePage = prompt != null && !instruction.isEmpty() && instruction.equals(prompt.optString("text"));
        if (source != null && !outsidePage) {
            for (int i = source.length() - 1; i >= 0; i--) {
                JSONObject message = source.optJSONObject(i);
                if (message != null && "user".equals(message.optString("role"))
                        && instruction.equals(message.optString("content"))) { boundary = i; break; }
            }
            for (int i = 0; i < source.length() && (boundary < 0 || i <= boundary); i++) messages.put(source.get(i));
        }
        if (boundary < 0 && !instruction.isEmpty() && !outsidePage) {
            messages.put(new JSONObject().put("role", "user").put("content", instruction));
        }
        return new JSONObject().put("messages", messages).put("page", detail.optJSONObject("page")).put("edits", detail.optJSONArray("edits"));
    }

    static JSONObject normalize(JSONObject detail, int before) throws JSONException {
        JSONArray messages = detail.optJSONArray("messages");
        if (messages == null) throw new JSONException("会话记录格式不正确");
        if (detail.optJSONObject("page") == null) {
            // Older daemons ignore limit/before. Still bound Android view creation.
            JSONArray visible = new JSONArray();
            for (int i = 0; i < messages.length(); i++) {
                JSONObject message = messages.optJSONObject(i);
                if (message != null && !"system".equals(message.optString("role"))) visible.put(message);
            }
            int end = before < 0 ? visible.length() : Math.min(before, visible.length());
            int start = Math.max(0, end - SIZE);
            while (start > 0 && start < end && "tool".equals(visible.getJSONObject(start).optString("role"))) start--;
            messages = new JSONArray();
            for (int i = start; i < end; i++) messages.put(visible.get(i));
            JSONObject page = new JSONObject().put("start", start).put("total", visible.length());
            if (before < 0 && start > 0) {
                for (int i = end - 1; i >= 0; i--) {
                    JSONObject previous = visible.getJSONObject(i);
                    if (!"user".equals(previous.optString("role"))) continue;
                    if (i < start) page.put("prompt", new JSONObject().put("index", i).put("text", previous.optString("content")));
                    break;
                }
            }
            detail.put("messages", messages).put("page", page);
        }
        int total = detail.getJSONObject("page").getInt("total");
        int offset = detail.getJSONObject("page").getInt("start");
        if (offset < 0 || total < 0 || (long) offset + messages.length() != (before < 0 ? total : before)
                || before > total || (before > 0 && messages.length() == 0)) {
            throw new JSONException("会话已变化，请重新打开");
        }
        return detail;
    }
}
