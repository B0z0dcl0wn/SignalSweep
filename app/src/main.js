// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors

import { Capacitor, registerPlugin } from '@capacitor/core';
import { BleClient } from '@capacitor-community/bluetooth-le';
import { Geolocation } from '@capacitor/geolocation';
import { App } from '@capacitor/app';
import { UsbSerial } from '@leeskies/capacitor-usb-serial';
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';
import { Camera } from '@capacitor/camera';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

// Thin Capacitor shim: hang the plugins app.js needs on window before it runs.
// Geolocation is used ONLY on the consented one-shot pin path (getFix) and the
// map's manual Recenter -- never as a passive watch. Leaflet is back for the
// live map, but leaflet.offline deliberately is NOT: a persisted tile cache
// records which areas you downloaded, which is the sort of trail this app
// exists to not keep.
window.Capacitor = Capacitor;
// app.js lives in public/ (copied verbatim), so it can't read import.meta.env.
window.APP_VERSION = import.meta.env.VITE_APP_VERSION;
window.BleClient = BleClient;
window.Geolocation = Geolocation;
window.App = App;
// Ours (KeepAlive.java), Android only; app.js checks the platform first.
window.KeepAlive = registerPlugin('KeepAlive');
window.Updater = registerPlugin('Updater');
// Android has no WebSerial -- the API is simply absent from the platform, not
// gated behind a flag -- so driving the device over the cable from a phone
// needs the USB host stack directly. On web this import resolves to a stub
// that rejects every call with UNSUPPORTED_PLATFORM, which is why app.js picks
// the transport by platform rather than by whether this object exists.
window.UsbSerial = UsbSerial;
// Filesystem is used ONLY by the environment-capture diagnostic (a raw packet
// log the user explicitly starts and saves to a file for PC analysis). It is
// not a passive trail: nothing is written unless a capture is running.
window.CapFilesystem = Filesystem;
window.CapDirectory = Directory;
window.CapEncoding = Encoding;
// Camera is used ONLY on the consented "log this camera" evidence path (a photo
// the user takes of a surveillance camera, encrypted behind their PIN). Like
// Geolocation, it is one-shot and explicit -- never passive.
window.Camera = Camera;
window.L = L;
