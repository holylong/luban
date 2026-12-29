package dev.luban.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public class JobPlaybackTest {
    @Test public void resumesOnlyTheSameAttemptAndAContiguousEventBuffer() throws Exception {
        JobPlayback current = new JobPlayback("question", 10);
        assertFalse(current.needsReplay(new JSONObject("{resume_count:1,events:[{seq:100}]}")));
        current.attempt = 0;
        current.since = 5;
        assertFalse(current.needsReplay(new JSONObject("{event_next:5,events:[]}")));
        assertFalse(current.needsReplay(new JSONObject("{event_next:6,events:[{seq:6}]}")));
        assertTrue(current.needsReplay(new JSONObject("{event_next:5,resume_count:1}")));
        assertTrue(current.needsReplay(new JSONObject("{event_next:2}")));
        assertTrue(current.needsReplay(new JSONObject("{event_next:7,events:[{seq:7}]}")));
        assertTrue(current.needsReplay(new JSONObject("{event_complete:false}")));
        current.complete = true;
        assertTrue(current.needsReplay(new JSONObject("{status:'working'}")));
        assertFalse(current.needsReplay(new JSONObject("{status:'done'}")));
    }
}
