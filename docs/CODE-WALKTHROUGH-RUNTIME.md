# Runtime stack code walkthrough (sources / download / provision / updater / store / layers / utilities)

> Code version: `package.json` = **0.3.5**, `main` = `src/main.js`.
> Line numbers refer to the current working copy (`D:\apkstart-dsh\apkstart`). Files may have changed since, so before citing a line, check it again using the function name as the authority.
> Scope of reading: `src/core/{sources,download,provision,updater,store,layers,logfile,notify,android,display}.js`,
> plus the callers `src/main.js` / `src/core/{engine,emulator,installer}.js` and `test/`.
> This document describes only facts about the code; "✓" = tested, "✗" = no coverage.

Dependency direction (important, to avoid circular requires):

```
main.js ──> engine.js ──> provision.js ──> sources.js ──> version.js
   │            │              │  │
   │            │              │  └──> download.js
   │            │              └─────> store.js / doctor.js / zip.js
   │            ├──> emulator.js ──> provision.js / logfile.js
   │            └──> layers.js ──> store.js (lazy require inside summary)
   ├──> updater.js ──> sources.js / download.js / zip.js / version.js
   ├──> installer.js ──> store.js / provision.js (via runtime.provisioner)
   └──> android.js / notify.js / display.js / logfile.js
```

The reason `version.js` exists on its own is written at `version.js:2-4`: to prevent `updater ↔ sources` from requiring each other and forming a cycle.

---

## 1. `src/core/sources.js` — GitHub / Gitee dual source + mirrors + speed test + circuit-breaker cache

### Responsibility
Abstract "read version information" and "get the download address" into a set of candidate URLs sorted by **measured byte speed**, and apply a short-term circuit breaker to sources that rate-limit or return errors.

### Public interface

| Export | Signature | Description |
|---|---|---|
| `Sources` | `new Sources(settingsFn)` | `settingsFn: () => settings`, read fresh at every decision (settings are not cached) |
| `Sources#blockedReason` | `(id: 'github'\|'gitee') => string\|null` | `null` = available; otherwise returns the Chinese reason `暂时跳过（N 分钟内不再尝试）` ("temporarily skipped (will not retry for N minutes)") (230-234) |
| `Sources#fetchReleases` | `() => Promise<Array<{source,name,web,rel?,error?}>>` | `sourcePreference` decides whether to ask one side or both, concurrently via `Promise.all` (237-271); can be overridden by tests |
| `Sources#latest` | `({force=false}) => Promise<Merged>` | Merged version information (see below), cached for 10 minutes (277-364) |
| `Sources#candidates` | `(assetOrUrl: string\|{url}\|{urls:[]}) => string[]` | Origin first, mirrors second, deduplicated with order preserved (371-393) |
| `Sources#rank` | `(urls, {onProgress}) => Promise<string[]>` | Descending by measured speed cached within 30 minutes; returns immediately for ≤1 address (399-432) |
| `Sources#reset` | `() => void` | Clears speed-test cache + version cache + circuit breaker (435-439) |
| `SOURCES` | `{github:{id,name,api,web}, gitee:{...}}` | Constant, owner hard-coded at 22-24 |
| `measure` | `(url, {bytes=256*1024, timeoutMs=9000}) => Promise<{url,ok,got,ms,ttfb,speed,error?}>` | Actually downloads 256KB to measure throughput (108-157) |
| `withMirror` | `(url, prefix) => string` | Adds a trailing slash to the prefix; returns `''` for non-`http(s)://` (160-164) |
| `mirrorList` | `(settings) => string[]` | A custom prefix is used exclusively → otherwise the built-in mirrors when `autoMirror!==false` (207-213) |
| `KNOWN_MIRRORS` | `['https://ghfast.top/','https://gh-proxy.com/']` | 42-45 |

Return structure of `latest()` (350-361):

```js
{
  version, tag, name, notes, htmlUrl, publishedAt,
  assets: [{ name, size, url, urls: string[], sizes: { [url]: bytes },
             parts?: [{index,size,urls:[]}], partial?: bool, source }],
  sources: [{ source, name, tag }],      // sources that took part in the merge
  unreachable: [{ source, name, error }],
  bySource,                              // winning source
  stale?: true, staleReason?             // all sources are down but an old result is at hand (296)
}
```

### Key implementation

**1) Version lookup = ask both sides concurrently + fall back to the list endpoint (248-269)**
- First `${api}/releases/latest`; if that fails, `${api}/releases?per_page=10` and take the first non-`draft` entry;
- A private Gitee repository returns **404 "Not Found Project"** (rather than 401); in that case a read-only `runtime.giteeToken` can be filled in (243-246 appends `access_token`);
- Only `403/429` trips the circuit breaker, `_blockMs = 15min` (226, 263). **The breaker is also recorded once more inside `latest()`** (286-290); the comment explains this is so that "who supplies the result" can be replaced by tests (auto-test injects it exactly this way).

**2) Merge strategy**
- The highest version number is chosen with `cmpVer` (299), and then **only the assets matching that version are kept** (307-310);
- Asset whitelist: `/^ApkStart/i` (316), which excludes the source archives Gitee attaches automatically;
- Assets with the same name from different sources are merged into `urls[]`, and **`sizes{}` is recorded per address** (334-348) — the two sources compress to different byte counts, which must never be averaged;
- When the same version has both a full package and split parts, **the full package is preferred** (326-327);
- If all sources fail but `_relCache.value` exists → the old result is returned and marked `stale` (292-298), so the UI does not show an error outright.

**3) Three layers of cache**

| Cache | Field | TTL | Invalidation |
|---|---|---|---|
| Speed test | `_rankCache: Map<url,{at,ok,speed}>` | 30min (219) | `reset()`; `ok=false` is cached too and counts as -1 when sorting (418-421) |
| Version | `_relCache: {at,key,value}` | 10min (223) | `key` mismatch (`sourcePreference` changed) / `force` / `reset()` |
| Circuit breaker | `_blocked: Map<sourceId, untilMs>` | 15min (226) | `reset()` |

**4) Speed tests are "serial" (408-417)**: the comment states explicitly that running them concurrently makes them compete for bandwidth, so what gets measured is "who grabs hardest". The cost is a worst case of `number of candidates × 9s` (the `timeoutMs` of `measure`).

**5) Throughput counts only the time "after the first byte is received" (120-122)**: `span = now - (firstAt || t0)`, which excludes the fixed TLS/DNS overhead; otherwise a source with "high latency but high bandwidth" would be misjudged as slow.

**6) Split-part reassembly `groupParts` (172-204)**: `xxx.zip.part1/.part2` → logical asset `{name, size=Σ, parts:[{index,size,urls:[]}], partial:true}`; a missing address or non-consecutive numbering → `broken`, which is filtered out of `list`; the `broken` list is returned, but `latest()` **does not expose it**.

### Pitfalls and invariants

- **Gitee's 100MiB per-file limit** (comment at 172-204, `.github/release.yml:36-44,78-100`): anything over the limit is split into `.part1/.part2`; `updater._downloadParts` is responsible for joining them back.
- **Gitee asset entries have no `size`** (198-201): so "completeness" only requires "consecutive parts + every part has an address" and must not require `size>0`; when the size is unknown, progress is shown by bytes received.
- **Source archives `v1.2.3.zip` / `.tar.gz` get mixed into the assets** (313-316): they are blocked by the `^ApkStart` whitelist; a suffix match such as `\.zip$` would download a source archive as the update package.
- **Mirrors can only wrap GitHub addresses** (366-369, 385-390): ghfast / gh-proxy proxy only GitHub; prefixing a Gitee address would only get a 403 and waste a speed test.
- **Assets with the same name must keep all their addresses** (329-333): they used to be deduplicated by name, "first come wins"; GitHub came first → the Gitee address was dropped → automatic source selection degraded to GitHub only.
- `SAMPLE_BYTES = 256KB` (52), but the comment at `provision.installRuntimePack:532` still says "128KB" — **the comment is out of date; the implementation is 256KB**.
- In `measure`, `openUrl` returns `res` (the stream), so the `req.destroy()` in `done()` closes the stream and not the request object (`req = res` at 115-132). It works, but the naming is misleading.
- `groupParts` also judges `part0` (numbering from 0) as `broken` (196 requires `index === i+1`).
- Invariants: the first item of `candidates()` is always the **original origin URL** (380-382), and `rank()` sorts only when `length>1` (401). This is the safety net that "in the worst case a direct download is still possible".

### Who calls it
- `src/core/provision.js:16` (require), `:145` (`new Sources(() => store.getSettings())`), `:149-151` (`get sources`), `:535` (`rank`), `:588` (`candidates`, `_downloadUrls`).
- `src/core/updater.js:23,47` (`new Sources(this.settings)`), `:74` (`latest`), `:140-141` (`candidates`+`rank`), `:191-196` (`candidates`+`rank` for each part).
- `src/main.js:819-825`: changing `sourcePreference/mirrorPrefix/autoMirror` in settings → `updater.sources.reset()` + `provisioner.sources.reset()`. **Note**: this does not clear `provisioner._cache.pack / emulatorUrl / sysimgUrl / playUrl` (see the pitfalls in §3).

### Test coverage (`test/auto-test.js`)
- ✓ `:843` candidate addresses include the mirror prefix, and a custom prefix takes priority over public mirrors
- ✓ `:864` speed-test results are sorted by speed; when all fail, the original order is kept and no usable address is lost (also verifies `reset()`)
- ✓ `:878` the source archive Gitee attaches automatically (`v1.2.3.zip`) must never be treated as an installation package
- ✓ `:901` Gitee assets have no `size`: the part group must still be valid
- ✓ `:926` split-part assets must be passed all the way through to `updater.asset`
- ✓ `:949` when merging versions, only assets of the same version are accepted
- ✓ `:976` when both sides have a full package of the same name, both addresses are kept
- ✓ `:1282` the version result is cached for 10 minutes; `force` forces a re-query
- ✓ `:1300` 403 circuit-breaker skip + `blockedReason` text + lifted by `reset()`
- ✓ `:1323` falls back to the last result (`stale`) when all sources are unreachable

---

## 2. `src/core/download.js` — single stream / chunked / multi-source parallel + resume + watchdog

### Responsibility
A four-layer downloader that depends only on `http/https/fs`: single-stream resume → single-source chunking → multi-source chunking (bandwidth aggregation) → switching sources in turn; all with an idle watchdog and a "guaranteed to settle" safeguard.

### Public interface

| Export | Signature | Returns |
|---|---|---|
| `openStream` | `(url, {method='GET', headers={}, redirects=0}) => Promise<IncomingMessage>` | Follows 301/302/303/307/308 (≤6 hops), socket idle timeout 30s (15-36) |
| `head` | `(url) => Promise<{status,size,type,error?}>` | Never throws; `status:0` on failure (38-50) |
| `sha256File` | `(file) => Promise<hex>` | 52-60 |
| `download` | `(url, dest, opt) => Promise<{file,size}>` | `opt = {onProgress,signal,expectSha256,retries=2,idleMs=30000}` |
| `downloadParallel` | `(url, dest, opt) => Promise<{file,size,parallel:n}>` | `opt += {connections=8,minChunk=1MB,retries=3}` |
| `downloadAny` | `(urls, dest, opt) => Promise<{file,size,url}>` | Tries them in turn; throws an aggregate error if all fail (314-326) |
| `downloadMulti` | `(urls, dest, opt) => Promise<{file,size,parallel,sources,multi,resumed}>` | `opt += {minChunk=2MB,retries=6,idleMs=20000,slowAfterMs=45000,slowBps=120*1024}` (338-548) |
| `downloadAnyParallel` | `(urls, dest, opt) => Promise<{file,size,url}>` | Uses `downloadParallel` on each in turn (551-563) |

`onProgress` callback payload: `{got,total,percent,speed,eta}` (`downloadMulti` additionally includes `sources`).

### Key implementation

**1) `download()`: single stream + resume (68-173)**
- Before each attempt `statSync(dest).size` → `Range: bytes=existing-` (75-77);
- `416` is treated as "already complete", straight to `break` (82-86);
- `200` with `existing>0` = the server does not support resume → `rmSync` and rewrite (97-100);
- Not 200/206: retries at most `retries=2` times with a **fixed 1500ms backoff** (87-90);
- Idle watchdog `idleMs` (default 30s): `kick()` resets on every data received; on timeout `res.destroy()` + `finish(Error('连接停滞（长时间无数据）'))` ("connection stalled (no data for a long time)") (112-130). The comment (109-111) records: when a connection goes silent, `res` neither `end`s nor `error`s, `pipe` never `finish`es, and the whole download hangs with no error;
- `signal.abort` → `res.destroy(new Error('已取消'))` ("cancelled") (132-133);
- At the end `onProgress({percent:100})` is forced (162-163); on `expectSha256` mismatch → delete the file + throw (165-171).

**2) `downloadParallel()`: single-source chunking (180-311)**
- An existing non-empty file → goes straight back to `download()`, to avoid losing chunk state (188-191);
- Range probe: `Range: bytes=0-0`; parallel only on 206 + `content-range`; `total < minChunk*2` also falls back to single stream (193-210);
- `n = min(connections, ceil(total/minChunk))`, `per = ceil(total/n)` (212-213);
- First `ftruncateSync(fd,total)` creates an empty file, then each chunk does a positioned write with `fs.writeSync(fd, buf, 0, len, pos)` (219-220, 268);
- At most `retries=3` per chunk, backoff `800 * tries` ms (285-300);
- At the end it checks `size === total`, otherwise throws 「下载不完整」 ("download incomplete") (307-310).

**3) `downloadMulti()`: multi-source chunking (338-548)**
1. `list = dedupe(urls)`; only one → `downloadParallel` (350-352);
2. `Promise.all` concurrently probes each address for the total size in `content-range` (355-365); if none supports Range → `downloadAnyParallel` (367-370);
3. **The reference total size is `usable[0].total`**, that is, the first one in the order `rank()` produced (the fastest source), not `Math.max` (371-377); only sources with `total === that value` are mixed (378-381);
4. `n = clamp(2..connections, ceil(total/minChunk))`, and chunks are assigned to sources round-robin by `i % same.length` (384, 409-416);
5. **Chunk resume sidecar** `${dest}.chunks.json` (391-405): accepted only if `m.total===total && m.n===n && size of dest===total`; otherwise the file and sidecar are deleted and it downloads again. Completed chunks are recorded with `doneSet.add(c.start)` + `saveMeta()` (518-520);
6. On resume, completed chunks are counted into `got`, so progress does not go back to 0 (425-427);
7. **Switching sources on low speed**: if a single chunk has run for at least `slowAfterMs=45s` and averages < `slowBps=120KB/s`, and `c.rotates < 2` → `res.destroy()` + throw 「该源速度过低…换源重试」 ("this source is too slow… switching source and retrying"), keeping `c.pos` (446-451, 492-503). The comment names the symptom: **"stuck at 95%"**;
8. `retries=6` per chunk (comment: 3 was not enough when "two of the three sources occasionally stall"); on failure `c.src += 1` switches source, backoff `600 * tries` (523-534);
9. On a failed exit, `saveMeta()` before throwing (526-528); on success `rmSync(meta)` (542).

**10) "Guaranteed to settle" double safeguard**: `fetchChunk` maintains its own `settled` + `finish()`, and the watchdog calls `finish` directly, because `res.destroy(err)` sometimes emits only `close` and not `error` (466-480).

### Pitfalls and invariants

- **Multi-source may only mix sources whose "declared total size is identical"** (371-381), otherwise it would assemble a corrupt file; when sizes differ (GitHub/Gitee each compressed their own copy), only the fastest one is used.
- **`c.rotates` must be explicitly initialised to 0** (comment at 415): `undefined < 2` is `false`, so the source-switching logic would never fire (a historical bug).
- **Each request may switch source only once** (459-463): after `destroy`, the same connection can still deliver buffered packets, which would trigger switching repeatedly and skip past sources.
- **Resume applies only to `download()` and `downloadMulti`**; `downloadParallel` drops to single stream when it sees a partial file (188-191) — this is a design trade-off, not a bug.
- `provision.installQemu:1100` passes `{ resume: true }`, but `download()` has no `resume` option at all (69); resume is automatic: **that parameter is ineffective / a historical leftover**.
- `downloadMulti` does not handle `opt.signal` (only `download()` does); cancelling a multi-source download currently relies on timeouts / thrown errors.
- The `416` branch of `download()` `break`s and treats the "already existing file" as complete (82-86); if `existing > total` (a previous bad write) it does not self-heal, and only `expectSha256` can catch it.
- The `timeout: 30000` in `openStream` is a socket idle timeout; there is **no separate connect timeout**; a hung DNS lookup relies on the outer timers of `measure/rank`.
- The UA is `ApkStart/0.2` at `download.js:13` and `ApkStart/0.3` at `sources.js:64`; the two are inconsistent (no functional effect, only logs / server-side statistics).
- Invariant: the `onProgress` of every download function is always called once with `percent:100` before a successful finish (163, 308, 545), so the UI does not stop at 99%.

### Who calls it
- `src/core/provision.js:14` (require), `:434` `downloadAny` (adb), `:541` `downloadMulti` (full runtime package), `:912` `downloadAnyParallel` (emulator), `:1010` (play image), `:1052` (aehd), `:1143` (ISO), `:628-629`/`:1071-1072` `openStream` (fetching index / directory pages), `:1226-1228` `head` (`probeSources`).
- `src/core/updater.js:20,150` (`downloadMulti` for the update package), `:198` (`downloadAnyParallel` for each part).
- `test/engine-test.js:32`; `test/boot-test.js:23,38` (actually downloads an ISO, via `test:boot`).

### Test coverage
`test/engine-test.js`
- ✓ `:83` full download + following redirects
- ✓ `:89` resume (with a partial file already present)
- ✓ `:101` HEAD probe + SHA256
- ✓ `:108` a failed SHA256 check cleans up the file
- ✓ `:118` parallel chunked download: content assembled from multiple connections is identical
- ✓ `:133` automatic fallback to single stream when the source does not support Range

`test/auto-test.js` (starts a local http service and transfers real bytes)
- ✓ `:995` multi-source parallel download: when the two sources differ in size, follow the fastest one
- ✓ `:1068` different chunks are pulled from different sources, and the assembled bytes must be exactly identical
- ✓ `:1108` on a rerun after failure, only the missing chunks are fetched (sidecar)
- ✓ `:1155` if not a single byte arrives after the connection is established, it must time out and switch source rather than hang
- ✓ `:1198` switches source when one runs at only a few dozen KB/s, instead of stalling on the last few %
- ✓ `:1251` falls back to single-source chunking when only one usable address exists
- ✓ `:1033` a split update package is joined back in order; a size mismatch aborts immediately (`updater._downloadParts`)

---

## 3. `src/core/provision.js` — runtime bootstrap (adb / emulator / system image / qemu / aehd)

### Responsibility
Without relying on a third-party emulator, "download → verify → extract/install → write to disk" all of adb, the emulator, system images, AEHD, QEMU and virtual disks, and manage in one place where these files go (`paths()`), whether there is enough space (`guardDisk`), and whether they are properly installed (`checkEnv`).

### Public interface (`class Provisioner`, exports `{Provisioner, SOURCES, MIN_SIZE, absUrl, baseOf}`)

| Member | Signature | Description |
|---|---|---|
| `constructor` | `(appRoot)` | 140-146; internally `_sources = new Sources(() => store.getSettings())` |
| `get sources` | `Sources` | 149-151, shares the same mirror / speed-test settings with updater |
| `get root` | `string` | `settings.runtime.dir` or `%APPDATA%\apkstart\runtime` (192-195) |
| `paths()` | `Paths` | 197-245, see the table below |
| `ensureDirs()` | `Paths` | Creates root/qemu/platform-tools/images/_tmp/avdHome (247-253) |
| `guardDisk` | `(component, targetDir) => Promise<freeMB>` | Throws a Chinese error directly when insufficient (262-277) |
| `hypervisor` | `() => Promise<{whpx,dll,hypervisorPresent,note}>` | Only millisecond-level file checks (281-296) |
| `adbVersion` / `qemuVersion` / `emulatorVersion` | `() => Promise<{ok,path,version}>` | Each with a 30s in-memory cache (298-338, 687-714) |
| `inspectIso` | `(file) => {ok,iso9660,rawImage,size,reason,magic}` | Reads `CD001` at `0x8001` (341-365) |
| `checkEnv` | `() => Promise<Env>` | 367-424, the UI "status" depends entirely on it |
| `installAdb` | `(onProgress) => {ok,path,version}` | 428-456 |
| `resolveRuntimePack` | `() => {url,name,size,tag,page,from}` | 476-516, searches Gitee/GitHub concurrently for `ApkStart-runtime-*.zip` |
| `installRuntimePack` | `(onProgress) => {ok,name,tag}` | 522-580, one-click deployment for the lite edition |
| `extractZip` | `(zipPath,destDir,{onEntry}) => destDir` | 591-622, file-based zip for >64MB, large entries streamed |
| `resolveEmulatorUrl` / `resolveSysimgUrl` / `resolvePlayUrl` / `resolveQemuUrl` | `() => Promise<string>` | Parsed dynamically from Google index / directory pages, with fallback constants |
| `materializeImages` | `(onLog) => Promise<count>` | 722-794, `.img.xz/.gz` → `.img` (done only once) |
| `systemImageInfo` / `playImageInfo` | `() => {ok,dir,size,api,tag?,note?}` | 797-839 / 972-980 |
| `emulatorAccel` | `() => Promise<{ok,kind,note,...}>` | 845-902, `-accel-check` + on-disk cache |
| `installEmulator` | `(onProgress) => {ok,path,version}` | 905-937 |
| `ensurePlatformTools` / `adbVersionPath` | `() / () => bool / string` | 940-955 / 957-963 |
| `installSystemImage` | `(onProgress)` | 966-969, equivalent to `installPlayImage` (there is only one base image) |
| `installPlayImage` | `(onProgress) => playImageInfo` | 1004-1044, also clears `android-30` while at it |
| `installAehd` | `(onProgress) => {ok,dir,installer}` | 1047-1062, only downloads, does not run the installation |
| `installQemu` | `(onProgress) => {ok,path,version}` | 1090-1130, NSIS `/S /D=` silent install |
| `downloadIso` / `inspectImage` / `importIso` / `importDisk` | | 1134-1195 (QEMU route) |
| `createDisk` | `(sizeGB=24, onProgress)` | 1199-1220, `qemu-img create -f qcow2` |
| `probeSources` | `() => {adb,qemu,iso}` | 1224-1231, HEAD probe of three fixed URLs |
| `envCacheGet/Set`, `invalidateEnvCache`, `_envKey` | | 154-188, on-disk cache of environment probes |

What `paths()` returns (225-245):

```js
{ root, qemuDir, qemuExe, qemuImg,
  adbDir, adbExe,
  emulatorDir, emulatorExe,
  sysImgRoot,                       // ★ see the three branches below
  sysImgDir: <sysImgRoot>/android-34/google_apis_playstore/x86_64,
  avdHome, aehdDir,
  imagesDir, iso, disk, tmp,
  sysTag:'google_apis_playstore', sysApi:'34', sysAbi:'x86_64' }
```

What `checkEnv()` returns (387-423):

```js
{ adb:{ok,path,version,required}, emulator:{ok,path,version,required,note},
  sysimg:{ok,dir,size,api,required,note}, playImage:{ok,dir,size,...},
  accel:{ok,kind,note}, qemu:{ok,...}, iso:{ok,path,size,iso9660,reason,...},
  disk:{ok,path,size,note}, hypervisor:{...},
  ready, engine:'emulator'|'qemu'|'none', paths }
```
`ready = adb.ok && (emulatorReady || qemuReady)`; `emulatorReady = emulator.ok && (sysimg.ok || playImage.ok)` (384, 420).

### Key implementation

**1) The three path rules of `paths()` (197-245) — the only authority on "which drive the images actually land on"**

- `root`: `settings.runtime.dir`, or `%APPDATA%\apkstart\runtime` if empty (192-195).
- `avdHome` (237): `settings.runtime.avdDir`; otherwise, **if root is not under `DATA_DIR`**, `<DATA_DIR>/avd` is used, else `<root>/avd` (202-209). Reason (202-206): the single-file distribution unpacks its runtime into a temporary directory, so putting the AVD there would mean losing apps on every exit.
- The three branches of `sysImgRoot` (217-224):
  1. `<root>/system-images` already exists → use it (product of extracting the full package);
  2. Otherwise `<DATA_DIR>/system-images` exists → use it (layout for existing users / the single-file distribution);
  3. Neither place has it → **use `<root>/system-images`** (fresh install; the comment explains that CI assembly of the runtime depends on this, and that `DATA_DIR` may be redirected to a temporary directory).

**2) `materializeImages()` (722-794)**
- The source directory is fixed at `<root>/system-images` (723) and the **target directory is `this.paths().sysImgRoot`** (726). The comment explicitly requires both to follow the same set of rules, otherwise you get "the full package is extracted to drive D while the images are expanded back into AppData on drive C" (measured: 1.2GB + 3.3GB coexisting).
- Traversal: `.img.xz` takes priority over `.img.gz` (the `found` Map, 729-741); other files (`kernel-ranchu` / `ramdisk.img` / uncompressed `.img`) **must be copied along too** (728, 751-760), otherwise the emulator reports 「还差系统镜像」 ("system image still missing").
- Already-expanded check: skip if `fileSize(dest) > 32MB` (765).
- Decompressing `.xz` must bypass the package's ESM entry point (771-781): `require.resolve('@napi-rs/lzma')` to get the directory, then `require(dir/index.js)`. The comment explains that Electron's Node 20 does not support `require('stream-polyfill.mjs')`, and `exports` does not allow writing `/index.js` directly.
- A failure on a single image only does `onLog('展开镜像失败：…')` ("failed to expand image: …") (790) and **is not thrown upward**.

**3) `installRuntimePack()` (522-580) — the "one click" of the lite edition**
- `resolveRuntimePack()`: a custom `settings.runtime.runtimePackUrl` takes priority (477-478, `size:0`); the result is cached in `this._cache.pack`, **never invalidated** (479, 514);
- Concurrently asks GitHub/Gitee for `releases?per_page=15`, looks for `/^ApkStart-runtime-.*\.zip$/i` in `assets`, and takes the highest tag by `cmpVer` (487-515);
- `guardDisk('runtime', p.root)` (525) → **`'runtime'` is not in the `need` table**, so it falls to the default 512MB + 1024MB buffer = 1536MB (264-266);
- `rank(this._downloadUrls(pack.url))` speed-tests (534-536), falling back to the original candidates on failure;
- `downloadMulti(urls, tmp/runtime-pack.zip, {connections: settings.runtime.downloadConnections||8})` (529, 541-555);**
  progress mapping `percent = clamp(1..90, pct*0.9)`** (551);
- Size gate: `< 200MB` throws 「运行时整包下载不完整，可重试续传」 ("full runtime package download incomplete, retry to resume") (556);
- `extractZip(zip, p.root, {onEntry})` (559-565), progress 91→99;
- Writes the marker `<root>/.runtime-pack.json` (`{name,tag,at,from}`) and deletes the zip (566-571);
- **Immediately** `materializeImages(...).catch(() => 0)` (573-576); the comment explains that otherwise the `checkEnv()` that follows would think no image is installed and download another 1.4GB set from Google;
- Returns `{ok,name,tag}`, progress 100.

**4) `extractZip()` (591-622)**
- `fileSize > 64MB` → `new ZipFile(path)` (the whole package is not loaded into memory); otherwise `new ZipArchive(fs.readFileSync(...))`;
- A single entry with `uncompSize > 64MB` is streamed via `zip.pipeTo()`, the rest use `fs.writeFileSync(zip.read())`;
- `finally { zip.close() }` (618-620).

**5) `checkEnv()` (367-424)**: `Promise.all` starts 5 probes (adb/qemu/hypervisor/emulator/accel), then adds `inspectIso`, `fileSize(disk)`, `systemImageInfo()` and `playImageInfo()`; `sysimg.ok` is defined as `systemImageInfo().ok || playImageInfo().ok` (381-399).

**6) On-disk cache of environment probes (126-188)**
- File: `%APPDATA%\apkstart\cache\env.json` (129-131);
- key = `exe path + exe(size:mtime) + aehd.sys(size:mtime) + whether WinHvPlatform.dll exists` (154-162);
- TTL: a usable verdict is kept 6h (126); **an unusable one is trusted for only 10 minutes** (127, the user may have just enabled virtualisation);
- On a failed boot, `invalidateEnvCache()` is called by emulator (`emulator.js:848,886`).

**7) `emulatorAccel()` (845-902)**: parses the `-accel-check` text; fallback rules: `emulator-check` missing but `aehd.sys` present → judged usable (879-883, comment: "to avoid wrongly concluding there is no acceleration and forcing `-accel off`, since software emulation crashes outright on some machines"); `hasAehdFile && /aehd/` → usable (884); `hv.dll && /whpx/` → usable (886); otherwise `viaTcg: true` (888-897).

**8) Disk guard `guardDisk()` (262-277)**

| component | need(MB) | + buffer 1024MB |
|---|---|---|
| adb | 64 | 1088 |
| emulator | 600 | 1624 |
| sysimg / playimg | 1800 | 2824 |
| qemu | 320 | 1344 |
| iso | 1100 | 2124 |
| aehd | 64 | 1088 |
| not listed (e.g. `'runtime'`) | 512 | **1536** |

When insufficient it throws 「目标磁盘空间不足：该组件约需 N MB…把『运行时数据目录』改到空间更大的盘（设置 → 系统集成 → 运行时数据目录 → 浏览）」 ("Not enough space on the target disk: this component needs about N MB… move the 'runtime data directory' to a drive with more space (Settings → System integration → Runtime data directory → Browse)").

### Pitfalls and invariants

- **The image destination must match `paths().sysImgRoot`**: `installPlayImage` extracts to `p.sysImgRoot` (1023), the `materializeImages` target is `paths().sysImgRoot` (726), and `playImageInfo` looks in `p.sysImgRoot` (974). Any new code that assembles `<DATA_DIR>/system-images` itself will reproduce "I set a runtime directory and it still downloaded to AppData".
- **The estimate of `guardDisk('runtime')` is too low**: 512+1024=1536MB, while the reality is "1.5GB package + the zip written to disk + the extracted 3.3GB system.img + .xz expansion". Machines with small disks fail during extraction and leave partial files behind (`installRuntimePack` has no logic to clean up a partial zip; it relies on the next resume).
- **`this._cache.pack` / `emulatorUrl` / `sysimgUrl` / `playUrl` have no invalidation entry point**: `main.js:819-825` only does `sources.reset()`. If the user changes `sourcePreference` or the full-package address in settings, the same process keeps using the old address (`runtimePackUrl` is the exception, because settings are read first every time, 477).
- **Failures of `materializeImages` are swallowed in two places**: its own `.catch(e => onLog(...))` (790) plus the caller's `.catch(() => 0)` (576). `@napi-rs/lzma` missing / blocked by antivirus → the images can never be expanded → `checkEnv().sysimg.ok === false` → every launch goes down the "download the runtime" path again (the typical "stuck preparing the runtime").
- **`emulatorVersion()` does not cache failures** (687-714): on `ok:false` it returns directly, with no `envCacheSet` and no 30s in-memory cache; every `checkEnv()` runs `execFile(emulator.exe -version)` for up to 20s. Only the success path writes the cache (707-710).
- **The `emulatorVersion` cache lives only in memory / on disk, and `_cache.emulatorVerAt` is set only on success**, so the failure path lets status polling spawn the process repeatedly.
- **`extractZip` does not check for zip-slip**: it joins directly with `path.join(destDir, name)` (606); `updater._extract` has a `startsWith(path.resolve(dest))` guard (updater:237), so the two are inconsistent. The full runtime package and the update package both come from this project's releases, so the risk is low, but whoever takes over should not use `extractZip` on untrusted input.
- **A custom address in `resolveRuntimePack()` has `size: 0`**, so download progress can only rely on probing or bytes received; `total` in `installRuntimePack` is therefore also 0, and the `mb` message will lack the "/ total size" part.
- **`installAdb` extracts to `p.root`** (446), and the top level of the zip is `platform-tools/`; `installEmulator` is the same (926). So root is also `ANDROID_SDK_ROOT` (comment at 232-234).
- **`ensurePlatformTools()` (939-955)**: the emulator requires `platform-tools` under the SDK root, otherwise FATAL; it copies 3 files (`adb.exe` + two dlls) from `engine/platform-tools`, `tools/platform-tools`, or the directory containing `settings.adbPath`.
- **`installAehd` only downloads** (1047-1062); installation requires administrator rights: `main.js:1121-1200` goes through `silent_install.bat` + UAC.
- **QEMU installation**: NSIS `/S /D=<dir>`; `/D` must be last and unquoted (1112-1116); force-killed after a `setTimeout` of 600s (1119).
- **`systemImageInfo()` (797-839)**: looks first in `paths().sysImgDir`, then enumerates every `android-*/tag/abi` under `sysImgRoot`, `<root>/system-images` and `<appRoot>/engine/system-images` (in descending API order); any set with `system.img > 300MB` and a `kernel-ranchu` counts as ok. This is the compatibility point for "the full edition may ship only a smaller AOSP image".
- **Relationship between `playImageInfo()` and `sysimg.ok`**: `checkEnv().sysimg.ok` ORs the two (390-399), and `engine.ensure()` uses `env.sysimg.ok` (`engine.js:852`), so having only the play image is enough to start.
- **Invariant**: the `onProgress` of every `install*` reports in the form `{stage:'download'|'extract'|'install'|'done', percent}`; `main.js:317` adds `component` uniformly, and on the UI side `app.js:357 updateStepProgress` reads only `percent/message`.
- The fallback versions hard-coded in `SOURCES` will go out of date (`emulator-windows_x64-16847572.zip`, `x86_64-34_r14.zip`, 27-41); they are used only when the index cannot be fetched.

### Who calls it
- `src/core/engine.js:16,54` (`new Provisioner(appRoot)`), `:79,202,393,995` (`paths()`), `:109,235,368,635,849,996` (`checkEnv`), `:264,761` (`emulatorAccel`), `:639` (`createDisk`), `:848` (`materializeImages`), `:1017,1021` (`paths().root` → layers), `:873` (`needsSetup`).
- `src/core/emulator.js:17,29`, `:53,225` (`paths`/`ensureDirs`), `:56,63` (`systemImageInfo`), `:62,723` (`playImageInfo`), `:659` (`adbVersionPath`), `:761-762` (`emulatorAccel`+`emulatorVersion`), `:848,886` (`invalidateEnvCache`).
- `src/core/installer.js:95-99` (`playImageInfo` + `installPlayImage`, downloaded on demand the first time an ARM app is encountered); `:159,169,190,489` (`playImageInfo` checks).
- `src/main.js`: `:314-354` (`autoDeploy` main flow), `:707` (`paths().root` for the UI), `:824` (`sources.reset`), `:898,932,939,946,953,964,977` (self-check / diagnostics), `:1076-1269` (the `provision:*` IPC handlers), `:1330,1542` (`avdHome`/`root`), `:1631` (`checkEnv` before prewarm).
- `test/engine-test.js:146-220,391-401`, `test/auto-test.js:1347-1350`, `test/boot-test.js:44`.

### Test coverage
`test/engine-test.js`
- ✓ `:149` the default runtime directory is under the data directory
- ✓ `:156` empty-environment check: adb not ready, component structure complete
- ✓ `:166` the built-in ZIP extraction works
- ✓ `:197` relative urls in the SDK index are completed into absolute addresses (`absUrl`/`baseOf`)
- ✓ `:211` the resolved emulator / system image addresses are all downloadable absolute URLs
- ✓ `:244` image validation: distinguishes a valid ISO9660 / corrupt / incompletely downloaded file (`inspectIso`)
- ✓ `:391` `playImageInfo` checks the integrity of the API 34 compatibility image

`test/auto-test.js`
- ✓ `:1339` **system image destination: a fresh install must land in the runtime directory** (covers the three branches of `paths().sysImgRoot`)

`test/boot-test.js:44` runs a real `checkEnv` + a boot on a real machine (`npm run test:boot`, runs without a network too, but needs an ISO).

**Not covered**: `installRuntimePack`, `resolveRuntimePack`, `materializeImages`, `installAdb/installEmulator/installPlayImage/installAehd/installQemu` and `guardDisk` have no unit tests at all (all need a real network / large files).

---

## 4. `src/core/updater.js` — online update (check / prepare / apply)

### Responsibility
Get the latest version from this repository's GitHub/Gitee Releases, pick the asset according to the installation form, download and assemble the payload, and generate a PowerShell overwrite script that performs "replace + restart" after the process exits.

### Public interface (exports `{Updater, cmpVer, OWNER, REPO}`)

| Member | Signature | Description |
|---|---|---|
| `constructor` | `({currentVersion, exePath, isPackaged, dataDir, settings?, onProgress?})` | 38-50; `this.installDir = dirname(exePath)`, `this.sources = new Sources(settings)` |
| `get flavor` | `'setup' \| 'portable'` | 53-59: `Uninstall *.exe` present under `installDir` → `setup` |
| `get updateDir` | `<dataDir>/update` | 61-63 |
| `check` | `({force=false}) => Promise<Latest>` | 73-115, see below |
| `prepare` | `(info?) => Promise<{mode:'zip'\|'setup', payload, version}>` | 121-176 |
| `_downloadParts` | `(asset, target, conns, total)` | 182-227, part download + in-order concatenation |
| `_extract` | `(zipPath, dest)` | 229-251, with zip-slip protection, streamed entry by entry |
| `apply` | `(job, {waitPid?, spawn?}) => true \| script` | 258-325; with `spawn:false` it only returns the script (for tests) |
| `static repoUrl()` | `() => 'https://github.com/RoutineMiku/apkstart/releases'` | 328-330 |
| `cmpVer` | re-export from `version.js` | 333 |

What `check()` returns (82-112):

```js
{ version, tag, name, notes, htmlUrl, publishedAt,
  asset: { name, size, url, urls[], sizes{}, source, parts?, partial? } | null,
  assets, sources, unreachable,
  flavor, hasUpdate, current, canAutoApply }
```
How `asset` is picked (77-80):
- `setup`: `/Setup\.exe$/i` → fallback `/win.*\.exe$/i`
- `portable`: `/portable.*\.zip$/i` → `/win64.*\.zip$/i` → **`/\.zip$/i`**
`hasUpdate = cmpVer(merged.tag, current) > 0` (109); `canAutoApply = !!asset && (asset.url || asset.parts?.length)` (111).

### Key implementation

**1) `check()` (73-115)** only does "metadata + asset selection"; download addresses are speed-tested only in `prepare()`. `force` is passed through to `sources.latest`.

**2) `prepare()` (121-176)**
- Payload directory `<dataDir>/update/<version>/`;
- If `asset.parts` exists → `_downloadParts` (133-134);
- Otherwise `candidates(asset)` → `rank()` → `downloadMulti(ranked, file, {connections})` (136-163);
- **How the total size for progress is obtained**: `sizes[url]`, taking the first known one in `ranked` order (142-147); the comment explains that taking the wrong one makes it "show 92% forever and then suddenly jump to done";
- `.zip` → extract to `payload/` → `{mode:'zip',payload:out}`; everything else → `{mode:'setup',payload:file}` (166-175).

**3) `_downloadParts()` (182-227)**: each part gets its own `candidates + rank` (some can go through Gitee and some through a mirror), `downloadAnyParallel` into `<name>.<index>.tmp`, verifies `part.size` (if known, 211-216), writes to disk in order with `fs.writeSync(fd, buf, 0, len, doneBytes)`, and finally checks `doneBytes === total` (224-226). A whole part is `readFileSync`'d into memory (213) — parts are ≤100MiB, which is acceptable.

**4) `apply()` (258-325) — the most critical section of the update chain**
The generated script (`lines`, 265-307) does the following in order:
1. `$ErrorActionPreference='SilentlyContinue'`, `Note()` writes `<updateDir>/update.log`;
2. `Wait-Process -Id <waitPid> -Timeout 90` + `Sleep 700ms` (270-272);
3. `mode==='zip'`: `Copy-Item -Recurse -Force` for **at most 12 rounds**, each round using "does the target exe exist" as the probe, `Sleep 600ms` on failure (275-290); then `Remove-Item $src` (the extraction directory, 289);
4. `mode==='setup'`: `Start-Process -ArgumentList '/S' -Wait` and record the exit code (291-298);
5. Relaunch `exe` (300-301);
6. `Remove-Item <updateDir>/<version> -Recurse -Force`, and finally **`exit 0`** (304-306, comment: a failed cleanup should not make the caller think the update failed).

How it is launched (309-324):
- The script is first written to `update/apply.log.ps1` for troubleshooting (310);
- Actual execution uses `-EncodedCommand` (UTF-16LE base64, 313); the comment explains this **sidesteps PS 5.1 decoding BOM-less scripts as ANSI/GBK**, which garbled Chinese paths;
- **It must not be `detached`** (315-318): some security software / sandboxes block "detached console processes", which shows up as the script never running at all (the UI stuck on 「正在替换程序并重启」, "Replacing the program and restarting"); an ordinary child process + `child.unref()` is used instead;
- `spawn(ps, ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-EncodedCommand',b64], {stdio:'ignore', windowsHide:true})`.

### Pitfalls and invariants

- **Installer edition vs portable edition is decided by "is there an `Uninstall *.exe` in the install directory"** (53-59), with no other marker; NSIS does a silent overwrite install, the portable edition is overwritten by copying.
- **Overwriting does not delete extra files left over from the old version** (comment at 287-288); only this extraction directory is cleared; so "leftover removed dlls" might affect the new version (currently judged harmless).
- **The caller must exit after `apply()`**: at `main.js:594-596`, `app.quit()` runs 900ms after `apply(job)`; the script waits at most 90s.
- **Gitee 100MiB → `.part1/.part2`** (comment at 130-134); `sources.latest` already combines the parts into a logical asset, and `check()` must carry `parts` all the way out (88-101); auto-test:926 guards exactly this.
- **`sizes` is recorded per address**; `asset.size` cannot be used as a single catch-all (142-147, sources:339-347).
- **Potential misjudgement: the default fallback `/\.zip$/i` can treat the full runtime package as the update package** (80). The same release contains both `ApkStart-vX-win64-portable.zip` and `ApkStart-runtime-vX.zip` (`.github/workflows/release.yml:44,187`); there is currently no problem only because the `portable` regex matches first; once the portable package is renamed, `/\.zip$/i` would pick the 1.5GB full runtime package and overwrite the program directory.
- **`prepare` does not verify the zip integrity of the downloaded result**; errors surface only in `_extract`; `downloadMulti` throws when the downloaded size does not match `total` (download:546).
- **Updates are checked only when packaged**: `main.js:1665 if (app.isPackaged)`; not checked in development.
- Invariant: `apply()` must be called after a successful `prepare()` (`prepare` throws when there is no payload; `main.js:592` catches it and then calls `sendProgress({stage:'error'})`).
- `flavor` does `readdirSync(installDir)` every time, with no cache (53-59) — frequent calls would cause disk IO; currently used only by check/UI.

### Who calls it
- `src/main.js:38` (require), `:1503-1511` (construction, injecting `settings`/`onProgress`), `:579-604` (`runUpdate`: `check`→`prepare`→`apply`→`quit`), `:496,584,588` (tray / manual check + `repoUrl()`), `:1447` (`app:updateCheck`, `force` defaults to true), `:1456` (`app:updateOpen`), `:1461` (`app:updateApply`), `:1667` (silent check 8s after startup).
- `src/preload.js:71-72` (`updateCheck` / `updateApply`); the "Software updates" (「软件更新」) section of the settings page in `src/ui/app.js`.

### Test coverage (`test/auto-test.js`)
- ✓ `:820` versions are compared numerically segment by segment (`cmpVer`)
- ✓ `:828` the installation form decides which asset is picked + `flavor` detection
- ✓ `:926` split-part assets must be passed all the way through to `updater.asset` (otherwise `prepare` reports 「没有可用的下载地址」, "no usable download address")
- ✓ `:1033` a split update package is joined back in order; a size mismatch aborts immediately (`_downloadParts`)
- Indirect coverage: `:843/:864/:878/:901/:949/:976` (`sources`), `:995/:1068/:1108/:1155/:1198/:1251` (`downloadMulti`)
- **Not covered**: the content of the script generated by `apply()` (no assertion reads `apply.log.ps1`), the zip-slip handling of `_extract`, the `sizes` selection in `prepare`.

---

## 5. `src/core/store.js` — persistence of settings and the app list

### Responsibility
A JSON store that "merges defaults on read + writes atomically": `%APPDATA%\apkstart\{settings.json,apps.json,icons/,apks/}`.

### Public interface (`module.exports = store`)

| Member | Signature | Description |
|---|---|---|
| `DATA_DIR` / `ICON_DIR` / `APK_DIR` | `string` | 10-14; `DATA_DIR = %APPDATA%\apkstart` |
| `getSettings()` | `() => Settings` | 175-186: `deepMerge(DEFAULT_SETTINGS, disk content)` + **forced migration** |
| `saveSettings(patch)` | `(patch) => Settings` | 188-196: `deepMerge(current, patch)`; when `engine.resourceMode` is present it is translated into three switches |
| `getApps()` | `() => App[]` | 198-201, a bad file falls back to `[]` |
| `saveApps(apps)` | `(apps) => void` | 203-205 |
| `upsertApp(app)` | `(app) => app` | 207-214, merged by `package` |
| `removeApp(pkg)` / `getApp(pkg)` | | 216-223 |
| `iconPath(pkg)` / `apkPath(pkg,version='cur')` | `=> string` | 225-231 |
| `ensureDirs()` | `() => void` | 119-123 |
| `DEFAULT_SETTINGS` | constant object | 16-117, referenced directly by tests and doctor |

### Key implementation

- **Atomic write** (133-138): write `<file>.tmp` → `renameSync`, to avoid half-written JSON.
- **`deepMerge` (140-150)**: recurses only into plain objects; arrays and scalars are overwritten directly; `base[k]` must be an object for it to recurse.
- **Migration on read (175-186) — three forced overrides, no version-number field**:
  - `s.engine.headless = false` (179): in old versions, running headless ≠ being unable to open a window;
  - `s.hideAfterLaunch = false` (181): in old versions, exiting the shell killed the whole runtime;
  - `s.freeform = false` (184): the old freeform small window turns into "a small window inside a window".
  Because they are overridden on every read, a `true` in an old settings.json is permanently ineffective (asserted by auto-test:455).
- **Resource policy translation (160-170, 191-193)**: `save` → `liteMode:true/priorityMode:balanced/renderSize:540x960`; `smooth` → `false/performance/720x1280`; `balanced` → `true/balanced/auto`. Triggered only when `patch.engine.resourceMode` appears, to avoid fighting with the individual switches.
- **"Factual constraints" in the defaults** (written in comments; do not delete them while reading):
  - `engine.headless:false` (28-30): in headless mode SurfaceFlinger emits no VSYNC, so apps are alive but show no picture;
  - `engine.badGpu:''` (32-34): records the `<emulator version>|<gpu>` that "crashes as soon as it is launched"; automatically invalidated by upgrading the runtime;
  - `runtime.dir:''` (68) = `%APPDATA%\apkstart\runtime`;
  - `runtime.downloadConnections:8` (88);
  - `runtime.sourcePreference:'auto'` (91), `autoMirror:true` (94), `giteeToken:''` (97);
  - `runtime.compatImage:false` (78) — **essentially deprecated**: `provision.checkEnv:381-384` no longer depends on it and uses the play image as the main image too;
  - `engine.logLimitKB:2048` (55), no `engine.prefetch`, `engine.prewarm:true` (65);
  - `display.portrait:'900x1600'` (112), but `main.js:276` uses `d.portrait || '540x960'` (inconsistent defaults; in practice the 900x1600 present in settings wins).
- **`DEFAULT_SETTINGS` lacks `runtime.avdDir`**: `provision.paths():207` reads `runtime.avdDir`, which is `undefined` for new users; it exists only after the UI writes it (`ui/app.js:1203`). Likewise `runtime.installed` is read by `engine.js:870` but is not in the defaults.

### Pitfalls and invariants

- **Every call to `getSettings()` does `readFileSync + JSON.parse`, with no in-memory cache** (175-186). Meanwhile each call to `provision.paths()` reads settings 2~4 times (193, 207, 209, etc.), and `checkEnv()` is called by status polling in several places → frequent small file reads. This is the first place to start for performance optimisation.
- **`saveSettings` writes the "complete merged object"** (189-194), so settings.json carries all the defaults of that time; defaults added by a later upgrade are not written, only merged on read — which is exactly why the migration can live in the read path.
- The migration is **one-way and forced** (179-184); if users are ever to be allowed to turn headless back on, the change must be made here, not in the UI.
- The `renameSync` in `writeJson` fails across volumes (no problem when `os.tmpdir` and `DATA_DIR` are on the same volume; tests that change `APPDATA` stay on the same volume).
- How tests isolate: change `process.env.APPDATA` and then **require again** (`auto-test.js:11,1344-1347`); `DATA_DIR` is a constant evaluated at module load, so changing env within the same process has no effect — keep this in mind when writing tests.

### Who calls it
- `src/core/provision.js:12,145,192,197-237,452,1159,1187,1193,1217`.
- `src/core/engine.js:15,1017-1021` (`store.DATA_DIR`), `src/core/emulator.js:16`, `src/core/installer.js:10`, `src/core/sharer.js:10`, `src/core/layers.js:162` (lazy require inside `summary`).
- `src/main.js`: the whole flow (startup migration, `app:info`, `settings:get/set`, `bootstrabBundledRuntime:97-171` calling `saveSettings({runtime:{dir}})` directly).
- `test/engine-test.js:147`, `test/auto-test.js:456,700,1346,1374,1386`, `test/boot-test.js:21`.

### Test coverage
- ✓ `auto-test.js:455` forced migration of old configuration: headless and "exit after launch" no longer take effect
- ✓ `auto-test.js:1373` the resource policy is switched in one place and automatically translated into vCPU / priority / resolution
- ✓ `auto-test.js:1385` data partition capacity is configurable, and the default is no longer a fixed number
- ✓ `engine-test.js:149` the default runtime directory is under the data directory (depends on `DATA_DIR`)
- **Not covered**: `upsertApp/removeApp/apkPath/iconPath`, the atomicity of `writeJson`.

---

## 6. `src/core/layers.js` — container layer inventory / reclamation

### Responsibility
Treat the runtime directory like image layers to do a **read-only inventory** and **reclamation according to an explicit list** (default `dryRun`), and give the settings page a summary of "how much disk is used in total".

### Public interface (exports `{analyze, prune, summary, walk, dirSize}`)

| Export | Signature | Description |
|---|---|---|
| `walk` | `(dir, out=[], depth=0) => [{path,size}]` | Recursive file list, **depth limit 6** (15-27) |
| `dirSize` | `(dir) => bytes` | 29 |
| `analyze` | `(root, {keepAvd='apkstart.avd', aggressive=false, keepSnapshots=false}) => {total,groups,candidates}` | 36-127 |
| `prune` | `(root, {apply=false, keepAvd, aggressive, keepSnapshots, onRemove}) => {…analyze, apply, removed, saved, after}` | 133-152 |
| `summary` | `(root) => {total,totalText,runtimeText,groups,reclaimable,reclaimableText,count}` | 155-184 |

`candidates[]` items: `{path, size, reason, kind:'file'|'dir'}`.

### Key implementation

**1) The 8 kinds of reclaimable items in `analyze()` (in code order)**

| # | Lines | Target | reason |
|---|---|---|---|
| 0 | 48-51 | `emulator/`, `system-images/`, `avd/`, `platform-tools/` | Only grouped by size (`groups`), not deleted |
| 1 | 53-61 | `emulator/qemu/windows-x86_64/qemu-system-{aarch64,armel,i386}*` | Non-x86_64 QEMU targets |
| 2 | 63-68 | `system-images/**/{NOTICE.txt,source.properties}` and >1MB | Large description files inside the image package |
| 3 | 70-77 | `system-images/android-30` (only when the `system.img` of the API34 play image exists), `<root>/x86_64` | Old image / misplaced extraction directory |
| 4 | 79-86 | Those in `avd/*.avd` with `name !== keepAvd` | Inactive AVDs (including 8-16GB of user data) |
| 5 | 87-90 | `avd/**/*.lock` | Lock files left behind by an earlier abnormal exit |
| 6 | 91-100 | `avd/<keepAvd>/snapshots` or `snapshots.stale-N` (when `keepSnapshots=false`) | Old quickboot snapshots |
| 7 | 103-110 | `<root>/_tmp`, `<root>/images` | Temporary download files / old QEMU·ISO leftovers |
| 8 | 112-123 | `emulator/crashreport.exe` when `aggressive` | Only for building distribution packages |

**2) Safety constraints of `prune()` (139-141)**
```js
const p = path.resolve(c.path), rootAbs = path.resolve(root);
if (p === rootAbs || !p.startsWith(rootAbs + path.sep)) continue;   // stay inside root, never delete root
```
With `apply=false`, **not a single file is touched** (142-149), only the list is returned; a failed deletion (file in use) is silently skipped and cleaned up next time (148).

**3) `summary()` (155-184)**: the runtime `analyze` + 4 extra directories (`avd`, `APK_DIR`, `ICON_DIR`, `logs`), filtering out 0-byte groups, converting the unit to GB above 1GB.

### Pitfalls and invariants

- **The `aggressive` blacklist is a hard constraint** (comment at 112-114): `Qt6WebEngineCoreAndroidEmu.dll` is a load-time dependency of `qemu-system-x86_64.exe` and **must never be deleted**; `qsn/netsim` are conservatively kept.
- **`keepAvd` is hard-coded to `'apkstart.avd'` by default** and must match `AVD_NAME` in `emulator.js`; renaming requires changing both places.
- **`keepSnapshots:true` is mandatory while the runtime is running**: `engine.cleanup()` passes `keepSnapshots: this.vmRunning` (`engine.js:1019-1023`), otherwise deleting the current session's snapshot would corrupt the running machine.
- The depth limit of 6 in `walk` is to prevent symlink loops / deep directories from blowing the stack; files beyond 6 levels are not counted in size (which underestimates).
- The `candidates` of `analyze` **do not include** "userdata / snapshots of the active AVD (when `keepSnapshots=true`)"; this is the guarantee that "installed apps are not cleared" (asserted by auto-test:174).
- The `after` of `prune` is just `total - saved` without rescanning, so it differs slightly from reality when a real deletion fails.

### Who calls it
- `src/core/engine.js:1017` (`usage()` → `summary`), `:1019-1023` (`cleanup()` → `prune`).
- `src/main.js:1004` (`runtime:usage` → `runtime.usage()` → `summary`), `:1056-1071` (`runtime:cleanup`: first `apply:false` to get the list → `dialog.showMessageBox` for a second confirmation → `apply:true`).
- `src/ui/app.js` (the "usage / cleanup" panel of the settings page, via `runtime:usage`/`runtime:cleanup`).
- `test/auto-test.js:25,157,167,171`.

### Test coverage
- ✓ `auto-test.js:139` inventory of reclaimable items: non-x86_64 QEMU, old images, old AVDs, lock files, old snapshots (including dryRun not deleting, and the active AVD and x86_64 QEMU being kept after `apply`)
- **Not covered**: the 4 extra directories of `summary()`, the `aggressive` branch, the depth limit.

---

## 7. The four small utilities

### 7.1 `src/core/logfile.js` — size-based log rotation

| Export | Signature | Description |
|---|---|---|
| `rotate` | `(file, limitKB) => bool` | 15-26: returns false if `size < limit`; otherwise deletes the old `.1.log` → `rename`s to `.1.log` |
| `append` | `(file, line, limitKB=2048) => bool` | 33-45: rotates **on the first call per process + every 200 lines** (39), `appendFileSync` adds the newline |
| `trimNow` | `(file, limitKB=2048) => bool` | 48-50: unconditionally checks once at startup |

- Responsibility: `app.log` / `emulator.log` would fill up with long-term appending (header 2-9); only **one** `.1.log` is kept.
- Pitfalls: `limitKB` is clamped by `Math.max(256, ...)` to ≥256KB (39, 49); `counters` is a module-level `Map`, reset to zero on process restart; `rotate` uses `renameSync`, which fails on Windows when the file is in use and returns false (silently).
- Who calls it: `src/main.js:85` (`appLog`, `logs/app.log`), `src/core/emulator.js:577` (emulator log).
- Tests: ✓ `auto-test.js:1404` the log rotates automatically above the limit, keeping only one backup.

### 7.2 `src/core/notify.js` — Android notifications → Windows notifications

| Export | Signature | Description |
|---|---|---|
| `parseRecords` | `(dumpsys text) => [{pkg,key,title,text}]` | 34-63 |
| `NotifyBridge` | `new NotifyBridge({getClient,getAppLabel,getAppIcon,onOpen})` | `start()/stop()`, internally `setInterval(_tick, POLL_MS=2500)` (11, 77-89) |

Key implementation:
- Every 2.5s `client.shell('dumpsys notification --noredact', {timeout:12000})` (97), **`isOnline()` first** (96);
- Filtering: `SYSTEM_PKGS` whitelist + `com.android.providers.*` + `launcher` (18-32); `FLAG_ONGOING_EVENT(0x2)` and `FLAG_FOREGROUND_SERVICE(0x40)` are skipped (43-45);
- The first `_tick` only establishes a baseline `primed`, to avoid popping up all historical notifications at the moment of startup (99-104); `seen` is trimmed to 300 once it exceeds 500 entries (113);
- Click `note.on('click')` → `onOpen(pkg)` (130);
- `require('electron')` at module top level (9) → **cannot run in a plain Node test**, so `test/notify-test.js` is run with electron.

Who calls it: `src/main.js:36,682-697` (`startNotifier()`, started by `onContainerActive(true)` only when the container has an app window; `stop()` when closed at `:670-678`; stop on exit at `:1772`).
Tests: `test/notify-test.js` (calls `parseRecords` with a real `test/notif.txt` dump, **not part of `npm test`**); `NotifyBridge` itself has no coverage.

### 7.3 `src/core/android.js` — Android setting switches (no need to enter the desktop)

| Export | Description |
|---|---|
| `ACTIONS` | 11 `android.settings.*` action constants (7-19) |
| `AndroidSettings` | `new AndroidSettings(runtime)`; methods `status()`, `setWifi`, `setAirplane`, `setVolume`, `setAnimations`, `setFontScale`, `setDensity`, `tune({pkg})`, `open(action)`, `permissions(pkg)`, `grantAll(pkg)` |

Key implementation:
- `client()` does `await runtime.ensure()` every time (24-28), throwing 「运行时未就绪」 ("runtime not ready") on failure;
- `_sh(commands)` joins multiple commands with `; ` into **a single** `adb shell` (30-34), 20s timeout;
- `status()` uses `echo "k=$(...)"` to fetch 7 values at once and then parses them with regexes (37-61);
- `tune()`: turns off the three animations + `max_cached_processes=32` + optionally `deviceidle whitelist +pkg` (111-121);
- `permissions()` parses the `runtime permissions:` section of `dumpsys package`, ending it by indentation (131-145); `grantAll()` runs `pm grant` one by one, ignoring failures (147-156);
- Value ranges: `fontScale 0.85~1.3`, `density 120~640`, `volume 0~100` (79-108).

Who calls it: `src/main.js:1501` (`androidSet = new AndroidSettings(runtime)`), `:1404-1434` (`android:status/set/open/tune/permissions/grantAll` IPC); `src/preload.js` exposes it to the settings page.
Tests: **✗ no coverage** (needs a real adb).

### 7.4 `src/core/display.js` — pure computations for display fitting

| Export | Signature | Description |
|---|---|---|
| `densityFor` | `(w,h,manual) => dpi` | Clamped to 120~640 when `manual>0`; otherwise `min(w,h)/2.57` clamped to 200~480 (7-10) |
| `portraitSize` | `(str) => {w,h}` | Parses `900x1600`; invalid / landscape returns `{900,1600}` (12-18) |
| `defaultBounds` | `(area) => {x,y,w,h}` | Height `area.h*0.84`, width 9:16, centred (20-28) |
| `fullscreenBounds` | `(portrait, area) => {x,y,w,h}` | Fills the height, computes width from the portrait ratio, centred horizontally (36-46) |
| `sizeFor` | `(mode, portrait, area) => {w,h}` | **Both modes return the portrait preset** (55-57) |

Key invariant (written in the comments): the aspect ratio of the emulator window **is locked by the LCD at boot**, so a plain `SW_MAXIMIZE` only gives a window stuck to the left edge with unchanged width; therefore "full screen" = maximising the window **without changing the Android resolution** (48-54), and switching modes does not require restarting the runtime.

Who calls it: `src/main.js:32` (require), `:274-277` (`portraitSize()` reads `display.portrait`) — **only `portraitSize` is used in runtime code**; `densityFor/defaultBounds/fullscreenBounds/sizeFor` are currently called only by tests (`appwin.js:46` has its own `AppWindow.sizeFor`).
Tests: ✓ `auto-test.js:465` display fitting: window / full screen share the portrait resolution, and the 9:16 window can be stretched (covers 4 functions).

---

## 8. End-to-end chain for download / deployment / update

### 8.1 Text flow chart

```
[User clicks "Set up automatically" (「一键完成」)]
src/ui/app.js:371  deployAll()
   ├─ setStepBusy('all',true)  → button text "Preparing…" (「准备中…」) (app.js:334)
   ├─ api.autoDeploy()         → preload.js:45  invoke('runtime:autoDeploy')
   └─ IPC runtime:autoDeploy   → main.js:870
        └─ autoDeploy()        → main.js:314  (has a `deploying` mutex, main.js:313/315)

[autoDeploy main flow main.js:314-354]
 1. env = provisioner.checkEnv()                           main.js:319
 2. needEngine = !env.emulator.ok || !env.sysimg.ok        main.js:320
 3. if needEngine && settings.runtime.preferGithubRuntime:
      installRuntimePack(progress)                          provision.js:522
        ├─ resolveRuntimePack()                             provision.js:476
        │    ├─ custom runtimePackUrl? use it directly      :477
        │    ├─ concurrent GET GitHub / Gitee releases?per_page=15  :487
        │    └─ find assets /^ApkStart-runtime-.*\.zip$/, take the highest by cmpVer  :497-515
        ├─ guardDisk('runtime', root)   [512+1024=1536MB]    :525 → :262
        ├─ sources.rank(sources.candidates(url))  serial speed test   :534-536 → sources.js:399
        ├─ downloadMulti(urls, _tmp/runtime-pack.zip)        :541 → download.js:338
        │    ├─ concurrent Range probe → mix only sources with "identical total size"   download.js:355-381
        │    ├─ chunks, 8 threads round-robin + .chunks.json sidecar     download.js:391-416
        │    └─ idle watchdog 20s / low speed 45s&<120KB/s switches source      download.js:449-503
        ├─ size gate <200MB → throw "full package download incomplete"            :556
        ├─ extractZip(zip, root)   >64MB streamed with ZipFile     :559 → :591
        ├─ write <root>/.runtime-pack.json, delete zip              :566-571
        └─ materializeImages()  .img.xz/.gz → .img           :573-576 → :722
      afterPack = checkEnv()                                 main.js:328
      if emulator.ok && sysimg.ok → return {ok:true,source:'github'}
      else → continue filling the gaps from official sources (main.js:330)
 4. per-component fallback to official sources (only if the previous step failed / was incomplete):
      installAdb()          provision.js:428  → downloadAny  platform-tools.zip
      installEmulator()     provision.js:905  → downloadAnyParallel + extractZip + ensurePlatformTools
      installSystemImage()  provision.js:966  → installPlayImage(:1004) → downloadAnyParallel + extractZip
 5. after = checkEnv(); ok = adb.ok && emulator.ok && sysimg.ok   main.js:347-348
 6. finally deploying=false                                 main.js:351-353

[UI then boots  app.js:381-387]
 api.runtimeStart() → main.js:880 → runtime.ensure()        engine.js:787 onwards
   ├─ provisioner.materializeImages(onLog).catch(()=>{})     engine.js:848
   ├─ checkEnv()                                             engine.js:849
   ├─ killOrphanEmulators()                                  engine.js:856
   └─ boot()  on failure, doctor diagnosis + variant retries (GPU/accel/memory stepped down)

[Two background chains after startup]
 A. auto deployment (20s delay) main.js:1657-1661 → autoDeploy()   ← same function as the UI
 B. update check (packaged only, 8s delay) main.js:1665-1676
      updater.check()                     updater.js:73
        └─ sources.latest({force})        sources.js:277
             ├─ fetchReleases() concurrent GitHub/Gitee            :237
             ├─ 403/429 → circuit breaker 15min                          :286-290
             ├─ all failed → last result + stale                  :292-298
             └─ merge same-version assets (urls[] + sizes{}), keep parts  :304-348
      info.hasUpdate → notify + send('update:state')

[User clicks "Update now" (「立即更新」)]
 main.js:579 runUpdate()  (updateBusy mutex)
   ├─ updater.prepare(info)                              updater.js:121
   │    ├─ parts?  _downloadParts()  each part speed-tested + downloaded + joined in order  :182
   │    └─ else    candidates→rank→downloadMulti          :140-163
   │    └─ .zip → _extract to update/<ver>/payload         :166-173
   ├─ updater.apply(job)                                  updater.js:258
   │    ├─ generate PS script (Wait-Process 90s → copy / silent install → restart → clean up → exit 0)
   │    ├─ write update/apply.log.ps1 (troubleshooting)    :310
   │    └─ spawn powershell -EncodedCommand (**not detached**) + unref  :319-323
   └─ setTimeout(900ms) → quitting=true; app.quit()        main.js:596
        └─ script waits for process exit → overwrite install directory → Start-Process exe → delete update/<ver>
```

Key timing numbers (all one-off constants; do not casually reduce them when taking over):
- `autoDeploy` delay **20s** (`main.js:1661`, comment: disk/CPU are already saturated at cold start);
- Update check delay **8s** and only when `app.isPackaged` (`main.js:1665-1675`);
- In `apply`, `Wait-Process -Timeout 90`, copy **12 rounds ×600ms**, cleanup 400ms after restart (`updater.js:271-306`);
- The app exits **900ms** after `apply` returns (`main.js:596`);
- `downloadMulti`: chunk idle **20s**, low-speed threshold **45s + 120KB/s**, **6** retries per chunk, source-switch limit **2**;
- `download` (single stream): idle **30s**, non-2xx retried **2** times ×1.5s.

### 8.2 The most failure-prone points of this chain

| # | Symptom (from the user's viewpoint) | Code location | Mechanism / notes |
|---|---|---|---|
| 1 | **"Stuck preparing the runtime"**, the progress bar stays at 1~3% for a long time | `provision.js:531` (fixed `percent:1`) + `sources.js:412-417` (**serial** speed test, ≤9s per address) + `sources.js:52` (256KB per test) | 4 candidates (direct + 2 mirrors + Gitee) means 30s+ of "no byte progress at all". The worse the network, the more candidates, and the more it looks frozen |
| 2 | Progress **sits at 99% for a long time**, then jumps back to "改用官方源补齐" ("completing from the official source instead") | `provision.js:575-576` (`materializeImages(...).catch(()=>0)`) + `:790` (a single image failure only does onLog) | A failed `.xz` expansion is swallowed by two layers of catch → `checkEnv().sysimg.ok=false` → `autoDeploy` goes to `main.js:330` and downloads another 1.4GB set; the next launch retries the expansion |
| 3 | Odd errors related to `@napi-rs/lzma` | `provision.js:771-781` (`require.resolve('@napi-rs/lzma')` then require `index.js` by file path) | If the lzma binary is not included at packaging / is trapped inside asar → `Cannot find module`; the comment explains why a direct `require('@napi-rs/lzma')` is not possible (ESM polyfill) |
| 4 | **"I set a runtime directory, but it still downloads to AppData"** | `provision.js:217-224` (the three branches of `sysImgRoot`), `:726` (`materializeImages` target), `:237` (`avdHome`), `store.js:67-98` (`runtime.dir` empty by default), `main.js:97-171` (`bootstrapBundledRuntime` **overwrites** `runtime.dir`) | ① An existing user's `<DATA_DIR>/system-images` already exists → branch 2 keeps using it and does not move it; ② when the portable exe has a `runtime/` next to it, `bootstrapBundledRuntime` calls `saveSettings({runtime:{dir: bundled}})` directly at `main.js:165-168`, overwriting the directory the user set by hand (the old setting is respected only if `sameTree && emulator.exe exists`, `:144-148`); ③ the AVD has a separate `avdDir` setting and may be on a different drive from the runtime directory |
| 5 | "Not enough space" is reported although the disk clearly has enough, or conversely extraction fails halfway | `provision.js:262-277` (no `'runtime'` in the `need` table at 264-265), `main.js:940` (self-check threshold 8192MB) | `guardDisk('runtime')` estimates only 1536MB, while the full package + expansion actually needs ~5GB; it can still overflow after the guard passes |
| 6 | Progress **stuck at 95%** (historical issue) | Countermeasures in place: `download.js:446-451,492-503` (source switch on low speed), `:466-480` (guaranteed to settle); the single-stream path still has only `idleMs=30s` (`:112`) | A slow source drags out the last chunks; the sidecar (`.chunks.json`) ensures a retry fetches only missing chunks, without re-downloading the whole package |
| 7 | The whole download is voided after "连接被中断 / 停滞" ("connection interrupted / stalled") | `download.js:155` (`close` and `!complete` → reject), `:526-528` (chunk exhausts retries → throw + save sidecar) | Resumable by design; but `downloadParallel` drops to single stream when it sees a partial file (`:188-191`), so multi-threading degrades to single-threading |
| 8 | The update is stuck on "正在替换程序并重启" ("Replacing the program and restarting") | `updater.js:315-323` (compatibility comment on **must not be detached**), `:271` (Wait-Process 90s), `:280-285` (12 copy rounds) | Security software blocks the "detached process" → the script did not run; or uninstall/install is blocked by UAC; `update/update.log` is the only evidence |
| 9 | After an update, a strange 1.5GB of extra files is in the program directory | `updater.js:80` (portable fallback `/\.zip$/i`) | If some version has only `ApkStart-runtime-vX.zip` and no `portable` asset, it is treated as the update package and extracted into the install directory |
| 10 | On Gitee "there is a version with no installation package" | `.github/workflows/release.yml:36-44,78-100` (100MiB gate + immediate failure if `GITEE_TOKEN` is missing); consumer side `sources.js:172-204`, `updater.js:182-227` | A build-time problem, but the symptom shows up here; parts must be consecutive `part1..N`, otherwise the whole group is discarded (`sources.js:196-203`) |
| 11 | The old address is still used after switching source / changing the mirror prefix | `main.js:819-825` only does `sources.reset()`; the `_cache.*` at `provision.js:479,514,642,664,984` have no invalidation entry point | The process must be restarted for the change to take full effect |
| 12 | Status polling maxes out CPU / processes | `provision.js:687-714` (`emulatorVersion` does not cache failures), `:298-315` (adb 30s cache), `:845-902` (accel 30s + on disk 6h/10min) | When the emulator is not installed, every `checkEnv` probes several paths with `execFile` |
| 13 | The AVD is judged "already in use" and will not start | `layers.js:87-90` (lock file list), `main.js:963-969` (self-check finds `.lock`), `engine.js:856` (`killOrphanEmulators`) | `*.lock` left behind by an earlier abnormal exit; the cleanup panel can reclaim it |
| 14 | The first launch loses "installed apps / data" | `store.js:179-184` (three forced migrations), `engine.js:848` (`materializeImages`), `doctor.snapshotKey`/`imageIdentity` (snapshot fingerprint, `auto-test.js:88,98`) | The migration is one-way; the snapshot fingerprint **does not include the data partition size** (`auto-test:1395`), so enlarging it does not clear data |

### 8.3 Three "look here first" pointers for whoever takes over

1. **Reading a single function explains eighty percent of deployment problems**: `Provisioner.checkEnv()` (`provision.js:367`). It decides all at once the UI's "what is missing", the branches of `autoDeploy`, whether `engine.ensure()` goes with emulator or qemu, and the content of the diagnostic report.
2. **The path rules exist in only one place**: `Provisioner.paths()` (`provision.js:197`). Any new code that writes runtime files must get its paths from here; do not assemble `DATA_DIR` paths yourself.
3. **All download strategy is concentrated in `Sources` + `downloadMulti`**: a new source only needs to go into `candidates()`; new "throttling / selection" logic only needs changes to `rank()` and the source-mixing condition of `downloadMulti`; do not write another set in `provision.js`.
