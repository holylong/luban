package dev.luban.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;

public class TranscriptPageTest {
    private JSONObject legacy() throws JSONException {
        JSONArray messages = new JSONArray();
        messages.put(new JSONObject().put("role", "system"));
        messages.put(new JSONObject().put("role", "user"));
        messages.put(new JSONObject().put("role", "assistant"));
        messages.put(new JSONObject().put("role", "tool"));
        for (int i = 0; i < 29; i++) messages.put(new JSONObject().put("role", "assistant"));
        return new JSONObject().put("messages", messages);
    }

    @Test public void legacyPagesPreserveToolGroupsAndUseVisibleOffsets() throws Exception {
        JSONObject tail = TranscriptPage.normalize(legacy(), -1);
        assertEquals(1, TranscriptPage.start(tail));
        assertEquals(32, tail.getJSONObject("page").getInt("total"));
        assertEquals(31, tail.getJSONArray("messages").length());
        assertEquals("assistant", tail.getJSONArray("messages").getJSONObject(0).getString("role"));
        JSONObject previous = TranscriptPage.normalize(legacy(), TranscriptPage.start(tail));
        assertEquals(0, TranscriptPage.start(previous));
        assertEquals(1, previous.getJSONArray("messages").length());
        assertEquals("user", previous.getJSONArray("messages").getJSONObject(0).getString("role"));
    }

    @Test public void replaySeparatesTheCurrentAnswerWithoutChangingCachedMessages() throws Exception {
        JSONArray messages = new JSONArray().put(new JSONObject().put("role", "user").put("content", "go"))
                .put(new JSONObject().put("role", "assistant").put("content", "answer"));
        JSONObject detail = new JSONObject().put("messages", messages).put("page", new JSONObject().put("start", 12));
        JSONObject replay = TranscriptPage.baseline(detail, "go");
        assertEquals(1, replay.getJSONArray("messages").length());
        assertEquals(12, TranscriptPage.start(replay));
        assertEquals(3, TranscriptPage.baseline(detail, "next").getJSONArray("messages").length());
        assertEquals(2, messages.length());
    }

    @Test public void toolOnlyTailPinsTheQuestionOutsideOffsetsAndDoesNotReplayItTwice() throws Exception {
        JSONObject record = legacy();
        record.getJSONArray("messages").getJSONObject(1).put("content", "修复构建");
        JSONObject tail = TranscriptPage.normalize(record, -1);
        assertEquals(0, TranscriptPage.prompt(tail).getInt("index"));
        JSONObject baseline = TranscriptPage.baseline(tail, "修复构建");
        assertEquals("修复构建", TranscriptPage.prompt(baseline).getString("text"));
        assertEquals(0, baseline.getJSONArray("messages").length());
        assertEquals(31, tail.getJSONArray("messages").length());
        assertEquals(32, TranscriptPage.baseline(tail, "下一轮").getJSONArray("messages").length());
        org.junit.Assert.assertNull(TranscriptPage.prompt(TranscriptPage.normalize(legacy(), 1)));
        tail.getJSONObject("page").put("start", 0);
        org.junit.Assert.assertNull(TranscriptPage.prompt(tail));
    }

    @Test public void appendDoesNotShiftAPageButTruncationAndGapsFailClosed() throws Exception {
        JSONObject page = new JSONObject().put("messages", new JSONArray().put(new JSONObject().put("role", "user")))
                .put("page", new JSONObject().put("start", 10).put("total", 55));
        assertEquals(10, TranscriptPage.start(TranscriptPage.normalize(page, 11)));
        assertThrows(JSONException.class, () -> TranscriptPage.normalize(page, 12));
        assertThrows(JSONException.class, () -> TranscriptPage.normalize(page, -1));
        assertThrows(JSONException.class, () -> TranscriptPage.normalize(legacy(), 42));
        assertThrows(JSONException.class, () -> TranscriptPage.normalize(new JSONObject(), -1));
    }
}
