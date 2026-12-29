package dev.luban.app;

import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** One non-exportable wrapping key per account store (a fresh UUID on logout).
 * Preferences hold only IV + AES-GCM ciphertext, bound to this computer. */
final class PairingStore {
    private final String alias;
    private final SharedPreferences prefs;

    PairingStore(String store, SharedPreferences prefs) {
        this.alias = "luban-pair-" + store;
        this.prefs = prefs;
    }

    private static KeyStore keyStore() throws GeneralSecurityException, IOException {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        return store;
    }

    private SecretKey key(boolean create) throws GeneralSecurityException, IOException {
        SecretKey key = (SecretKey) keyStore().getKey(alias, null);
        if (key != null || !create) return key;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build());
        return generator.generateKey();
    }

    void save(String machine, byte[] secret) throws IOException {
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key(true));
            cipher.updateAAD(machine.getBytes(StandardCharsets.UTF_8));
            if (cipher.getIV().length != 12) throw new IOException("无法安全保存配对");
            String sealed = RelayCrypto.encode(cipher.getIV()) + RelayCrypto.encode(cipher.doFinal(secret));
            if (!prefs.edit().putString("pair:" + machine, sealed).commit()) throw new IOException("保存配对失败");
        } catch (GeneralSecurityException error) { throw new IOException("无法使用 Android 密钥库"); }
    }

    byte[] load(String machine) {
        String saved = prefs.getString("pair:" + machine, "");
        if (saved.isEmpty()) return null;
        try {
            byte[] raw = RelayCrypto.decode(saved);
            SecretKey key = key(false);
            if (key == null || raw.length != 60) return null;
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, Arrays.copyOf(raw, 12)));
            cipher.updateAAD(machine.getBytes(StandardCharsets.UTF_8));
            return cipher.doFinal(raw, 12, raw.length - 12);
        } catch (GeneralSecurityException | IOException error) { return null; }
    }

    void remove(String machine) { prefs.edit().remove("pair:" + machine).apply(); }

    void destroy() {
        try { keyStore().deleteEntry(alias); }
        catch (GeneralSecurityException | IOException ignored) { /* retired preferences are also deleted */ }
    }
}
