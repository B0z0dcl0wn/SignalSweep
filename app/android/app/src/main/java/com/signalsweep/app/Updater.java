// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors
package com.signalsweep.app;

import android.content.Intent;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

// Downloads a new version of this app when the user taps Update, then hands it
// to Android's own installer. Android refuses a file our key didn't sign.
@CapacitorPlugin(name = "Updater")
public class Updater extends Plugin {
    static final String FROM = "https://github.com/B0z0dcl0wn/SignalSweep/releases/download/";
    private volatile boolean stop;

    private File apk() { return new File(getContext().getCacheDir(), "update.apk"); }

    @PluginMethod
    public void download(PluginCall call) {
        String url = call.getString("url", "");
        if (!url.startsWith(FROM)) { call.reject("not a SignalSweep release"); return; }
        stop = false;
        new Thread(() -> {   // its own thread, or cancel() would wait for the download
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(url).openConnection();
                c.setRequestProperty("User-Agent", "SignalSweep");   // the default names the phone
                c.setConnectTimeout(20000);
                c.setReadTimeout(20000);
                if (c.getResponseCode() != 200) throw new IOException("HTTP " + c.getResponseCode());
                long size = c.getContentLength(), got = 0;
                int shown = -1;
                byte[] b = new byte[65536];
                try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(apk())) {
                    for (int n; (n = in.read(b)) > 0; ) {
                        if (stop) throw new IOException("stopped");
                        out.write(b, 0, n);
                        got += n;
                        int pct = size > 0 ? (int) (got * 100 / size) : 0;
                        if (pct != shown) {
                            shown = pct;
                            notifyListeners("progress", new JSObject().put("pct", pct));
                        }
                    }
                }
                if (size > 0 && got != size) throw new IOException("the download was cut short");
                call.resolve();
            } catch (Exception e) {
                apk().delete();
                call.reject(e.getMessage() == null ? e.toString() : e.getMessage());
            } finally {
                if (c != null) c.disconnect();
            }
        }).start();
    }

    @PluginMethod
    public void cancel(PluginCall call) { stop = true; call.resolve(); }

    @PluginMethod
    public void install(PluginCall call) {
        try {
            getActivity().startActivity(new Intent(Intent.ACTION_VIEW)
                    .setDataAndType(FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", apk()),
                            "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
            call.resolve();
        } catch (Exception e) {
            call.reject(e.getMessage() == null ? e.toString() : e.getMessage());
        }
    }
}
