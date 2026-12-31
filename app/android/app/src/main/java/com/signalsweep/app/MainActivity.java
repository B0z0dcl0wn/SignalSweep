package com.signalsweep.app;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(KeepAlive.class);   // a local plugin: before super.onCreate
        registerPlugin(Updater.class);
        super.onCreate(savedInstanceState);
    }
}
