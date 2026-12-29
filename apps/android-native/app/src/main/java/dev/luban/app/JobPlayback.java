package dev.luban.app;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.LinkedHashMap;
import java.util.Map;

/** Main-thread projection of a job. Never retain views, prompt buttons or permission to send. */
final class JobPlayback {
    final OperationLog operations = new OperationLog();
    final Map<String, String> inputs = new LinkedHashMap<>();
    final ReplyProgress progress;
    String title, instruction, answer = "", failure = "";
    long since;
    int attempt = -1;
    boolean complete;
    String sessionKey, previewKey;

    JobPlayback(String instruction, long now) {
        this.instruction = instruction;
        title = instruction.isEmpty() ? "鲁班" : instruction;
        progress = new ReplyProgress("正在连接电脑…", now);
    }

    ChatReply reply(Ui ui) {
        ChatReply reply = ChatReply.pending(ui, progress);
        reply.update(answer, failure, complete);
        return reply;
    }

    /** A resumed job can reuse its id. A new/evicted buffer cannot extend an old answer. */
    boolean needsReplay(JSONObject job) {
        if (attempt < 0) return false;
        if (attempt != job.optInt("resume_count") || (complete && running(job))) return true;
        if (since == 0) return false;
        if (!job.optBoolean("event_complete", true) || job.optLong("event_next", since) < since) return true;
        JSONArray events = job.optJSONArray("events");
        JSONObject first = events == null ? null : events.optJSONObject(0);
        return first != null && first.has("seq") && first.optLong("seq") != since + 1;
    }

    private static boolean running(JSONObject job) {
        return job.optString("status").matches("queued|pending|working");
    }
}
