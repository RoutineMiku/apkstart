# ApkStart Store upload checklist (copy-as-is edition)

> Arranged in the order of the Partner Center pages. Paste the passages marked **[Copy]** directly; for those marked **[Upload]**, choose files from your machine.
> The whole process takes about 15 minutes. The only place you need to think is copying the two identity values in step 2.

---

## 0. Pre-checks

- [ ] `dist/store/ApkStart_0.6.6.0_x64.msix` exists, about 1.5 GB
- [ ] The identity in the package has been replaced with your real values (see step 2; it is currently still the placeholder `RoutineMiku.ApkStart`)
- [ ] The privacy policy has a publicly accessible URL

---

## 1. Create the product

1. Sign in at <https://partner.microsoft.com/dashboard>
2. **Apps and games → New product → MSIX or PWA app**
3. Product name: `ApkStart`
   - If it is taken, use `ApkStart 安卓应用运行器` ("ApkStart Android app runner") instead (only affects display, not the package identity)

---

## 2. Get the identity values (**critical**)

**Product management → Product identity**, copy the whole lines:

```
Package/Identity/Name       = RoutineMiku.ApkStart
Package/Identity/Publisher  = CN=58CA1DED-8AB3-4D0D-AF50-62C9B781AA4D
```

> Confirmed (2026-11-16): **these two values are already the defaults in `build/msix.js` and `electron-builder.yml`**,
> so simply running `node build/msix.js` produces the correct identity.
> In addition, `build/msix.js` now has a guard: if the Publisher does not contain `58CA1DED`, it exits immediately (exit code 3),
> to avoid overwriting an already correct package with a placeholder identity again (previously, `dist/release/ApkStart 0.5.0.appx`
> was turned into a useless package with a placeholder identity this way).
> If the values shown in Partner Center later differ from these, rerun:
>
> ```powershell
> node build/msix.js --identity "RoutineMiku.ApkStart" --publisher "CN=58CA1DED-8AB3-4D0D-AF50-62C9B781AA4D"
> ```

After packaging I will verify: the manifest identity matches character for character, `Version="0.6.6.0"`, and the md5 of the 7 Assets matches `build/store-assets`.
**Do not upload before step 2 is complete**; a placeholder identity will be rejected outright.

---

## 3. Packages — upload

**Packages → Upload package**

- **[Upload]** `D:\apkstart-dsh\apkstart\dist\store\ApkStart_0.6.6.0_x64.msix`
- The upload is about 891 MB and may take 5–20 minutes depending on your upstream bandwidth; do not refresh the page
- "Package accepted" appears after validation passes

Common errors:
| Error | Cause |
|---|---|
| `0x800B0109` | Publisher does not match the signature → identity value copied wrong, go back to step 2 |
| `0x80080204` | Invalid manifest structure → repackage with the current `build/msix.js` (`Square71/310` must be in `DefaultTile`) |
| `Invalid package identity name` | `Name` contains spaces or the letter case does not match |

---

## 4. Store listing — English (default language)

**Short description** (≤100 characters) **[Copy]**
```
Run Android apps on Windows by double-clicking an APK. Each app gets its own window.
```

**Description** **[Copy]**
The English passage in section 3 of `docs/store-listing.md` (from `ApkStart turns Android apps...` to `No network access is needed afterwards.`)

**Product features** (at most 20, paste one by one) **[Copy]**
```
Double-click an APK to install it — no emulator UI, no setup
Each app gets its own Desktop and Start menu shortcut with its real icon
Apps run in their own window, with full-screen and resizable window mode
Portrait and landscape apps are detected and filled to the correct aspect ratio
Windows Search finds installed Android apps by name
A shared folder syncs both ways between Windows and /sdcard/ApkStartShared
The full runtime ships in the package — nothing executable is downloaded at runtime
Shell has zero third-party dependencies; the runtime starts on demand and is reclaimed when idle
No virtual network adapter and no kernel driver — Android uses the host connection
Runtime permissions are granted automatically; crashed apps are retried
```

**Screenshots** (≥1, 1366×768 or larger) **[Upload]**
1. `docs/store-shots/1-main.png`
2. `docs/store-shots/2-window.png`

**Store logos**: can be skipped (the icons are already in the MSIX's `Assets/`, all 7 are in the package)

---

## 5. Store listing — Chinese (Simplified)

Add **Chinese (Simplified)** to the product languages, then:

**Short description** **[Copy]** (zh-CN listing text)
```
双击 APK 即可在 Windows 上运行安卓应用：独立窗口、桌面图标、运行时内置，装完即用。
```

**Description** **[Copy]**
The whole "Chinese (zh-CN listing text)" passage in section 3 of `docs/store-listing.md`

**Feature list** **[Copy]**
The 10 items in section 4 of `docs/store-listing.md`

**Screenshots**: the same two as above (can be reused)

---

## 6. Properties

- **Category**: Developer tools → **Utilities & tools**
- **System requirements** **[Copy]**
```
Windows 10 version 2004 (build 19041) or later, x64. "Virtual Machine Platform"
(Windows Hypervisor Platform) must be enabled for hardware acceleration.
8 GB RAM recommended; ~4 GB free disk space for the system image.
```
- **Privacy policy URL** **[Copy]**
  ```
  https://github.com/RoutineMiku/apkstart/blob/main/docs/privacy.md
  ```
  (already merged into `main`; no need to deal with branch visibility)
- **Support contact**: your email + `https://github.com/RoutineMiku/apkstart/issues`

---

## 7. Age ratings (IARC questionnaire)

- The app itself contains no content, but **can run third-party Android apps** → tick "Users can access third-party content"
- No sharing of user-generated content, no social features, no location sharing, no in-app purchases
- You generally get 3+ / Everyone

---

## 8. Submission options → Notes for certification **[Copy]**

The whole of section 6 of `docs/store-listing.md` (in English). The core points are: the built-in emulator and image are distributed with the package,
no executable content is downloaded at runtime, the first launch only does local decompression, and WHPX comes from Windows itself.

---

## 9. Submit

**Review and publish → Submit for certification**

- The first package usually takes 1–3 business days
- The most common reasons for rejection: screenshots that do not match the UI, a privacy policy 404, certification notes that are too brief — this checklist covers all three
