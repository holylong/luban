package dev.luban.app;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.UnsupportedEncodingException;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

/**
 * Thin REST client for the luban relay.
 *
 * Login and device management go to the relay. Only a sealed workspace
 * envelope can be sent to a paired node, never a plaintext fallback.
 */
final class Api {
    static final class Failure extends IOException {
        final int status;
        Failure(int status, String message) {
            super(message);
            this.status = status;
        }

        boolean needsLogin() { return status == 401; }

        boolean refusedInput() {
            return status == 400 || status == 401 || status == 403 || status == 404
                    || status == 409 || status == 413 || status == 422;
        }
    }

    private final String base;
    private final String accountId;
    private final Runnable onExpired;
    private String cookie;
    final RelayCrypto crypto = new RelayCrypto();

    Api(String base, String cookie) {
        this(base, cookie, "", null);
    }

    private Api(String base, String cookie, String accountId, Runnable onExpired) {
        this.base = normalize(base);
        this.cookie = cookie == null ? "" : cookie;
        this.accountId = accountId;
        this.onExpired = onExpired;
    }

    /** Pin subsequent reads and mutations to the owner verified by /me. */
    Api forAccount(String id, Runnable expired) {
        if (id.isEmpty() || cookie.isEmpty()) throw new IllegalStateException("缺少账号或登录凭据");
        return new Api(base, cookie, id, expired);
    }

    private Failure failure(int status, String message) {
        if (status == 401 && onExpired != null) onExpired.run();
        return new Failure(status, message);
    }

    static String normalize(String value) {
        String text = value == null ? "" : value.trim();
        if (text.isEmpty()) return "";
        if (!text.contains("://")) text = "https://" + text;
        try {
            URI endpoint = URI.create(text);
            String host = endpoint.getHost();
            if (host == null || endpoint.getRawUserInfo() != null || endpoint.getRawQuery() != null
                    || endpoint.getRawFragment() != null || endpoint.getPort() > 65535
                    || !endpoint.getRawPath().matches("/?|/m/?")) return "";
            boolean local = "127.0.0.1".equals(host) || "[::1]".equals(host) || "localhost".equalsIgnoreCase(host);
            if (!"https".equalsIgnoreCase(endpoint.getScheme()) && !(local && "http".equalsIgnoreCase(endpoint.getScheme()))) return "";
            return ("https".equalsIgnoreCase(endpoint.getScheme()) ? "https://" : "http://") + endpoint.getRawAuthority();
        } catch (IllegalArgumentException invalid) {
            return "";
        }
    }

    String base() { return base; }
    String cookie() { return cookie; }

    static String enc(String value) {
        try {
            return URLEncoder.encode(value, "UTF-8");
        } catch (UnsupportedEncodingException impossible) {
            return value;
        }
    }

    private JSONObject get(String path) throws IOException, JSONException {
        return call("GET", path, null, null);
    }

    JSONObject get(String path, String node) throws IOException, JSONException {
        return call("GET", path, node, null);
    }

    /**
     * `/api/jobs`, `/api/sessions` and `/api/approvals` answer with a bare
     * JSON array instead of the `{ok: true, ...}` envelope.
     */
    JSONArray getArray(String path, String node) throws IOException, JSONException {
        return array(request("GET", path, node, null));
    }

    private JSONObject post(String path, JSONObject body) throws IOException, JSONException {
        return call("POST", path, null, body);
    }

    JSONObject post(String path, String node, JSONObject body) throws IOException, JSONException {
        return call("POST", path, node, body);
    }

    private JSONObject call(String method, String path, String node, JSONObject body) throws IOException, JSONException {
        Object parsed = request(method, path, node, body);
        if (parsed instanceof JSONArray) return new JSONObject().put("ok", true).put("data", parsed);
        JSONObject json = (JSONObject) parsed;
        if (json.has("ok") && !json.optBoolean("ok")) {
            throw failure(json.optInt("status", 400), json.optString("error", "请求失败"));
        }
        return json;
    }

    private JSONArray array(Object parsed) throws IOException, JSONException {
        if (parsed instanceof JSONArray) return (JSONArray) parsed;
        JSONObject json = (JSONObject) parsed;
        if (json.has("ok") && !json.optBoolean("ok")) {
            throw failure(json.optInt("status", 400), json.optString("error", "请求失败"));
        }
        return new JSONArray();
    }

    private Object request(String method, String path, String node, JSONObject body) throws IOException, JSONException {
        if (base.isEmpty()) throw new Failure(0, "请先填写中继地址");
        RelayCrypto.Request sealed = null;
        if (node != null) {
            if (accountId.isEmpty()) throw new Failure(401, "请先登录");
            sealed = crypto.seal(node, method, path, body);
            method = "POST";
            path = "/api/e2ee?node=" + enc(node);
        } else if (!(path.startsWith("/api/auth/") || path.startsWith("/api/account/devices/") || path.equals("/relay/nodes"))) {
            throw new IOException("缺少已配对的电脑");
        }
        String url = base + path;
        if (!accountId.isEmpty()) url += (path.contains("?") ? "&" : "?") + "relay_account=" + enc(accountId);
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setRequestMethod(method);
            connection.setConnectTimeout(12000);
            // A long session transcript can be hundreds of kilobytes and the
            // relay adds a round trip; 20s used to time out on real accounts.
            connection.setReadTimeout(45000);
            connection.setRequestProperty("accept", sealed == null ? "application/json" : RelayCrypto.TYPE);
            if (!cookie.isEmpty()) connection.setRequestProperty("cookie", cookie);
            if (sealed != null || body != null) {
                byte[] payload = (sealed == null ? body.toString() : sealed.box).getBytes(StandardCharsets.UTF_8);
                connection.setDoOutput(true);
                connection.setRequestProperty("content-type", sealed == null ? "application/json; charset=utf-8" : RelayCrypto.TYPE);
                connection.setFixedLengthStreamingMode(payload.length);
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(payload);
                }
            }
            int status = connection.getResponseCode();
            if (status >= 300 && status < 400) throw new Failure(status, "中继地址发生跳转，请核对后重新登录");
            String text;
            if (sealed != null) {
                // A relay failure is never a signed refusal of a task. On a stale
                // epoch, refresh for the next poll; never retry a mutation here.
                if (status != 200 || !RelayCrypto.TYPE.equals(connection.getContentType())) {
                    if (status == 401 && onExpired != null) onExpired.run();
                    if (status == 502) {
                        try { nodes(); } catch (IOException | JSONException ignored) { /* refresh manually */ }
                    }
                    throw new IOException(status == 503 ? "电脑已离线" : "未收到加密响应，请刷新设备列表并核对任务状态");
                }
                text = sealed.read(connection.getInputStream());
                status = sealed.status;
            } else {
                InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
                text = stream == null ? "" : read(stream);
            }
            Object parsed;
            try {
                parsed = text.isEmpty() ? new JSONObject() : new JSONTokener(text).nextValue();
            } catch (JSONException malformed) {
                parsed = new JSONObject().put("ok", false).put("status", status)
                        .put("error", text.length() > 300 ? text.substring(0, 300) : text);
            }
            if (status >= 400) {
                String message = parsed instanceof JSONObject ? ((JSONObject) parsed).optString("error", "") : "";
                throw failure(status, message.isEmpty() ? "HTTP " + status : message);
            }
            if (!(parsed instanceof JSONObject || parsed instanceof JSONArray)) throw new JSONException("中继响应格式错误");
            if (status == 200 && path.equals("/api/auth/login") && parsed instanceof JSONObject
                    && Boolean.TRUE.equals(((JSONObject) parsed).opt("ok"))) captureCookie(connection.getHeaderFields());
            return parsed;
        } finally {
            connection.disconnect();
        }
    }

    private void captureCookie(Map<String, List<String>> headers) {
        for (Map.Entry<String, List<String>> entry : headers.entrySet()) {
            if (entry.getKey() == null || !entry.getKey().equalsIgnoreCase("set-cookie")) continue;
            for (String raw : entry.getValue()) {
                String pair = raw.split(";", 2)[0].trim();
                if (pair.startsWith("luban_account=") && pair.length() > "luban_account=".length()) cookie = pair;
            }
        }
    }

    private static String read(InputStream stream) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int size;
        while ((size = stream.read(chunk)) > 0) buffer.write(chunk, 0, size);
        return buffer.toString("UTF-8");
    }

    // ------------------------------------------------------------------ api

    private JSONObject account(JSONObject reply) throws JSONException {
        JSONObject owner = reply.optJSONObject("account");
        if (!Boolean.TRUE.equals(reply.opt("ok")) || owner == null
                || !(owner.opt("id") instanceof String) || owner.optString("id").trim().isEmpty()
                || !(owner.opt("email") instanceof String) || owner.optString("email").trim().isEmpty()) {
            throw new JSONException("中继未返回有效的账号信息");
        }
        return owner;
    }

    JSONObject login(String email, String password) throws IOException, JSONException {
        if (!accountId.isEmpty()) throw new IllegalStateException("请先退出当前账号");
        cookie = "";
        JSONObject body = new JSONObject().put("email", email).put("password", password);
        JSONObject reply = post("/api/auth/login", body);
        if (cookie.isEmpty()) throw new Failure(401, "中继未返回登录凭据");
        JSONObject owner = account(reply);
        if (!email.trim().equalsIgnoreCase(owner.getString("email"))) throw new Failure(401, "登录账号不匹配");
        return owner;
    }

    JSONObject me() throws IOException, JSONException { return account(get("/api/auth/me")); }

    JSONObject logout() throws IOException, JSONException { return post("/api/auth/logout", new JSONObject()); }

    private void checkDeviceOwner(Object owner) throws Failure {
        if (!(owner instanceof String) || ((String) owner).trim().isEmpty()) {
            throw new Failure(409, "中继返回的设备归属无效");
        }
        if (!accountId.equals(owner)) throw failure(401, "登录账号已更改，请重新登录");
    }

    JSONArray nodes() throws IOException, JSONException {
        if (accountId.isEmpty()) throw new Failure(401, "请先登录");
        JSONObject reply = get("/relay/nodes");
        if (!Boolean.TRUE.equals(reply.opt("ok"))) throw new Failure(409, "中继未确认设备列表");
        checkDeviceOwner(reply.opt("account_id"));
        if (reply.optInt("e2ee") != 1) throw new Failure(426, "请升级中继，旧版不支持端到端加密");
        return crypto.devices(reply.getJSONArray("nodes"));
    }

    JSONObject nodeInfo(String node) throws IOException, JSONException {
        return get("/api/node", node);
    }

    JSONObject addProject(String node, String value, boolean existing) throws IOException, JSONException {
        JSONObject body = new JSONObject();
        if (existing) body.put("path", value); else body.put("name", value);
        return post("/api/projects", node, body);
    }

    JSONArray sessions(String node, String project, int limit) throws IOException, JSONException {
        String path = "/api/sessions?limit=" + limit + "&project=" + enc(project == null ? "" : project);
        return getArray(path, node);
    }

    /** Older nodes ignore view and return a regular page. Bound that probe to one row. */
    JSONArray runningSessions(String node) throws IOException, JSONException {
        return get("/api/sessions?view=running&limit=1", node).optJSONArray("running");
    }

    JSONObject session(String node, String project, String id) throws IOException, JSONException {
        return session(node, project, id, null);
    }

    JSONObject session(String node, String project, String id, JSONObject previous) throws IOException, JSONException {
        return sessionPage(node, project, id, -1, previous);
    }

    JSONObject sessionPage(String node, String project, String id, int before) throws IOException, JSONException {
        return sessionPage(node, project, id, before, null);
    }

    private JSONObject sessionPage(String node, String project, String id, int before, JSONObject previous) throws IOException, JSONException {
        String path = "/api/sessions/" + enc(id) + "?project=" + enc(project == null ? "" : project)
                + "&limit=" + TranscriptPage.SIZE + (before < 0 ? "" : "&before=" + before);
        String cursor = TranscriptPage.cursor(previous);
        if (!cursor.isEmpty()) path += "&cursor=" + enc(cursor);
        JSONObject detail = get(path, node);
        if (!id.equals(detail.optString("id")) || (project != null && !project.isEmpty() && !project.equals(detail.optString("project")))) {
            throw new JSONException("会话不匹配，请重新打开");
        }
        if (before >= 0) return TranscriptPage.normalize(detail, before);
        JSONObject page = TranscriptPage.refresh(previous, detail);
        JSONObject live = page.optJSONObject("live");
        if (live != null && live.optBoolean("running") && live.optString("jobId", "").isEmpty()) {
            // The terminal owns prompts under its session id, not a mesh job.
            loadInteractions(node, id, live);
        }
        return page;
    }

    JSONArray jobs(String node) throws IOException, JSONException {
        return getArray("/api/jobs?summary=1", node);
    }

    JSONObject job(String node, String id, long since) throws IOException, JSONException {
        JSONObject job = get("/api/jobs/" + enc(id) + "?since=" + since + "&mobile=1", node);
        if (!id.equals(job.optString("id"))) throw new JSONException("任务不匹配，请重新打开");
        if (!job.has("event_next")) {
            JSONObject stream = get("/api/jobs/" + enc(id) + "/stream?since=" + since, node);
            job.put("events", stream.optJSONArray("events")).put("event_next", stream.optLong("next", since));
            job.put("event_complete", stream.optBoolean("complete", true));
        }
        loadInteractions(node, id, job);
        return job;
    }

    private void loadInteractions(String node, String owner, JSONObject target) throws JSONException {
        // Older nodes only expose separate routes. Failed reads must not hide progress.
        for (String name : new String[]{"questions", "approvals"}) {
            if (target.optJSONArray(name) != null) continue;
            try { target.put(name, getArray("/api/" + name + "?job=" + enc(owner), node)); }
            catch (IOException | JSONException ignored) { target.put(name, new JSONArray()); }
        }
    }

    JSONObject submit(String node, String instruction, String project, String mode, String sessionId)
            throws IOException, JSONException {
        JSONObject body = new JSONObject()
                .put("instruction", instruction)
                .put("project_id", project == null ? "" : project)
                .put("mode", mode)
                .put("interaction", "on");
        if (sessionId != null && !sessionId.isEmpty()) body.put("session_id", sessionId);
        return post("/api/jobs", node, body);
    }

    /** A steer is not a new turn. Only a matching receipt can clear its draft. */
    String steer(String node, String id, String text) throws IOException, JSONException {
        JSONObject reply = post("/api/input", node, new JSONObject()
                .put("job_id", id).put("text", text).put("delivery", "steer"));
        Object input = reply.opt("input_id");
        if (!Boolean.TRUE.equals(reply.opt("ok")) || !id.equals(reply.opt("job_id"))
                || !"steer".equals(reply.opt("delivery")) || !(input instanceof String)
                || ((String) input).trim().isEmpty()) {
            throw new JSONException("电脑未确认这条补充指令");
        }
        return (String) input;
    }

    JSONObject cancel(String node, String id) throws IOException, JSONException {
        return post("/api/jobs/" + enc(id) + "/cancel", node, new JSONObject());
    }

    JSONObject resume(String node, String id) throws IOException, JSONException {
        return post("/api/jobs/" + enc(id) + "/resume", node, new JSONObject());
    }

    JSONArray approvals(String node) throws IOException, JSONException {
        return getArray("/api/approvals", node);
    }

    JSONObject decide(String node, String id, String decision) throws IOException, JSONException {
        return post("/api/approvals", node, new JSONObject().put("id", id).put("decision", decision));
    }

    JSONArray questions(String node) throws IOException, JSONException {
        return getArray("/api/questions", node);
    }

    /**
     * Remove one computer from the account.
     *
     * The relay drops every registration it owns; device tokens are revoked by
     * the same call, so a phone that removes a stale laptop is not just
     * hiding it.
     */
    boolean deleteDevice(String deviceId) throws IOException, JSONException {
        JSONObject reply = call("DELETE", "/api/account/devices/" + enc(deviceId), null, null);
        if (!Boolean.TRUE.equals(reply.opt("ok")) || !(reply.opt("removed") instanceof Boolean)) {
            throw new JSONException("未收到撤销确认，请刷新设备列表");
        }
        return reply.getBoolean("removed");
    }

    /** Delete a saved session; the relay answers 409 while a job still owns it. */
    JSONObject deleteSession(String node, String project, String id) throws IOException, JSONException {
        return post("/api/sessions/" + enc(id) + "/delete?project=" + enc(project), node, new JSONObject());
    }

    /** Switch the model (and reasoning effort) used for the next task. */
    JSONObject setModel(String node, String id, String effort) throws IOException, JSONException {
        JSONObject body = new JSONObject().put("model", id);
        // An explicit null is "this model's default"; omitting it would keep the old effort.
        body.put("reasoning_effort", effort == null ? JSONObject.NULL : effort);
        return post("/api/model", node, body);
    }

    JSONObject answer(String node, String id, String answer) throws IOException, JSONException {
        return post("/api/questions", node, new JSONObject().put("id", id).put("answer", answer));
    }
}
