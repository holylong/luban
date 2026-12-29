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
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"account_id\":\"alice\",\"nodes\":[]}"));
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"account_id\":\"bob\",\"nodes\":[]}"));
        assertEquals(409, assertThrows(Api.Failure.class, client::nodes).status);
        assertEquals(0, client.nodes().length());
        assertFalse(expired[0]);
        assertEquals(401, assertThrows(Api.Failure.class, client::nodes).status);
        assertTrue(expired[0]);
    }

    private void legacyNodes() {
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"account\":true,\"nodes\":[{\"id\":\"unverified\"}]}"));
    }

    @Test public void distinguishesLegacySessionPagesFromAnIdleWorkspaceSnapshot() throws Exception {
        Api client = api.forAccount("alice", null);
        server.enqueue(new MockResponse().setBody("[{\"id\":\"other\",\"running\":true}]"));
        server.enqueue(new MockResponse().setBody("{\"running\":[]}"));
        server.enqueue(new MockResponse().setBody("{\"running\":[{\"project\":\"p\",\"id\":\"s\"}]}"));
        assertEquals(null, client.runningSessions("computer"));
        assertEquals("/api/sessions?view=running&limit=1&node=computer&relay_account=alice", server.takeRequest().getPath());
        assertEquals(0, client.runningSessions("computer").length());
        assertEquals("s", client.runningSessions("computer").getJSONObject(0).getString("id"));
    }

    @Test public void legacyAccountDevicesCanOpenHistoryWithTheSameLogin() throws Exception {
        Api client = api.forAccount("alice", null);
        legacyNodes();
        server.enqueue(new MockResponse().addHeader("Set-Cookie", "luban_account=other")
                .setBody("{\"ok\":true,\"devices\":[{\"id\":\"pc\",\"online\":true,\"projects\":{\"work\":\"/work\"}}]}"));
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"account\":{\"id\":\"alice\",\"email\":\"a@b.test\"}}"));
        server.enqueue(new MockResponse().setBody("[{\"id\":\"s1\",\"project\":\"work\",\"messages\":1}]"));
        server.enqueue(new MockResponse().setBody("{\"id\":\"s1\",\"project\":\"work\",\"messages\":[{\"role\":\"assistant\",\"content\":\"hello\"}]}"));

        var nodes = client.nodes();
        assertEquals(1, nodes.length());
        Machine machine = Machine.group(RelayNode.parseAll(nodes)).get(0);
        String node = machine.servingNode("work");
        assertEquals("pc", node);
        String id = client.sessions(node, "work", 200).getJSONObject(0).getString("id");
        assertEquals("hello", client.session(node, "work", id).getJSONArray("messages").getJSONObject(0).getString("content"));
        for (String path : new String[]{"/relay/nodes?", "/api/account/devices?", "/api/auth/me?",
                "/api/sessions?limit=200&project=work&node=pc&", "/api/sessions/s1?project=work&limit=30&node=pc&"}) {
            RecordedRequest request = server.takeRequest(1, TimeUnit.SECONDS);
            assertNotNull(request);
            assertEquals("GET", request.getMethod());
            assertEquals(path + "relay_account=alice", request.getPath());
            assertEquals("luban_account=fixture", request.getHeader("Cookie"));
        }
    }

    @Test public void onlyRefreshesTheTailWithACursorAndAcceptsOlderServers() throws Exception {
        server.enqueue(new MockResponse().setBody("{id:'s',project:'work',messages:[{role:'user',content:'go'}],page:{start:0,total:1,cursor:'1.tag'}}"));
        server.enqueue(new MockResponse().setBody("{id:'s',project:'work',messages:[{role:'assistant',content:'ok'}],page:{after:1,start:0,total:2,cursor:'2.tag'}}"));
        server.enqueue(new MockResponse().setBody("{id:'s',project:'work',messages:[{role:'assistant',content:'reset'}]}"));
        JSONObject first = api.session("pc", "work", "s");
        JSONObject second = api.session("pc", "work", "s", first);
        assertEquals(2, second.getJSONArray("messages").length());
        assertEquals("ok", second.getJSONArray("messages").getJSONObject(1).getString("content"));
        JSONObject reset = api.session("pc", "work", "s", second);
        assertEquals("reset", reset.getJSONArray("messages").getJSONObject(0).getString("content"));
        assertEquals("", TranscriptPage.cursor(reset));
        assertFalse(server.takeRequest().getPath().contains("cursor="));
        assertTrue(server.takeRequest().getPath().contains("&cursor=1.tag&node=pc"));
        assertTrue(server.takeRequest().getPath().contains("&cursor=2.tag&node=pc"));
    }

    @Test public void legacyEmptyAccountListDoesNotResurrectAnUnverifiedDevice() throws Exception {
        legacyNodes();
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"devices\":[]}"));
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"account\":{\"id\":\"alice\",\"email\":\"a@b.test\"}}"));
        assertEquals(0, api.forAccount("alice", null).nodes().length());
        assertEquals(3, server.getRequestCount());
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

    @Test public void legacyDiscoveryRejectsUnconfirmedListsAndExpiresOnChangedAccount() throws Exception {
        boolean[] expired = {false};
        Api client = api.forAccount("alice", () -> expired[0] = true);
        legacyNodes();
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"nodes\":[]}"));
        assertEquals(409, assertThrows(Api.Failure.class, client::nodes).status);
        assertFalse(expired[0]);
        legacyNodes();
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"devices\":[{\"id\":\"pc\"}]}"));
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"account\":{\"id\":\"bob\",\"email\":\"b@b.test\"}}"));
        assertEquals(401, assertThrows(Api.Failure.class, client::nodes).status);
        assertTrue(expired[0]);
        assertEquals(5, server.getRequestCount());
    }

    @Test public void requiresRevocationReceiptsAndExpiresOnScopedJobRequests() throws Exception {
        boolean[] expired = {false};
        Api client = api.forAccount("alice", () -> expired[0] = true);
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"removed\":\"true\"}"));
        server.enqueue(new MockResponse().setBody("{\"ok\":true,\"removed\":false}"));
        server.enqueue(new MockResponse().setResponseCode(401));
        assertThrows(JSONException.class, () -> client.deleteDevice("pc"));
        assertFalse(client.deleteDevice("pc"));
        assertEquals(401, assertThrows(Api.Failure.class, () -> client.jobs("pc/1")).status);
        assertTrue(expired[0]);
        server.takeRequest();
        server.takeRequest();
        assertTrue(server.takeRequest().getPath().endsWith("node=pc%2F1&relay_account=alice"));
    }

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
