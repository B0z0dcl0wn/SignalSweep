<p align="center">
  <img src="docs/img/banner.png" alt="The SignalSweep app on three phones: the live list, a drone and its pilot on the map, and hunting a tracker">
</p>

<p align="center">
  <strong>It beeps at the gear that's watching you.</strong><br>
  A pocket counter-surveillance scanner for cameras, body cams, drones, trackers and attack gear.<br>
  It tells you what's near by sound alone. No screen needed, no cloud, nothing to sign up for.
</p>

<p align="center">
  <a href="https://github.com/B0z0dcl0wn/SignalSweep/releases/latest"><img src="https://img.shields.io/github/v/release/B0z0dcl0wn/SignalSweep?label=release" alt="Latest release"></a>
  <a href="https://flash.signalsweep.net/"><img src="https://img.shields.io/badge/flash-in%20your%20browser-3ddc84" alt="Web flasher"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0-blue" alt="GPL-3.0"></a>
</p>

<p align="center">
  <img src="docs/img/hero.jpg" width="600" alt="A SignalSweep standing on a table: black 3D-printed case, stubby antenna on top, USB-C cable in the side, LED bar lit in rainbow colors"><br>
  <sub><b>Hardware</b> you carry · <b>open firmware</b> you flash from a browser · an <b>app</b> if you want one. It beeps without it.<br><i>A real one. Lights set to rainbow, because it can.</i></sub>
</p>

> **But wait, there's more.** It decodes the drone **and where the pilot is
> standing**. It hunts a tracker by ear, beeping faster as you close in. It
> catches a fake-AirTag spam storm and **stops crying wolf**. It notices a
> tracker **riding along with you**, without ever knowing where you are. It names your
> neighbour's pwnagotchi. Mute it in a bag and **your phone taps you on the
> shoulder** instead. And when you want it quiet, it stops advertising
> entirely, so the gear it's hunting can't hunt it back. One small board,
> flashed from a browser tab, updated from your phone. No app store, no account, no cloud.

---

## Get one

|  | **SignalSweep** | **SignalSweep Kit** | **Build your own** |
|---|---|---|---|
| **What** | Assembled, flashed and tested, in a 3D-printed case. Plug in USB and go. | Every part plus the printed case. You put it together. | Bring a bare XIAO ESP32-C5. Flash it from your browser. |
| **Inside** | XIAO ESP32-C5, dual-band external antenna, buzzer, LED bar, microSD reader | Same parts, loose | Just the board. Add parts as you go |
| **Price** | $75 | $40 | About $13 for the board |
| **Get it** | **[signalsweep.net](https://signalsweep.net)** | **[signalsweep.net](https://signalsweep.net)**. Needs soldering: [read the steps first](https://signalsweep.net/assemble) | **[Start here](#build-your-own)** |

Small batches, built by hand. If one is sold out, the store takes your email and
tells you when the next batch lands. US only for now. No USB-C cable in the box.

## The app

<p align="center">
  <img src="docs/img/strip.png" alt="The SignalSweep app: a sound per kind of device, the Capture tab, the update popup, and the prompt to set a PIN">
</p>
<p align="center"><sub>A sound per threat · Capture the raw air · Update from your phone · Lock it with a PIN<br><i>The real app, v0.15.0, showing sample data.</i></sub></p>

One app, two ways to run it:

- **In your browser, nothing to install.** Open the
  **[web app](https://flash.signalsweep.net/app/)** in Chrome or Edge
  on a laptop or desktop and connect over Bluetooth or a USB cable.
- **On Android.** The same app as an APK, over Bluetooth or a USB cable. Grab
  it from [Releases](https://github.com/B0z0dcl0wn/SignalSweep/releases/latest)
  or let `install.py` put it on the phone. Only this version gets
  [phone alerts, the pocket link and updates](#what-the-android-app-adds).

There's no iPhone app. And you don't need either one: the board beeps on its own.

### What the Android app adds

- **Stays connected in your pocket.** Screen off, phone away, still linked. Walk
  out of range and back, and it reconnects by itself.
- **Taps you on the shoulder.** Phone alerts turn the board's beeps into
  notifications, even with the board muted in a bag. Leave SignalSweep behind and
  your phone tells you that too. Off until you turn it on (Settings › Alerts).
- **Updates both halves.** Tap **Check for updates** in Settings, see what's new,
  and update the app. Connect, tap **Update board**, and the app sends the board its
  new firmware over Bluetooth or a cable. Nothing checks or updates by itself.

Stay close while the board updates. If the connection drops, the board keeps its
old version and you try again. The board only takes firmware signed by us, and
if a new version won't run, it goes back to the old one.

## Getting started

### The fast way: flash it from your browser

<p align="center">
  <a href="https://flash.signalsweep.net/"><img src="https://img.shields.io/badge/Flash%20it%20in%20your%20browser-flash.signalsweep.net-3ddc84?style=for-the-badge" alt="Flash it in your browser"></a>
</p>

Chrome or Edge, a USB-C cable, one button. It works out which board is
plugged in (C5 or S3) and flashes the matching image. The app runs on the same
site at [`/app/`](https://flash.signalsweep.net/app/) and talks to the
board over Bluetooth, so a laptop needs nothing but the browser.

**Board older than v0.15.0?** Flash it here one last time. After that, the
Android app can do it. Leave **Erase** unticked and your settings stay. If you wrote
your own detection rules, save a copy first: this one update replaces them.

**Board not in the list?** Check the cable first. Some USB-C cables only charge:
the board lights up, but the computer never sees it. Windows should play a sound
when you plug it in. No sound? Try another cable.

### The script: board and Android phone

```bash
git clone https://github.com/B0z0dcl0wn/SignalSweep.git
cd SignalSweep
pip install -U esptool pyserial

python install.py              # flash the board and install the app on the phone
python install.py --esp-only   # just the board
python install.py --apk-only   # just the phone
```

It downloads the latest release, checks every file's hash, asks which device if
more than one is plugged in, and makes you type the target's name back before
it writes a byte. The phone needs `adb` and USB debugging on. `--erase` wipes the board's saved settings
first, and `--help` has the rest.

## Hear it, don't read it

Every threat category has its own sound and its own light pattern, so the
device works face-down in a cupholder, a backpack or a jacket pocket.

| You hear | It means |
|---|---|
| 📷 Two long beeps | ALPR or camera |
| 🎥 Long, short, short | Body cam or smart glasses |
| 🛸 Rising trill | Drone broadcasting Remote ID |
| 📍 Fast ticking | Tracker: AirTag, Tile, SmartTag |
| 🔁 Three quick rising pairs | **Following you**: a tracker has moved with you for 15 minutes |

After the alert it keeps a short chirp going every 15 seconds while that thing
is still in range. When the chirps stop, you've left it behind.

Mute any category you don't care about. It's still detected and listed, just quiet.

## What it does

**Detects**
- **Drones, in full.** ASTM F3411 Remote ID over Bluetooth, Wi-Fi beacons and Wi-Fi NAN: ID, altitude, speed, heading, and where the pilot is standing. Often before you hear the props.
- **Trackers.** Apple Find My, Google, Samsung and Tile. And when someone floods the area with fake ones, one row says what's going on. Tracker beeps are off out of the box, because in a crowd every passing AirTag sets it off. Turn them on in Settings > Alerts, and they stay on through a flood, because a real one hiding in the storm matters more than the noise.
- **A tracker that's following you.** An AirTag (or other Find My tag) away from its owner that stays with you for 15 minutes of moving gets its own alert, on by default. No GPS: the board knows you're moving because it keeps hearing Wi-Fi access points it has never heard before. Nothing about where you went is stored, anywhere. Google, Samsung and Tile tags aren't covered yet.
- **Surveillance hardware.** Flock Safety gear when it's talking, Axon body cams, smart glasses, and anything else on a signature list you can edit from the app: OUI, company ID, name, service UUID or SSID. No recompile.
- **Cop-only gear, on sight.** Axon, Flock, SoundThinking (ShotSpotter), Genetec, Neology, WatchGuard Video and Digital Ally addresses beep on their own. Nobody but an agency buys that hardware, so hearing it is the news.
- **Attack gear** (opt-in). BLE popup spam, deauth bursts, Pineapple-style karma, Flipper Zero hints, and pwnagotchis by name.

**Built for the field**
- **Runs headless.** Battery bank, car USB port, or a phone on a cable. It scans and beeps with nothing connected.
- **Survives the plug-pull.** Mute, categories, hunt target, filter, name and rules all come back after a power cut. Yanking the cable is how you're supposed to use it.
- **Hunts by ear.** Lock one device and walk it down. The beeps speed up as you close in. Keyfob tags that advertise an alert service can be made to ring; the button only appears on those. (AirTags can't be rung by anything but their owner's phone.)
- **Both bands.** The C5 sweeps 2.4 and 5 GHz Wi-Fi, where a growing share of cameras and access points live. Every Wi-Fi row shows its band and channel, and a dual-band router is one row, not four.
- **Capture tab.** Park next to something suspicious, long-press its row, and capture the raw air while a live packet feed scrolls by. The app pulls out its signature. Snap a photo, and it's logged to a finds list you can export for DeFlock.
- **Every client on every network.** Filter off, it hears devices that are connected and never probe, like a camera on its own VLAN, grouped under their network. Lock a channel, then hunt a client down. A Wi-Fi hunt takes the whole radio.
- **Label what you found.** Hunted down the smart plug? Name it and pick an icon. The label sits beside what the device says about itself, never instead of it.
- **Ignore the neighbours.** Something you own keeps setting it off? Ignore that one device (fixed addresses only, up to 16). It stays listed, it just stops beeping, and the board remembers through a power cut.
- **Keeps a log.** What it beeped at and when, on its own flash and the SD card if one's fitted, for a drive with no phone along. You can turn it off. Never where.
- **Lights on your terms.** Off, one LED or the whole bar, three brightness levels and five themes, so a parked car doesn't glow like a beacon.

**Private by design**
- **Keeps its mouth shut.** Receive-only stops its Bluetooth advertising, so it isn't announcing itself to the gear it's hunting. It keeps listening and beeping.
- **Locks to your phone.** Set a six-digit PIN and only phones you've paired (up to three) can connect over Bluetooth. Nobody else reads the list or touches a setting. Off until you turn it on (Settings › Board PIN). Lost the PIN? Plug in USB-C; the cable always works.
- **No trail.** The app shows what's here right now and forgets it when you disconnect. Vendor names are looked up offline; no MAC ever leaves your phone.
- **Pins only when you record.** Hit Record and it warns you what a trail of pins gives away, then asks which categories to pin. Turn them all off and it logs without GPS. A pin is saved only where something matched, never in between. Pins, finds and photos live in the app's private storage behind your phone's lock screen, and never ride a cloud backup.

## The full build

| Part | What you get |
|---|---|
| **Board** | Seeed Studio XIAO ESP32-C5 |
| **Radios** | Bluetooth LE + dual-band Wi-Fi (2.4 and 5 GHz), swept together, nonstop |
| **Antenna** | External dual-band, U.FL |
| **Alerts** | Passive buzzer (five patterns, three volumes) and an addressable LED bar |
| **Storage** | microSD for session logs and packet captures, plus an alert log on the board itself |
| **Power** | USB-C: a phone, a car port or any battery bank |
| **App** | Android (APK), or Chrome / Edge on a desktop |
| **Firmware** | Open source, GPL-3.0. Flashed from a browser tab, updated from there or from the Android app |

## What it won't do

> The only winning move is not to transmit.

No jamming. No deauth. No packet injection. No advert spoofing. No arbitrary
GATT writes. It's a receiver. Ringing a tracker is one fixed Immediate Alert
write, and its only parameter is a MAC.

No cloud, no telemetry, no accounts. The app keeps no history: what's in range
shows up, and it's wiped when you disconnect. The board logs what it beeped at
(switch it off if you like), never where. The one location anything keeps is
a pin, for the categories you pick when you hit Record.

Listening to radio is legal in most places. Transmitting usually isn't, and this
barely does: a Bluetooth advert you can switch off, the scan requests that ask
nearby devices for their names, and the one write when you press Ring. Your
local law isn't everyone's. Go and read it.

---

## Build your own

### The shopping list

| Board | Hears | Price | How you flash it |
|---|---|---|---|
| Seeed Studio XIAO ESP32-C5 | 2.4 **and** 5 GHz | — | Web flasher, `install.py`, or source |
| [Seeed Studio XIAO ESP32-S3](https://www.seeedstudio.com/XIAO-ESP32S3-p-5627.html) | 2.4 GHz | ~$15 | Web flasher, `install.py`, or source |

Plus a USB-C cable. Both boards run the same detector and the same app; the C5
also sweeps the 5 GHz band, where a growing share of cameras and access points
live, and it can be told to watch one band or both.

Optional, and worth it: a **passive buzzer** and a **WS2812 LED bar** (it beeps
and blinks without them only if something else is listening). On the C5, use a
**dual-band U.FL antenna** so it hears 5 GHz as well as 2.4.
The C5 ships tuned to US Wi-Fi channels; elsewhere it still works, it just
skips channels 12–13.

Then flash it the same way as everyone else: see [Getting started](#getting-started).

## Getting your data off

The SD card stays in the case. Pull it over the cable instead: plug in, open the
[data pull page](https://flash.signalsweep.net/pull.html), hit
**Export**, pick a folder. You get `alerts.txt` (what it beeped at, readable),
`report.html` (the same, sortable), a `.pcap` per capture for Wireshark, and the
untouched originals in `raw/`. The page is one file, and its security policy
blocks all network access, so nothing leaves your machine. Don't trust hosted
pages? Same folder, no browser:

```bash
pip install pyserial
python pull.py              # same export into ./SignalSweep-<time>/
python pull.py --wipe       # then delete what copied intact (asks first)
python pull.py --phone      # also grab the app's files off the phone over adb
```

## Hardware and controls

The bare board works. A **passive buzzer** and a **WS2812 LED bar** are
add-ons — neither is required. Add a
**microSD card** and you get a richer session log (names, SSIDs, channels) and
captures started from the app over Bluetooth, no cable needed. Parts, pads
and pictures are in the **[Wiring Guide](firmware/WIRING.md)** and the
illustrated `firmware/wiring-diagram.html` page (one page, both boards).

The BOOT button is on the board itself. On a built unit that's inside the case,
behind four small screws. You shouldn't need it: a USB-C cable gets you back in
from receive-only or a forgotten PIN.

| BOOT button | What it does |
|---|---|
| **Quick tap** | Gone quiet? Advertises for two minutes so the app can connect, then goes dark again. |
| **Hold 5 s** | Factory reset: settings and signatures wiped, then a reboot. Let go early to abort. |

## Contributing

SignalSweep is only as good as its signature list. Spotted a tracker, body cam
or ALPR it misses? Send a PR. See [CONTRIBUTING.md](CONTRIBUTING.md).

The deep end (threat model, serial protocol, building from source, and why
everything is the way it is) lives in
**[docs/README-full.md](docs/README-full.md)** and [CHANGELOG.md](CHANGELOG.md).

## Credits

- **[Colonel Panic](https://colonelpanic.tech)**: the
  [OUI Spy Unified Blue](https://github.com/colonelpanichacks/oui-spy-unified-blue),
  prior art and an inspiration.
- **[OrdoOuroborous / @NitekryDPaul](https://github.com/nitekry)**: the Flock
  Safety OUI research the camera detection runs on.

Everyone else is in [CREDITS.md](CREDITS.md).

GPL-3.0-or-later. See [LICENSE](LICENSE). Some vendored components are Apache-2.0.

*Hack the planet.*
