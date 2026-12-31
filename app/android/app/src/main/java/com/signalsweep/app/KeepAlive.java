// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors
package com.signalsweep.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.drawable.Drawable;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

// Android freezes a background app within ~20 s, and the Bluetooth link goes
// with it. A foreground service stops that; the link itself stays in app.js,
// which decides when this runs (syncKeepAlive).
@CapacitorPlugin(
        name = "KeepAlive",
        permissions = @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notify"))
public class KeepAlive extends Plugin {
    static final String CHANNEL = "link";
    static final int ID = 1;
    static volatile Watch running = null;
    static volatile String text = "", addr = "";
    static volatile KeepAlive plugin = null;
    static volatile boolean warnLost = false, shown = false;

    // One channel per alert type: sound, vibration and light are then the
    // phone's own settings. Same names as BEEP_BITS in app.js.
    static final String[] TYPES = { "alpr", "bodycam", "drone", "tracker", "generic", "follow" };
    static final String[] NAMES = { "Cameras", "Body cams and smart glasses", "Drones", "Trackers", "Other matches", "Following you" };
    static final int[] ICONS = { R.drawable.ic_stat_camera, R.drawable.ic_stat_video, R.drawable.ic_stat_drone,
            R.drawable.ic_stat_pin, R.drawable.ic_stat_alert, R.drawable.ic_stat_alert };
    static final int ID_LOST = 2, ID_ALERT = 10;

    @Override
    protected void handleOnStart() { shown = true; }

    @Override
    protected void handleOnStop() { shown = false; }

    static NotificationCompat.Builder base(Context ctx, String channel) {
        PendingIntent open = PendingIntent.getActivity(ctx, 0,
                new Intent(ctx, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new NotificationCompat.Builder(ctx, channel).setContentIntent(open);
    }

    static void channel(Context ctx, String id, String name, int importance, int light) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationChannel c = new NotificationChannel(id, name, importance);
        if (light != 0) { c.enableLights(true); c.setLightColor(light); }   // few phones still have one
        ctx.getSystemService(NotificationManager.class).createNotificationChannel(c);
    }

    // The type's icon on its color. Android 16 shows the app's own icon where
    // the small icon and its tint used to be.
    static Bitmap badge(Context ctx, int icon, int color) {
        Bitmap b = Bitmap.createBitmap(192, 192, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(b);
        c.drawColor(color);
        Drawable d = ContextCompat.getDrawable(ctx, icon);
        d.setTint(Color.parseColor("#090d16"));   // --ss-bg
        d.setBounds(48, 48, 144, 144);
        d.draw(c);
        return b;
    }

    // alert({type, title, text, color}): one notification per type, replaced in place.
    @PluginMethod
    public void alert(PluginCall call) {
        int i = java.util.Arrays.asList(TYPES).indexOf(call.getString("type", ""));
        if (i < 0) { call.reject("unknown type"); return; }
        Context ctx = getContext();
        int color = 0;
        try { color = Color.parseColor(call.getString("color", "")); } catch (Exception e) { /* no tint */ }
        channel(ctx, TYPES[i], NAMES[i], NotificationManager.IMPORTANCE_HIGH, color);
        Notification locked = base(ctx, TYPES[i]).setSmallIcon(ICONS[i]).setColor(color).setContentTitle("SignalSweep alert").build();
        Notification n = base(ctx, TYPES[i])
                .setSmallIcon(ICONS[i])
                .setLargeIcon(badge(ctx, ICONS[i], color))
                .setColor(color)
                .setContentTitle(call.getString("title", ""))
                .setContentText(call.getString("text", ""))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setDefaults(NotificationCompat.DEFAULT_ALL)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPublicVersion(locked)
                .setAutoCancel(true)
                .setTimeoutAfter(600000)
                .build();
        ctx.getSystemService(NotificationManager.class).notify(ID_ALERT + i, n);
        call.resolve();
    }

    // The app is on screen: the list says it better.
    @PluginMethod
    public void clearAlerts(PluginCall call) {
        NotificationManager nm = getContext().getSystemService(NotificationManager.class);
        for (int i = 0; i < TYPES.length; i++) nm.cancel(ID_ALERT + i);
        nm.cancel(ID_LOST);
        call.resolve();
    }

    @Override
    public void load() { plugin = this; }

    void near() { notifyListeners("near", new JSObject()); }

    @PluginMethod
    public void start(PluginCall call) {
        text = call.getString("text", "SignalSweep");
        addr = call.getString("addr", "");
        warnLost = call.getBoolean("lost", false);
        Watch w = running;
        if (w != null) { w.show(); w.watch(); call.resolve(); return; }
        // Android 14 throws on a connectedDevice service without this.
        if (Build.VERSION.SDK_INT >= 31 && ContextCompat.checkSelfPermission(getContext(),
                Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) {
            call.reject("Bluetooth is not allowed yet");
            return;
        }
        try {
            // Not the "start foreground" call: stopping before that one has
            // settled crashes the app. Plain start is fine with the app on screen.
            getContext().startService(new Intent(getContext(), Watch.class));
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not start: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        getContext().stopService(new Intent(getContext(), Watch.class));
        call.resolve();
    }

    @PluginMethod
    public void askNotify(PluginCall call) {
        if (Build.VERSION.SDK_INT < 33 || getPermissionState("notify") == PermissionState.GRANTED) { call.resolve(granted()); return; }
        requestPermissionForAlias("notify", call, "asked");
    }

    // Either answer is fine: a refusal hides the notification, not the link.
    @PermissionCallback
    private void asked(PluginCall call) {
        Watch w = running;
        if (w != null) w.show();
        call.resolve(granted());
    }

    private JSObject granted() {
        JSObject o = new JSObject();
        o.put("granted", NotificationManagerCompat.from(getContext()).areNotificationsEnabled());
        return o;
    }

    public static class Watch extends Service {
        // A second, idle client on the board's link, opened with autoConnect:
        // when the link drops, the phone's Bluetooth waits for the board by
        // itself, with the CPU asleep, and this callback wakes us. app.js then
        // joins the link that is already up.
        // ponytail: switching Bluetooth off kills it until the next connect.
        private BluetoothGatt gatt = null;
        private String watching = "";
        private PowerManager.WakeLock awake = null;

        // Silence must not pass for "all clear". Timed here, awake: the app's
        // own timers don't run while the phone sleeps.
        private final Handler main = new Handler(Looper.getMainLooper());
        private final Runnable lost = () -> {
            if (!warnLost || shown) return;
            channel(this, "lost", "Lost the board", NotificationManager.IMPORTANCE_DEFAULT, 0);
            getSystemService(NotificationManager.class).notify(ID_LOST, base(this, "lost")
                    .setSmallIcon(R.drawable.ic_stat_link)
                    .setContentTitle("Lost your SignalSweep")
                    .setContentText("No alerts until it's back in range.")
                    .setAutoCancel(true)
                    .build());
        };

        synchronized void watch() {
            if (addr.equals(watching)) return;
            unwatch();
            if (addr.isEmpty()) return;
            try {
                gatt = getSystemService(BluetoothManager.class).getAdapter().getRemoteDevice(addr)
                        .connectGatt(this, true, new BluetoothGattCallback() {
                    @Override
                    public void onConnectionStateChange(BluetoothGatt g, int status, int state) {
                        if (state == BluetoothProfile.STATE_CONNECTED) {
                            // Long enough for app.js to join and subscribe; after
                            // that the board's own updates wake the phone.
                            main.removeCallbacks(lost);
                            getSystemService(NotificationManager.class).cancel(ID_LOST);
                            awake.acquire(25000);
                            KeepAlive p = plugin;
                            if (p != null) p.near();
                        } else if (state == BluetoothProfile.STATE_DISCONNECTED) {
                            if (warnLost) {
                                awake.acquire(65000);
                                main.removeCallbacks(lost);
                                main.postDelayed(lost, 60000);
                            }
                            try { g.connect(); } catch (SecurityException e) { /* permission taken away */ }
                        }
                    }
                }, android.bluetooth.BluetoothDevice.TRANSPORT_LE);
                watching = addr;
            } catch (Exception e) {   // Bluetooth off, not allowed, or a bad address
                gatt = null;
            }
        }

        synchronized void unwatch() {
            watching = "";
            if (gatt != null) try { gatt.close(); } catch (SecurityException e) { /* gone anyway */ }
            gatt = null;
        }

        @Override
        public void onCreate() {
            awake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SignalSweep:link");
            awake.setReferenceCounted(false);
        }

        void show() {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (Build.VERSION.SDK_INT >= 26) nm.createNotificationChannel(
                    new NotificationChannel(CHANNEL, "Connection to the board", NotificationManager.IMPORTANCE_LOW));
            PendingIntent open = PendingIntent.getActivity(this, 0,
                    new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            Notification n = new NotificationCompat.Builder(this, CHANNEL)
                    .setSmallIcon(R.drawable.ic_stat_link)
                    .setContentTitle(text)
                    .setOngoing(true)
                    .setSilent(true)
                    .setShowWhen(false)
                    .setVisibility(NotificationCompat.VISIBILITY_SECRET)
                    .setContentIntent(open)
                    .build();
            if (running == this) nm.notify(ID, n);
            else ServiceCompat.startForeground(this, ID, n,
                    Build.VERSION.SDK_INT >= 29 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE : 0);
        }

        @Override
        public int onStartCommand(Intent intent, int flags, int startId) {
            try {
                show();
                running = this;
                watch();
            } catch (Exception e) {   // the app left the screen in between
                stopSelf();
            }
            return START_NOT_STICKY;
        }

        // Swiped away: let go of the board. The Bluetooth link lives in this
        // process, so ending it is what frees the board for another phone.
        @Override
        public void onTaskRemoved(Intent rootIntent) {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
            stopSelf();
            android.os.Process.killProcess(android.os.Process.myPid());
        }

        @Override
        public void onDestroy() {
            running = null;
            main.removeCallbacks(lost);
            getSystemService(NotificationManager.class).cancel(ID_LOST);
            unwatch();
            if (awake.isHeld()) awake.release();
        }

        @Override
        public IBinder onBind(Intent intent) { return null; }
    }
}
