package dev.luban.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertSame;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class OperationLogTest {
    private final OperationLog log = new OperationLog();

    private JSONObject event(String kind, String text) throws org.json.JSONException {
        return new JSONObject().put("kind", kind).put("text", text);
    }

    @Test public void streamingPreambleMovesToLogOnlyOnceAToolStarts() throws Exception {
        log.accept(event("thinking", "片段一"));
        log.accept(event("thinking", "片段二"));
        log.accept(event("status", "不要重复").put("progress", true));
        log.accept(event("delta", "先检查"));
        assertEquals("先检查", log.answer());
        assertEquals(1, log.size());
        assertEquals("片段一片段二", log.get(0).detail.toString());
        log.accept(event("tool-start", "").put("name", "bash").put("callId", "a")
                .put("args", new JSONObject().put("command", "npm test")));
        log.accept(event("tool-start", "").put("name", "edit_file").put("callId", "b")
                .put("args", new JSONObject().put("path", "a.ts").put("new_text", "large file")));
        assertEquals("", log.answer());
        assertEquals("先检查", log.get(1).detail.toString());
        log.accept(event("tool-end", "").put("ok", true).put("callId", "b").put("editPreview", "1 -old\n1 +new"));
        log.accept(event("tool-end", "").put("ok", false).put("callId", "a").put("preview", "failed"));
        assertEquals(4, log.size());
        assertEquals("失败", log.get(2).state);
        assertEquals("npm test\n\nfailed", log.get(2).detail.toString());
        assertEquals("完成", log.get(3).state);
        assertEquals("a.ts\n\n1 -old\n1 +new", log.get(3).detail.toString());
        log.accept(event("delta", "测试"));
        log.accept(event("delta", "结果"));
        log.accept(event("error", "连接异常"));
        assertEquals("测试结果", log.answer());
        assertEquals("连接异常", log.error());
    }

    @Test public void savedEditsAndEarlierPagesNeverDisplaceALiveRecord() throws Exception {
        log.accept(event("tool-end", "").put("name", "read_file").put("preview", "truncated replay"));
        OperationLog.Entry live = log.get(0);
        JSONArray calls = new JSONArray().put(new JSONObject().put("id", "edit").put("function",
                new JSONObject().put("name", "edit_file").put("arguments", "{\"path\":\"file.ts\"}")));
        JSONArray messages = new JSONArray()
                .put(new JSONObject().put("role", "system").put("content", "private"))
                .put(new JSONObject().put("role", "user").put("content", "question"))
                .put(new JSONObject().put("role", "assistant").put("tool_calls", calls).put("content", "step"))
                .put(new JSONObject().put("role", "tool").put("tool_call_id", "edit").put("content", "fallback"))
                .put(new JSONObject().put("role", "assistant").put("content", "answer"));
        JSONObject page = new JSONObject().put("messages", messages).put("edits", new JSONArray()
                .put(new JSONObject().put("id", "edit").put("preview", "Edited file.ts (+1 -1)\n1 -old\n1 +new")));
        log.history(page, false);
        log.history(page, false);
        log.history(new JSONObject().put("messages", new JSONArray().put(new JSONObject()
                .put("role", "tool").put("content", "older"))), true);
        assertEquals(4, log.size());
        assertEquals("older", log.get(0).detail.toString());
        assertEquals("step", log.get(1).detail.toString());
        assertEquals("file.ts\n\nEdited file.ts (+1 -1)\n1 -old\n1 +new", log.get(2).detail.toString());
        assertSame(live, log.get(3));
        assertEquals("truncated replay", live.detail.toString());
        assertEquals("", log.answer());
    }
}
