# ApkStart offline parsing stack code walkthrough (WIP)

> Audience: engineers who are taking over this project and will keep developing the "APK → icon → shortcut" chain.
> How it was read: only reading code + grepping call sites; no state-changing commands were run.
> Version baseline: `package.json` version `0.3.5` (electron ^33.4.11, node >=20).
> All `file:line` references correspond to the current workspace snapshot; please update them as you make changes.

The files walked through (there are 29 `src/core/*.js` files in total; only the parsing/icon/association/version/log group is covered here):

| File | Lines | One-line summary |
|---|---|---|
| `src/core/zip.js` | 236 | ZIP reader using only `zlib` (in-memory version + fd streaming version) |
| `src/core/axml.js` | 167 | Binary XML parser for AndroidManifest.xml |
| `src/core/arsc.js` | 233 | Slimmed-down resources.arsc parser (resolves @0x7f references) |
| `src/core/png.js` | 132 | Zero-dependency PNG encoder + procedural brand icon |
| `src/core/apk.js` | 190 | Main entry point for APK metadata, `parseApk()` |
| `src/core/shortcut.js` | 183 | Multi-size ICO generation + .lnk writing |
| `src/core/assoc.js` | 68 | .apk file association under HKCU |
| `src/core/version.js` | 36 | Version number comparison (separate file to avoid a circular dependency) |
| `src/core/logfile.js` | 52 | Append + size-based rotation (small log/utility module) |
| `src/core/display.js` | 59 | Pure display-fitting calculations (appendix: likewise a small "pure utility" module) |

---

## 1. `src/core/zip.js`

### Responsibility
A minimal ZIP reader built on Node's built-in `zlib`: it parses only the central directory and decompresses individual entries on demand; there is also a file-descriptor-based streaming version, specifically for GB-sized system images.

### Public interface
```js
const { ZipArchive, ZipFile } = require('./zip');

new ZipArchive(buffer /*: Buffer, the whole package */)
  .entries        // Map<string, {name, flags, method, compSize, uncompSize, localOffset}>  ← public field, read directly from outside
  .has(name)      // → boolean
  .names()        // → string[]
  .find(re)       // (RegExp) → string[] (matching entry names)
  .read(name)     // → Buffer | null (returns null if the entry does not exist; throws if the local header is corrupt / the compression method is unsupported)
  .pipeTo(name, dest /*: Writable */)  // → Promise<number> (resolves to the uncompressed size, handy for verifying the number of bytes written to disk)

new ZipFile(filePath /*: string */)
  .size           // file size in bytes
  .entries        // same as above
  .has / .names / .find          // same as above
  .close()        // idempotent; fd is set to null
  .read(name)     // → Buffer (throws if it does not exist, it does not return null -- inconsistent with ZipArchive!)
  .pipeTo(name, dest)  // → Promise<number>
```
> Note the interface asymmetry: `ZipArchive.read` returns `null` for a missing entry, while `ZipFile.read` throws `条目不存在` ("entry does not exist"). The `if (data && ...)` null checks on the result of `zip.read(...)` in `apk.js` are there because of the former.

### Key internals

**ZipArchive -- reads the whole package into memory (not streaming)**
- The constructor takes the `Buffer` supplied by the caller directly (`zip.js:14`) and never touches the disk itself. So "whether the whole package is read into memory" depends on the caller: `apk.js:78` uses `fs.readFileSync`, and so does `installer.js:27` → **the APK parsing path holds the whole package in memory 100% of the time**.
- `_parse()` (`zip.js:20`): scans backwards from the tail at `buf.length-22` looking for `EOCD_SIG`, with a lower bound of `buf.length - 65557` (`zip.js:23`, = 22-byte EOCD + 65535-byte maximum comment). Once found, `total` is taken from `+10` (u16) and the central directory offset from `+16` (u32).
- Central directory loop (`zip.js:32-47`): steps by 46 + nameLen + extraLen + commentLen; the field offsets 8/10/20/24/28/30/32/42 match the PKZIP specification; names are always decoded as UTF-8 (`zip.js:42`), and **GP flags bit 11 is not handled**.
- `read()` (`zip.js:54`): first validates the local file header signature `LOC_SIG`, then computes the data start using the nameLen/extraLen from the **local header** (`zip.js:61-63`; the central directory lengths cannot be used, as the two may differ); `method 0` returns `Buffer.from(raw)` (**makes a copy**, `zip.js:65`); `method 8` uses `zlib.inflateRawSync` (`zip.js:66`).
- `pipeTo()` (`zip.js:80`): feeds `raw` into `createInflateRaw` in 1MB slices; when `write()` returns false it resumes pushing on `once('drain')` (`zip.js:105-116`); `dest.on('finish')` and `dest.on('error')` share `done`, and on success it resolves `e.uncompSize` (the caller can use it to verify the byte count). **Note that the data is already in memory; slicing only keeps zlib from swallowing GBs of data at once, it does not save memory.**

**ZipFile -- fd + tail window**
- Construction: `fs.openSync(path,'r')` + `statSync` (`zip.js:134-135`); if `_parse()` fails it automatically calls `close()` before rethrowing (`zip.js:137`, to prevent an fd leak).
- Reads only the last `min(size, 22 + 65557 + 4096)` bytes (`zip.js:152`, at most 69675B) for the EOCD scan; if the central directory is not inside this window (very long comment, etc.), it separately does `readAt(cdOffset, min(eocdAbs-cdOffset, 64MB))` (`zip.js:166-172`).
- `_readAt` (`zip.js:145`): `Buffer.alloc(len)` + **a single** `fs.readSync`. POSIX allows short reads and there is no retry loop here → in theory a 64MB central directory could be silently truncated (local files on Windows normally don't trigger this; be careful if you switch to a network drive / virtual drive).
- `read()` (`zip.js:206`) reads the entire `compSize` into memory and then inflates -- **large entries still hit the 2GB limit**; `pipeTo()` (`zip.js:214`) is the truly streaming one: `createReadStream(null,{fd, autoClose:false, start, end})`, where `end` is **inclusive** (`zip.js:203` is already `start+compSize-1`).
- `_range()` (`zip.js:195`) reads the 30-byte local header each time to validate the signature, and returns `{e,start,end}`.

**Exactly which lines carry the 2GB limit**
| Location | Meaning |
|---|---|
| `zip.js:75-79` (comment) | Explicitly records that "GB-sized entries cannot be inflated in one block, because they hit Node's 2GB single-Buffer limit"; this is why `pipeTo` exists |
| `zip.js:37` / `zip.js:180` | `uncompSize` and `compSize` are read with `readUInt32LE` → **no Zip64**; entries >4GiB read as truncated/aliased values |
| `zip.js:29-30` / `161-162` | `total` is u16 (breaks when the entry count is >65535), `cdOffset` is u32 (it is `0xffffffff` under Zip64, which hits the "abnormal offset" branch at `zip.js:166` and throws) |
| `zip.js:208` | `ZipFile.read()` allocates one Buffer for the entire `compSize` → a single entry >2GB fails immediately with `ERR_BUFFER_TOO_LARGE` |
| `apk.js:78` | `readFileSync` of the whole package → a single APK >2GB (or >`buffer.constants.MAX_LENGTH`) fails at the reading stage and never even reaches the zip layer |

### Pitfalls and invariants
1. **The nameLen/extraLen of the local header and of the central directory must each be read separately** (`zip.js:61-63`, `198-202`). The two can differ (especially with a data descriptor or alignment padding); using the central directory values to compute the local data start is the most common way to break this.
2. **The data descriptor (GP bit 3) needs no special handling**: because the compressed size is taken from the central directory (`zip.js:36/179`), it doesn't matter that those three fields in the local header are 0. In this respect it is more robust than many streaming ZIP parsers.
3. **The encryption bit is not checked**: `flags` is only stored (`zip.js:34`), bit 0 is never tested; encrypted entries fail as an "inflate failure", with an error message that does not point to the real cause.
4. **A truncated central directory silently drops entries**: the `break` at `zip.js:176` exits immediately when `off+46 > cd.length` or the signature is wrong, without throwing. It shows up as "the APK clearly has lib/, yet abis is empty".
5. `ZipArchive.entries` is a public `Map`; `apk.js:31`, `apk.js:44` and `provision.js:608` all call `entries.get(name)` directly to read `uncompSize`, so changing the data structure affects three places.
6. The `dest` of `pipeTo` must be a writable stream created by the caller (`provision.js:611` and `updater.js:239` both use `fs.createWriteStream`); the function does not close dest, it only waits for `finish`.
7. `ZipFile` must be `close()`d after use (`provision.js:619` uses `finally`, so does `updater.js:249`), otherwise the fd leaks.
8. Name decoding is always `utf8`, so old ZIPs with GBK filenames come out garbled, but APK scenarios are all ASCII paths, so there is no practical impact.

### Who calls it
`ZipArchive`:
- `src/core/apk.js:8` (require), `apk.js:79` (main `parseApk` path)
- `src/core/installer.js:12`, `installer.js:27` (`parseBundle`, unpacks .apks/.xapk)
- `src/core/provision.js:15`, `provision.js:595` (small packages take the in-memory version)
- `test/run-tests.js:29`, `57`; `test/run-tests.js:119`, `124` (real fixtures)
- `test/engine-test.js:167`, `194`
- `test/auto-test.js:277`, `319`

`ZipFile`:
- `src/core/provision.js:15`, `595` (>64MB takes the file version)
- `src/core/updater.js:21`, `230` (`_extract`, unpacking update packages)
- `test/auto-test.js:277`, `320` (consistency comparison with `ZipArchive`)

`pipeTo`:
- `src/core/provision.js:611`, `src/core/updater.js:239`, `src/core/zip.js:80` (itself)

### Test coverage
- `test/run-tests.js:30` 「能解析自身所在项目的 package.json 压缩包结构」 ("can parse the archive structure of its own project's package.json") -- the name sounds impressive, but it actually hand-builds a minimal stored zip (`run-tests.js:32-57`) and covers only `has` + `read`.
- `test/engine-test.js:166` 「内置 ZIP 解压可用」 ("built-in ZIP extraction works") -- indirectly covers `ZipArchive` + `pipeTo` via `Provisioner.extractZip` (`provision.js:591`).
- `test/auto-test.js:275` 「ZipFile 与 ZipArchive 对同一压缩包的解析结果一致（含 deflate 与流式 pipeTo）」 ("ZipFile and ZipArchive parse the same archive identically, including deflate and streaming pipeTo") -- the only case that exercises stored/deflate, `read`/`pipeTo` and both classes together; `auto-test.js:278-315` assembles the bytes itself.
- **Gaps**: no cases for Zip64, a "truncated central directory", the encryption bit, or `find()`; the large-entry path of `ZipFile.read()` is uncovered.

---

## 2. `src/core/axml.js`

### Responsibility
Parses the compiled `AndroidManifest.xml` inside an APK (binary XML / AXML) into an ordinary DOM tree for upper layers to query by tag/attribute.

### Public interface
```js
const { parseAxml, attr, attrValue, children, ANDROID_NS, TYPE_REFERENCE } = require('./axml');

parseAxml(buffer /*: Buffer */)   // → node (the root is manifest; throws if it is not AXML or the manifest is empty)
// node = { name: string, attrs: Attr[], children: node[], parent: node|null }
// Attr = {
//   ns: string,        // '' means no namespace (nsIdx = 0xffffffff)
//   prefix: string,    // maintained by namespace start/end events; you get the "last declared" prefix
//   name: string,      // attribute name (string pool)
//   value: string|number|boolean|null,  // rawValue takes priority, otherwise interpreted by dataType
//   refId: number|null,   // has a value only when dataType=TYPE_REFERENCE(0x01) (unsigned)
//   dataType: number,  // original value of Res_value.dataType
//   typed: string|number|boolean|null,  // null for references, otherwise same as value
// }

attr(node, name, ns = ANDROID_NS)   // → Attr | null; passing ns as null means any namespace
attrValue(node, name, ns = ANDROID_NS)  // → Attr.typed | null
children(node, name)                // → node[] (filtered by tag name, not recursive)
ANDROID_NS = 'http://schemas.android.com/apk/res/android'
TYPE_REFERENCE = 0x01
```

### Key internals

**`readStringPool(buf, start)` (`axml.js:26-62`)**
- Header: `type@0`, `headerSize@2`, `chunkSize@4`, `count@8`, `flags@16`, `stringsStart@20`; `isUtf8 = flags & 0x100` (`axml.js:34`).
- The offset table immediately follows the header: `start + headerSize + i*4` (`axml.js:38`); the string base is `start + stringsStart` (`axml.js:40`).
- A UTF-8 pool requires reading **two** variable-length lengths: first the "UTF-16 length" (may be 1~2 bytes, `axml.js:47-48`), then the "UTF-8 byte length" (`axml.js:50-51`), and the slice uses the **latter**. A UTF-16 pool has a length of 1~2 u16s, and the unit is the code unit (slice `len*2`, `axml.js:58`).
- Returns `{ strings, chunkSize }`; the caller takes only `strings` (`axml.js:88`).

**`parseAxml(buffer)` (`axml.js:67-150`)**
- The header is checked for `RES_XML_TYPE(0x0003)` (`axml.js:69`), `pos = readUInt16LE(2)` (headerSize), `total = readUInt32LE(4)` (`axml.js:72-73`).
- Chunk-by-chunk loop `while (pos + 8 <= total && pos < buf.length)` (`axml.js:81`), reading `type/headerSize/chunkSize`; if `chunkSize <= 0` it `break`s immediately to prevent an infinite loop (`axml.js:85`).
- Namespaces: `nsStack` stores the uri, `prefixByUri` records uri→prefix (`axml.js:76-77`); on START it both pushes and sets, on END it only pops (`axml.js:89-97`). **When the same uri is declared more than once, the prefix is "later overwrites earlier"**, and `prefixByUri` is never cleared.
- START_ELEMENT (`axml.js:98`):
  ```js
  nameIdx   = readUInt32LE(pos + 20)
  attrStart = readUInt16LE(pos + 24)   // offset relative to ResXMLTree_attrExt
  attrSize  = readUInt16LE(pos + 26)   // size of a single attribute, normally 20
  attrCount = readUInt16LE(pos + 28)
  const attrBase = pos + 16 + attrStart;   // ★ axml.js:106
  ```
- Each attribute is 20 bytes: `ns@0`, `name@4`, `rawValue@8`, `value.size@12`, `value.res0@14`, `value.dataType@15`, `value.data@16` (`axml.js:109-113`).
- Value resolution order: **if rawValue exists, use the pool string** (`axml.js:120-121`) → otherwise for `TYPE_STRING` take `data` as the pool index (`122-123`) → for `TYPE_REFERENCE` only record `refId` (`124-126`) → boolean (`127-128`) → dec/hex (`129-130`, `| 0` turns it into a signed 32-bit value).
- Tree building: a new node's `parent` points to the top of the stack; it is pushed into the parent node and then pushed onto the stack itself (`axml.js:104`, `139-140`); END_ELEMENT pops only one level (`141-142`).
- Wrap-up: looks for the child of `root.children` named `manifest`, and takes the first one if not found (`axml.js:147`); if there is none at all it throws 「APK 清单为空」 ("APK manifest is empty") (`148`).

### Pitfalls and invariants

1. **The base of `attributeStart` (`axml.js:105-106`) is the single line in the whole file that is easiest to break.**
   The `ResXMLTree_node` header is 16 bytes (type 2 + headerSize 2 + chunkSize 4 + lineNumber 4 + comment 4), `ResXMLTree_attrExt` starts at chunk+16, and `attributeStart` is an **offset relative to attrExt** (normal value 20 = the sizeof of attrExt itself). So the correct formula is `pos + 16 + attrStart`.
   Changing it to `pos + attrStart` or `pos + headerSize + attrStart` will not crash; it just **silently decodes misaligned attribute names/namespaces**, and the outward symptoms are: the app name falls back to the package name, the icon goes to the heuristic fallback, and `package` becomes `undefined`. At present **no assertion or synthetic-byte test case** guards it.

2. **The `package` attribute has no namespace**: `apk.js:88` has to use `attrValue(manifest,'package',null)` to get it; the `ns===null` branch of `attr()` (`axml.js:154`) exists for exactly this.

3. **Both `rawValue` and `dataType` must be tried**: things like `android:label` and `android:name` often have `rawValue = 0xffffffff` with `dataType = 0x03`, so reading only raw yields null. Conversely, some toolchains write raw without writing the type, so the order cannot be reversed.

4. **The difference between `typed` and `value` is deliberate**: when `refId` exists, `typed = null` (`axml.js:136`), which guarantees that `attrValue()` never returns a "resource id number" as if it were a string. All upper-layer logic (`apk.js:111`, `apk.js:141`) checks `refId` first and then `typed`.

5. **There is no protection for `chunkSize < 8`** (only `<= 0`, `axml.js:85`), so a malformed AXML could in theory spin in place; this does not happen in APK scenarios, but it should be added if arbitrary user-uploaded files are ever parsed.

6. **Unsupported chunks are silently skipped**: there is no branch for CDATA(0x0104), which is passed over by `pos += chunkSize` (`axml.js:144`). `RES_XML_RESOURCE_MAP(0x0180)` is also just skipped -- so attribute names are taken from the string pool rather than from the attr ids in the resource map. That is enough for this project (it looks up by name), but **when the language/resources change, attribute names may be obfuscated into `a`/`b`** (this happens with hardened / resource-obfuscated APKs, in which case the only way is to reverse-look-up by the resource map ids).

7. Only the `manifest` subtree is parsed out; sibling nodes after the namespace END are no longer of interest.

### Who calls it
- `parseAxml`: `src/core/apk.js:9` (require), `apk.js:86` (manifest), `apk.js:54` (adaptive icon XML also reuses the same parser)
- `attr`: `src/core/apk.js:62` (`attr(node,'drawable')`)
- `attrValue`: `apk.js:18`, `19` (intent-filter action/category), `88`, `91`, `92`, `96`, `97`, `124`, `125`
- `children`: `apk.js:16`, `19`, `95`, `99`, `121`
- `ANDROID_NS`: **only imported at `apk.js:9`, never used** (dead import); what actually uses it is the default parameter of `attr()` (`axml.js:152`)
- Tests: `test/run-tests.js:80` (require), `run-tests.js:120`
- No other module consumes it directly (`arsc.js` writes its own string pool)

### Test coverage
- `test/run-tests.js:118` 「AXML 根节点是 manifest」 ("the AXML root node is manifest") -- **depends on a real APK fixture** (`run-tests.js:86-100` looks for `APKSTART_TEST_APK` / `test/fixtures/sample.apk` / `Documents/*.apk`); if none is found the whole block is skipped (`run-tests.js:130-132`).
- There is no synthetic AXML byte-level case → on a machine without fixtures (CI) `axml.js` effectively has zero coverage, and offset errors like `attributeStart` would not be caught.
- The exports `attr` / `attrValue` / `children` / `ANDROID_NS` / `TYPE_REFERENCE` have no direct unit tests.

---

## 3. `src/core/arsc.js`

### Responsibility
A slimmed-down `resources.arsc` parser: resolves the `@0x7f...` resource references in the Manifest into the app name string and the icon file path.

### Public interface
```js
const { ResTable, TYPE_REFERENCE } = require('./arsc');

new ResTable(buffer /*: Buffer, the entire resources.arsc */)
  .globalStrings   // string[]: file-level string pool (value.data is an index into this)
  .packages        // Array<{ id:number, typeStrings:string[], keyStrings:string[],
                   //         types: Map<number /*typeId*/, Array<{id, config, entries: Map<number, {dataType,data} >}>> }>
  .resolve(ref /*: number, 0xPPTTEEEE*/, prefer /*: 'string'|'file'|'any' = 'any' */, depth = 0)
                   // → string | number | boolean | null
TYPE_REFERENCE = 0x01   // exported, but has no external user within the project
```

### Key internals

**Three-level structure (`arsc.js:9-15`)**
`ResTable`(0x0002) → `ResTable_package`(0x0200) → `ResTable_type`(0x0201). `RES_TABLE_TYPE_SPEC_TYPE`(0x0202) has a constant but is never processed.

**`readStringPool(buf,start)` (`arsc.js:23-46`)**
A **copy-paste of the same logic** as `axml.js:26` (UTF-8/UTF-16 dual branches, two varint lengths). The two places must be maintained in sync.

**`_parse()` (`arsc.js:87-106`)**
- Validates `RES_TABLE_TYPE` (`89`), `total@+4`, `pkgCount@+8` (it is read, but the loop is controlled only by `pos<total`; `pkgCount` is not actually used for counting).
- Only the **first** string pool is taken as `globalStrings` (the `this.globalStrings.length === 0` condition at `99-100`), so pools in later packages are not mistaken for the global pool.

**`_parsePackage(start,size)` (`arsc.js:108-139`)**
- Fields: `id@+8`, `typeStrings@+268`, `keyStrings@+276`, `headerSize@+2` (`111-113`) -- this is the fixed layout of `ResTable_package` (name[128] UTF-16 occupies 12..268).
- The two string pool reads are wrapped in `try/catch` (`117-120`); a failure only loses the type names/key names and **does not affect `resolve`** (this is deliberate fault tolerance; see the invariants below).
- The child chunk loop `while (pos + 8 <= end)` handles only `RES_TABLE_TYPE_TYPE` (`125-137`), grouping by `typeId` into a `Map<number, chunk[]>` (multiple configs of the same typeId each take one item).

**`_parseType(start)` (`arsc.js:141-179`)**
- Header: `headerSize@+2`, `id@+8` (u8), `flags@+9` (u8), `entryCount@+12` (u32), `entriesStart@+16` (u32), `config@+20`.
- The offset table starts at `start + headerSize`, the entry data starts at `start + entriesStart` (`151-152`).
- Three encodings:
  - `FLAG_SPARSE(0x01)`: each item is 4 bytes `{idx:u16, offset:u16}`, **offset is in units of 4 bytes** (the `*4` at `157-158`)
  - `FLAG_OFFSET16(0x02)`: `offset:u16`, `0xffff` means empty, **also `*4`** (`165-167`)
  - Normal: `offset:u32`, `0xffffffff` means empty (`172-173`)
- The three `*4`s are Android's compact entry encoding; delete them and everything is misaligned.

**`_readValue(at)` (`arsc.js:181-192`)**
- `ResTable_entry`: `size@0` (u16), `flags@2` (u16); `flags & 0x0001` = `FLAG_COMPLEX` (bag/map: styles, arrays and attrs all live here) → **returns null immediately** (`186`).
- `valueAt = at + entrySize` (`187`, entrySize can be 8 or 16), `Res_value`'s `dataType@+3`, `data@+4` (`189-190`).
- `Res_value.size` is not validated (by convention it is 8), and there is no bounds check beyond `at+8` (only the one at `183`).

**`parseConfig` / `score`**
- `ResTable_config` layout: `size@0`, `imsi@4`, `locale(language@8,country@10)`, `screenType(orientation@12,touchscreen@13,**density@14**)`, `input@16`, `screenSize@20`, `version(**sdkVersion@24**)`, `screenConfig(screenLayout@28,**uiMode@29**)` (`48-59`).
- `isDefault = !language && !country && density===0 && !sdkVersion` (`60`) -- **`uiMode` is not counted**, so a config carrying only `uiMode` is treated as default.
- Scoring (`65-77`):
  - `prefer='file'`: `s += density` (higher density first), `anydpi(0xfffe)` gets an extra `-500` (for fear of picking up an xml adaptive icon, comment at `69`)
  - Otherwise: no density preference, `language` −40, `sdkVersion/1000`, `uiMode` −20 (i.e. it prefers the default config with "no language, low sdk, no uiMode")

**`resolve(ref,prefer,depth)` (`arsc.js:200-230`)**
- `depth > 6` or `ref` being 0 returns null immediately (prevents circular references, `201`).
- Splits out `pkgId = ref>>>24`, `typeId = (ref>>>16)&0xff`, `entryIdx = ref&0xffff` (`202-204`).
- **When the package is not found it degrades to `packages[0]`** (`206`) -- a multi-package APK (shared libraries 0x02/0x03) may look up the wrong package.
- Among all configs of the same typeId, picks the one with the highest `score` (`211-217`).
- `TYPE_STRING` → `globalStrings[data]` (`220-222`, returns null if undefined); `TYPE_REFERENCE` → recurse (`224-226`); boolean/dec/hex are returned directly (`227-228`); anything else is null (e.g. `TYPE_DIMENSION` and colors, which are not parsed here).

### Pitfalls and invariants

1. **`globalStrings` must be the file-level pool**: `value.data` is an index into the global pool; the in-package `typeStrings/keyStrings` are only for debug display. So the `try/catch` in `_parsePackage` that swallows errors is safe -- `resolve` does not depend on it. **When changing the code, do not change `resolve` to use `keyStrings`.**
2. **The constants in `score()` are all empirical values**: `anydpi` penalized 500, `language` penalized 40. The goal is "Chinese apps get the default resources first, icons get the highest density first"; but the cost is that **the app name may come out in English** (`values/` is the default, `values-zh/` is docked points). Currently it only aims for "can be displayed" and does no system language matching.
3. **`FLAG_COMPLEX` resources are never retrievable**: if `android:icon` points to a bag resource such as `<bitmap>`/`<shape>`, it returns null and then falls through to the heuristic fallback in `apk.js`.
4. **The `*4` for sparse/16-bit offsets cannot be omitted** (`158`, `167`).
5. **`pkgCount` is read but not used** (`92`): top-level chunk traversal relies on `pos<total`, so it would not go wrong even if non-package chunks were mixed into the file, but `pkgCount` is a dead variable.
6. There is no `ResTable_typeSpec`, no overlayable/staged alias, no locale matching, and no `0x00` dynamic package.
7. The `TYPE_REFERENCE` constant is exported but used by no one (`arsc.js:233`); it is API noise.

### Who calls it
- `ResTable`: `src/core/apk.js:10` (require), `apk.js:104` (constructed inside `try/catch`; on failure degrades to `res=null`)
- `resolve`: `apk.js:65` (adaptive icon `drawable`), `apk.js:111` (`label`, `'string'`), `apk.js:141` (`icon`/`roundIcon`, `'file'`), `arsc.js:225` (self-recursion)
- Tests: `test/run-tests.js:81` (require), `run-tests.js:126`
- `TYPE_REFERENCE`: no consumer anywhere in the project

### Test coverage
- `test/run-tests.js:123` 「resources.arsc 可解析」 ("resources.arsc can be parsed") -- only asserts `res.packages.length > 0`, likewise depends on a real APK fixture, and is skipped without one.
- There are no `resolve()` cases (not a single assertion that "some ref resolves to the expected string/path"), nor any FLAG_SPARSE / FLAG_OFFSET16 / FLAG_COMPLEX cases.
- Conclusion: **within this chain `arsc.js` has the thinnest tests**, yet the hardest logic (three entry encodings + config scoring).

---

## 4. `src/core/png.js`

### Responsibility
A zero-dependency PNG **encoder** + procedural drawing of the ApkStart brand icon (avoids stuffing binary assets into the repository, and makes it easy to change the theme color).

> Note the direction: there is only encoding (RGBA → PNG), **no decoding**. Decoding WebP/PNG relies entirely on Electron's `nativeImage` / Chromium (see section 6).

### Public interface
```js
const { encodePng, drawAppIcon } = require('./png');

encodePng(width, height, rgba /*: Uint8Array, length must = w*h*4, RGBA order */)  // → Buffer(PNG)
drawAppIcon(size = 256)  // → Buffer(PNG), size×size
```

### Key internals
- **CRC32** (`png.js:8-22`): standard reflected polynomial `0xedb88320`, 256-entry lookup table stored in an `Int32Array`; `crc32()` returns the unsigned value of `>>> 0`.
- **chunk()** (`png.js:24-31`): `[len BE][type ascii][data][crc BE]`, with the CRC covering type+data.
- **`encodePng`** (`png.js:34-55`):
  - IHDR is 13 bytes: `width/height` BE, bitDepth=8, colorType=6 (RGBA), compression/filter/interlace all 0 (`png.js:36-40`)
  - Raw data `raw = (width*4+1)*height`; the first byte of each row is filter 0 (None), and the rest is copied with `Buffer.from(rgba.buffer, byteOffset + y*stride, stride)` (`png.js:43-48`) -- **requires the `byteOffset` of `rgba` to be a valid offset**; passing a `Uint8ClampedArray` view also works
  - Only one IDAT, `zlib.deflateSync(raw, {level:9})` (`png.js:52`); `level:9` takes about a few tens of milliseconds for 256×256
- **`drawAppIcon`** (`png.js:80-130`):
  - 4× supersampling: `SS=4`, `S=size*4`; `acc = Float32Array(size*size*4)` accumulates colors (`png.js:83`)
  - Shapes: rounded rectangle with `pad = 6%` and radius `24%` (`85-86`), tested with `roundRectAlpha()` (`59-65`, "clamp the point into the inner rectangle and compute the distance to the nearest circle center"); triangle with `pointInTriangle()` (`67-74`, inside if the three cross products have the same sign)
  - Colors: diagonal gradient `t = (x/S)*0.6 + (y/S)*0.4` → `r 20..34 / g 26..44 / b 33..57`; the triangle is solid `#3ddc84` = (61,220,132) (`105-111`)
  - Sampling only accumulates samples inside the box (the `if (!inBox) continue;` at `102`), so alpha stays 0 outside the box; at the end everything is divided by `n = SS*SS = 16` (`122-127`) → the edges get a coverage of 0..255, i.e. anti-aliasing
- **Performance bounds**: `size=256` → `S=1024`, 1,048,576 iterations, each doing 1~2 geometry tests; a single call is on the order of 5–15ms. `size=512` is 4M iterations (about 4×). `main.js:175` computes `ICON_PNG` once at startup and caches it, so this is not a hot path.

### Pitfalls and invariants
1. **`acc` must be a `Float32Array`**: 16 samples are accumulated; a `Uint8Array` would overflow/truncate to 255 and produce color blocks. Changing to Uint16 would also work, but the division line must be updated to match.
2. `encodePng` assumes `rgba.length >= w*h*4` and **has no length check**; a short one makes `copy` throw RangeError, and the excess of a long one is ignored.
3. Only RGBA8 / filter 0 / a single IDAT are supported -- this is a "good enough" encoder; adding filter optimization (Paeth) means rewriting the `raw` fill loop.
4. All coordinates in `drawAppIcon` are relative to `S` (supersampled space); changing `SS` does not affect the composition; changing `size` only affects sharpness/time taken.
5. This is the source of the "brand placeholder icon" and also the input of the third-level fallback of `iconToIco` (`shortcut.js:128-129`), so in **any scenario where icon extraction fails**, what the user sees on the desktop is this green triangle.

### Who calls it
- `drawAppIcon`: `src/main.js:15` (require), `main.js:28` (fallback of `loadBrandIcon()`, used when `LOGO_FILE` does not exist)
- `src/core/shortcut.js:128` (require), `129` (placeholder ICO)
- `encodePng`: only `png.js:129` (inside `drawAppIcon`) + tests
- Tests: `test/run-tests.js:63` (require), `66`, `73`; `test/auto-test.js:496`, `497`; `test/electron-integration.js:22`, `27`

### Test coverage
- `test/run-tests.js:64` 「PNG 编码器输出合法签名与 IHDR」 ("the PNG encoder outputs a valid signature and IHDR") -- checks the signature `0x89 0x50`, `IHDR`, and length > 50; **does not check CRC or pixels**.
- `test/run-tests.js:71` 「应用图标可按任意尺寸绘制」 ("the app icon can be drawn at any size") -- for 16/32/64/256 the output width equals the argument.
- `test/auto-test.js:494` indirectly uses `drawAppIcon(64)` as material for PNG-in-ICO.
- Gaps: there is no assertion at all on the **pixel correctness** of `drawAppIcon` (only the size is tested); abnormal size/length arguments to `encodePng` are not tested.

---

## 5. `src/core/apk.js` (main entry point)

### Responsibility
Extracts APK metadata offline: package name / version / app name / launch Activity / icon / ABI. Does not depend on aapt, adb or the network.

### Public interface
```js
const { parseApk, quickCheck } = require('./apk');

parseApk(filePath /*: string */) → {
  ok: true,
  filePath,          // returned as is
  sizeBytes,         // size from fs.statSync
  package: string,   // must be present, otherwise throws
  label: string,     // whitespace collapsed + trimmed + truncated to 60 characters
  versionName: string,   // default '1.0'
  versionCode: number,   // 0 when not a number
  minSdk: number,        // default 0
  targetSdk: number,     // default 0
  launchActivity: string|null,
  abis: string[],        // ['arm64-v8a', ...], [] when there is no lib/
  iconPng: Buffer|null,  // raw icon bytes (PNG or WebP! the field name is misleading)
  iconFile: string|null, // path inside the APK, e.g. 'res/mipmap-xxxhdpi-v4/ic_launcher.png'
}   // any failure always throws (never returns ok:false)

quickCheck(filePath /*: string */) → boolean   // reads only the first 4 bytes to check for 'PK'; returns false on any exception
```

### Key internals (`parseApk`, `apk.js:75-175`)

1. `fs.statSync` → `size < 1024` throws 「文件过小」 ("file too small") (`76-77`).
2. `const buf = fs.readFileSync(filePath)` (`78`) → **the whole package goes into memory**; this is the heaviest step of the whole chain.
3. `new ZipArchive(buf)` (`79`).
4. There must be an `AndroidManifest.xml`, otherwise it reports 「可能是 .apks/.xapk 拆分包」 ("may be an .apks/.xapk split package") (`81-83`).
5. `zip.read` + `parseAxml` (`85-86`).
6. `package`: **looked up with no namespace first** (`88`, `attrValue(manifest,'package',null)`), then falls back to the default namespace (a fallback way of writing it).
7. `versionName` defaults to `'1.0'`; `versionCode` accepts only a number (`91-93`).
8. `minSdkVersion` / `targetSdkVersion` of `uses-sdk` are normalized with `| 0` (`95-97`) -- `null | 0 === 0`.
9. The first `application` node is taken, with an empty object as fallback (`99`).
10. Resource table: `ResTable` is constructed only if `resources.arsc` exists, with **the whole thing in try/catch** (`103-105`) → when arsc is broken, `res=null`, and all later `refId` resolutions fail and automatically fall back to the defaults.
11. App name (`108-117`): `attr(app,'label')` → `res.resolve(refId,'string')` → otherwise use `typed` if it is a string → otherwise **the last segment of the package name with its first letter capitalized**.
12. Launch Activity (`120-134`):
    - Candidates = `activity` + `activity-alias` (`121`)
    - `isLauncherActivity` (`15-25`): **within the same `intent-filter`** it must contain both `android.intent.action.MAIN` and `android.intent.category.LAUNCHER` (not combined across filters)
    - Name completion: starts with `.` → `package + n`; contains no `.` → `package.n`; otherwise as is (`127-129`)
    - When it is an `activity-alias` with `targetActivity`, it is **overridden** with the target (`130-132`; the check uses the node name `launcher.name === 'activity-alias'`)
13. Icon (`137-152`): `icon` first, `roundIcon` as fallback (`138`) → `res.resolve(refId,'file')` or the `typed` string → `zip.has(file)` check → `.xml` goes to `iconFromAdaptiveXml`, otherwise `zip.read(file)` directly → finally, if `!icon`, `pickIconFromZip`.
14. ABI (`155-158`): take the 2nd segment of entries with the `lib/` prefix and deduplicate.
15. Return the object (`160-174`).

**`iconFromAdaptiveXml(zip, xmlBuffer, res)` (`apk.js:51-73`)**
- Parses the adaptive icon XML and searches the **direct child nodes** in the order `['foreground','background','monochrome']` (`58-60`), also accepting the case where the root node itself is one of them (the second half of `60`)
- Takes `android:drawable`: `refId` → `res.resolve(...,'file')`, otherwise the `typed` string (`62-66`)
- **Accepts only `.png`/`.webp`** (`67`), requires `zip.has(file)` (`68`), and returns only if `data.length > 100` (`70`)
- Does not recurse into `<inset>`, `<layer-list>` or `<bitmap>`; returns null if parsing the XML itself fails (`53-57`)

**`pickIconFromZip(zip)` (`apk.js:27-48`, heuristic fallback)**
- Candidates: `/^res\/.*\.(png|webp)$/i` (`29`)
- Score = `entries.get(n).uncompSize`, the **uncompressed byte count** (not pixel dimensions), multiplied by name weights:
  - `ic_launcher|app_icon|ic_app` ×6 (`33`)
  - `_round|_foreground|_background` ×0.4 (`34`)
  - `xxxhdpi` ×1.6 / `xxhdpi` ×1.4 / `xhdpi` ×1.2 (`35-37`)
- After sorting in descending order only the first 30 are tried (`41`); accepted only if `data.length > 100` (`44`), otherwise null.

### Pitfalls and invariants
1. **Whole-package `readFileSync` (`apk.js:78`)**: parsing a 500MB APK makes the process hold an extra 500MB of resident memory; `>2GB` fails immediately with `ERR_FS_FILE_TOO_LARGE`. It is even worse when `.apks`/`.xapk` go through `installer.parseBundle` (the outer ZIP is also read whole, then each split is written to disk and each is `parseApk`ed).
2. **The `iconPng` field name lies**: `apk.js:172` returns the **raw icon bytes**, which may be WebP (`res/mipmap-*/ic_launcher.webp`). That is why `shortcut.iconToIco` must have a three-level fallback, and `installer.js:208-209` saving it to disk as `.png` also means "filename .png, content possibly WebP" -- Chromium/nativeImage identify it by magic number when reading, so it displays, but opening it with external tools will be inconsistent.
3. **`launchActivity` is only "what the APK declares"**: `installer.js:227-234` has an explicit comment that "the main Activity parsed from the APK is often not the real LAUNCHER entry", and after installation it is overridden with `client.resolveLauncher(pkg)`. **Do not add launch logic here.**
4. **Target handling for `activity-alias`**: `130-132` use `launcher.name` (the tag name); if the same activity has both an alias and a real declaration and both match, the one found first is taken; the order is `activity` first, `activity-alias` after (`121`).
5. **`apk.js:38` in `pickIconFromZip`** is leftover dead code: `if (/\//.test(n.split('/')[1] || '')) { /* noop */ }`, which has no effect and is safe to delete.
6. **Scoring uses `uncompSize`**: an image with a "high compression ratio and huge pixel dimensions" (a solid-color splash image) may rank lower because it is small; a solid-color icon may also rank behind a photo. This is an inherent flaw of the heuristic.
7. **`label` fallback**: `a.b.c` → `C`, so the package name `com.example.game` displays as `Game`. A Chinese app degrades to an English segment when arsc parsing fails; this is an acceptable degradation.
8. **A null `res` does not throw**; `label`/`icon` both fall back to the defaults -- this fault-tolerant path makes "the ARSC parser is broken" show up as "the icon gets ugly, the name turns English" rather than as an error. When troubleshooting, first check whether `iconFile` was picked by the fallback.
9. `quickCheck` (`178-188`) has **no caller in `src/`** (only tests use it); it is dead code. The `apk:parse` IPC channel (`main.js:756`) is likewise only exposed by `preload.js:10`, and `src/ui/app.js` does not consume it (the UI actually goes through `installApk`, `ui/app.js:484`).

### Who calls it
- `parseApk`:
  - `src/main.js:14` (require), `main.js:756` (IPC `apk:parse`)
  - `src/preload.js:10` (`window.apkstart.parseApk`)
  - `src/core/installer.js:11` (require), `installer.js:40` (finding base inside a split package), `installer.js:149` (main install path)
  - `scripts/selftest.js:18`, `142`
  - Tests: `test/run-tests.js:82`, `106`; `test/electron-integration.js:24`, `55`
- `quickCheck`: **used only in `test/run-tests.js:103-104`**
- Indirect (`installer.install`): `src/main.js:758` (IPC `apk:install`) ← `src/ui/app.js:484`

### Test coverage
- `test/run-tests.js:103` 「quickCheck 识别 PK 头」 ("quickCheck recognizes the PK header")
- `test/run-tests.js:107` 「解析出包名 / 版本 / 启动 Activity」 ("parses out package name / version / launch Activity") -- asserts that `package` matches `^[\w.]+$`, that there is a `versionName`, and that `launchActivity` contains `.`
- `test/run-tests.js:113` 「解析出可用图标」 ("parses out a usable icon") -- `iconPng.length > 100` and `label` is non-empty
- All three above **depend on a real APK fixture** and the whole block is skipped without one (`run-tests.js:130-132`) → on CI this amounts to not testing at all
- `test/electron-integration.js:54-62` runs "APK icon → multi-size ICO" with a real APK; on failure the log says 「图标可能是 webp/jpg 之外的格式」 ("the icon may be in a format other than webp/jpg")
- Gaps: `.apks`/`.xapk` (`installer.parseBundle`) have no cases at all; the negative cases for `activity-alias`, no arsc and no icon are untested

---

## 6. `src/core/shortcut.js`

### Responsibility
Converts the APK icon into a multi-size ICO and writes Windows desktop/Start menu `.lnk` files; a three-level fallback guarantees that a shortcut **always** has an icon.

### Public interface
```js
const {
  pngToIco, pngBytesToIco, iconToIco,
  writeShortcut, removeShortcut, safeFileName, ICO_SIZES,
} = require('./shortcut');

ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]   // 9 sizes, exported but with no external consumer within the project

pngToIco(pngBuffer)                  // → Buffer(ICO, DIB multi-size) | null; ★ calls require('electron') internally, throws TypeError under plain Node
pngBytesToIco(png)                   // → Buffer(ICO, PNG-in-ICO single size) | null; usable in plain Node
iconToIco(raw, { decode } = {})      // async → Buffer(ICO) | null; three-level fallback
writeShortcut({                      // → string (the shortcutPath written successfully)
  shortcutPath, target, args?, iconIcoPath?, description?, cwd?, appUserModelId?,
})                                   // throws on failure (three error messages, see below)
removeShortcut(p)                    // → boolean, exceptions are swallowed
safeFileName(name)                   // → string, replaces illegal characters + collapses whitespace + truncates to 60 characters, 'Android App' if empty
```

### Key internals

**`buildDib(bgra, size)` (`shortcut.js:13-33`)**
- Hand-written 40-byte `BITMAPINFOHEADER`: `biSize=40`, `biWidth=size`, `biHeight=size*2` (XOR + AND sections), `biPlanes=1`, `biBitCount=32`, `BI_RGB`, `biSizeImage=size*size*4` (`14-21`)
- The XOR bitmap flips row order to **bottom-up** (`25-28`, the y axis of ICO/DIB points upward)
- AND mask at 1bpp, rows aligned to 4 bytes, **all 0** (`30-31`, the comment explains it is "left to the alpha channel")

**`pngToIco(pngBuffer)` (`shortcut.js:39-73`) -- the multi-size DIB route**
- `require('electron')` is inside the function (`40`), `nativeImage.createFromBuffer`, returns null if `isEmpty()` (`41-42`)
- For each of the 9 sizes, `resize({quality:'best'})` → `buildDib(img.toBitmap(), s)` (`45-51`)
- `img.toBitmap()` is **BGRA** on Windows, exactly the order DIB needs, so no channel swapping is required
- ICONDIR: `reserved=0, type=1, count=n`, each item 16 bytes: `width/height` u8, `colorCount=0`, `reserved=0`, `planes=1`, `bitCount=32`, `bytesInRes`, `imageOffset` (`53-72`)
- **The width/height bytes are written as 0 when `>=256`** (`61-62`) -- in an ICO directory a single byte of 0 means 256

**`pngBytesToIco(png)` (`shortcut.js:83-101`) -- the PNG-in-ICO route**
- Validation: a `Buffer` with `length >= 24` and `[1,4)` equal to `'PNG'` (`84`); reads BE `w@16`, `h@20` from IHDR, with `w/h` non-zero and `<= 1024` (`85-87`)
- ICONDIR is a fixed 22 bytes (6 + 16), `bytesInRes = png.length`, `imageOffset = 22` (`88-99`), and the data area **is simply the original PNG bytes** (no re-encoding, no loss of alpha)
- Valid since Vista, which is why the comment says "the old DIB route fails for the whole package here" (`80-82`)

**`iconToIco(raw, {decode})` (`shortcut.js:109-133`) three-level fallback**
1. `nativeImage.createFromBuffer(raw)` can decode it (real PNG/JPEG) → `img.toPNG()` → `pngToIco` (`111-118`). **`toPNG()` is necessary** because raw may be JPEG; `pngToIco` accepts either PNG or JPEG, but DIB needs pixels
2. There is a `decode` callback → `await decode(raw)` yields a PNG → `pngBytesToIco` (`120-126`). WebP goes this way (decoded by Chromium)
3. Placeholder: `drawAppIcon(256)` → `pngBytesToIco` (`127-132`)
4. Returns null if everything fails

**`writeShortcut(opt)` (`shortcut.js:144-169`)**
- If the directory does not exist, `mkdirSync(recursive)`; on failure throws 「快捷方式目录不可写」 ("shortcut directory is not writable") (`146-151`)
- **An existing .lnk is `unlinkSync`ed first** (`152-154`)
- `shell.writeShortcutLink(path,'create',{target,args,icon,iconIndex:0,description,cwd,appUserModelId})` (`155-163`); `icon` defaults to `target`
- A false return throws 「创建快捷方式失败」 ("failed to create shortcut") (`164`)
- **Read-back check**: if `fs.existsSync(shortcutPath)` is false it throws 「快捷方式未落盘」 ("shortcut was not written to disk") (`165-167`) -- the comment (`138-141`) records this pitfall: when security software intercepts, or the desktop is redirected to a network drive that is not logged in, "returns true but the file does not exist"

**`safeFileName` (`shortcut.js:75-77`)**
`[\\/:*?"<>|]` → `_`, `\s+` → space, trim, `slice(0,60)`, `'Android App'` if empty. Windows reserved names (CON/PRN/NUL…) are **not handled**.

### Pitfalls and invariants
1. **`pngToIco` cannot run under plain Node**: in Node, `require('electron')` returns the **path string** of electron.exe, so the destructured `nativeImage` is `undefined` and `createFromBuffer` is an immediate TypeError (there is no try/catch inside the function). This is why all `pngToIco` cases are in `test/electron-integration.js` (run with `electron test/...`), while `npm test` only tests `pngBytesToIco`/`iconToIco`.
2. **The two branches of the ternary at `shortcut.js:46-48` are identical code** (differing only in comments), equivalent to an unconditional `resize`. It is a case of "a comment explaining a branch that does not exist" and can be cleaned up. The real intent expressed by the comment is: **upscaling a small image is better than missing a size** (a 64px icon gets interpolated to 256px, which looks blurry but leaves no empty icon slot).
3. **Size invariant of `pngBytesToIco`**: the directory width/height are single bytes, and `>=256` is written as 0 (=256). If a 512×512 PNG is passed in, the directory **claims 256 while the data is 512**, and some shells will refuse to display it. Currently the callers guarantee this: `decodeIcon` at `main.js:223` clamps with `Math.min(256, ...)`, and `pngToIco` also goes up to 256 at most. **This constraint is implicit and is the easiest to trip over when adding a new caller.**
4. **The DIB AND mask is all 0**: it relies on the 32bpp alpha channel. Old XP-style shells handle 32bpp alpha inconsistently, but Win10/11 are fine.
5. **`writeShortcut` deletes before creating**: properties on the original .lnk such as "Pin to taskbar" and "Run as administrator" are lost. `installer.createShortcut` rebuilds on every reinstall, so items the user pinned manually may stop working (what gets pinned is the AUMID, so it can usually still be recovered).
6. **`icon: opt.iconIcoPath || opt.target`**: when ico generation fails the exe icon is used, so no "blank paper" icon appears.
7. **`appUserModelId` is optional** (`162`); from `installer.js:299` onward "one AUMID per app" is passed in to group the taskbar -- the comment is at `installer.js:299`, and `writeShortcut` just passes it through.
8. `removeShortcut` swallows all exceptions and returns false; `installer.uninstall` does not check the return value (`installer.js:373-374`).

### Who calls it
- `pngToIco`: `src/main.js:1310` (require), `1311` (computed on the fly when the brand ICO is missing); `shortcut.js:115` (inside `iconToIco`); `test/electron-integration.js:23`, `29`, `56`
- `pngBytesToIco`: `shortcut.js:123`, `129`; `test/auto-test.js:495`, `498`, `502`
- `iconToIco`: `src/core/installer.js:13` (require), `212` (at install time), `346` (when rebuilding the icon); `test/auto-test.js:495`, `505`, `507`
- `writeShortcut`: `installer.js:13`, `292` (`createShortcut`); `test/electron-integration.js:23`, `35`
- `removeShortcut`: `installer.js:13`, `373`, `374` (uninstall)
- `safeFileName`: `installer.js:13`, `75` (desktop path), `88` (Start menu path), `319` (fallback path)
- `ICO_SIZES`: used only at `shortcut.js:45`; the export has no external consumer
- Calling context: `ctx.decodeIcon` is defined at `main.js:213` and injected into `Installer` at `main.js:1498`

### Test coverage
- `test/auto-test.js:494` 「PNG-in-ICO 与 WebP 图标兜底都能产出可用 ICO」 ("both PNG-in-ICO and the WebP icon fallback produce a usable ICO") -- asserts the ICO header `type=1/count=1`, that `bytesInRes` equals the PNG length, that `ico.slice(22)` is exactly equal to the original PNG, that invalid input returns null, that WebP without decode falls back to the placeholder, and that with decode the real image is used. **This is the best-covered item in this file.**
- `test/electron-integration.js` (`electron test/electron-integration.js`, **not part of `npm test`**): steps 「生成 ICO」 ("generate ICO"), 「创建 .lnk」 ("create .lnk"), 「删除 .lnk」 ("delete .lnk"), 「APK 图标 → 多尺寸 ICO」 ("APK icon → multi-size ICO"); results are written to `test/out/result.json`.
- Gaps: the DIB byte structure of `pngToIco` has no assertion (in the Electron integration only "it can be generated and is >1000 bytes"); the reserved names / overlong / illegal characters of `safeFileName` have no unit tests; the "returns true but nothing on disk" branch of `writeShortcut` cannot be constructed in a test.

---

## 7. `src/core/assoc.js`

### Responsibility
Registers/unregisters the `.apk` file association under `HKCU\Software\Classes` (no administrator rights needed); double-clicking an APK → `apkstart.exe "%1"`.

### Public interface
```js
const { registerAssociation, unregisterAssociation, PROGID } = require('./assoc');
PROGID = 'ApkStart.apk'

registerAssociation(exePath /*: string, required */, iconPath /*?: string */, extraArgs /*?: string */)
  // → { ok: true, progId: 'ApkStart.apk' }   ★ always ok:true, even if every reg call fails
unregisterAssociation() → { ok: true }        // same as above
```

### Key internals
- `reg(args)` (`assoc.js:11-18`): `execFileSync('reg', args, {windowsHide:true, stdio:'pipe'})`, **swallows all exceptions and returns false**, without propagating them. → All registry writes are "best effort", and the caller gets no failure information.
- `notifyShell()` (`assoc.js:20-33`): PowerShell `Add-Type` P/Invoke calls `SHChangeNotify(0x08000000=SHCNE_ASSOCCHANGED, 0, NULL, NULL)` to make Explorer refresh icons/associations; `timeout: 8000`, failures ignored (comment at `32`).
- `registerAssociation` (`assoc.js:40-56`) writes 6 items:
  1. Default value of `HKCU\Software\Classes\.apk` = `ApkStart.apk`
  2. Adds `ApkStart.apk` to `.apk\OpenWithProgids` (empty `REG_NONE` value, `46`; this is the correct way to appear in the "Open with" list)
  3. Default value of `ApkStart.apk` + `FriendlyTypeName` = 「Android 应用包」 ("Android application package")
  4. `DefaultIcon` = `"<icon>",0`
  5. Default value of `shell\open` = 「安装到 ApkStart」 ("Install to ApkStart")
  6. `shell\open\command` = `"<exePath>" <extraArgs> "%1"` (`43`)
- `command` concatenation (`assoc.js:43`): **the caller is responsible for quoting** `extraArgs` (development mode has to pass the app directory). Actual call sites: `main.js:1315` passes `l.args` (`launcherInfo()` already quotes it), `scripts/assoc.js:22` passes `"<appDir>"`.
- `unregisterAssociation` (`assoc.js:58-66`): deletes the value in `OpenWithProgids` → deletes the whole `ApkStart.apk` subtree → **unconditionally** blanks the `.apk` default value → notifies the shell.

### Pitfalls and invariants
1. **★★ Comment and implementation disagree (a real defect)**: `assoc.js:62` says "clear the default value only if .apk still points to ourselves", but `assoc.js:63` is `reg(['add', ...EXT, '/ve', '/d', '', '/f'])` with **no condition at all**. Consequence: if the user had associated `.apk` with another unpacking tool (or the system default "Unknown file type"), the default value is cleared after unassociating, the original association is lost, and there is no backup/restore. Fix: first `reg query` the current default value, and clear it only if it equals `PROGID`.
2. **The return value carries no information**: `registerAssociation` always returns `ok:true`, so the IPC at `main.js:1315` cannot tell "success" apart from "everything was blocked by policy". If the UI shows a success message, it is a false one.
3. **`notifyShell` depends on PowerShell + `Add-Type`**: on machines without PowerShell or with restricted policies it fails silently and the association is not refreshed (the user has to log in again or refresh manually). `timeout: 8000` synchronously blocks the main process; in the worst case it hangs for 8 seconds.
4. **The responsibility for quoting `extraArgs` lies with the caller** (`assoc.js:43`); passing a path that contains spaces but no quotes produces a wrong command line.
5. Only HKCU is written, HKLM is not touched -- this is the key to "no administrator needed", and it also means **in a multi-user setup each user has to register separately**.
6. `PROGID` is hard-coded as `'ApkStart.apk'` and together with `EXT='.apk'` forms the registry contract; renaming it would leave entries registered by old versions that `unregisterAssociation` cannot remove (it only deletes the `PROGID` tree).

### Who calls it
- `registerAssociation`: `src/main.js:30` (require), `main.js:1315` (IPC `assoc:register`); `scripts/assoc.js:10`, `21`
- `unregisterAssociation`: `main.js:1318` (IPC `assoc:unregister`), `main.js:1351` (in `try/catch` in the uninstall flow); `scripts/assoc.js:26`
- `PROGID`: `main.js:1297` (`assoc:status` checks whether the `reg query` output contains it to decide whether it is associated)
- UI: `src/ui/app.js:754-755` consumes only the `registered` field of `assoc:status`

### Test coverage
**None.** `grep -r assoc test/` has zero hits, and none of `auto-test.js` / `engine-test.js` / `run-tests.js` has a registry case (because it would change state). `scripts/assoc.js` is a manual switch. This is the only module in the whole group with "no automated verification at all".

---

## 8. `src/core/version.js`

### Responsibility
Version number comparison. Split out into its own small module **to avoid an `updater` ↔ `sources` circular dependency** (comment at `version.js:3`).

### Public interface
```js
const { parseVer, cmpVer } = require('./version');

parseVer(v)     // → Array<number|string>: strips the 'v' prefix, splits on [.+-], converts purely numeric segments to Number, filters out empty segments
cmpVer(a, b)    // → 1 (a>b) | -1 (a<b) | 0 (equal)
```

### Key internals
- `parseVer` (`version.js:7-13`): `String(v||'')` → `replace(/^v/i,'')` → `split(/[.+-]/)` → numeric segments converted to `Number`, non-numeric segments kept as strings → `.filter(x => x !== '')`.
  - `'v0.3.2'` → `[0,3,2]`; `'0.3.2-preview'` → `[0,3,2,'preview']`; `'1.0.0+build'` → `[1,0,0,'build']`.
- `cmpVer` (`version.js:16-34`): compares segment by segment up to the longer length; **whichever runs out first → the shorter one is smaller** (`23-24`); if both sides are numbers they are compared numerically, otherwise by `String()` lexicographic order (`25-31`).

### Pitfalls and invariants
1. **`cmpVer('1.0','1.0.0') === -1`, not 0** (the semantics of `23-24`). When used in `updater.hasUpdate` (`updater.js:109`), "current 1.0 / remote 1.0.0" is judged as having an update -- currently version numbers are always three segments so this is not triggered, but **do not use it to test for "equality"**.
2. **Not semver**: pre-release segments are compared as strings → `'preview' > 'beta'` (lexicographic), `'rc1' > 'rc'`; `1.0.0+build` is **greater than** `1.0.0` because it has an extra segment (in semver, build metadata should be ignored). This is good enough for the purpose of "sorting GitHub/Gitee release tags".
3. Numeric segments use `Number()`, so `'01'` and `'1'` are equal; `'1.10' > '1.9'` is correct (numeric comparison).
4. Empty string / `null` → `[]`, which compares as `-1` against any non-empty version.
5. The module is deliberately zero-dependency (it only exports two pure functions); anyone who wants to add a dependency would reintroduce the cycle.

### Who calls it
- `cmpVer`:
  - `src/core/provision.js:17` (require), `513` (`cands.sort((a,b) => cmpVer(b.tag, a.tag))`, picking the image version)
  - `src/core/sources.js:20` (require), `299` (release list sorted by tag in descending order)
  - `src/core/updater.js:22` (require), `109` (`hasUpdate: cmpVer(merged.tag, this.current) > 0`), `333` (**re-exports** `cmpVer`, so consumers of `updater.js` can bypass version.js)
- `parseVer`: only `version.js:17-18` (inside `cmpVer`)
- Tests: `test/auto-test.js:821` imports from `../src/core/updater` (via the re-export), not directly from `version.js`

### Test coverage
- `test/auto-test.js:820` 「版本比较按数字逐段比，v 前缀 / 多段都正确」 ("version comparison compares segment by segment numerically; v prefix / multiple segments are both correct") -- 4 assertions: `v0.3.2 > 0.3.1`, equality with the `v` prefix, `0.10.0 > 0.9.9` (guards against string comparison), `1.0.0 < 1.0.1`.
- Gaps: there are no cases for `1.0` vs `1.0.0`, pre-release segments, `+build` or empty values.

---

## 9. `src/core/logfile.js`

### Responsibility
Lightweight log appending + size-based rotation (keeps only one `.1.log` backup), preventing `app.log` / `emulator.log` from growing without limit and eating up the disk.

### Public interface
```js
const { append, rotate, trimNow } = require('./logfile');

append(file, line, limitKB = 2048)   // → boolean (true=write succeeded; false on any exception, logging never throws)
rotate(file, limitKB)                // → boolean (true=a rotation was performed this time)
trimNow(file, limitKB = 2048)        // → boolean (= rotate, but bypasses the counter; ★ no caller in src)
```

### Key internals
- Motivation comment (`logfile.js:4-9`): the emulator writes tens of KB of kernel log on every boot; switching it on and off a dozen times a day + qemu verbose → hundreds of MB in a few months.
- `counters = new Map()` (`13`): counts **within the process** by file path; not shared across processes.
- `rotate(file, limitKB)` (`15-26`):
  - `statSync` fails (file does not exist) → catch returns false (`23-25`)
  - `size < limitKB*1024` → false (`18`), i.e. it **rotates only when the limit is exceeded**
  - Backup name: `file.replace(/\.log$/i, '.1.log')` (`19`); first `rmSync(bak,{force:true})`, then `renameSync(file,bak)` → only one backup is ever kept
- `append(file, line, limitKB)` (`33-45`):
  - `mkdirSync(dirname, {recursive:true})` (`35`, ensures the directory exists even when just writing a log)
  - Counter +1; `rotate` **only when `n===1` (first time in the process) or `n%200===0`** (`39`, comment at `38`: `statSync` is cheap but there is no need to do it on every line)
  - `appendFileSync(file, line.endsWith('\n') ? line : line+'\n')` (`40`, adds a newline automatically)
  - Lower-bound clamp: `Math.max(256, Number(limitKB) || 2048)` (`39` / `49`) -- the limit is at least 256KB
  - The whole function is wrapped in try/catch and returns false on failure (`41-44`)

### Pitfalls and invariants
1. **★ Logs are lost when the filename does not end in `.log`**: `bak === file`, so `rmSync(bak)` deletes the file, and `renameSync` fails because the source does not exist (ENOENT) → returns false, **and the original log has already been deleted**. Both current call sites pass `*.log` (`app.log`, `emulator.log`), so it has not blown up; any new call must honor the implicit contract "the filename ends in .log".
2. **Rotation happens before append** (`39` comes before `40`): the new file is written right after rotating, so the log is continuous and there is no "this line was lost after rotating".
3. **The counter is process-level**: after the main process restarts it counts from 1 again → one `statSync` is guaranteed on every startup, which is correct behavior (it also means that **without a restart for a long time** at most 199 lines go unchecked).
4. **Multiple writers without a lock**: if the main process and a (future) child process write the same file, `rotate` has a race (A deletes bak, B deletes it too, A's rename succeeds, B's rename fails → B's log gets written into the new file, which is actually acceptable).
5. **The semantics of `limitKB` are "rotation threshold", not "hard limit"**: the `line` of a single append can be arbitrarily long (the emulator writes tens of KB of startup output at once), and after rotation the file may still far exceed the threshold until the next check.
6. **`trimNow` is dead code** (`48-50`, zero calls in the whole project): it was originally meant for "clean up first at startup", but the `n===1` branch of `append` already covers that.
7. The `limitKB` passed by callers is not uniform: `main.js:84` uses `settings.engine.logLimitKB`; `emulator.js:576` uses `logLimitKB * 4` (and then `Math.max(2048, ...)`) -- the same setting is multiplied by 4 in one of the two places, so remember this when reading the number on the settings page.

### Who calls it
- `append`:
  - `src/main.js:85` (`appLog()`, `limit = store.getSettings().engine.logLimitKB || 2048`, see `main.js:84`)
  - `src/core/emulator.js:577` (`_logWrite()`, `limit = max(2048, logLimitKB*4)`, see `emulator.js:576`)
  - Note that both places do `require('./logfile')` **inside the function** (lazy loading), not at the top of the module
- `rotate`: `logfile.js:39` (itself), `test/auto-test.js:1408`
- `trimNow`: none
- Tests: `test/auto-test.js:1405`

### Test coverage
- `test/auto-test.js:1404` 「日志超过上限自动滚动，只保留一份备份」 ("the log rotates automatically when over the limit and keeps only one backup") -- writes 300KB, `rotate(f,256)`, asserts that the file became `rot.1.log`.
- Gaps: the counting/automatic rotation path of `append` (`n===1`, `n%200`) has no cases; `trimNow` has none; the data-loss path for non-`.log` filenames has none.

---

## 10. Appendix: `src/core/display.js` (likewise a small pure utility module)

Although it is not part of the parsing chain, it is another small "zero-dependency, pure computation, unit-testable" module in `src/core`, worth knowing about when you take over.

- **Responsibility**: pure calculations for display fitting (no dependency on Electron/adb): the window rectangle for fullscreen/windowed mode and the Android resolution (`display.js:2-6`).
- **Interface**: `densityFor(w,h,manual)` → number (when manual>0 clamp to 120..640, otherwise `min(w,h)/2.57` clamped to 200..480, `7-10`); `portraitSize(str)` → `{w,h}` (regex `^(\d{3,4})x(\d{3,4})$`, falls back to `900x1600` if not portrait / out of range, `12-18`); `defaultBounds(area)` → `{x,y,w,h}` (height 84%, width = height·9/16, centered, `20-28`); `fullscreenBounds(portrait,area)` (fills the height, computes the width from the portrait ratio, centered horizontally, `36-46`); `sizeFor(mode,portrait,area)` (`55-57`).
- **Key pitfall**: `sizeFor` **completely ignores the `mode` argument** (`55-57`, always returns the portrait preset). This is not a bug: the comment (`48-54`) explains that the emulator window's aspect ratio is locked by the LCD at boot, and changing the Android resolution would distort the picture; "fullscreen" only maximizes the window.
- **Who calls it**: `src/main.js:32` (require), `main.js:276` (`display.portraitSize(d.portrait || '540x960')`); test `test/auto-test.js:465`.
- **Test**: `auto-test.js:465` 「显示适配：窗口/全屏共用竖屏分辨率，窗口比例 9:16 可拉伸」 ("display fitting: windowed/fullscreen share the portrait resolution, the 9:16 window ratio is stretchable"), covering `sizeFor`/`defaultBounds`/`fullscreenBounds`/`densityFor`.

---

# 11. Offline parsing stack overview

## 11.1 Entry points and call chain

**Four entry points**
| Entry point | Chain |
|---|---|
| UI preview parsing | `ui/app.js` → `preload.js:10` `parseApk` → `main.js:756` `apk:parse` → `parseApk` |
| UI install (the actual main path) | `ui/app.js:484` `api.installApk` → `main.js:758` `apk:install` → `installer.install` (`installer.js:141`) → `parseApk` (`149`) or `parseBundle` (`146`) |
| Double-clicking a .apk (file association) | the `command` written by `assoc.js` → `apkstart.exe "%1"` → `main.js:206` `parseArgs` recognizes `.apk` → install flow |
| Command-line self-test | `scripts/selftest.js:142` → `parseApk` |

**Text version of the call chain starting from `parseApk(filePath)`**

```
parseApk(filePath)                                   apk.js:75
├─ fs.statSync(filePath)                            apk.js:76   → sizeBytes
├─ fs.readFileSync(filePath)                        apk.js:78   ← [whole package into memory]
├─ new ZipArchive(buf)                              apk.js:79   → zip.js:13
│  ├─ _parse()                                      zip.js:20
│  │  ├─ backward scan from tail for EOCD (window 65557B)  zip.js:23-26
│  │  ├─ total@+10 / cdOffset@+16                   zip.js:29-30
│  │  └─ central directory loop → entries(Map)      zip.js:32-47
│  ├─ has('AndroidManifest.xml')                    apk.js:81   (absent → throws 「可能是 .apks/.xapk」, "may be .apks/.xapk")
│  ├─ read('AndroidManifest.xml')                   apk.js:85   → zip.js:54 (inflateRawSync)
│  └─ (images are read only for the icon fallback)  apk.js:43
├─ parseAxml(manifestBuf)                           apk.js:86   → axml.js:67
│  ├─ readStringPool (UTF-8/UTF-16 dual branches)   axml.js:88  → 26
│  ├─ START_ELEMENT + attr×N (20B each, base +16)   axml.js:98-140
│  └─ returns the manifest node                     axml.js:147
├─ attrValue(manifest,'package', ns=null)           apk.js:88
├─ new ResTable(zip.read('resources.arsc'))         apk.js:104  → arsc.js:79 (try/catch, failure→null)
│  ├─ global string pool (only the first is taken)  arsc.js:99-100
│  ├─ packages[].types: Map<typeId, config[]>       arsc.js:101-103 / 141
│  └─ resolve(ref, 'string'|'file')                 arsc.js:200 → score() picks the config
│     ├─ label:    resolve(labelRef,'string')       apk.js:111
│     ├─ icon:     resolve(iconRef,'file')          apk.js:141
│     └─ adaptive: iconFromAdaptiveXml → parseAxml → resolve → zip.read   apk.js:51-73
├─ isLauncherActivity(activity|activity-alias)      apk.js:122 → 15
├─ !icon → pickIconFromZip(zip)                     apk.js:152 → 27 (scored by name+uncompSize)
├─ abis = lib/<abi>/ from zip.names(), deduplicated apk.js:155
└─ return { package,label,versionName,versionCode,minSdk,targetSdk,
            launchActivity,abis,iconPng,iconFile }  apk.js:160-174

──────────────────── installer side (metadata → icon → ICO → .lnk) ────────────────────

installer.finishInstall(rt, meta, ...)               installer.js:179
├─ store.iconPath(pkg) → writes <ICON_DIR>/<pkg>.png  installer.js:208-209 (content may be WebP!)
├─ iconToIco(meta.iconPng, {decode: ctx.decodeIcon}) installer.js:212 → shortcut.js:109
│  ├─ ① nativeImage.createFromBuffer → pngToIco     shortcut.js:112-116 → 39
│  │     └─ resize ×9(16..256) → buildDib → ICONDIR  shortcut.js:13 / 45-72
│  ├─ ② decodeIcon(raw) (hidden BrowserWindow+canvas) main.js:213-229
│  │     └─ canvas.toDataURL('image/png') → pngBytesToIco  shortcut.js:83
│  └─ ③ drawAppIcon(256) → pngBytesToIco            shortcut.js:127-129 → png.js:80
├─ writes <ICON_DIR>/<pkg>.ico                       installer.js:214-215
├─ store.upsertApp(app)                              installer.js:259
└─ createShortcut(app)                               installer.js:265 / 286
   ├─ safeFileName(label) → two paths, desktop / Start menu  installer.js:75 / 88
   └─ writeShortcut({target,args,iconIcoPath,...})   installer.js:292 → shortcut.js:144
      └─ shell.writeShortcutLink + fs.existsSync read-back shortcut.js:155-167
```

## 11.2 Memory and time profile

| Stage | Data form | Peak cost |
|---|---|---|
| `readFileSync` (`apk.js:78`) | Buffer of the whole APK | ≈ file size (500MB APK → 500MB) |
| `ZipArchive._parse` | central directory metadata `Map` | ~100B per entry; 10,000 entries ≈ 1MB |
| `zip.read(manifest)` | inflate result | the Manifest is usually tens of KB |
| `zip.read(resources.arsc)` | inflate result | a few MB (10MB+ for big-company apps) |
| `ResTable._parse` | Map tree of `packages[].types` | proportional to the number of resource items; about several MB to a dozen-odd MB for an app in the hundreds of MB |
| `zip.read(icon)` | raw icon bytes | usually < 1MB (xxxhdpi webp is tens of KB) |
| Throughout | old Buffers are not reclaimed (held by `zip.buf`) | **the full APK stays resident until parsing ends** |

Time: a normal APK (50MB class) ≈ 100–300ms, mostly spent in `inflateRawSync(resources.arsc)` and the entry traversal of `ResTable`; `drawAppIcon(256)` is on the order of 10ms (and `main.js:175` computes it only once at startup and caches it).

## 11.3 The most fragile places, most worth refactoring (ordered by "benefit/risk")

1. **`parseApk` reads the whole package into memory (`apk.js:78`) -- the first thing to change**
   The existing `ZipFile` can already read just the central directory + stream entries on demand, and `provision.js:594-595` is the precedent of "use ZipFile for >64MB". Change `parseApk` to `new ZipFile(filePath)` and read only the three things `AndroidManifest.xml` / `resources.arsc` / the icon; peak memory drops from "the file size" to "a few MB", and it sidesteps the 2GB Buffer limit along the way. The change is confined to `apk.js:75-175` + one `finally close()`, and can simply be copied into `installer.parseBundle` (which currently also does a whole-package `readFileSync` at `installer.js:27`).
   Note that `zip.read` has different empty-value semantics on the two classes (`ZipArchive` returns null / `ZipFile` throws), so add `has()` checks when replacing.

2. **No Zip64 (`zip.js:29-30`, `37`, `161-162`, `180`)**
   When the entry count is >65535, or a single entry is >4GiB, or `cdOffset === 0xffffffff` in the EOCD:
   - `ZipArchive`: `zip.js:30` gets `offset = 0xffffffff`, then `readUInt32LE(offset)` at `zip.js:33` bubbles a `RangeError` straight out of the constructor (the error message has nothing to do with "not a valid ZIP", which makes troubleshooting hard);
   - `ZipFile`: `cdOffset > eocdAbs` hits `zip.js:166-169`, `len` goes negative → throws 「ZIP 中央目录偏移异常」 ("abnormal ZIP central directory offset"); when `total === 0xffff` only the first 65535 entries are parsed and the extra entries are **silently lost**.
   APKs themselves are rarely >4GB, but **system images / update packages** (`provision.js` / `updater.js` use the same code) will run into it sooner or later. Fix: on finding `0xffff/0xffffffff` in the EOCD, locate the Zip64 EOCD (`0x06064b50`) and the Zip64 locator (`0x07064b50`), and switch `compSize/uncompSize/localOffset/cdOffset/total` to u64 (use `readBigUInt64LE` then convert to Number, minding the 2^53 precision).

3. **WebP decoding depends on a hidden Electron window (`main.js:213-229` + `shortcut.js:120-126`)**
   APK icons are very often WebP, which `nativeImage` cannot decode, so the only way is to open a `BrowserWindow` + `canvas` + base64 (`raw.toString('base64')` momentarily multiplies memory by ×1.33, plus the data URL string on top). Three problems:
   - With no GUI / headless / no Electron (plain-Node `selftest`, tests) it **silently degrades to the brand placeholder image**, and the user sees a green triangle instead of the real icon;
   - Errors from `executeJavaScript` are not differentiated; a WebP decoding failure and a window creation failure are both the same "no icon";
   - Every call makes an IPC-style round trip, which is an obvious serial bottleneck for batch installs.
   Suggestion: build in a minimal WebP decoder (or at least, in `iconToIco`, distinguish "placeholder image" from "a real decoding failure" and surface the reason to the warnings of `installer`, so that the UI can say "the icon could not be parsed").

4. **The format whitelist for icon extraction is too narrow (`apk.js:29`, `apk.js:67`)**
   Only `.png`/`.webp` are recognized. As a result, `.jpg`/`.jpeg` icons, `<inset>`/`<layer-list>`/`<bitmap>` combinations inside `<adaptive-icon>`, and shape resources in `drawable` all fall through to the heuristic fallback `pickIconFromZip`, which may extract a splash image / background image (scoring looks only at `uncompSize` and the filename). Suggestion: add `jpe?g` to the candidates; recurse one level into XML and take the first `<bitmap android:src>`; score by the real pixel dimensions parsed from the PNG/WebP header (`png.js` has no decoder, but reading the IHDR/VP8 header is a matter of a dozen or so lines).

5. **Config selection in `arsc.js` is heuristic (`arsc.js:65-77`)**
   `anydpi` penalized 500, `language` penalized 40 and `sdkVersion/1000` are all constants made up off the top of someone's head; there is no locale matching (a Chinese app may get an English name), and no exact matching "by screen density". And the three entry encodings (sparse / offset16 / u32) **have no tests at all** -- once some Android toolchain version changes the encoding, the symptom is "all icons and names suddenly become the default values", but no error is raised (the try/catch at `apk.js:103-105` swallows it into `res=null`).
   Suggestion: add synthetic byte cases for `ResTable`, and lift the constants of `score()` into explicit configuration.

6. **The relative base of `attributeStart` has no line of defense at all (`axml.js:105-106`)**
   The line in the whole chain most likely to be broken by a "while I'm at it" refactor, and when broken it **raises no error, only misaligns**. Suggestion: add a hand-written 20-line minimal AXML byte case (string pool + one start element + two attributes) and assert that `attr()` can get `package` and `android:label`.

7. **`assoc.unregisterAssociation` unconditionally blanks the `.apk` default value (`assoc.js:62-63`)**
   The protection promised by the comment does not exist, so it wipes the user's original `.apk` association; and the whole module has zero tests. For the fix see pitfall 1 of section 7.

8. **`logfile.rotate` deletes before renaming for non-`*.log` filenames (`logfile.js:19-21`)**
   A single `bak === file` edge case is enough to lose logs; suggest adding an explicit guard `if (bak === file) return false;`.

9. **The two string pool parsers are duplicated (`axml.js:26` / `arsc.js:23`)**
   The logic is exactly the same (including the error-prone point of the two varint lengths in UTF-8). Suggest extracting it into `src/core/respool.js`, so that a fix in one place takes effect in both.

10. **Scattered dead code / useless exports** (cheap to clean up, but they mislead newcomers)
    `quickCheck` (`apk.js:178`, used only by tests), `trimNow` (`logfile.js:48`, zero calls), the `TYPE_REFERENCE` export (`arsc.js:233`), the `ICO_SIZES` export (`shortcut.js:182`), the unused `ANDROID_NS` import (`apk.js:9`), the noop at `apk.js:38`, the ternary with two identical branches at `shortcut.js:46-48`, the `pkgCount` that is read but unused at `arsc.js:92`, and the `apk:parse` IPC with no UI consumer (`main.js:756` + `preload.js:10`).

## 11.4 List of test gaps (by risk)

`npm test` actually runs `node test/run-tests.js && node test/engine-test.js && node test/auto-test.js` (`package.json:37`); **`test/electron-integration.js` is not among them** (you have to run `electron test/electron-integration.js` manually).

| Gap | Impact |
|---|---|
| AXML / ARSC have no synthetic byte cases; the whole block is skipped when the real APK fixture is missing (`run-tests.js:130-132`) | On CI `axml.js`/`arsc.js`/`apk.js` effectively have zero coverage |
| `arsc.resolve()` has no assertion at all | The three entry encodings + config scoring are completely unprotected |
| `.apks` / `.xapk` (`installer.parseBundle`) have no cases | The split package path relies entirely on manual verification |
| `assoc.js` has zero coverage | Nobody knows if the registry is written/deleted wrongly |
| `pngToIco` / `writeShortcut` only "run through" in the Electron integration and are not part of `npm test` | A green `npm test` does not mean ICO/.lnk work |
| The automatic rotation path of `logfile.append` is untested | Only direct calls to `rotate` are tested |
| Edge cases of `safeFileName` / `cmpVer` are untested | Illegal filenames, `1.0` vs `1.0.0` |
| No negative cases for Zip64 / oversized entries / truncated central directory | Large-file problems can only be reproduced in production |

---

*This document is a WIP: line numbers are based on the 0.3.4 snapshot; please update it in sync after changing the related files.*
