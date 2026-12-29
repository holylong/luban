package dev.luban.app;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.LinkedHashMap;
import java.util.Map;

/** Transient, per-reply activity. A successful poll proves reachability, not progress. */
final class ReplyProgress {
    final ReplyPreview preview = new ReplyPreview();
    private final Map<String, String> tools = new LinkedHashMap<>();
    private long started, lastContact, lastChange, sequence;
    private String status = "", phase, waiting = "", connectionError = "";
    private int round, finishedTools;

    ReplyProgress(String initial, long now) {
        phase = initial;
        started = lastContact = lastChange = now;
    }

    void disconnected(String message) { connectionError = message; }

    /** Job polls are incremental; terminal snapshots repeat a bounded, coalesced replay. */
    void received(JSONObject stream, String prompt, long now, long wallMillis) {
        lastContact = now;
        connectionError = "";
        String next = stream.optString("status", "working");
        boolean first = status.isEmpty();
        double queued = stream.optDouble("queued_at", 0);
        if (first) {
            double origin = queued > 0 ? queued : stream.optDouble("created_at", 0);
            if (origin > 0) started = now - age(origin, wallMillis);
            lastChange = started;
        }
        if (!status.equals(next) || !waiting.equals(prompt)) {
            if (!first) lastChange = now;
            if (next.equals("working") && !status.equals(next)) {
                preview.line(stream.optBoolean("running") ? "已接入终端会话" : "电脑已接手任务");
            }
            phase = "任务执行中";
        }
        status = next;
        waiting = prompt;
        JSONArray events = stream.optJSONArray("events");
        // LiveSessionRegistry advances the last record's seq when it coalesces text.
        // If the previous seq is still present, all later records are new chunks.
        boolean replacingLast = stream.optBoolean("running") && sequence > 0;
        for (int i = 0; events != null && i < events.length(); i++) {
            JSONObject record = events.optJSONObject(i);
            JSONObject event = record == null ? null : record.optJSONObject("event");
            if (event == null) continue;
            long seq = record.optLong("seq", 0);
            if (seq > 0 && seq <= sequence) {
                if (seq == sequence) replacingLast = false;
                continue;
            }
            if (seq > 0) sequence = seq;
            double at = record.optDouble("at", 0);
            if (at > 0 && at < queued) continue; // A resumed job can replay its previous run.
            if (accept(event, replacingLast)) {
                // On reopening use the real age of the replay, then tick with a monotonic clock.
                lastChange = first && at > 0 ? now - age(at, wallMillis) : now;
                started = Math.min(started, lastChange);
            }
            replacingLast = false;
        }
    }

    private static long age(double seconds, long wallMillis) {
        return Math.max(0, wallMillis - (long) (seconds * 1000));
    }

    private boolean accept(JSONObject event, boolean replacingLast) {
        String id = event.optString("callId");
        String kind = event.optString("kind");
        switch (kind) {
            case "model-call":
                tools.clear();
                round = event.optInt("index", 0);
                phase = "等待模型响应";
                preview.line(round > 0 ? "已发起第 " + round + " 轮模型请求" : "已发起模型请求");
                break;
            case "thinking":
            case "delta":
                // A streamed preamble becomes a step description when a tool starts,
                // sometimes within the very same poll. Keep it in the transient tail.
                if (event.opt("text") instanceof String) preview.fragment(kind, event.optString("text"), replacingLast);
                phase = kind.equals("thinking") ? "正在思考" : "正在回复";
                break;
            case "tool-start":
                phase = action(event);
                tools.put(id, phase);
                break;
            case "tool-end":
                String action = tools.remove(id);
                if (action != null) {
                    String name = action.startsWith("正在") ? action.substring(2) : action;
                    if (!event.optBoolean("ok")) preview.line("未成功：" + name);
                    else preview.line(action.startsWith("当前步骤：") ? action : "已" + name);
                }
                if (event.optBoolean("ok")) finishedTools++;
                phase = !tools.isEmpty() ? tools.values().iterator().next()
                        : event.optBoolean("ok") ? "正在整理结果" : "操作未成功，等待下一步";
                break;
            case "input":
                phase = "已收到补充指令";
                preview.line(phase);
                break;
            case "status":
                String text = event.optString("text").trim();
                if (text.equals("Thinking")) phase = "正在思考";
                else if (text.equals("Planning and executing")) phase = "正在规划任务";
                else if (text.equals("Reviewing tool results")) phase = "正在分析操作结果";
                else if (text.startsWith("Compacted ")) phase = "正在整理对话上下文";
                else if (text.startsWith("模型连接暂不可用")) phase = "电脑正在重连模型";
                else if (text.startsWith("模型连接已恢复")) phase = "模型连接已恢复";
                else if (event.optBoolean("progress") && !text.isEmpty()) phase = Ui.ellipsize(text, 66);
                else return false;
                break;
            default: return false;
        }
        return true;
    }

    private static String action(JSONObject event) {
        JSONObject args = event.optJSONObject("args");
        String path = args == null ? "" : args.optString("path").replace('\\', '/');
        String file = Ui.ellipsize(path.substring(path.lastIndexOf('/') + 1), 36);
        String target = file.isEmpty() ? "文件" : " " + file;
        switch (event.optString("name")) {
            case "read_file": return "正在读取" + target;
            case "read_files":
                JSONArray files = args == null ? null : args.optJSONArray("files");
                return files == null || files.length() == 0 ? "正在阅读文件" : "正在阅读 " + files.length() + " 个文件";
            case "list_dir": return "正在查看目录";
            case "glob_files": case "grep_files": case "code_intelligence": return "正在检索项目";
            case "write_file": case "edit_file": return "正在修改" + target;
            case "apply_patch": return "正在应用文件改动";
            case "bash": return "正在执行命令";
            case "get_background_task": return "正在检查后台任务";
            case "web_fetch": return "正在读取网页";
            case "render_html": return "正在检查页面";
            case "git_context": return "正在检查代码改动";
            case "update_plan":
                JSONArray plan = args == null ? null : args.optJSONArray("plan");
                for (int i = 0; plan != null && i < plan.length(); i++) {
                    JSONObject item = plan.optJSONObject(i);
                    if (item != null && "in_progress".equals(item.optString("status"))) {
                        return "当前步骤：" + Ui.ellipsize(item.optString("step"), 54);
                    }
                }
                return "正在更新计划";
            default: return "正在使用工具";
        }
    }

    boolean delayed(long now) {
        return !connectionError.isEmpty() || now - lastContact >= 10_000
                || (waiting.isEmpty() && now - lastChange >= 15_000);
    }

    boolean spinning(long now) { return waiting.isEmpty() && !delayed(now); }

    boolean showPreview(long now, boolean hasBody) {
        return !hasBody && status.equals("working") && spinning(now) && !preview.empty();
    }

    String label(long now, boolean hasBody) {
        if (!connectionError.isEmpty()) return connectionError;
        if (now - lastContact >= 10_000) return status.isEmpty() ? "仍在等待电脑确认" : "电脑响应较慢，暂时无法确认进度";
        if (!waiting.isEmpty()) return waiting;
        if (delayed(now)) return "电脑在线，暂未收到新进展";
        if (hasBody) return "";
        if (status.equals("queued")) return "正在排队";
        if (status.equals("pending")) return "等待电脑接手任务";
        if (tools.size() > 1) return phase + " · " + tools.size() + " 项并行";
        if (finishedTools > 0) return phase + " · 已完成 " + finishedTools + " 项操作";
        return phase + (round > 1 ? " · 第 " + round + " 轮" : "");
    }

    String clock(long now) {
        String elapsed = "已用 " + duration(now - started);
        if (status.isEmpty() || !waiting.isEmpty()) return elapsed;
        long gap = now - lastChange;
        if (gap >= 15_000) return elapsed + " · " + duration(gap) + " 未更新";
        if (sequence == 0) return elapsed;
        return elapsed + (gap < 3000 ? " · 刚刚更新" : " · " + duration(gap) + "前更新");
    }

    private static String duration(long millis) {
        long seconds = Math.max(0, millis / 1000);
        return (seconds >= 60 ? seconds / 60 + " 分 " : "") + seconds % 60 + " 秒";
    }
}
