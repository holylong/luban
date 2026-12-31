package dev.luban.app;

import static dev.luban.app.PairedComputer.ID;
import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.Assert.*;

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

    private Api pairedClient() throws Exception {
        server.setDispatcher(new PairedComputer());
        Api client = api.forAccount("alice", null);
        PairedComputer.pair(client);
        return client;
    }

    private JSONObject request() throws Exception {
        return PairedComputer.open(server.takeRequest(1, TimeUnit.SECONDS));
    }

    @Test public void acceptsOnlyRelayOriginsAndLoopbackHttp() {
        assertEquals("https://relay.test:8443", Api.normalize("relay.test:8443/m/"));
        assertEquals("http://127.0.0.1:1234", Api.normalize("http://127.0.0.1:1234/"));
        for (String bad : new String[]{"http://relay.test", "https://name@relay.test", "https://relay.test/m/?token=old",
                "https://relay.test/bad", "https://relay.test#fragment", "https://relay.test:65536", "file:///test"}) {
            assertEquals("", Api.normalize(bad));
        }
    }

    @Test public void rejectsRedirectsAndDoesNotReuseOldLoginCookies() throws Exception {
        server.enqueue(new MockResponse().setResponseCode(302).addHeader("Location", "/elsewhere"));
        server.enqueue(new MockResponse().setBody("{\"ok\":true}"));
        assertEquals(302, assertThrows(Api.Failure.class, () -> api.me()).status);
        assertEquals(401, assertThrows(Api.Failure.class, () -> api.login("me@example.test", "fixture-only")).status);
        assertEquals("", api.cookie());
        assertEquals(2, server.getRequestCount());
        server.takeRequest();
        assertEquals(null, server.takeRequest().getHeader("Cookie"));
    }

    @Test public void onlyLoginSetsTheSessionAndRevocationUsesIt() throws Exception {
        String owner = "{\"ok\":true,\"account\":{\"id\":\"alice\",\"email\":\"me@example.test\"}}";
        server.enqueue(new MockResponse().addHeader("Set-Cookie", "luban_account=new; HttpOnly").setBody(owner));
        server.enqueue(new MockResponse().addHeader("Set-Cookie", "luban_account=wrong").setBody(owner));
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"removed\":true}"));
        api.login("me@example.test", "fixture-only");
        Api client = api.forAccount(api.me().getString("id"), null);
        assertTrue(client.deleteDevice("computer"));
        server.takeRequest();
        server.takeRequest();
        RecordedRequest request = server.takeRequest();
        assertEquals("DELETE", request.getMethod());
        assertEquals("/api/account/devices/computer?relay_account=alice", request.getPath());
        assertEquals("luban_account=new", request.getHeader("Cookie"));
    }

    @Test public void requiresARealOwnerAndMatchingDeviceListBeforeRestoringState() throws Exception {
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"account\":{\"id\":null,\"email\":\"a@b.test\"}}"));
        assertThrows(JSONException.class, () -> api.me());
        boolean[] expired = {false};
        Api client = api.forAccount("alice", () -> expired[0] = true);
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"nodes\":[]}"));
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"account_id\":\"alice\",\"e2ee\":1,\"nodes\":[]}"));
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"account_id\":\"bob\",\"nodes\":[]}"));
        assertEquals(409, assertThrows(Api.Failure.class, client::nodes).status);
        assertEquals(0, client.nodes().length());
        assertFalse(expired[0]);
        assertEquals(401, assertThrows(Api.Failure.class, client::nodes).status);
        assertTrue(expired[0]);
    }

    @Test public void distinguishesLegacySessionPagesFromAnIdleWorkspaceSnapshot() throws Exception {
        Api client = pairedClient();
        server.enqueue(new MockResponse().setBody("[{\"id\":\"other\",\"running\":true}]"));
        server.enqueue(new MockResponse().setBody("{\"running\":[]}"));
        server.enqueue(new MockResponse().setBody("{\"running\":[{\"project\":\"p\",\"id\":\"s\"}]}"));
        assertNull(client.runningSessions(ID));
        assertEquals("/api/sessions?view=running&limit=1", request().getString("path"));
        assertEquals(0, client.runningSessions(ID).length());
        assertEquals("s", client.runningSessions(ID).getJSONObject(0).getString("id"));
    }

    @Test public void refusesLegacyDiscoveryAndNeverPostsWithoutPairing() throws Exception {
        Api client = api.forAccount("alice", null);
        server.enqueue(new MockResponse().setBody("{ok:true,account_id:'alice',nodes:[{id:'pc-test',name:'unverified'}]}"));
        assertEquals(426, assertThrows(Api.Failure.class, client::nodes).status);
        assertThrows(IOException.class, () -> client.sessions(ID, "work", 200));
        assertThrows(IOException.class, () -> client.steer(ID, "job", "private message"));
        assertThrows(IOException.class, () -> client.submit(null, "private message", "work", "read", ""));
        assertEquals(1, server.getRequestCount());
        assertEquals("/relay/nodes?relay_account=alice", server.takeRequest().getPath());
    }

    @Test public void authenticatedDeviceListUnlocksHistoryAndForgetLocksItAgain() throws Exception {
        Api client = pairedClient();
        server.enqueue(new MockResponse().setBody(new JSONObject().put("ok", true).put("account_id", "alice")
                .put("e2ee", 1).put("nodes", PairedComputer.registration()).toString()));
        server.enqueue(new MockResponse().setBody("[{id:'s1',project:'work',messages:1}]"));
        server.enqueue(new MockResponse().setBody("{id:'s1',project:'work',messages:[{role:'assistant',content:'hello'}]}"));
        String node = Machine.group(RelayNode.parseAll(client.nodes())).get(0).servingNode("work");
        assertEquals(ID, node);
        String id = client.sessions(node, "work", 200).getJSONObject(0).getString("id");
        assertEquals("hello", client.session(node, "work", id).getJSONArray("messages").getJSONObject(0).getString("content"));
        server.takeRequest();
        assertEquals("/api/sessions?limit=200&project=work", request().getString("path"));
        assertEquals("/api/sessions/s1?project=work&limit=30", request().getString("path"));
        client.crypto.forget(ID);
        assertThrows(IOException.class, () -> client.jobs(ID));
        assertEquals(3, server.getRequestCount());
    }

    @Test public void onlyRefreshesTheTailWithACursorAndAcceptsOlderServers() throws Exception {
        Api client = pairedClient();
        server.enqueue(new MockResponse().setBody("{id:'s',project:'work',messages:[{role:'user',content:'go'}],page:{start:0,total:1,cursor:'1.tag'}}"));
        server.enqueue(new MockResponse().setBody("{id:'s',project:'work',messages:[{role:'assistant',content:'ok'}],page:{after:1,start:0,total:2,cursor:'2.tag'}}"));
        server.enqueue(new MockResponse().setBody("{id:'s',project:'work',messages:[{role:'assistant',content:'reset'}]}"));
        JSONObject first = client.session(ID, "work", "s");
        JSONObject second = client.session(ID, "work", "s", first);
        assertEquals(2, second.getJSONArray("messages").length());
        assertEquals("ok", second.getJSONArray("messages").getJSONObject(1).getString("content"));
        JSONObject reset = client.session(ID, "work", "s", second);
        assertEquals("reset", reset.getJSONArray("messages").getJSONObject(0).getString("content"));
        assertEquals("", TranscriptPage.cursor(reset));
        assertFalse(request().getString("path").contains("cursor="));
        assertTrue(request().getString("path").endsWith("&cursor=1.tag"));
        assertTrue(request().getString("path").endsWith("&cursor=2.tag"));
    }

    @Test public void answersTerminalQuestionsWithoutAJobOrTranscriptChange() throws Exception {
        Api client = pairedClient();
        server.enqueue(new MockResponse().setBody("{id:'s',project:'work',messages:[{role:'user',content:'go'}],page:{start:0,total:1,cursor:'1.tag'},live:{running:true,events:[]}}"));
        server.enqueue(new MockResponse().setBody("[{job_id:'s',id:'q',question:'Choose',options:[{label:'A'},{label:'B'}]}]"));
        server.enqueue(new MockResponse().setBody("[]"));
        JSONObject first = client.session(ID, "work", "s");
        assertEquals("q", first.getJSONObject("live").getJSONArray("questions").getJSONObject(0).getString("id"));
        assertEquals("/api/sessions/s?project=work&limit=30", request().getString("path"));
        assertEquals("/api/questions?job=s", request().getString("path"));
        assertEquals("/api/approvals?job=s", request().getString("path"));
        server.enqueue(new MockResponse().setBody("{ok:true,id:'q'}"));
        client.answer(ID, "q", "用 B，保留备份");
        JSONObject envelope = request();
        assertEquals("POST", envelope.getString("method"));
        assertEquals("/api/questions", envelope.getString("path"));
        JSONObject body = new JSONObject(new String(RelayCrypto.decode(envelope.getString("body")), UTF_8));
        assertEquals("q", body.getString("id"));
        assertEquals("用 B，保留备份", body.getString("answer"));
        server.enqueue(new MockResponse().setBody("{id:'s',project:'work',messages:[],page:{after:1,start:0,total:1,cursor:'1.tag'},live:{running:true,events:[],questions:[],approvals:[]}}"));
        JSONObject second = client.session(ID, "work", "s", first);
        assertEquals(0, second.getJSONObject("live").getJSONArray("questions").length());
        assertEquals(1, second.getJSONArray("messages").length());
        assertEquals(5, server.getRequestCount());
    }

    @Test public void invalidOwnersNeverDowngradeToLegacyDiscovery() throws Exception {
        Api client = api.forAccount("alice", null);
        String[] invalid = {"\"account\":false", "\"account\":\"true\"", "\"account\":true,\"account_id\":null",
                "\"account\":true,\"account_id\":\"\"", "\"account\":true,\"account_id\":7"};
        for (String marker : invalid) {
            server.enqueue(new MockResponse().setBody("{\"ok\":true," + marker + ",\"nodes\":[]}"));
        }
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"account\":true,\"account_id\":\"bob\",\"nodes\":[]}"));
        for (String ignored : invalid) assertEquals(409, assertThrows(Api.Failure.class, client::nodes).status);
        assertEquals(401, assertThrows(Api.Failure.class, client::nodes).status);
        assertEquals(invalid.length + 1, server.getRequestCount());
    }

    @Test public void requiresRevocationReceiptsAndExpiresOnScopedJobRequests() throws Exception {
        boolean[] expired = {false};
        Api client = api.forAccount("alice", () -> expired[0] = true);
        PairedComputer.pair(client);
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"removed\":\"true\"}"));
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"removed\":false}"));
        server.enqueue(new MockResponse().setResponseCode(401));
        assertThrows(JSONException.class, () -> client.deleteDevice("pc"));
        assertFalse(client.deleteDevice("pc"));
        assertThrows(IOException.class, () -> client.jobs(ID));
        assertTrue(expired[0]);
        server.takeRequest();
        server.takeRequest();
        assertEquals("/api/jobs?summary=1", request().getString("path"));
    }

    private JSONObject inputRequest() throws Exception {
        JSONObject envelope = request();
        assertEquals("POST", envelope.getString("method"));
        assertEquals("/api/input", envelope.getString("path"));
        return new JSONObject(new String(RelayCrypto.decode(envelope.getString("body")), UTF_8));
    }

    private JSONObject receipt() throws JSONException {
        return new JSONObject().put("ok", true).put("job_id", "job").put("input_id", "new").put("delivery", "steer");
    }

    @Test public void steersExactlyOnceOnTheOriginalNodeWithoutSubmittingATask() throws Exception {
        Api client = pairedClient();
        server.enqueue(new MockResponse().setBody(receipt().toString()));
        assertEquals("new", client.steer(ID, "job", "别忘了测试"));
        assertEquals(1, server.getRequestCount());
        JSONObject body = inputRequest();
        assertEquals(3, body.length());
        assertEquals("job", body.getString("job_id"));
        assertEquals("别忘了测试", body.getString("text"));
        assertEquals("steer", body.getString("delivery"));
    }

    @Test public void finishingAndUncertainFailuresNeverTriggerAFallbackPost() throws Exception {
        Api client = pairedClient();
        server.enqueue(new MockResponse().setResponseCode(409).setBody("{\"error\":\"job is already done\"}"));
        server.enqueue(new MockResponse().setResponseCode(502).setBody("gateway error"));
        server.enqueue(new MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST));
        Api.Failure conflict = assertThrows(Api.Failure.class, () -> client.steer(ID, "job", "text"));
        assertEquals(409, conflict.status);
        assertTrue(conflict.refusedInput());
        assertFalse(assertThrows(Api.Failure.class, () -> client.steer(ID, "job", "text")).refusedInput());
        assertThrows(IOException.class, () -> client.steer(ID, "job", "text"));
        assertEquals(3, server.getRequestCount());
        for (int i = 0; i < 3; i++) inputRequest();
    }

    @Test public void rejectsPlaintextAndTruncatedReceiptsWithoutRetry() throws Exception {
        Api client = api.forAccount("alice", null);
        PairedComputer.pair(client);
        server.enqueue(new MockResponse().setBody(receipt().toString()));
        assertThrows(IOException.class, () -> client.steer(ID, "job", "text"));
        server.setDispatcher(new PairedComputer());
        server.enqueue(new MockResponse().addHeader("X-Test-Truncate", "yes").setBody(receipt().toString()));
        assertThrows(IOException.class, () -> client.steer(ID, "job", "text"));
        assertEquals(2, server.getRequestCount());
    }

    @Test public void falseReceiptsMustNotClearTheDraft() throws Exception {
        Api client = pairedClient();
        JSONObject[] invalid = { new JSONObject(), receipt().put("job_id", "other"), receipt().put("delivery", "queue"),
                receipt().put("input_id", "  "), receipt().put("input_id", JSONObject.NULL), receipt().put("ok", (Object) null) };
        for (JSONObject reply : invalid) {
            server.enqueue(new MockResponse().setBody(reply.toString()));
            assertThrows(JSONException.class, () -> client.steer(ID, "job", "text"));
        }
        assertEquals(invalid.length, server.getRequestCount());
        for (int i = 0; i < invalid.length; i++) inputRequest();
    }
}
