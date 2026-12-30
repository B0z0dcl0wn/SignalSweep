// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors
package com.signalsweep.app;

import android.content.Context;
import android.util.AttributeSet;
import android.view.View;

import com.getcapacitor.CapacitorWebView;

// WebView stops a hidden page dead after 60 s, foreground service or not:
// timers and Bluetooth updates both. While KeepAlive runs, don't pass on that
// the window was hidden. The layout file of the same name as Capacitor's own
// is what puts this class in.
public class PocketWebView extends CapacitorWebView {
    public PocketWebView(Context context, AttributeSet attrs) { super(context, attrs); }

    @Override
    protected void onWindowVisibilityChanged(int visibility) {
        if (visibility == View.VISIBLE || KeepAlive.running == null) super.onWindowVisibilityChanged(visibility);
    }
}
