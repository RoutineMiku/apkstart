# ApkStart's FydeOS backend (also usable on Windows)

> In one sentence: **use the Android environment built into FydeOS instead of the Google emulator**.
> FydeOS can be installed on the machine itself, or run inside VMware / VirtualBox, with ApkStart on Windows connecting to it.

---

## ⚠️ Read this first: the real risks of the FydeOS route

I have thoroughly checked whether this route is viable. The conclusion is not optimistic, and **you should know it before deciding whether to invest in it**:

1. **The official VMware image is a preview.** The download page says it is "designed specifically for users to
   **test and preview** FydeOS in a virtualized environment" (translated from Chinese; [FydeOS for VMware](https://fydeos.com/download/vm/x86_64/)).
2. **The Android subsystem in the VMware edition often does not work.** The FydeOS community states clearly that
   "the VMware edition is for preview use only, and full functionality is not guaranteed for now" (translated from Chinese); some users report from testing that
   Android apps cannot access the network, and that `adb` can connect but the screen is black.
   ([Community discussion](https://community.fydeos.com/t/topic/47865))
3. **Some say an old version (v18) actually works properly**, and newer versions are broken. In other words, this route depends on a specific version,
   and it may well stop working one day.

**Conclusion**: I built the FydeOS backend and it works, but **it should not be treated as the main solution**.
If all you want is "lighter than the Google emulator, with no more window problems" —
the networking fix in v0.5.0 plus **detached window mode** already solves that; there is no need to change backends.

---

## Two ways to use it

### Option A: ApkStart and FydeOS on the same machine (FydeOS installed locally)

Prerequisite: what you have installed is the FydeOS system itself (not Windows).

1. FydeOS app launcher → open "Android Settings"
2. System → Developer options → turn on **ADB debugging**
   (if you cannot find Developer options: Android Settings → About device → tap "Build number" 7 times)
3. FydeOS Settings → Linux → turn on the Linux subsystem
4. In the Linux terminal: `sudo apt update && sudo apt install -y adb`
5. ApkStart → Settings → Runtime → set the engine mode to **FydeOS Android subsystem** and **leave the address empty**
   (it automatically tries `arc:5555`, `100.115.92.2:5555` and `127.0.0.1:5555` in turn)

### Option B: ApkStart on Windows, FydeOS running in a virtual machine

This is the setup you want. Full steps:

#### 1. Install virtual machine software

- **VMware Workstation Player** (free) — the official FydeOS VM image is an `.ova`; just import it
- **VirtualBox** — also works, but you may need to adjust UEFI manually after importing the `.ova`

> Note: **do not use Hyper-V**. ApkStart's bundled runtime relies on AEHD acceleration, and AEHD and Hyper-V are mutually exclusive:
> with Hyper-V enabled, the bundled runtime can no longer be used. VMware / VirtualBox do not have this problem.

#### 2. Import the FydeOS image

Get the `.ova` (about 1.5GB+) from the [FydeOS for VMware download page](https://fydeos.com/download/vm/x86_64/),
then in VMware choose "Open a Virtual Machine" → select that `.ova`.
If you are told it "did not pass OVF specification conformance checks", click **Retry** as prompted to relax validation; it can still be imported normally.

It is recommended to give the virtual machine **4GB of memory or more** (the Android subsystem is memory-hungry).

#### 3. Enable ADB debugging in FydeOS

1. Start the virtual machine and complete FydeOS initialization (sign-in / local account)
2. Open Android Settings and enable the Android subsystem
3. Android Settings → System → Developer options → turn on **ADB debugging**

#### 4. Let Windows connect to that virtual machine

There are two routes; pick one:

**Route 1 (recommended, least hassle): NAT port forwarding**

VMware: virtual machine settings → Network Adapter → choose NAT → "NAT Settings" → Port Forwarding → Add:

| Host port | Type | Virtual machine IP | Virtual machine port |
|---|---|---|---|
| 5555 | TCP | (leave empty, or 192.168.x.x) | 5555 |

VirtualBox: Settings → Network → Advanced → Port Forwarding → add a rule `127.0.0.1:5555 → 10.0.2.15:5555`

Then enter this address in ApkStart: `127.0.0.1:5555`

**Route 2: use the virtual machine's IP directly**

Change the virtual machine network to "Bridged", then in FydeOS go to `crosh` (Ctrl+Alt+T) → `shell` → `ip addr` to find the IP,
and enter `<that IP>:5555` in ApkStart.

#### 5. Configure ApkStart

1. Settings → Runtime → set the engine mode to **FydeOS Android subsystem**
2. Enter the address from the previous step (for example `127.0.0.1:5555`)
3. Click detect

**On the first connection, an "Allow debugging?" authorization dialog pops up in FydeOS — you must click "Allow"**,
otherwise the APK cannot be installed.

---

## How it differs from the bundled runtime

| | Bundled runtime (QEMU) | FydeOS backend |
|---|---|---|
| Where Android comes from | ApkStart downloads the image and boots it itself | Provided by the FydeOS system, already running |
| Startup after shutdown | Needs to boot (about 18 seconds in v0.5.0) | Almost instant (the virtual machine is already on) |
| Extra memory | About 3GB | Depends on the virtual machine allocation |
| Image disk usage | Several GB | None (FydeOS's own disk) |
| Window embedding | ✅ Can be embedded in the ApkStart window | ❌ The picture is displayed by FydeOS itself |
| One window per app | ✅ | ❌ All apps share the FydeOS desktop |
| Stability | High (tested) | **Depends on the FydeOS version, see the warning at the top** |

**About "one window per app"**: this is the most valuable part of the ApkStart experience, and the FydeOS backend cannot provide it.
The reason is that the Android picture lives in the FydeOS desktop (or in that virtual machine's window), not in a separate window
belonging to some Android app, so there is no HWND that could be `SetParent`ed.

So with the FydeOS backend, ApkStart's role becomes: **app list + package installation + launching + icon/shortcut management**,
while FydeOS displays the picture itself.

---

## FAQ

### The message 「请先填 FydeOS 的地址」 ("Enter the FydeOS address first") appears

There is no "local Android" on Windows, and ApkStart has no way to guess where that virtual machine is. Set up port forwarding or enter the IP as in step 4 above.

### Always unauthorized, and no authorization dialog appears

This is a known issue in some versions of FydeOS X (the adb keys of the host and the Linux subsystem do not match). Sync the key manually:

```bash
# 1. In the FydeOS Linux terminal
adb start-server
cat ~/.android/adbkey.pub      # copy the contents

# 2. Crosh (Ctrl+Alt+T) → shell to enter the host
sudo mount -o remount,rw /
sudo mkdir -p /opt/google/containers/android/rootfs/android-data/data/misc/adb
sudo tee /opt/google/containers/android/rootfs/android-data/data/misc/adb/adb_keys <<'EOF'
<paste the contents of adbkey.pub from above here>
EOF
sudo chown 1000:1000 /opt/google/containers/android/rootfs/android-data/data/misc/adb/adb_keys
sudo mount -o remount,ro /
```

Then restart the Android subsystem and connect again.

### Connected, but the installed app will not open

If it is `INSTALL_FAILED_NO_MATCHING_ABIS`, the APK only has an arm64 build while FydeOS
runs on x86. FydeOS has a built-in ARM compatibility layer, but its coverage is incomplete — for such apps, switching to the bundled runtime
(which includes Google's ARM translation) is more likely to succeed.

### The app screen is black

This is a long-standing problem of the FydeOS VMware edition (see the warning at the top). First check whether FydeOS's own Android apps open normally;
if even the system's own apps show a black screen, it is not an ApkStart problem: switch FydeOS versions (some report that v18 works) or use the bundled runtime instead.

---

## Technical details (for maintainers)

- The backend is implemented in `src/core/backends/fydeos.js`
- The capability flags are deliberately declared conservatively: no `provision` (does not install images), no `snapshot` (has no snapshots of its own),
  no `rotatePanel` (the panel is managed by the system). There is only `shutdown`, and it merely disconnects adb;
  it does not actually shut down Android in the system — that would affect the user's other apps.
- `embedCapable = false`. The upper layer (`attachAppWindow` in `main.js`) sees this flag and skips
  taking over the picture, so it does not go through a failing `SetParent` and then spam a pile of `attach failed`.
- On Windows, ApkStart's bundled adb is used (`runtime/platform-tools/adb.exe`);
  users are not required to install platform-tools themselves.
