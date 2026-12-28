package dev.luban.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.json.JSONException;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.io.IOException;
import java.net.InetAddress;
import java.util.concurrent.TimeUnit;

import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import okhttp3.mockwebserver.SocketPolicy;

public class ApiSteerTest {
    private final MockWebServer server = new MockWebServer();
    private Api api;

    @Before public void start() throws IOException {
        server.start(InetAddress.getByName("127.0.0.1"), 0);
        api = new Api("http://127.0.0.1:" + server.getPort(), "luban_account=fixture");
    }

    @After public void stop() throws IOException { server.shutdown(); }

    private RecordedRequest inputRequest(String node) throws InterruptedException {
        RecordedRequest request = server.takeRequest(1, TimeUnit.SECONDS);
        assertNotNull(request);
        assertEquals("POST", request.getMethod());
        assertEquals("/api/input?node=" + node, request.getPath());
        return request;
    }

    private JSONObject receipt() throws JSONException {
        return new JSONObject().put("ok", true).put("job_id", "job").put("input_id", "new").put("delivery", "steer");
    }

    @Test public void steersExactlyOnceOnTheOriginalNodeWithoutSubmittingATask() throws Exception {
        server.enqueue(new MockResponse().setBody(receipt().toString()));
        assertEquals("new", api.steer("pc/1", "job", "别忘了测试"));
        assertEquals(1, server.getRequestCount());
        RecordedRequest request = inputRequest("pc%2F1");
        assertEquals("luban_account=fixture", request.getHeader("Cookie"));
        JSONObject body = new JSONObject(request.getBody().readUtf8());
        assertEquals(3, body.length());
        assertEquals("job", body.getString("job_id"));
        assertEquals("别忘了测试", body.getString("text"));
        assertEquals("steer", body.getString("delivery"));
    }

    @Test public void finishingAndUncertainFailuresNeverTriggerAFallbackPost() throws Exception {
        server.enqueue(new MockResponse().setResponseCode(409).setBody("{\"error\":\"job is already done\"}"));
        server.enqueue(new MockResponse().setResponseCode(502).setBody("gateway error"));
        server.enqueue(new MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST));
        Api.Failure conflict = assertThrows(Api.Failure.class, () -> api.steer("pc", "job", "text"));
        assertEquals(409, conflict.status);
        assertTrue(conflict.refusedInput());
        assertFalse(assertThrows(Api.Failure.class, () -> api.steer("pc", "job", "text")).refusedInput());
        assertThrows(IOException.class, () -> api.steer("pc", "job", "text"));
        assertEquals(3, server.getRequestCount());
        for (int i = 0; i < 3; i++) inputRequest("pc");
    }

    @Test public void falseReceiptsMustNotClearTheDraft() throws Exception {
        JSONObject[] invalid = { new JSONObject(), receipt().put("job_id", "other"), receipt().put("delivery", "queue"),
                receipt().put("input_id", "  "), receipt().put("input_id", JSONObject.NULL), receipt().put("ok", (Object) null) };
        for (JSONObject reply : invalid) {
            server.enqueue(new MockResponse().setBody(reply.toString()));
            assertThrows(JSONException.class, () -> api.steer("pc", "job", "text"));
        }
        assertEquals(invalid.length, server.getRequestCount());
        for (int i = 0; i < invalid.length; i++) inputRequest("pc");
    }
}
