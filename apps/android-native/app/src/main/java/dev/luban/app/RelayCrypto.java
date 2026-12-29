package dev.luban.app;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashMap;
import java.util.Map;
import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

import static java.nio.charset.StandardCharsets.UTF_8;

/** Phone half of src/web/relay-protocol.ts. No relay login material is used as a key. */
final class RelayCrypto {
    static final String TYPE = "application/x-luban-e2ee";
    private static final int MAX_BOX = 4 * 1024 * 1024;
    private static final SecureRandom RANDOM = new SecureRandom();
    private final Map<String, JSONObject> registrations = new HashMap<>();
    private final Map<String, byte[]> roots = new HashMap<>();
    private final Map<String, Channel> channels = new HashMap<>();
    private PairingStore storage;

    synchronized void useStore(PairingStore store) { storage = store; }

    static String encode(byte[] bytes) { return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes); }

    static byte[] decode(String value) throws IOException {
        if (value.length() > MAX_BOX) throw invalid();
        try {
            byte[] bytes = Base64.getUrlDecoder().decode(value);
            if (!encode(bytes).equals(value)) throw invalid();
            return bytes;
        } catch (IllegalArgumentException malformed) { throw invalid(); }
    }

    private static IOException invalid() {
        return new IOException("端到端验证失败，请核对配对密钥、电脑与手机时间及版本");
    }

    // RFC 5869 HKDF-SHA256, L = 32 (one expand block).
    static byte[] derive(byte[] root, byte[] salt, String node, String purpose) throws GeneralSecurityException {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(salt, "HmacSHA256"));
        mac.init(new SecretKeySpec(mac.doFinal(root), "HmacSHA256"));
        mac.update(("luban/relay/1/" + node + "/" + purpose).getBytes(UTF_8));
        return mac.doFinal(new byte[]{1});
    }

    static byte[] crypt(int mode, byte[] key, byte[] iv, byte[] input) throws GeneralSecurityException {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(mode, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
        return cipher.doFinal(input);
    }

    private static final class Channel {
        final String id;
        final byte[] root, salt;
        final JSONObject meta;

        Channel(JSONObject item, byte[] secret) throws IOException, JSONException, GeneralSecurityException {
            id = item.getString("id");
            root = secret;
            if (!id.matches("[a-zA-Z0-9_-]{6,80}") || !id.equals(item.optString("device_id", id))
                    || item.optInt("e2ee") != 1 || root.length != 32) throw invalid();
            salt = decode(item.getString("epoch"));
            byte[] box = decode(item.getString("snapshot"));
            if (salt.length != 16 || box.length < 28) throw invalid();
            byte[] bytes = crypt(Cipher.DECRYPT_MODE, derive(root, salt, id, "meta"),
                    Arrays.copyOf(box, 12), Arrays.copyOfRange(box, 12, box.length));
            meta = new JSONObject(new String(bytes, UTF_8));
            if (!meta.has("name") || !meta.has("workspace") || meta.optJSONObject("projects") == null) throw invalid();
        }
    }

    synchronized void pair(String node, String value) throws IOException {
        JSONObject item = registrations.get(node);
        if (item == null || !item.optBoolean("online")) throw new IOException("电脑已离线，请刷新设备列表");
        String machine = Machine.machineIdFor(node, node);
        if (value.length() != 43) throw new IOException("请输入 luban pair 显示的 43 位配对密钥");
        byte[] secret = decode(value);
        try { new Channel(item, secret); }
        catch (GeneralSecurityException | JSONException error) { throw invalid(); }
        if (storage != null) storage.save(machine, secret);
        roots.put(machine, secret);
    }

    synchronized void forget(String machine) {
        roots.remove(machine);
        channels.keySet().removeIf(id -> machine.equals(Machine.machineIdFor(id, id)));
        if (storage != null) storage.remove(machine);
    }

    /** Rebuild from a pinned account's authoritative list. Never pass through a
     * relay-supplied name, project, job or status, even on failed verification. */
    synchronized JSONArray devices(JSONArray list) throws JSONException, IOException {
        JSONArray result = new JSONArray();
        Map<String, JSONObject> next = new HashMap<>();
        Map<String, Channel> unlocked = new HashMap<>();
        for (int i = 0; i < list.length(); i++) {
            JSONObject item = list.getJSONObject(i);
            String id = item.getString("id");
            if (!id.matches("[a-zA-Z0-9_-]{6,80}") || next.put(id, item) != null) throw invalid();
            String machine = Machine.machineIdFor(id, id);
            byte[] key = roots.get(machine);
            if (key == null && storage != null) {
                key = storage.load(machine);
                if (key != null) roots.put(machine, key);
            }
            JSONObject view = new JSONObject().put("name", "电脑 " + machine.substring(machine.length() - 6));
            if (key != null && item.has("snapshot")) {
                try {
                    Channel channel = new Channel(item, key);
                    unlocked.put(id, channel);
                    view = channel.meta;
                } catch (GeneralSecurityException | JSONException | IOException ignored) { /* locked */ }
            }
            result.put(view.put("id", id).put("device_id", id).put("locked", !unlocked.containsKey(id))
                    .put("online", item.optBoolean("online")).put("last_seen", item.optLong("last_seen")));
        }
        registrations.clear();
        registrations.putAll(next);
        channels.clear();
        channels.putAll(unlocked);
        return result;
    }

    synchronized Request seal(String node, String method, String path, JSONObject body) throws IOException, JSONException {
        Channel channel = channels.get(node);
        if (channel == null) throw new IOException("请先在「设备」中配对电脑，或刷新设备列表");
        JSONObject envelope = new JSONObject().put("at", System.currentTimeMillis()).put("path", path).put("method", method);
        if (body != null) envelope.put("headers", new JSONObject().put("content-type", "application/json"))
                .put("body", encode(body.toString().getBytes(UTF_8)));
        byte[] iv = new byte[12];
        RANDOM.nextBytes(iv);
        try {
            byte[] key = derive(channel.root, channel.salt, node, "request");
            String box = encode(iv) + encode(crypt(Cipher.ENCRYPT_MODE, key, iv, envelope.toString().getBytes(UTF_8)));
            if (box.length() > MAX_BOX) throw new IOException("加密请求过大");
            return new Request(box, derive(channel.root, channel.salt, node, "reply/" + encode(iv)));
        } catch (GeneralSecurityException error) { throw invalid(); }
    }

    static final class Request {
        final String box;
        private final byte[] key;
        int status;
        Request(String box, byte[] key) { this.box = box; this.key = key; }

        /** Android only consumes finite JSON. Status and body are not used until
         * an authenticated END has arrived, including for error responses. */
        String read(InputStream stream) throws IOException, JSONException {
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            ByteArrayOutputStream line = new ByteArrayOutputStream();
            byte[] bytes = new byte[8192];
            int size, seq = 0;
            try {
                while ((size = stream.read(bytes)) != -1) {
                    int start = 0;
                    for (int i = 0; i < size; i++) {
                        if (bytes[i] != '\n') continue;
                        line.write(bytes, start, i - start);
                        start = i + 1;
                        if (seq == Integer.MAX_VALUE) throw invalid();
                        byte[] iv = ByteBuffer.allocate(12).putInt(8, seq).array();
                        byte[] frame = crypt(Cipher.DECRYPT_MODE, key, iv, decode(line.toString("UTF-8")));
                        line.reset();
                        if (frame.length < 1) throw invalid();
                        if (seq++ == 0) {
                            if (frame[0] != 1) throw invalid();
                            status = new JSONObject(new String(frame, 1, frame.length - 1, UTF_8)).getInt("status");
                        } else if (frame[0] == 2) body.write(frame, 1, frame.length - 1);
                        else if (frame[0] == 3 && frame.length == 1) return body.toString("UTF-8");
                        else throw invalid();
                    }
                    line.write(bytes, start, size - start);
                    if (line.size() > MAX_BOX) throw invalid();
                }
            } catch (GeneralSecurityException error) { throw invalid(); }
            throw invalid();
        }
    }
}
