package dev.luban.app;

import static org.junit.Assert.*;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class ReplyProgressTest {
    private final ReplyProgress progress = new ReplyProgress("正在发送…", 0);

    private JSONObject event(int seq, String kind) throws Exception {
        return new JSONObject().put("seq", seq).put("event", new JSONObject().put("kind", kind));
    }

    private JSONObject stream(JSONObject... records) throws Exception {
        JSONArray events = new JSONArray();
        for (JSONObject record : records) events.put(record);
        return new JSONObject().put("status", "working").put("events", events);
    }

    private JSONObject fragment(int seq, String text) throws Exception {
        JSONObject record = event(seq, "thinking");
        record.getJSONObject("event").put("text", text);
        return record;
    }

    private String finishPreview() {
        progress.preview.catchUp();
        return progress.preview.advance();
    }

    @Test public void onePollRevealsManyFramesButAnIdlePollDoesNotReplayThem() throws Exception {
        JSONObject a = fragment(1, "目录包含 src/ 和 apps/。\n"), b = fragment(2, "启动命令在 package.json 中。");
        progress.received(stream(a, b), "", 100, 0);
        assertTrue(progress.showPreview(100, false));
        String previous = "";
        int frames = 0;
        while (progress.preview.pending()) {
            String frame = progress.preview.advance();
            assertTrue(frame.startsWith(previous));
            if (!frame.equals(previous)) frames++;
            previous = frame;
        }
        assertTrue(frames >= 5);
        assertTrue(previous.endsWith("目录包含 src/ 和 apps/。\n启动命令在 package.json 中。"));
        progress.received(stream(a, b), "", 4100, 0);
        assertFalse(progress.preview.pending());
        assertEquals(previous, progress.preview.advance());
        assertTrue(progress.clock(4100).contains("4 秒前更新"));
        progress.received(stream(), "", 15100, 0);
        assertFalse(progress.showPreview(15100, false));
        assertTrue(progress.label(15100, false).contains("暂未收到新进展"));
    }

    @Test public void terminalCoalescingExtendsTheLastChunkWithoutDuplicatingItsPrefix() throws Exception {
        JSONObject first = fragment(1, "目录："), longer = fragment(4, "目录：src/");
        progress.received(stream(first).put("running", true), "", 100, 0);
        String prefix = finishPreview();
        progress.received(stream(longer).put("running", true), "", 200, 0);
        assertEquals(prefix + "src/", finishPreview());
        JSONObject next = fragment(5, "，apps/");
        progress.received(stream(longer, next).put("running", true), "", 300, 0);
        assertEquals(prefix + "src/，apps/", finishPreview());
        progress.received(stream(longer, fragment(6, "，apps/。")).put("running", true), "", 400, 0);
        assertEquals(prefix + "src/，apps/。", finishPreview());
    }

    @Test public void oneBatchKeepsNarrationAndFinishedWorkButNotCommandOrOutput() throws Exception {
        JSONObject note = event(1, "delta"), start = event(2, "tool-start"), end = event(3, "tool-end");
        note.getJSONObject("event").put("text", "接下来检查入口。");
        start.getJSONObject("event").put("name", "bash").put("callId", "a")
                .put("args", new JSONObject().put("command", "private command"));
        end.getJSONObject("event").put("ok", true).put("callId", "a").put("preview", "private output");
        progress.received(stream(note, start, end, event(4, "model-call")), "", 100, 0);
        String text = finishPreview();
        assertTrue(text.contains("接下来检查入口。\n已执行命令"));
        assertFalse(text.contains("private"));
        assertTrue(progress.showPreview(100, false));
        assertFalse(progress.showPreview(100, true));
        progress.received(stream(), "等待授权", 200, 0);
        assertFalse(progress.showPreview(200, false));
        progress.received(stream(), "等待回答", 300, 0);
        assertFalse(progress.showPreview(300, false));
        progress.received(stream(), "", 400, 0);
        progress.disconnected("连接中断");
        assertFalse(progress.showPreview(401, false));
    }

    @Test public void largeReplaysStayBoundedAndNeverSplitEmoji() {
        ReplyPreview tail = new ReplyPreview();
        tail.fragment("thinking", "已省略" + "📁".repeat(20000) + "目录。", false);
        for (int i = 0; i < 2000; i++) tail.fragment("thinking", "📁", false);
        int steps = 0;
        String frame = "";
        while (tail.pending()) {
            frame = tail.advance();
            assertTrue(++steps < 25);
            assertTrue(frame.length() <= 384);
            assertFalse(Character.isLowSurrogate(frame.charAt(0)));
            assertFalse(Character.isHighSurrogate(frame.charAt(frame.length() - 1)));
        }
        assertTrue(frame.endsWith("📁"));
        assertFalse(frame.contains("已省略"));
    }

    @Test public void queueAndApprovalDoNotPretendToBeThinking() throws Exception {
        assertEquals("正在发送…", progress.label(0, false));
        progress.received(stream().put("status", "queued"), "", 500, 0);
        assertEquals("正在排队", progress.label(500, false));
        JSONObject call = event(1, "model-call");
        call.getJSONObject("event").put("index", 3);
        progress.received(stream(call), "", 3000, 0);
        assertEquals("等待模型响应 · 第 3 轮", progress.label(3000, false));
        progress.received(stream(), "等待授权", 4200, 0);
        progress.received(stream(), "等待授权", 42000, 0);
        assertFalse(progress.spinning(42000));
        assertEquals("等待授权", progress.label(42000, true));
        progress.received(stream(), "等待回答", 43000, 0);
        assertEquals("等待回答", progress.label(43000, false));
        progress.received(stream(), "", 44000, 0);
        assertTrue(progress.spinning(44000));
    }

    @Test public void spinnerIsNotAHeartbeatAndReplayIsNotNewWork() throws Exception {
        JSONObject thought = event(1, "thinking");
        thought.getJSONObject("event").put("text", "private fragment");
        progress.received(stream(thought), "", 0, 0);
        assertEquals("正在思考", progress.label(1000, false));
        assertEquals("已用 1 秒 · 刚刚更新", progress.clock(1000));
        progress.received(stream(thought), "", 14000, 0);
        progress.received(stream(), "", 15000, 0);
        assertFalse(progress.spinning(15000));
        assertTrue(progress.label(15000, false).contains("暂未收到新进展"));
        assertTrue(progress.clock(15000).contains("15 秒 未更新"));
        assertTrue(progress.label(25000, false).contains("响应较慢"));
        progress.disconnected("连接中断");
        assertEquals("连接中断", progress.label(26000, true));
        progress.received(stream(), "", 27000, 0);
        assertFalse(progress.spinning(27000));
        progress.received(stream(event(2, "delta")), "", 28000, 0);
        assertTrue(progress.spinning(28000));
        assertEquals("", progress.label(28000, true));
        progress.received(stream(), "", 46000, 0);
        assertFalse(progress.label(46000, true).isEmpty());
    }

    @Test public void parallelCallsEndOutOfOrderWithoutPrintingCommandsOrPaths() throws Exception {
        JSONObject read = event(1, "tool-start"), shell = event(2, "tool-start");
        read.getJSONObject("event").put("name", "read_file").put("callId", "a")
                .put("args", new JSONObject().put("path", "/private/config.json"));
        shell.getJSONObject("event").put("name", "bash").put("callId", "b")
                .put("args", new JSONObject().put("command", "private command"));
        progress.received(stream(read, shell), "", 2000, 0);
        assertEquals("正在执行命令 · 2 项并行", progress.label(2000, false));
        JSONObject end = event(3, "tool-end");
        end.getJSONObject("event").put("callId", "b").put("ok", true).put("preview", "private output");
        progress.received(stream(end), "", 3000, 0);
        assertEquals("正在读取 config.json · 已完成 1 项操作", progress.label(3000, false));
        JSONObject review = event(4, "status");
        review.getJSONObject("event").put("progress", true).put("text", "Reviewing tool results");
        progress.received(stream(review), "", 4000, 0);
        assertEquals("正在分析操作结果 · 已完成 1 项操作", progress.label(4000, false));
    }

    @Test public void reopeningAndResumingUseRealTimestampsNotAnInventedPercentage() throws Exception {
        JSONObject old = event(1, "thinking").put("at", 100);
        JSONObject current = event(2, "model-call").put("at", 198);
        progress.received(stream(old, current).put("created_at", 90).put("queued_at", 190), "", 70000, 220000);
        assertEquals("已用 30 秒 · 22 秒 未更新", progress.clock(70000));
        assertTrue(progress.delayed(70000));
        progress.received(stream(event(3, "thinking")), "", 71000, 221000);
        assertFalse(progress.delayed(71000));
        assertEquals("正在思考", progress.label(71000, false));
    }

    @Test public void terminalReplayReplacesRatherThanAppendsGrowingDeltas() throws Exception {
        OperationLog log = new OperationLog();
        log.history(new JSONObject().put("messages", new JSONArray().put(new JSONObject().put("role", "tool").put("content", "saved"))), false);
        log.accept(new JSONObject().put("kind", "delta").put("text", "第一"));
        log.accept(new JSONObject().put("kind", "thinking").put("text", "private"));
        log.resetReplay();
        log.accept(new JSONObject().put("kind", "delta").put("text", "第一句"));
        assertEquals("第一句", log.answer());
        assertEquals(1, log.size());
        assertEquals("saved", log.get(0).detail.toString());
    }
}
