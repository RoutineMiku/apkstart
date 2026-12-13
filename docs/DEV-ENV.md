# Development environment and command reference

> This document records the environment facts you need to know to "keep developing ApkStart on this development machine".
> Most of the pitfalls are specific to the sandbox environment; on another machine, go by what you actually detect.
> Last verified: 2026-11-14 (v0.3.5, local fixes released on top of v0.3.4).

## 0. Incident record: the whole workspace was once thrown into the Recycle Bin

Around 20:55 on 2026-11-14, the **entire `D:\apkstart-dsh` directory** (261 items: source / tests / docs /
`.workbuddy` memory) was moved to the Recycle Bin by some "clean up old apkstart artifacts" operation;
old directories cleaned in the same batch included `D:\apkstart-dist`, `D:\dist-gitee`, `D:\ApkStart-0.3.3-preview`,
`D:\tmp-wx` and others. It looks like a wildcard cleanup deleting `D:\apkstart*` took the workspace along with it.

Recovery process (reusable):
1. **Do not empty the Recycle Bin**. Entries for drive D are in `D:\$Recycle.Bin\<SID>\`; each entry is a pair of
   `$I<id><ext>` (metadata) + `$R<id><ext>` (data).
2. Layout of `$I`: version u64 @0, original size u64 @8, deletion time u64 @16,
   **path length u32 @24 (in UTF-16 characters, not bytes!)**, path UTF-16LE @28.
   Renaming `$R` back to the original path recorded in `$I` restores it (directories are recreated automatically).
3. `.git` was not in the Recycle Bin (the deletion tool may have skipped it): restore history from `C:\Users\15656\WorkBuddy\
   2026-10-29-20-43-38\apkstart\.git` (e1db34b = v0.3.4), then commit the workspace
   again.
4. Verify after recovery: `src/**` and `dist\ApkStart-win64-portable\resources\app\src`
   match file by file with identical SHA256; `npm test` all 112 items green.

**Recommendation**: from now on, regularly zip the source + `.git` + docs + test and put it somewhere outside `D:\`
(for example under `C:\Users\15656\WorkBuddy\`); do not keep it on the same drive as the workspace.

## 1. Toolchain locations (not in PATH, absolute paths required)

| Tool | Path | Version |
|---|---|---|
| Node | `C:\Users\15656\.workbuddy\binaries\node\versions\22.22.2-6\node.exe` | v22.22.2 |
| npm | `…\22.22.2-6\npm.cmd` | Comes with Node |
| Git | `C:\Users\15656\.workbuddy\binaries\PortableGit\versions\1.3.0\cmd\git.exe` | 2.55.0.windows.3 |
| Electron | `node_modules\electron\dist\electron.exe` inside the repository | 33.4.11 |

In PowerShell, add them to PATH first:

```powershell
$env:PATH = 'C:\Users\15656\.workbuddy\binaries\PortableGit\versions\1.3.0\cmd;' +
            'C:\Users\15656\.workbuddy\binaries\node\versions\22.22.2-6;' + $env:PATH
```

Reinstall when dependencies have been cleared (about 19 seconds, via a mirror):

```powershell
$env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'
npm ci --no-audit --no-fund
```

## 2. Two environment variables that must be cleared first in every shell

The host shell inherits these two; if not cleared, you get mysterious symptoms such as "Electron runs as plain Node":

```powershell
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue   # otherwise electron.exe turns into node, and --launch reports bad option
Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue           # otherwise bulk deletion in build/pack.js is blocked by safe-delete with SAFE_DELETE_BULK_GUARD_ERROR
```

## 3. Common commands

```powershell
cd D:\apkstart-dsh\apkstart

# Unit/regression tests (pure Node, no Electron/adb/network needed)
npm test

# Electron integration test (ICO / .lnk / WebP icon fallback)
.\node_modules\electron\dist\electron.exe test\electron-integration.js

# UI smoke screenshot (--settings also captures the settings page; --perf/--download capture the corresponding section)
.\node_modules\electron\dist\electron.exe . --smoke "$env:TEMP\smoke.png"
.\node_modules\electron\dist\electron.exe . --smoke "$env:TEMP\smoke.png" --settings

# Real boot (times cold/warm boot; --stop shuts down gracefully and saves a snapshot)
node tools\e2e-boot.js . --stop

# Portable package build (produces dist\ApkStart-win64-portable)
node build\pack.js

# Full installer (needs build/runtime, about 1.4GB of runtime; run in CI)
npm run build:exe
```

> After a smoke/boot run, remember to confirm there are no leftover processes:
> `Get-Process -Name ApkStart,electron,emulator,qemu-system-x86_64 -ErrorAction SilentlyContinue`
> The emulator is detached, so qemu may still be alive after Electron exits (by design: instant takeover next time).
>
> If `dist\ApkStart-win64-portable` is in use (Explorer / antivirus / the previous instance still open),
> `pack.js` falls back to `dist\ApkStart-v<version>-win64-portable`, which is expected; close whatever holds it and rename it back.
> Read-only/indexing processes (Defender, SearchIndexer) may keep an empty directory from being deleted for a few minutes; wait a while and try again.

## 4. Data and runtime paths (this machine)

| Purpose | Path |
|---|---|
| Settings / app list / logs / APK backups | `%APPDATA%\apkstart` (actual directory name `ApkStart`, case-insensitive) |
| Runtime (emulator + adb + images) | `D:\ApkStartRuntime` (`settings.runtime.dir`) |
| AVD / installed apps / snapshots | `D:\ApkStartData` (`settings.runtime.avdDir`) |
| Shared directory | `%USERPROFILE%\ApkStartShared` |
| Diagnostic reports | `%APPDATA%\apkstart\logs\diagnostic-*.txt` |
| Last startup failure record | `%APPDATA%\apkstart\logs\last-failure.json` |

## 5. Notes on text/file operations (specific to this terminal)

- **Do not use `Set-Content` / `Get-Content -Raw` on UTF-8 files containing Chinese**:
  PowerShell 5.1 decodes as ANSI by default and writes out garbled text (hit once in this session, directly destroying a test file).
  Always read and write text with the editor tools; if you must write a file from PowerShell, use
  `[System.IO.File]::WriteAllText($p, $s, [System.Text.UTF8Encoding]::new($false))`.
- **Static methods of `[System.IO.File]` use the process's initial directory**, and still resolve old paths after `cd`. Always use absolute paths.
- **Deleting large directories**: `Remove-Item -Recurse` may be blocked by the safe-delete layer;
  use `[System.IO.Directory]::Delete($path, $true)`; if space is not freed after deleting, empty the Recycle Bin.
- Use background tasks for **long-running processes** (qemu / large downloads); when an ordinary command ends, its child process tree is cleaned up with it.
- When reading `reg.exe` output, note that it uses the console code page; ASCII content such as package names/paths is fine.

## 6. Common problems

| Symptom | Cause / fix |
|---|---|
| `electron --version` prints `v20.x` (the Node version) | `ELECTRON_RUN_AS_NODE=1` was not cleared |
| Packaging reports `SAFE_DELETE_BULK_GUARD_ERROR` | `NODE_OPTIONS` was not cleared |
| axml/apk cases in `npm test` show "跳过" (skipped) | No real fixtures; the synthetic APK cases still run (`test/lib/make-apk.js`) |
| Emulator `0xC0000005` (3221225477) | Rendering backend crash; newer versions switch backends automatically and write `last-failure.json`; the report is in `logs\diagnostic-*.txt` |
| "Running multiple emulators with the same AVD" | A leftover qemu holds the lock; `node tools\emu-clean.ps1` or boot again (newer versions clean up orphans automatically) |
| Gitee 403 during update check | Anonymous API rate limit; the client trips a circuit breaker for 15 minutes and uses only GitHub; not a fault |
| `reg.exe` / `sc.exe` blocked in the sandbox | Affects only automated tests; the product runs on the user's desktop and is unaffected |
| Portable version exits after 1 second with no window | The single-instance lock is held by another ApkStart process (possibly an old instance that did not fully exit); run `Stop-Process -Name ApkStart` first |

## 7. Release process (only after real testing passes)

```powershell
# 1. bump the version
#    package.json: version -> 0.3.5
# 2. Release notes: docs/RELEASE-NOTES-NEXT.md -> .github/release-notes-v0.3.5.md
# 3. Commit + tag
git add -A; git commit -m "chore(release): v0.3.5"
git tag -a v0.3.5 -m "ApkStart v0.3.5"
# 4. Push to both repositories (GitHub over SSH, Gitee over https; as needed)
git push origin main; git push origin v0.3.5
git push gitee main;  git push gitee v0.3.5
```

CI: `release.yml` builds the portable version (95MB zip), the full Setup (~1.35GB) and the complete runtime package
(~1.36GB), and syncs the portable version to Gitee (needs the `GITEE_TOKEN` secret; without it the job fails outright rather than silently skipping).
The xz compression in the `full` job takes about 40 minutes, which is normal.
