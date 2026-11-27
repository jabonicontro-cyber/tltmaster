package com.mytaviron.app;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.Message;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;

/**
 * The Taviron store app (docs/COMPANION_APP.md §2).
 *
 * A link the page opens in a new window (target="_blank", or window.open after a tap) opens in the phone's browser,
 * Taviron's own pages included, as on iOS. That is how the site's "Open the full website" link leaves the app. Links to
 * other sites open in the browser through Capacitor's own rule (server.allowNavigation in capacitor.config.ts).
 */
public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (bridge == null || bridge.getWebView() == null) {
            return;
        }
        WebView webView = bridge.getWebView();
        webView.getSettings().setSupportMultipleWindows(true);
        webView.setWebChromeClient(
            new BridgeWebChromeClient(bridge) {
                @Override
                public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                    // Only a person's tap opens a window; pop-ups the page opens by itself are dropped.
                    if (!isUserGesture) {
                        return false;
                    }
                    // A throwaway web view receives the new window's address, hands it to the browser and is
                    // discarded without loading anything.
                    WebView probe = new WebView(view.getContext());
                    probe.setWebViewClient(
                        new WebViewClient() {
                            private boolean handled = false;

                            private void hand(WebView v, Uri url) {
                                if (handled) {
                                    return;
                                }
                                handled = true;
                                v.stopLoading();
                                openInBrowser(url);
                                v.post(v::destroy);
                            }

                            @Override
                            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                                hand(v, request.getUrl());
                                return true;
                            }

                            // Some WebView versions start the new window's first page without asking the method above.
                            @Override
                            public void onPageStarted(WebView v, String url, android.graphics.Bitmap favicon) {
                                if (url != null && !url.equals("about:blank")) {
                                    hand(v, Uri.parse(url));
                                }
                            }
                        }
                    );
                    WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                    transport.setWebView(probe);
                    resultMsg.sendToTarget();
                    return true;
                }
            }
        );
    }

    private void openInBrowser(Uri url) {
        String scheme = url.getScheme();
        if (scheme == null || !(scheme.equals("https") || scheme.equals("http"))) {
            return;
        }
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE));
        } catch (ActivityNotFoundException e) {
            // No browser on the phone: nothing to open.
        }
    }
}
