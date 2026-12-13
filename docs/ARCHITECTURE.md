# Architecture

## Layers

```
┌────────────────────────────────────────────────────────────────────────────────────────────┐
│ Presentation    src/ui (HTML/CSS/JS)  ←→  preload (contextBridge)                          │
├────────────────────────────────────────────────────────────────────────────────────────────┤
│ Orchestration   src/main.js (window/tray/CLI dispatch)                                     │
│                 installer.js (install pipeline)                                            │
├────────────────────────────────────────────────────────────────────────────────────────────┤
│ Domain          engine.js (runtime lifecycle/probe/idle reclaim)                           │
│                 adb.js (device ops)  sharer.js (file sharing)                              │
├────────────────────────────────────────────────────────────────────────────────────────────┤
│ Offline parsing zip.js → axml.js / arsc.js → apk.js                                        │
│                 png.js / shortcut.js (icons and shortcuts)                                 │
├────────────────────────────────────────────────────────────────────────────────────────────┤
│ Engine adapter  bundled QEMU(WHPX/TCG) │ system image import │ existing runtime (optional) │
└────────────────────────────────────────────────────────────────────────────────────────────┘
```

## Key flows

### 1. Double-click an APK to install

```
Double-click .apk in Explorer
  → HKCU\Software\Classes\ApkStart.apk\shell\open\command
  → ApkStart.exe "C:\...\xxx.apk"
  → main.js parseArgs → runInstall
      1. apk.js: offline parsing (zip → manifest AXML → arsc to resolve label/icon)
      2. engine.ensure(): if the runtime is not ready, start/probe it automatically
      3. adb install -r -g -t
      4. icon → PNG (icons/) + multi-size ICO (icons/*.ico)
      5. shell.writeShortcutLink creates the desktop .lnk (--launch <pkg>)
      6. store.upsertApp records the metadata
```

### 2. Launch from the desktop icon (native experience)

```
Double-click <app name>.lnk
  → ApkStart.exe --launch <pkg>
  → single-instance lock merges into the running instance (or silently starts a new one)
  → adb am start --windowingMode 5 -n <pkg>/<activity>
  → standalone freeform window
  → the shell window hides/exits automatically, leaving no extra UI
```

### 3. Data sharing

```
Local %USERPROFILE%\ApkStartShared  ⇄  Android /sdcard/ApkStartShared
  Incremental two-way sync (decided by mtime+size), 8s polling + triggered by key actions
```

## Why not use existing libraries

| Need | Usual approach | ApkStart's approach | Reason |
|---|---|---|---|
| Read APK metadata | aapt2 / apk-parser | Hand-written zip+AXML+ARSC | Zero dependencies in size, no SDK to install, no external process at startup |
| Icon to ICO | ImageMagick/sharp | nativeImage scaling + hand-written ICO container | Avoids an 80MB native dependency |
| File association | Installer writes to HKLM | HKCU + SHChangeNotify | No administrator rights needed, can be toggled in Settings at any time |
| Emulator | Bundle all of VirtualBox | Engine adapter layer | Reusing an existing runtime costs nothing; the QEMU route keeps a controllable system image option |

## Stability design

- All adb calls have timeouts and normalized errors (AdbError).
- Runtime probes run in parallel with a 4s timeout, and degrade automatically on failure.
- QEMU idle watchdog: reclaims only when there is no foreground app and the configured number of minutes has passed; never reclaims while an app is running.
- Settings and the app list are written atomically with tmp+rename.

## App-level container model (performance)

### Where the line is against a "real container"

Huawei Zhuoyitong / WSA / Anbox are **containers or compatibility layers**: the host kernel is shared with the guest,
system services are started on demand, and in theory only the few services a given app depends on could be loaded for it.
ApkStart is built on Google Android Emulator (QEMU full-system virtualization),
where the Linux kernel, zygote and system_server must boot once as a whole package. It **cannot "load only the system services
a given app needs"**, and no higher-level code can get around this.

But the "heaviness" users feel does not come from these resident services; it comes from four other things.
Solve those, and the experience is equivalent to "only opening the environment an app needs, each time":

| Real burden | How it is handled | Where it is implemented |
| --- | --- | --- |
| Every app launch reboots a full Android (40~142s, CPU/disk maxed out) | The environment boots only once and stays resident; the detached qemu stays alive after ApkStart exits, and next time `adoptExisting()` takes it over + quickboot snapshot, so clicking only does `am start` + window attach | `engine.js` / `emulator.js` |
| Previously opened apps all stay in the background eating memory and using the network | Opening a new app does `am force-stop` on other user apps; closing the last window does `am kill-all` + `deviceidle force-idle` | `container.js` / `Runtime.beginApp()` / `endApp()` |
| qemu competes with the Windows desktop for CPU at Normal priority | Lowered to `BelowNormal` after startup, and to `Idle` when the container is parked; vCPUs are reduced to 1/4 of physical cores (2~3 cores) | `win/priority.ps1` / `doctor.liteProfile()` |
| Sync, notifications and window inspection still poll at full speed with no app open | File sync and the notification bridge run only when there is an app window; window inspection is limited to within 8 seconds after embed; the socket main loop uses 50ms short polling | `main.js` / `win/agent.ps1` |

### About "translating the APK to x86"

This step is **not done on every launch**, and it is already built in:
- The system image is x86_64, so x86-native APKs run directly;
- ARM-only APKs rely on the native bridge in the image (the ARM→x86 binary translation layer that ships with
  Google Play images), which is handled **at install time** and called on demand at run time;
- So ApkStart does not need to, and should not, "translate" again on every launch.
  "Translating on every launch" would in fact be the slowest design.

### Root cause of mouse drift / whole-machine stutter (fixed)

`win/agent.ps1` once used a `WH_MOUSE_LL` global low-level mouse hook to implement "side button back",
but installed it on a window service thread that was at the same time blocking in `sock.Poll(4000)`.
Every mouse event in Windows has to wait synchronously for that thread to return, up to 4 seconds;
the hook was also not removed when windows closed, so as long as ApkStart was alive it kept slowing down the whole system.
Combined with the I/O peak of first-time initialization (`.xz` extraction / `e2fsck` / `resize2fs`),
the foreground could barely get any resources.

The fix:
- The hook is no longer resident unconditionally: it is installed only on a **dedicated message thread** (a `GetMessage` loop), and only when
  an app window is in the foreground and at least one mouse mapping is on; it is removed immediately on focus loss/close; the callback handles only
  7 target messages, and everything else (including all left-button events) is passed straight through with a single `CallNextHookEx`;
- Service main loop `Poll(4000)` → `Poll(50)`;
- `EnumWindows` + `SetWindowPos(SWP_FRAMECHANGED)` changed from "every 2 seconds, forever" to
  "within 8 seconds after embed, and no longer forcing a non-client area recalculation";
- First-time deployment is delayed by 20 seconds to avoid competing with cold boot for I/O.

### Mouse buttons (left click confirm / right click back / wheel swipe)

What is embedded in the app window is the emulator's Qt child window. The native mapping is:

| Input | Native Qt behavior | What ApkStart does |
| --- | --- | --- |
| Left button | Finger tap / hold and drag = swipe | **Not intercepted at all**, passed straight through; this is "confirm" |
| Right button | Also treated as a click, easy to trigger by accident | Intercepts `WM_RBUTTONDOWN/UP/DBLCLK` and sends `input keyevent 4` (back) |
| Wheel | Each notch sends a separate touch event, the picture jerks | Intercepts `WM_MOUSEWHEEL/MOUSEHWHEEL` and merges them into one `input swipe` per 60~90ms window |
| Side buttons | None | Optional: mapped to back / forward (off by default) |

Wheel merging happens in `win/agent.ps1` (`PushWheel` / `FlushWheel`), and translation happens in
`core/pointer.js` (`WheelRouter` → `wheelToSwipe`). Injection goes through the **persistent `adb shell`**
of `AdbClient.input()`, using `echo __APKSTART_<id>__` for acknowledgment and backpressure,
so it does not `execFile` an adb process for every scroll notch, nor let swipe commands queue up in the shell.
Coordinates are mapped from the cursor's normalized position within the LCD, horizontal scrolling produces horizontal swipes, and the resolution is refreshed automatically after rotation.

The hook is installed only while an app window is in the foreground, and removed on switching back to the desktop or closing the window; with right-click back, smooth wheel
and side buttons all turned off, not a single global hook is installed.

### Configurable items (Settings → Mouse controls / Performance and lightweight container)

| Item | Default | Description |
| --- | --- | --- |
| `engine.mouseRightBack` | `true` | Right button = Android back; turning it off restores Qt's "right button also counts as a click" |
| `engine.mouseWheelMode` | `smooth` | `smooth` merged injection / `native` leaves it to Qt notch by notch / `off` no interception |
| `engine.mouseSideButtons` | `false` | Side button back / forward; no global hook is installed when all three are off |
| `engine.liteMode` | `true` | Reduces the vCPU quota; when off, more cores are allocated automatically based on the machine |
| `engine.priorityMode` | `balanced` | With `performance`, qemu uses Normal priority |
| `engine.deepTrim` | `false` | Additionally `pm disable-user` a batch of system background packages; when off they are restored automatically with `pm enable` |

Deep trimming deliberately leaves required components such as `gms` / `systemui` / webview / input methods untouched
(see `container.NEVER_TRIM`), to avoid apps that depend on push and login repeatedly showing errors.

### Lifecycle of a session

```
Cold boot (first time only, or after the AVD is deleted)
  materializeImages → e2fsck/resize2fs → boot_completed → saveSnapshot
        ↓
Open App A: ensure() takes over the resident environment → am start A → attach window
            → beginApp(A): stop other user apps, raise priority, turn on sync/notifications
        ↓
Switch to App B: beginApp(B) → am start B (Android is not restarted)
        ↓
Close the last window: endApp() → force-stop → am kill-all → deviceidle
            → qemu drops to Idle → stop sync/notifications (container parked, not shut down)
        ↓
Idle longer than idleShutdownMinutes: the watchdog shuts down the runtime
(adopted instances previously could not be reclaimed because there was no local proc handle; fixed)
```
