package studio.terra.mobile;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.content.res.AssetManager;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.window.OnBackInvokedDispatcher;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;

/** Local React assets, outbound WSS only, no general-purpose native JS bridge. */
public final class MainActivity extends Activity {
    private static final String ORIGIN = "https://appassets.androidplatform.net";
    private WebView web;
    private PairStore pairing;
    private static final int PICK_ATTACHMENTS = 21;
    private ValueCallback<Uri[]> pendingFiles;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        FrameLayout layout = new FrameLayout(this);
        layout.setBackgroundColor(0xff101116);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            layout.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
                    | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        web = new WebView(this);
        web.setSaveEnabled(false);
        web.setImportantForAutofill(WebView.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        layout.addView(web, new FrameLayout.LayoutParams(-1, -1));
        setContentView(layout);
        web.setBackgroundColor(0xff101116);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        // Only the language preference uses web storage. Pairing stays in PairStore.
        settings.setDomStorageEnabled(true);
        settings.setBlockNetworkLoads(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setGeolocationEnabled(false);
        pairing = new PairStore(getApplicationContext());
        web.setWebViewClient(new LocalAssets(getAssets(),pairing));
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> result,
                    FileChooserParams params) {
                if (pendingFiles != null || !(ORIGIN + "/index.html").equals(view.getUrl())) {
                    result.onReceiveValue(null);
                    return true;
                }
                // The system picker grants temporary access to exactly the selected documents.
                Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                pick.setType("*/*");
                pick.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                    "image/png", "image/jpeg", "image/webp", "image/gif", "text/html"
                });
                pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                pendingFiles = result;
                try { startActivityForResult(pick, PICK_ATTACHMENTS); }
                catch (RuntimeException unavailable) {
                    pendingFiles = null;
                    result.onReceiveValue(null);
                }
                return true;
            }
        });
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::back);
        }
        web.loadUrl(ORIGIN + "/index.html");
    }

    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code != PICK_ATTACHMENTS || pendingFiles == null) return;
        ValueCallback<Uri[]> callback = pendingFiles;
        pendingFiles = null;
        ArrayList<Uri> files = new ArrayList<>();
        if (result == RESULT_OK && data != null) {
            ClipData items = data.getClipData();
            // Pass at most one over the limit, so the composer can explain
            // why the user needs to select fewer files.
            int count = items == null ? 1 : Math.min(13, items.getItemCount());
            for (int i = 0; i < count; i++) {
                Uri uri = items == null ? data.getData() : items.getItemAt(i).getUri();
                if (uri != null && "content".equals(uri.getScheme())) files.add(uri);
            }
        }
        callback.onReceiveValue(files.isEmpty() ? null : files.toArray(new Uri[0]));
    }

    private static final class LocalAssets extends WebViewClient {
        private final AssetManager assets;
        private final PairStore pairing;

        LocalAssets(AssetManager assets, PairStore pairing) {
            this.assets = assets;
            this.pairing = pairing;
        }

        @Override public void onPageFinished(WebView view, String url) {
            if ((ORIGIN + "/index.html").equals(url)) pairing.attach(view,ORIGIN);
        }

        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            // A tapped web link opens outside the local WebView. Attachments,
            // subframes, automatic navigation and custom app schemes stay blocked.
            Uri uri = request.getUrl();
            String scheme = uri.getScheme();
            if (request.isForMainFrame() && request.hasGesture() && !request.isRedirect()
                    && (ORIGIN + "/index.html").equals(view.getUrl())
                    && ("https".equalsIgnoreCase(scheme) || "http".equalsIgnoreCase(scheme))
                    && uri.getHost() != null && !uri.getHost().isEmpty() && uri.getUserInfo() == null
                    && !"appassets.androidplatform.net".equalsIgnoreCase(uri.getHost())) {
                Intent intent = new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE);
                try { view.getContext().startActivity(intent); }
                catch (android.content.ActivityNotFoundException | SecurityException unavailable) {
                    view.evaluateJavascript("document.documentElement.lang === 'zh-CN'", chinese ->
                            android.widget.Toast.makeText(view.getContext(),
                                    "true".equals(chinese) ? "无法打开链接" : "Could not open link",
                                    android.widget.Toast.LENGTH_SHORT).show());
                }
            }
            return true;
        }

        @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            String url = request.getUrl().toString();
            String mime;
            switch (url) {
                case ORIGIN + "/index.html": mime = "text/html"; break;
                case ORIGIN + "/markdown.js":
                case ORIGIN + "/app.js": mime = "application/javascript"; break;
                case ORIGIN + "/styles.css": mime = "text/css"; break;
                default: return missing();
            }
            try {
                String name = url.substring(ORIGIN.length() + 1);
                return new WebResourceResponse(mime, mime.startsWith("image/") ? null : "UTF-8",
                    assets.open(name, AssetManager.ACCESS_STREAMING));
            } catch (IOException e) {
                return missing();
            }
        }

        private WebResourceResponse missing() {
            return new WebResourceResponse("text/plain", "UTF-8", 404, "Not found",
                Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
        }
    }

    @Override public void onBackPressed() { back(); }

    private void back() {
        web.evaluateJavascript("typeof window.terraBack==='function' && window.terraBack()", handled -> {
            if (!"true".equals(handled)) finish();
        });
    }

    @Override protected void onDestroy() {
        if (pendingFiles != null) pendingFiles.onReceiveValue(null);
        pendingFiles = null;
        if (pairing != null) pairing.close();
        if (web != null) {
            ((FrameLayout)web.getParent()).removeView(web);
            web.destroy();
        }
        super.onDestroy();
    }
}
