package studio.terra.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Handler;
import android.os.HandlerThread;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebView;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;

/** A single Android Keystore protected pairing. The WebView can never name a
 * file or key. Only the top-level, bundled Terra document receives a port. */
final class PairStore {
    private static final String ALIAS = "studio.terra.mobile.pair.v2";
    private static final String STORE = "AndroidKeyStore";
    private final HandlerThread thread = new HandlerThread("TerraPairStore");
    private final SharedPreferences prefs;
    private WebMessagePort port;

    PairStore(Context context) {
        prefs = context.getSharedPreferences("pairing", Context.MODE_PRIVATE);
        thread.start();
    }

    void attach(WebView web, String origin) {
        if (port != null || !(origin + "/index.html").equals(web.getUrl())) return;
        WebMessagePort[] ports = web.createWebMessageChannel();
        port = ports[0];
        port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort target, WebMessage request) {
                String raw = request.getData();
                if (raw == null || raw.length() > 6000) return;
                JSONObject out = new JSONObject();
                try {
                    JSONObject msg = new JSONObject(raw);
                    out.put("id", msg.getInt("id"));
                    // Activity recreation can leave an old callback queued.
                    // Serialize across instances and only erase the named link.
                    synchronized (PairStore.class) {
                        switch (msg.getString("op")) {
                            case "load":
                                out.put("record", load());
                                break;
                            case "save":
                                save(msg.getString("record"));
                                break;
                            case "clear":
                                String current = load();
                                if (current != null && msg.getString("record").equals(
                                        new JSONObject(current).getJSONObject("ticket").getString("link"))
                                        && !prefs.edit().remove("sealed").commit()) throw new IllegalStateException();
                                break;
                            default: return;
                        }
                    }
                    out.put("ok", true);
                } catch (Exception ignored) {
                    // No exception strings, credentials or IPC payloads enter the log.
                }
                try { target.postMessage(new WebMessage(out.toString())); }
                catch (IllegalStateException closed) { /* Activity destroyed */ }
            }
        }, new Handler(thread.getLooper()));
        web.postWebMessage(new WebMessage("terra:pair-store", new WebMessagePort[]{ports[1]}), Uri.parse(origin));
    }

    private SecretKey key(boolean create) throws Exception {
        KeyStore store = KeyStore.getInstance(STORE);
        store.load(null);
        if (store.containsAlias(ALIAS)) return (SecretKey)store.getKey(ALIAS, null);
        if (!create) throw new IllegalStateException();
        KeyGenerator gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE);
        gen.init(new KeyGenParameterSpec.Builder(ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return gen.generateKey();
    }

    private void save(String record) throws Exception {
        if (record.length() > 4096) throw new IllegalArgumentException();
        JSONObject data = new JSONObject(record);
        JSONObject ticket = data.getJSONObject("ticket");
        if (!"phone".equals(ticket.getString("role")) || ticket.getInt("v") != 2
            || ticket.getLong("until") <= System.currentTimeMillis()
            || data.getString("binding").length() != 44) throw new IllegalArgumentException();
        java.util.UUID.fromString(ticket.getString("link"));
        String previous = load();
        if (record.equals(previous)) return;
        if (previous != null && new JSONObject(previous).getJSONObject("ticket").getLong("until")
                > System.currentTimeMillis()) throw new IllegalStateException();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key(true));
        byte[] iv = cipher.getIV();
        if (iv.length != 12) throw new IllegalStateException();
        byte[] body = cipher.doFinal(record.getBytes(StandardCharsets.UTF_8));
        byte[] sealed = Arrays.copyOf(iv, iv.length + body.length);
        System.arraycopy(body, 0, sealed, iv.length, body.length);
        if (!prefs.edit().putString("sealed", Base64.encodeToString(sealed, Base64.NO_WRAP)).commit())
            throw new IllegalStateException();
    }

    private String load() throws Exception {
        String sealed = prefs.getString("sealed", null);
        if (sealed == null) return null;
        byte[] bytes = Base64.decode(sealed, Base64.NO_WRAP);
        if (bytes.length <= 28) throw new IllegalArgumentException();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(false), new GCMParameterSpec(128, bytes, 0, 12));
        return new String(cipher.doFinal(bytes, 12, bytes.length - 12), StandardCharsets.UTF_8);
    }

    void close() {
        if (port != null) port.close();
        thread.quitSafely();
    }
}
