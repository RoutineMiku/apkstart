# ApkStart code walkthrough (for taking over development)

> For engineers who "are going to keep writing code on this project". The goal is not to restate the README, but to answer three questions:
> **what layers the code is split into, which chain each key action actually follows, and where changes most easily go wrong**.
>
> Generated: 2026-11-14 · Corresponds to version **v0.3.5** (development continued from v0.3.4 at commit `e1db34b`) · Repository `RoutineMiku/apkstart`
> Walkthrough baseline: `src/**` has 41 files, about 14,845 lines (js/html/css/ps1), `npm test` = **70 passed / 0 failed**.
>
> **How to read this set of documents**
> - Read this one first (overview + key call chains + problem map, about 360 lines);
> - To change "install / parsing / icons / shortcuts" → `CODE-WALKTHROUGH-PARSE.md`;
> - To change "download / deployment / source switching / online update / path rules" → `CODE-WALKTHROUGH-RUNTIME.md`;
> - To change "boot / window embedding / mouse buttons" → sections 2.3~2.6 here + `docs/ARCHITECTURE.md`.

---

## 0. One-page overview

| Question | Answer |
|---|---|
| What is this | An "Android app runner" on Windows: Electron shell + bundled Android runtime (Google Android Emulator / QEMU full-system virtualization), which installs each Android app as a desktop icon and opens it as a standalone Windows window |
| Architecture in one sentence | **The Electron main process orchestrates, `core/*` provides domain capabilities, a PowerShell window agent does the Win32 dirty work, the renderer does only UI** |
| What it does not do | No hypervisor of its own, no Linux kernel/GPU translation, no NTFS mounting (the shared directory uses sync instead), no reliance on third-party emulators |
| Key dependencies | Parsing is hand-written with zero third-party dependencies at run time (zip/AXML/ARSC/PNG/ICO); only `@napi-rs/lzma` (to unpack .xz images) + Electron |
| Where the data is | Code data `%APPDATA%\apkstart` (settings.json / apps.json / icons / apks / logs), runtime `runtime.dir` (can be on another drive), AVD `runtime.avdDir` (can be on another drive) |
| Where the version comes from | `package.json:version`, read by `app.getVersion()`; CI releases on tag `v*` |

---

## 1. Repository structure

```
apkstart/
├─ src/
│  ├─ main.js                1790 lines  Electron main process: window/tray/single instance/CLI/IPC/lifecycle
│  ├─ preload.js              130 lines  contextBridge security bridge (the renderer's only entry point)
│  ├─ ui/                                renderer (plain HTML/CSS/JS, no framework)
│  │  ├─ index.html / app.js             main UI (app list + settings dialog), app.js 1490 lines
│  │  ├─ shell.html / shell.js/css       app window shell (38px title bar + startup overlay)
│  │  └─ assets/                         logo / appicon.ico / QR code
│  └─ core/                              domain layer (pure Node wherever possible, no Electron dependency)
│     ├─ orchestration   installer.js engine.js container.js
│     ├─ runtime         emulator.js provision.js userdata.js doctor.js layers.js
│     ├─ device          adb.js android.js sharer.js notify.js display.js
│     ├─ window          appwin.js agent.js win/agent.ps1 win/priority.ps1 windowctl.js pointer.js
│     ├─ parsing         zip.js axml.js arsc.js apk.js png.js shortcut.js assoc.js
│     └─ download/update download.js sources.js updater.js store.js logfile.js
├─ build/                    packaging pipeline (pack.js / prepare-runtime.js / slim-runtime.js / zip.js / seed/)
├─ test/                     run-tests.js(8) + engine-test.js(11) + auto-test.js(53) + a pile of real-machine probe scripts
├─ tools/                    release and real-machine check scripts (publish-gitee.js, check-*.js, e2e-boot.js)
├─ docs/                     ARCHITECTURE.md, images/, promo/, this document
├─ engine/                   runtime download cache (gitignored, only a README)
└─ .github/workflows/        ci.yml (tests on two Node versions), release.yml (portable + full + Gitee sync)
```

**Call direction between layers** (upper layers may depend only on lower ones):

```
ui/*  ──preload(contextBridge)──▶  main.js
main.js ──▶ installer.js / engine.js / appwin.js / updater.js / sharer.js …
installer.js ──▶ apk.js ──▶ zip.js / axml.js / arsc.js / png.js / shortcut.js
engine.js ──▶ emulator.js ──▶ provision.js(paths/disk guard) + userdata.js(ext4) + adb.js
appwin.js ──▶ agent.js ──TCP JSON──▶ win/agent.ps1(C# P/Invoke)
all layers ──▶ store.js (settings/list persistence)
```

---

## 2. Key call chains (read these before changing code)

### 2.1 Double-click an APK → installed, with a desktop icon created

```
Double-click .apk in Explorer
 → HKCU\Software\Classes\ApkStart.apk (registered by assoc.js, no administrator rights)
 → ApkStart.exe "C:\x\a.apk"
 → main.js parseArgs() → runInstall(filePath)              main.js:537
     ├ reentrancy guard: installBusy (repeated clicks/drags run once) main.js:540
     ├ installer.install()                                 installer.js:141
     │   ├ /\.(apks|xapk)$/ → parseBundle() (unpacks splits to a temp dir) installer.js:26
     │   ├ parseApk()  →  zip.js → axml.js → arsc.js        apk.js:75
     │   ├ isArmOnly(meta) && no Play image →
     │   │     ensureCompatImage() + switchToCompat()        installer.js:159
     │   └ runtime.ensure()  → see 2.3
     ├ installer.finishInstall()                            installer.js:179
     │   ├ emulator.invalidateSnapshot() (the old snapshot is void after install)
     │   ├ adb install -r -g -t (on NO_MATCHING_ABIS, switches to the compat image and retries)
     │   ├ write icon PNG + iconToIco() (WebP is decoded by the renderer process) main.js:213 decodeIcon
     │   ├ back up the APK to apks/ (for automatic reinstall later)
     │   ├ resolveLauncher(): the LAUNCHER resolved by the system wins    adb.js
     │   ├ store.upsertApp()
     │   └ createShortcut(): two .lnk copies, desktop + Start menu        installer.js:286
     └ notify / refresh the Explorer icon cache
```

**Why `resolveLauncher` must run after installation**: the "main Activity" parsed from the APK is often not the real LAUNCHER (for Hongguo Short Drama it is `SplashActivity`, not `MainFragmentActivity`); using the wrong entry skips initialization → it crashes after 3~8 seconds. See `docs/ARCHITECTURE.md`.

### 2.2 Double-click a desktop icon → the app window appears

```
<app name>.lnk → ApkStart.exe --launch <pkg> (the lnk is written by shortcut.js, with an AppUserModelId)
 → main.js parseArgs() accepts only the com.foo.bar form   main.js:201
 → instance already running? second-instance → runLaunch() main.js:1477
 → runLaunch(pkg)                                          main.js:606
     ├ openAppWindow(): immediately opens a title-bar-only window + startup overlay main.js:286
     ├ armAgent(): first sends the scope to the window agent and turns on "persistent suppression" main.js:1547
     ├ installer.launch()                                  installer.js:385
     │   ├ runtime.ensure() (see 2.3)
     │   ├ beforeStart → prepareForeground() (immersive/animations off/dismiss lock screen)
     │   ├ app not in the current runtime? reinstall from the backup APK   installer.js:404
     │   ├ grantRuntimePermissions()
     │   └ startApp() + staysAlive() (25s window / alive 4s in a row)
     │        retries 3 times on failure → pm clear + grant permissions again → launch once more
     │        crash with evidence(APP_CRASHED) → switch to the compat image automatically and redo
     ├ appWin.embed(): SetParent embeds the emulator window appwin.js:213
     └ runtime.beginApp(pkg): stop other apps, raise priority, turn on sync/notifications  engine.js:901
```

**Embedding is not "screen casting"**: it takes the emulator's own Qt child window, `SetParent`s it into the Electron host window, then `SetWindowPos`es it to the client area rectangle. Therefore:
- the picture is natively rendered at native 60fps, and mouse and keyboard go straight into the guest;
- `app.disableHardwareAcceleration()` is mandatory, otherwise Chromium's DirectComposition layer covers the child window (`main.js:72`);
- when closing the window you must **park first (SetParent(NULL)+SW_HIDE) and then destroy the host**, otherwise Windows reparents the child window to the desktop (`appwin.js:318` / `agent.ps1:990`).

### 2.3 `runtime.ensure()`: what a boot actually does

`engine.js:796 _ensureInner()`, tried in order; **returns as soon as any step succeeds**:

1. `client.isOnline()` → a device is already online: `prepare()` and reuse it;
2. `adoptExisting()` (`engine.js:708`) → scans the ports of emulators still alive (`tasklist` + `netstat` to find qemu's listening ports, no guessing 5554), and after `adb kill-server` does `connect` + `getprop sys.boot_completed` one by one; whatever can be taken over is reused;
3. `adb devices` already has `emulator-NNNN` → reuse;
4. process alive but device offline → `emulator.stop()` and start over;
5. the only remaining path (since 0.5.6 there is no third-party base and no attach mode):
   - `provisioner.materializeImages()` extracts the `.xz/.gz` system images (instant if already extracted);
   - `checkEnv()` decides whether adb/emulator/sysimg are all present;
   - `killOrphanEmulators()` clears leftover qemu (otherwise the AVD lock is FATAL);
   - `bootEmulator()` → `emulator.start()` (see 2.4) → on success `prepare()` (ensureFreeform + watchdog) → saves a snapshot when idle after 20s.

The outer layer of `ensure()` is an **idempotent Promise** (`engine.js:787`): when prewarm and a user click happen at the same time, only one machine is started, avoiding contention for the AVD lock.

### 2.4 `emulator.start()`: the auto-degrading boot loop

The core of `emulator.js` is "`doctor.planVariants()` generates up to 4 parameter sets → tries them one by one → each is judged by a probe → on process crash/fatal log, move to the next set":

- parameters are derived by `doctor.chooseProfile()` (memory/cores/LCD/GPU/data partition/port); `liteMode` reduces vCPUs to 1/4 of physical cores (2~3);
- `gpuMode=auto` picks the backend by emulator version (`host` for 37.x, `swiftshader_indirect` for older ones), with `software` as the last resort;
- `badGpu` remembers backends that "crashed right after the last launch" (the key includes the emulator version, so an upgrade invalidates it automatically);
- each probe round sends only **one** adb command (`getprop sys.boot_completed; pm path android`); after 6 failed rounds in a row, `resetAdbServer()` self-heals automatically;
- **the `/data` partition is built by ApkStart itself** (`userdata.js` + `ensureDataPartition()`, `emulator.js:348`): the `userdata.img` in the official image is only a 1MB all-zero placeholder, and launching `emulator.exe` directly skips formatting → the guest falls into a recovery reboot loop. So on first launch a 4KB-block ext4 is written by hand (with `FILETYPE|ENCRYPT`, `ext_attr`), then grown to the configured capacity with the bundled `qemu-img resize` + `resize2fs`.

### 2.5 Storage/path rules (all the drive-change issues are here)

| Concept | Code location | Default | Can be moved to another drive |
|---|---|---|---|
| Code data directory `DATA_DIR` | `store.js:10` | `%APPDATA%\apkstart` | No (when drive C is tight, caches are moved to the AVD drive by `relocateUserDataIfCrowded()`, `main.js:50`) |
| Runtime root `paths().root` | `provision.js` | `DATA_DIR\runtime` | Yes: `runtime.dir` |
| AVD directory `paths().avdHome` | `provision.js` | `DATA_DIR\avd` | Yes: `runtime.avdDir` |
| System image extraction directory `paths().sysImgRoot` | `provision.js` | `DATA_DIR\system-images` | Follows the runtime root (**must use the same rules as the destRoot of `materializeImages`**; this once left two copies on drive C) |
| Shared directory | `store.js:99` | `%USERPROFILE%\ApkStartShared` | Yes: `sharedDir` |

### 2.6 Window agent (`agent.ps1`): why it exists

Node's `windowsHide` cannot reach the `qemu` / `netsimd` console windows that the emulator itself spawns detached (the windows belong to `conhost.exe`, so the pids do not match). So there is a **persistent PowerShell process** with embedded C# + P/Invoke, directed over local TCP with one JSON per line:

| Command | Effect |
|---|---|
| `scope {dirs, pid}` | Declares "only processes in these directories count as ours" + the main process pid. **Without a scope, not a single window is touched** |
| `embed {host,x,y,w,h}` | `SetParent` + `SetWindowPos` embeds into the host window; refused if the host pid is not the main process (`host-not-ours`) |
| `fit` | Re-lays out the child window following host window resize/move |
| `park` | Detach + hide (must be done before the host is destroyed) |
| `boothide on/off` | Persistent suppression: periodically `ShowWindow(0)` on the emulator main window/toolbar/black console windows, skipping the embedded one |
| `hook on/off {right,wheel,side}` | Global mouse hook (right-click back / wheel merging / side buttons), **installed only while an app window is in the foreground, removed on focus loss** |
| `rotate` / `hide` / `show` / `probe` / `windows` / `consoles` / `quit` | The rest |

**The core lesson of v0.3.4: a class name is not an identity; the process path is.** The old version recognized windows by `QWindowIcon`, but WeChat 4.x is also Qt6 with exactly the same class name → "open ApkStart and the WeChat window disappears". Now every decision goes through `IsOurs(pid)` first (`agent.ps1:168`), and black console windows are handled via the conhost parent process chain + a title containing a scope directory (`agent.ps1:219`).

---

## 3. Responsibilities and key interfaces of each layer

### 3.1 `main.js` (main process orchestration)

| Block | Lines | Description |
|---|---|---|
| Pre-launch decisions | 40-72 | `relocateUserDataIfCrowded()` (moves caches when drive C is tight), `disableHardwareAcceleration()` |
| Full edition auto takeover | 97-171 | `runtime/` next to the exe + any complete image → writes `runtime.dir` and turns on compat mode automatically; requires `sameTree` (only accepts the directory tree under the current EXE), to prevent a moved portable version from still using the old package |
| Single instance + arguments | 196-209, 1473-1482 | `--launch <pkg>` / `<path.apk>` / `--autostart`; second-instance dispatches to the running instance |
| Tray | 468-530 | Direct access to the first 8 apps, fullscreen toggle, rebuild shortcuts, check for updates, quit |
| Install | 537-573 | `runInstall()`: reentrancy guard + errors raise only one system notification |
| Launch | 606-662 | `runLaunch()`: see 2.2 |
| Update | 579-604 | `runUpdate()`: `updater.prepare()` → `apply()` → quit and let the script take over |
| IPC | 702-1469 | About 120 channels, grouped by domain (apps/apk/settings/display/runtime/provision/doctor/android/update/window/shell) |
| Lifecycle | 1484-1790 | Assembles all objects in `whenReady`; `before-quit` exits in two stages (park windows first, then really quit) |

**IPC naming convention**: `domain:action`; the renderer can only call through `window.apkstart.*` exposed by `preload.js`, and event pushes are on a whitelist (`preload.js:120`).

### 3.2 `core/engine.js` (runtime lifecycle)

Exports `class Runtime`: `ensure / prewarm / boot / stop / adoptExisting / beginApp / endApp / status / diagnostics / cleanup / dispose`.
Key invariants:

- `ensure()` and `prewarm()` are both idempotent Promises;
- `dispose()` **never force-kills qemu** (force-killing truncates a quickboot snapshot being written → only a cold boot next time);
- an adopted instance has no local proc handle, so `vmRunning` must also check `adb isOnline()`, otherwise the watchdog can never reclaim it;
- idle reclaim watchdog runs every 60s: stops only when `idleShutdownMinutes` has expired and there is no active app.

### 3.3 `core/emulator.js` (emulator adapter)

Responsibilities: AVD creation/parameter generation/process launch/probe/snapshots/priority/ports/orphan cleanup/data partition. Public: `start/stop/running/scheduleSnapshotSave/saveSnapshotNow/cancelSnapshotSave/invalidateSnapshot/ensureDataPartition/resizeDataPartition/dataInfo/setPriority/killOrphanProcesses/resetAdbServer/versions`.
The pitfalls are concentrated in the file header comments (`emulator.js:330-347`): block size must be 4096, the `encrypt` bit must be added last, `ram.bin` vs `ram.img`, `emulator.exe` is only a launcher.

### 3.4 `core/adb.js` (device operations)

`class AdbClient`: `isOnline/shell/exec/install/installMultiple/uninstall/startApp/forceStop/clearData/runningPackages/wmSize/setOrientation/keyBack/keyForward/input/prepareForeground/grantRuntimePermissions/dismissPermissionDialog/resolveLauncher/ensureFreeform/devices/connect/killServer`.
Key to performance: a **persistent `adb shell` input channel** (`input()` uses `echo __APKSTART_<id>__` for acknowledgment/backpressure), so right-click back and the wheel no longer spawn an adb process per notch.

### 3.5 `core/installer.js`

See 2.1. Two further "auto repair" paths worth remembering: `switchToCompat()` (after switching images, reinstalls the installed apps from the backup APKs) and `ensureShortcuts()` (at startup, fills in icons/shortcuts that old versions failed to create).

### 3.6 `src/ui/`

- `app.js`: a single-file state machine (a `state` object + a pile of render functions), no framework; all backend calls are `await window.apkstart.xxx()`;
- install progress: a sticky toast in `installFiles()` + `install:progress` events, **on failure `off()` first, then `dismiss()`** (this was the cause of the old "failure message loops forever");
- `shell.html/js`: the app window shell, with only the rotate/minimize/maximize/close buttons + startup overlay.

### 3.7 Persistence `core/store.js`

`getSettings()` does `deepMerge(DEFAULT_SETTINGS, disk values)` every time and **force-migrates** three historical settings (`headless=false` / `hideAfterLaunch=false` / `freeform=false`);
`saveSettings()` writes tmp + rename (atomic write) and handles translating `resourceMode` → `liteMode/priorityMode/renderSize`.
`apps.json` is an array `{ apps: [...] }`, and `upsertApp` merges by `package`.

---

## 4. Build / release pipeline

| Command | Script | Output |
|---|---|---|
| `npm run pack` | `build/pack.js` | `dist/ApkStart-win64-portable/` (~226MB unpacked, downloads the runtime on first launch) |
| `node build/zip.js <dir> <zip>` | `build/zip.js` | 7-Zip `-mx=9` compression + self-verification with the in-house zip parser; **fails outright above 100MiB** (Gitee per-file limit) |
| `npm run runtime` | `build/prepare-runtime.js` | `build/runtime/` (slimmed emulator + image xz/gz + `build/seed/userdata.img.gz`) |
| `npm run build:exe` | The two steps above + `electron-builder --win nsis` | `dist/release/ApkStart-<ver>-Setup.exe` (~1.32GB, runtime included) |
| `npm test` | `run-tests.js` + `engine-test.js` + `auto-test.js` | 70 pure Node tests |
| `npm run test:boot` | `test/boot-test.js` | Real boot of an Alpine guest, verifying QEMU parameters/disk creation/graceful shutdown |
| `npm run selftest` | `scripts/selftest.js` | End-to-end acceptance against an installed device (adb/version/freeform/shared directory; `--apk` runs the full install→launch→screenshot) |

`.github/workflows/ci.yml`: Windows × Node 20/22 runs `npm test` + `test/pointer-hook-logic.ps1` (to keep the mouse buttons from being broken).
`.github/workflows/release.yml`: tag `v*` → `build` job (portable zip → GitHub Release → sync to Gitee; a missing `GITEE_TOKEN` fails outright rather than silently skipping) + `full` job (assemble runtime → xz → NSIS Setup → upload to Release + complete runtime package zip).

**Release checklist** (summarized from past pitfalls):
1. the version in `package.json` must be bumped (otherwise the client decides it is "already up to date");
2. write `.github/release-notes-<tag>.md` and it is used, otherwise `--generate-notes`;
3. the `full` job takes ~40 minutes (xz compression of 1.1GB);
4. Gitee uses `tools/publish-gitee.js`, preferring the whole package and splitting only when over the limit;
5. after releasing, verify "release package == code": check that `agent.ps1` inside the zip contains `SetScope`/`IsOurs`, and the `package.json` version.

---

## 5. Testing and real-machine verification tools

- **Pure Node regression** (mandatory in CI): `test/auto-test.js` covers the doctor parameter matrix, the container state machine, the downloader/dual sources, pointer logic, log rotation and so on;
- **Real-machine probes** (run manually on this machine, cannot run in the sandbox): `tools/check-windows.js` (leaks of any window during boot), `check-console.js` (black windows), `check-launch-clean.js` (install+open+embed), `check-quit-clean.js` (leftovers on quit), `check-update.js` (real GitHub API), `e2e-boot.js` (cold/warm boot timing);
- **UI smoke**: `electron . --smoke out.png`, with `--settings` / `--perf` / `--download` to capture the sections of the settings page;
- **PS logic tests**: `test/pointer-hook-logic.ps1` drives the hook callback by reflection; `agent-compile.ps1` only verifies that the C# compiles.

> Verified environment on this machine (the development machine): **Node 22.22.2 / npm (`.workbuddy/binaries/node`)**, **PortableGit 2.55**, Electron 33.4.11 (`node_modules/electron/dist`), runtime `D:\ApkStartRuntime` (emulator 37.3.9.0 + AEHD Operational), AVD `D:\ApkStartData`, data `%APPDATA%\apkstart`.

---

## 6. Current problem map (the most worthwhile things to read first when taking over)

### 6.1 Known hotspot bugs (with GitHub issues)

| Issue | Symptom | Located code |
|---|---|---|
| #21 Installing 2GB+ hangs | Large APK reports an error and "keeps spinning at the bottom right" | `apk.js:78` `fs.readFileSync(filePath)` reads the whole package and hits Node's single-Buffer limit; should use the `ZipFile` already in `zip.js` (streams the central directory from an fd) |
| #20 / #25 Cannot boot (0xC0000005) | The emulator prints Userspace boot properties, then `exit 3221225477` | Both cases are NVIDIA + emulator 37.3.9.0 + `-gpu host`; the runtime version on this machine is the same, so it can be reproduced locally |
| #26 Installation too slow / stuck preparing the runtime | First deployment stops at download | `provision.installRuntimePack()` / the official-source file-by-file download path; Gitee rate-limit circuit breaker |
| #23 Portable version has a runtime directory set but still downloads to AppData | Inconsistent path rules | The linkage between `paths().root` and `materializeImages` / `sysImgRoot` (see 2.5) |
| #27 / #28 WeChat and UU Remote windows get hidden | Fixed in v0.3.4 (scope/IsOurs) | `agent.ps1:168`; users just need to upgrade |
| PR #18 / #22 | Duplicate of already merged implementations | #18 superseded by `b3fc7c2`; the `_qemuImg` argument order in #22 is already corrected at `emulator.js:403` |

### 6.2 Confirmed implementation defects (checked line by line during the walkthrough, not fixed)

| # | Location | Defect | Impact |
|---|---|---|---|
| 1 | `apk.js:78` / `installer.js:27` | `fs.readFileSync` reads the whole APK | 2GB+ is bound to blow up (issue #21); parsing large packages on low-memory machines is also dangerous |
| 2 | All of `zip.js` | **No Zip64** (`zip.js:29-30,37,161-162,180`) | With >65535 entries, entries are silently dropped; a single entry >4GiB gives a direct `RangeError` (system images/update packages will hit it sooner or later) |
| 3 | `assoc.js:62-63` | The "preserve the user's original association" promised in the comment does not exist; uninstall unconditionally clears the `.apk` default value | The user's original APK association is wiped; the module has zero tests |
| 4 | `logfile.js:19-21` | Deletes first, then renames, when `bak === file` | File names that are not `*.log` lose logs (`appLog` happens to be `app.log`, so it has not surfaced) |
| 5 | `provision.js:531` + `sources.js:412` | At the start of deployment a fixed `percent:1`, then **serial** speed tests of each address, up to 9s each | 4 candidates = 30s+ with zero progress → users think it is "stuck preparing the runtime" (issue #26) |
| 6 | `provision.js:575-576` / `:790` | `.xz` extraction failure is swallowed by two layers of `catch` | Progress stops at 99% and then jumps back to "改用官方源补齐" (completing from the official source), downloading another 1.4GB for nothing |
| 7 | `provision.js:262-277` | The `need` table of `guardDisk` lacks a `'runtime'` item and estimates only 1536MB | Whole package + extraction actually needs about 5GB; the disk can still fill up after the guard passes |
| 8 | `updater.js:80` | Portable fallback `/\.zip$/i` | When some release only has `ApkStart-runtime-*.zip`, it is mistaken for the update package and extracted into the program directory |
| 9 | `main.js:165-168` | `bootstrapBundledRuntime()` directly overwrites the user's `runtime.dir` when "the portable directory carries a runtime" | "Set a runtime directory but it still downloads to AppData" (issue #23) |
| 10 | `main.js:213` / `shortcut.js:120` | WebP icons depend on decoding in a hidden BrowserWindow | In pure Node / no-GUI scenarios it silently falls back to the brand placeholder image, and "decode failed" is indistinguishable from "no icon" |
| 11 | `apk.js:29,67` | The icon format whitelist has only `.png`/`.webp`, and XML `<bitmap>` is not recursed into | `.jpg` icons and adaptive-icon combinations extract the wrong image |
| 12 | `arsc.js:65-77` | Config scoring uses made-up constants (`anydpi` penalty 500, `language` penalty 40) | Chinese apps may get an English name; the three entry encodings have zero tests and silently fall back to the default value on error |

### 6.3 Structural problems (for the next stage)

1. **Unify the large-file path**: switch `apk.js` / `installer.parseBundle()` to the existing `ZipFile` (fd streaming, from `zip.js:128`); peak memory drops from "file size" to "a few MB", which also solves the 2GB limit. Note that the `read()` semantics of the two classes differ (`ZipArchive` returns null / `ZipFile` throws), so add `has()` checks when replacing;
2. **Add Zip64**: when `0xffff/0xffffffff` appears in the EOCD, locate the Zip64 EOCD (`0x06064b50`) and locator (`0x07064b50`) and switch the 4 fields to u64;
3. **Split large files**: split the IPC registration in the 1790-line `main.js` by domain into `src/main/ipc/*.js`; split the 1064-line `emulator.js` into three parts: "parameter matrix / snapshots / data partition";
4. **Insufficient diagnostics** (the reports in #20/#25 have `attempts: []`, `bootLog: []`): on failure, write `emulator.attempts` and the tail of emulator.log into the diagnostic report, and translate the exit code into Chinese (`3221225477` = 0xC0000005 access violation);
5. **GPU compatibility layer**: `-gpu host` crashes with some NVIDIA drivers + emulator 37.3.9; the `badGpu` mechanism can be extended with a rule "exit code 0xC0000005 → downgrade automatically and remember";
6. **Test gaps** (ordered by risk): AXML/ARSC have no synthetic byte cases (the whole section is skipped when real APK fixtures are missing → zero coverage in CI), zero assertions on `arsc.resolve()`, no cases for `.apks/.xapk`, zero coverage of `assoc.js`, `pngToIco`/`writeShortcut` are not in `npm test`;
7. **Gitee assets differ from GitHub** (Gitee has only the portable package for v0.3.4): the release flow already has `publish-gitee.js`, but CI needs the `GITEE_TOKEN` secret not to fail.

### 6.4 The most failure-prone links in the deployment chain (11-item quick reference)

| Symptom (from the user's view) | Code location | Mechanism |
|---|---|---|
| Stuck at "preparing runtime" 1~3% | `provision.js:531` + `sources.js:412` | Serial speed tests, no byte progress |
| Stops at 99% then jumps back to "改用官方源" (switching to the official source) | `provision.js:575-576,790` | `.xz` extraction failure is swallowed |
| "Set a runtime directory but it still downloads to AppData" | `provision.js:217-224,726` + `main.js:165-168` | The three branches of `sysImgRoot` keep using the old directory + full edition takeover overwrites the setting |
| Reports insufficient space although the disk has enough | `provision.js:262-277` | The guard estimates only 1.5GB |
| Progress stuck at 95% | `download.js:446-503` | A slow source drags the last chunk; low-speed source switching + guaranteed settle have been added |
| The whole download is void after a connection drop | `download.js:155,188-191` | Seeing a half-finished file degrades to a single stream |
| Update stuck at "正在替换程序" (replacing the program) | `updater.js:271,280-285,315-323` | The overwrite script **must not be detached**, security software blocks it |
| 1.5GB of extra files in the program directory | `updater.js:80` | The complete runtime package is treated as the update package |
| Some release on Gitee has no installer | `release.yml` + `sources.js:172-204` | Missing token fails outright; parts must be contiguous part1..N |
| Still uses the old address after switching sources | `main.js:819-825` | `provision._cache.*` has no invalidation entry point, restart needed |
| AVD judged "已被占用" (already in use) | `layers.js:87-90` + `engine.js:856` | Leftover `*.lock`, reclaimable from the cleanup panel |

> **Three "look here first" tips for whoever takes over**
> 1. One function alone explains eight out of ten deployment problems: `Provisioner.checkEnv()` (`provision.js:367`);
> 2. Path rules exist in only one place: `Provisioner.paths()` (`provision.js:197`); new code that writes runtime files must get paths from here;
> 3. Download strategy is all gathered in `Sources` + `downloadMulti`; do not write another one in `provision.js`.

### 6.5 Local fix record (v0.3.5-dev, not released, not pushed)

2026-11-14, second development round: only the local workspace was changed, `npm test` **grew from 98 to 113 items, all green**
(run-tests 3→8 + engine-test 25 + auto-test 70→80, adding regression cases for synthetic APK / .xapk split packages /
materializeImages / Zip64 / update assets / 0xC0000005 / log edge cases / persisting failures / launch component joining and so on),
and one end-to-end verification of a real cold boot (25s) / warm boot (5s, snapshot hit) / graceful shutdown (snapshot saved) was run;
**measured with a 2.15GB synthetic APK: parsing 18ms, process RSS 47MB** (the old path needed about 2.2GB of contiguous memory),
and `assoc` went through a "back up → register → unregister → restore" round trip against the real registry of this machine
(the machine's original association `MuMuPlayer.apk` was restored as it was).

| # | What was fixed | Location | Why |
|---|---|---|---|
| 1 | `parseApk` / `parseBundle` switched to file-based ZIP streaming reads | `apk.js:80-95`, `installer.js:27-60` | 2GB+ APKs no longer hit Node's single-Buffer limit; each split of a split package is also streamed to disk |
| 2 | ZIP supports Zip64 (EOCD locator + extra id=0x0001) | `zip.js:9-92`, `zip.js:151-236` | >65535 entries are no longer silently truncated; very large entries no longer go out of bounds/lose offsets |
| 3 | `adb install` timeout scales with package size (capped at 20 minutes) | `adb.js:105-114` | push + dexopt of a 2GB package exceeds the fixed 4 minutes |
| 4 | Deployment: speed test now shows progress (source i/n, 6s/source) | `sources.js:408-424` | "Stuck preparing runtime" is no longer a 30-second stretch with no progress |
| 5 | Image extraction failure is no longer swallowed; changed to `.part` + atomic rename; the "already extracted" check changed to not smaller than the compressed file size (a half image gets re-extracted) | `provision.js:766-826` | The old version stopped at 99%, then jumped back to the official source and downloaded another 1.4GB; a half system.img was treated as complete |
| 6 | `guardDisk('runtime')` gained a 5000MB estimate | `provision.js:262-268` | Whole package + extraction peaks at about 4.7GB; the old estimate was only 1.5GB |
| 7 | A runtime directory set manually by the user is no longer overwritten by the bundled runtime | `main.js:136-162` | issue #23 "set a directory but it still downloads to AppData" |
| 8 | The updater's `.zip` fallback excludes `ApkStart-runtime-*.zip` | `updater.js:73-88` | Prevents extracting the 1.5GB complete runtime package as the program package when a release lacks the portable package |
| 9 | 0xC0000005 diagnostic rule + automatic GPU downgrade + persisting failures | `doctor.js:320-330`, `emulator.js` (`describeExitCode` / `_persistFailure` / `lastFailure` / `tailLogFile`), `engine.js:diagnostics` | issue #20/#25: the root cause of `attempts: []`, `bootLog: []`, UNKNOWN in the report was that the data existed only in memory |
| 10 | `assoc` restores the user's original `.apk` association on uninstall | `assoc.js:40-135` | The old implementation unconditionally cleared the default value (the protection promised in the comment did not exist) |
| 11 | Log rotation `bak === file` edge guard | `logfile.js:15-30` | Non-`.log` file names were deleted first and then renamed, losing logs |
| 12 | Icons: jpg added to the whitelist, XML icons recurse 3 levels, the placeholder is distinguishable and gives a soft warning | `apk.js:27-115`, `shortcut.js:109-140`, `installer.js:210-235,289-300` | `.jpg`/adaptive-icon/layer-list icons no longer all become placeholders; the user is told when one really cannot be decoded |
| 13 | Install failure UI: error messages are all funneled through `install:error`, which clears the "正在安装" (installing) spinner | `ui/app.js:469-520,1446-1460`, `main.js:566` | "An error is reported but the bottom right is still loading" in issue #21 |
| 14 | New "synthetic APK" regression tests: a hand-built AXML manifest + PNG icon + ABI directory, covering the `attributeStart` base, non-namespaced `package`, integer attributes and launch Activity parsing; `.xapk` split packages and `materializeImages` (extract/skip/a bad image leaves no half file) have dedicated cases too | `test/lib/make-apk.js`, `test/run-tests.js`, `test/auto-test.js` | Zero axml/apk coverage in CI when real APK fixtures are missing; image extraction is the most fragile step of deployment |
| 15 | **After a fresh install, clicking the icon shows only the Android desktop**: `startApp` unconditionally joined `${pkg}/${activity}`, while what `resolveLauncher`/newly installed records store is the full component `pkg/class` → the `am start` component became `pkg/pkg/class`, and the system cancelled it outright (result code=-92). Added `componentArg()` to unify the two forms, and `parseResolvedActivity()` tolerates trailing blank lines/priority lines | `adb.js:105-131,520`, `test/auto-test.js` | This is an **existing upstream bug** found in real testing (also present in v0.3.4); it affects only "newly installed/reinstalled apps", and an old apps.json (bare class names) does not trigger it |

> Still not done (left for the next round): splitting the `main.js` IPC, splitting `emulator.js`, making the `arsc` config scoring configurable,
> extracting the tray/update menu from the 1790-line `main.js`, synthetic byte cases for `arsc.js` (`axml.js`/`apk.js`
> are already covered by the "synthetic APK" cases in `test/run-tests.js` and no longer depend on external fixtures).

---

## 7. Appendix: module quick reference

### 7.1 `src/core` export signatures

| Module | Main exports |
|---|---|
| `store.js` | `DATA_DIR/ICON_DIR/APK_DIR`, `getSettings/saveSettings/getApps/saveApps/upsertApp/removeApp/getApp/iconPath/apkPath/ensureDirs/DEFAULT_SETTINGS` |
| `engine.js` | `class Runtime`, `MONITOR_PORT` |
| `emulator.js` | `class EmulatorEngine` |
| `provision.js` | `class Provisioner` (`paths/checkEnv/installAdb/installEmulator/installSystemImage/installPlayImage/installAehd/installQemu/materializeImages/installRuntimePack/guardDisk/emulatorAccel/hypervisor`) |
| `installer.js` | `class Installer`, `accentOf` |
| `adb.js` | `class AdbClient`, `friendlyInstallError`, `friendlyLaunchError` |
| `apk.js` | `parseApk` |
| `zip.js` | `class ZipArchive` (whole package in memory), `class ZipFile` (fd streaming) |
| `appwin.js` | `class AppWindow`, `TITLEBAR_H` |
| `agent.js` | `class WinAgent`, `AGENT_SCRIPT` |
| `doctor.js` | `hostInfo/freeDiskMB/gpuCandidates/lcdFor/shortPath/liteProfile/chooseProfile/overridesFromSettings/autoProfile/planVariants/isPortFree/snapshotKey/imageIdentity/diagnose/describeProfile/writeReport/vcRedistOk` |
| `updater.js` | `class Updater` (`check/prepare/apply`, `repoUrl`) |
| `sources.js` | Dual-source listing/speed test/cache/circuit breaker (see `_wip-provision-stack.md` for details) |
| `download.js` | `downloadMulti` / single stream / resume / watchdog (see the same document) |
| `container.js` | `nextSessionState/buildSessionCommands/buildIdleCommands/buildRestoreCommands/NEVER_TRIM` |
| `pointer.js` | `pointerOptions/hookOptions/wheelToSwipe/WheelRouter/isInputCommand` |
| `layers.js` | `summary/prune` (container layer inventory and reclaim) |

### 7.2 Related documents

- `docs/ARCHITECTURE.md`: user-facing architecture and design trade-offs (including the "container model" and "mouse buttons" sections);
- `docs/CODE-WALKTHROUGH-PARSE.md`: **file-by-file walkthrough of the offline parsing stack** (zip / AXML / ARSC / PNG / apk / shortcut / assoc / version / logfile / display), with each file's interface signatures, line-level pitfalls, call sites, test coverage and memory profile;
- `docs/CODE-WALKTHROUGH-RUNTIME.md`: **file-by-file walkthrough of the download/deployment/update stack** (sources / download / provision / updater / store / layers / notify / android), including dual-source selection, mixed-source chunking, resume, path rules, the update overwrite script, and a 14-item quick reference for deployment problems.

### 7.3 Parts that can only be verified on a real machine (not covered by sandbox/CI)

- The full boot flow and no window leaks: `tools/check-windows.js`, `check-console.js`, `check-launch-clean.js`, `check-quit-clean.js`;
- Cold/warm boot timing: `tools/e2e-boot.js` (historical data: cold boot ~23s, snapshot hit ~5s, end to end including pre-probes 30.7s / 13.7s);
- Update chain: `tools/check-update.js` (real GitHub API + real overwrite script);
- Mouse buttons, embedding, rotation: `test/pointer-hook-logic.ps1`, `test/embed-probe*.ps1`, `test/win-*.ps1`.
