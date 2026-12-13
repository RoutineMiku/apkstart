# Microsoft Store (MSIX) edition

The goal of the scripts in this directory and the app changes is to produce a **"one download, ready to use"** Microsoft Store
package: it already contains the Android emulator, platform-tools and the system image, and the user needs no online deployment at all.

> Current status in one sentence: **the packaging pipeline is ready; whether it can actually be listed depends only on whether you have a Partner Center account.**
> Everything automation can do (manifest, icons, packaging, self-signing, verification) is in this document;
> what has to be done manually on the web (registering an account, uploading, filling in the listing, submitting for review) is listed at the end.

---

## 1. How it differs from the current NSIS installer

| | NSIS (`npm run build:exe`) | MSIX (Store edition) |
|---|---|---|
| Install location | `%LOCALAPPDATA%\Programs\ApkStart` (writable) | `C:\Program Files\WindowsApps\...` (**read-only**) |
| User data directory | `%APPDATA%\apkstart` | `%USERPROFILE%\ApkStart\data` |
| Runtime location | Installed into the install directory, writable | Run read-only directly inside the package; the image is expanded into the data directory |
| Self-update | Supported (download → replace exe → restart) | **Disabled**, updates go through the Store |
| Hardware acceleration | WHPX, or automatically download and install the AEHD kernel driver | **WHPX only** (MSIX does not allow installing drivers or elevating) |
| Signing | Not needed (the user bears SmartScreen themselves) | No need to sign when submitting; the Store re-signs |

Why the data directory moved out of `%APPDATA%`: for MSIX full-trust apps, **writes** under `%APPDATA%` / `%LOCALAPPDATA%`
are redirected to `%LOCALAPPDATA%\Packages\<package family name>\LocalCache\...`, while environment variables and
APIs still return the real pre-redirection paths. We spawn `emulator.exe` / `adb.exe` from the data directory,
and as soon as the child process and parent process have inconsistent "views" of these paths, it turns into "the file is clearly there but cannot be found".
By putting the data directory in `%USERPROFILE%\ApkStart` (outside AppData, not subject to virtualization), parent and child processes see
the same real files, and this class of problem disappears at the root. See `STORE_BUILD` in `src/core/store.js` for the code.

---

## 2. How to build this package

### 2.1 Three routes, pick one

**A. Fully offline (recommended, most reliable)**

```powershell
node build/pack.js      # produces dist/ApkStart-win64-portable (shell, about 228 MB)
node build/msix.js      # automatically copies build/runtime into the package, then builds the MSIX
```

`build/msix.js` preferentially uses `dist/ApkStart-win64-portable` as the payload (no network needed), and
copies `build/runtime` into `app\resources\runtime` itself — equivalent to electron-builder's
`extraResources`, but without pulling toolsets from a CDN. If `build/runtime` does not exist, first run
`node build/prepare-runtime.js` (or `npm run runtime`).

**B. One command (via electron-builder)**

```powershell
npm run build:appx
```

It runs `electron-builder --win appx --x64 --config electron-builder.yml` and produces
`dist/release/ApkStart-<version>.appx`. ⚠️ This step downloads electron-builder's own
toolset from a CDN; **with no network or an unstable one it only extracts halfway** (only `electron.exe` is left in `win-unpacked`,
and `resources/runtime` is not copied), so packages built afterwards will lack the runtime. If you hit this, go back to A.

**C. Assemble the package yourself (most control)**

```powershell
npx electron-builder --win dir --x64 --config electron-builder.yml
node build/msix.js --payload dist/release/win-unpacked

# To try installing it locally, add --sign (generates a self-signed certificate and signs)
node build/msix.js --sign
```

The output is `dist/store/ApkStart_<four-part version>_x64.msix`. At the end, the script uses ZipFile to self-check that the package
contains `AppxManifest.xml` / `AppxBlockMap.xml` / `[Content_Types].xml` (if any one of these three is missing, it will not install),
and prints a confirmation that the runtime is bundled.

> **Package size**: currently about 1.5 GB. Of this, 1.1 GB is `system.img.xz` — it was recompressed with the default
> compression level (preset 6); the original distribution, using `preset 9|EXTREME`, is only about 470 MB.
> To slim it back to ~850 MB: regenerate the image with `npm run runtime` and then build the package again (this step is pure CPU, about 30–40 minutes,
> and only affects package size, not how it runs).

### 2.2 What needs to be installed on this machine

- Node ≥ 20 (already present)
- **`makeappx.exe`**: Windows 11 does **not** ship with it. There are three ways to find it, which `build/msix.js` tries in turn:
  1. `PATH`
  2. `C:\Program Files (x86)\Windows Kits\10\bin\<version>\x64\makeappx.exe`
  3. electron-builder's cache directory (present after running `--win appx` once)

  To install it separately: <https://developer.microsoft.com/windows/downloads/windows-sdk/>
  (tick only the Windows SDK; there is no need to install Visual Studio).

  When it cannot be found, the script leaves the stage directory in `dist/store/.stage` and prints a
  `makeappx pack` command you can copy and run directly, so the run is not wasted.

---

## 3. Two values that must be changed before submitting to the Store

`Identity/@Name` and `Identity/@Publisher` in the MSIX manifest must be **character-for-character** equal to the
`Package/Identity/Name` and `Package/Identity/Publisher` given in
Partner Center → **Product management → Product identity**; a single character off and it will not be accepted.

Current default values (placeholders; replace them for a real listing):

```
Identity Name      = RoutineMiku.ApkStart
Identity Publisher = CN=RoutineMiku
PublisherDisplayName = RoutineMiku
```

Three ways to change them, take your pick:

```powershell
# 1) Edit appx.identityName / appx.publisher in electron-builder.yml
# 2) Edit the IDENTITY / PUBLISHER defaults at the top of build/msix.js
# 3) Override with environment variables or command-line arguments (recommended, no source changes)
node build/msix.js --identity "12345RoutineMiku.ApkStart" --publisher "CN=1a2b3c4d-1111-2222-3333-444455556666"
$env:APKSTART_MSIX_IDENTITY="12345RoutineMiku.ApkStart"
$env:APKSTART_MSIX_PUBLISHER="CN=1a2b3c4d-1111-2222-3333-444455556666"
```

---

## 4. Local trial install (for self-testing only; not needed for listing)

> ⚠️ This local signing step **requires the full Windows SDK**. The
> `winCodeSign` toolset in the electron-builder cache is trimmed down, and its `signtool.exe` reports
> `A required function is not present` when signing MSIX (the MSIX SIP provider is missing).
> After installing the Windows SDK, using `C:\Program Files (x86)\Windows Kits\10\bin\<version>\x64\signtool.exe`
> works fine.

```powershell
node build/msix.js --sign          # generate a self-signed certificate + attempt to sign
# If the previous step reports that signtool is unavailable, sign manually with the one from the SDK:
& "C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe" `
  sign /fd SHA256 /a /f dist\store\ApkStart-test.pfx /p 'ApkStart!test' `
  dist\store\ApkStart_0.6.6.0_x64.msix

# Trust the certificate in an administrator PowerShell (only once)
Import-PfxCertificate -CertStoreLocation 'Cert:\LocalMachine\TrustedPeople' `
  -FilePath 'dist\store\ApkStart-test.pfx' `
  -Password (ConvertTo-SecureString 'ApkStart!test' -Force -AsPlainText)
Add-AppxPackage -Path 'dist\store\ApkStart_0.6.6.0_x64.msix'
```

Uninstall: `Get-AppxPackage *ApkStart* | Remove-AppxPackage`

The Subject of the self-signed certificate must match the `Publisher` in the manifest, otherwise you get `0x800B0109` / `0x80073CF3`.

---

## 5. Known limitations (put them in the listing; do not let users stumble on them)

0. **Nothing else is downloaded from the network after installation.** The emulator, platform-tools and system image are all in the package;
   the only one-time action is "expanding the bundled `system.img.xz` in place" into
   `%USERPROFILE%\ApkStart\data\system-images` (about 1 minute, about 3.3 GB, purely local decompression).
   The first boot animation states 「运行时组件已随安装包内置，不再下载任何东西」 ("Runtime components are included; nothing else needs to be downloaded").
   Code constraints: `provision.systemImageInfo()` / `playImageInfo()` **count the compressed image as being in place too**,
   and `autoDeploy()` in `main.js` skips networking entirely when the runtime is bundled (see `bundledRuntimeDir`).
1. **Full-package updates**: MSIX has no differential download; with every release the user has to download ~852 MB again.
2. **The image must be expanded on first launch**: the `system.img.xz` (472 MB) in the package is expanded to ~3.3 GB, about 1 minute.
   The expansion target is `%USERPROFILE%\ApkStart\data\system-images`, not inside the read-only package directory.
   If you want "zero wait after installation", you could ship the already expanded image with the package instead, at the cost of the installer growing from 852 MB to about 4.4 GB
   (`build/msix.js` currently chooses "small download + one local expansion").
3. **Only WHPX works**: the Store edition cannot install the AEHD kernel driver. Users need to tick "Virtual Machine Platform" in
   "Turn Windows features on or off", otherwise it drops to TCG software emulation (extremely slow).
4. **Cannot self-update**: updates are handled by the Store (Settings → Apps → Updates).
5. **Android data is removed together with package uninstall**: the data is in `%USERPROFILE%\ApkStart\data`; uninstalling the MSIX does not
   clear it automatically (which is a good thing), but "reset app" does.

---

## 6. What has to be done manually (scripts cannot replace it)

1. **Register a developer account**: <https://storedeveloper.microsoft.com>
   (through the old Partner Center entry, an individual account is a one-time $19; going through the flow from the new entry above is free according to Microsoft's documentation,
   at the cost of identity verification with an ID document + selfie. Go by the amount shown on the registration page at the time.)
2. **Reserve the app name** → obtain `Package/Identity/Name` and `Package/Identity/Publisher`.
3. **Upload the package**: `.msix` / `.appx` / `.msixbundle` are all fine; for Win10+ `.msixupload` is recommended
   (crash analysis is only available with symbol files), but uploading a single x64 `.appx` directly is also allowed.
   The Store accepts up to **25 GB per package**; ours is ~1.3 GB.
4. **Prepare the listing**:
   - Screenshots ≥ 1 (4 recommended), **1366×768 or larger**, PNG, ≤50 MB, at most 10
   - Chinese description (the 3 sentences on the first screen matter most), category "Utilities & tools"
   - Privacy policy URL (this app collects no personal data, but it is still advisable to post a page explaining its network behavior)
5. **Age rating questionnaire (IARC)**.
6. **Notes for certification** (explanation for the reviewer) — this item is **especially important** for this app;
   it is recommended to copy the paragraph below and add your own information:

   > ApkStart is an Android app runner. It bundles Google's official Android emulator
   > (qemu-system-x86_64.exe) and an AOSP system image, all distributed with the installer; no
   > executable content is downloaded at runtime. When users double-click their own .apk file, that Android app runs
   > as a Windows window. The app does not install any APK from the network on its own. On first launch it
   > expands a system image of about 3.3 GB under %USERPROFILE%\ApkStart\data (this is required for the emulator to work properly).
   > Hardware acceleration relies on WHPX, which is built into Windows; no driver or service is installed.
7. **One thing that cannot be automated**: the Store submission API (Azure AD authentication) can submit programmatically, but once
   a submission has been created with the API, it can no longer be edited on the Partner Center web page (it goes into an unrecoverable
   error state). So the recommendation is "CI builds the package → upload + fill in forms on the web → submit"; do not hook up the API from the start.

---

## 7. Related code locations

| File | Role |
|---|---|
| `build/msix.js` | Assembles the stage, generates 5 Store icons, writes `AppxManifest.xml`, calls `makeappx`, optional self-signing |
| `electron-builder.yml` | The `appx` section (identity / publisher / capabilities / languages / minimum system version) |
| `src/core/store.js` | `STORE_BUILD` detection (`process.windowsStore`) and data directory redirection |
| `src/core/provision.js` | Read-only runtime directory handling: executables stay in the package, writable data is redirected |
| `src/main.js` | The Store edition turns off self-update, and the AEHD prompt is changed to asking to enable WHPX |
