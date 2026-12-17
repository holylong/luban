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

    /** Show only the history through this job's user turn. The replay owns its
     * answer. Never append the optimistic turn to the cached message array. */
    static JSONObject baseline(JSONObject detail, String instruction) throws JSONException {
        JSONArray source = detail.optJSONArray("messages");
        JSONArray messages = new JSONArray();
        int boundary = -1;
        if (source != null) {
            for (int i = source.length() - 1; i >= 0; i--) {
                JSONObject message = source.optJSONObject(i);
                if (message != null && "user".equals(message.optString("role"))
                        && instruction.equals(message.optString("content"))) { boundary = i; break; }
            }
            for (int i = 0; i < source.length() && (boundary < 0 || i <= boundary); i++) messages.put(source.get(i));
        }
        if (boundary < 0 && !instruction.isEmpty()) messages.put(new JSONObject().put("role", "user").put("content", instruction));
        return new JSONObject().put("messages", messages).put("page", detail.optJSONObject("page"));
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
            detail.put("messages", messages).put("page", new JSONObject().put("start", start).put("total", visible.length()));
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
