# Drivers (compatibility patches)

> Starting with 0.5.7, ApkStart supports "driver" extensions: one driver = one JSON file that declares
> **which machines it matches** + **which launch options to change on a match**.
> Users can write a patch for "my machine" themselves, without waiting for an ApkStart release.

---

## 1. What problem it solves

One set of default parameters cannot work on every machine:

- An old integrated GPU only supports GLES up to 3.1, and with `-gpu host` the guest crashes a dozen or so seconds after starting;
- The machine does not have the "Virtual Machine Monitor Platform" turned on, so hardware acceleration is bound to fail and it should go straight to software emulation;
- One graphics driver version shows a black screen as soon as Vulkan is enabled, and switching to `swangle` fixes it;
- Some screen ratio / DPI combinations need `hw.lcd.density` changed to avoid a blurry picture.

These differences are **properties of the machine**, not program bugs. Putting the checks in code means a new release every time;
making them data files means that once a user (or the community) finds a working combination, they can write a JSON file and share it with others.

## 2. Where to put them

| Directory | Purpose |
|---|---|
| Settings → Drivers → **Open driver folder** | Your own drivers, `%APPDATA%\apkstart\drivers\*.json` (in the Store edition, `%USERPROFILE%\ApkStart\data\drivers`) |
| Installation directory `resources/app/src/drivers/` | Built-in examples, read-only, `enabled: false` by default |

With the same `id`, **the user directory overrides the built-in one**: to modify an official example, export/copy it to the user directory and edit it there; there is no need to touch the installation directory.

## 3. What a driver looks like

```json
{
  "format": "apkstart-driver/1",
  "id": "amd-igpu-swangle",
  "name": "Use swangle rendering on AMD integrated GPUs",
  "version": "1.0.0",
  "author": "Your name",
  "description": "Explain why this machine needs the change, so others can see it at a glance",
  "priority": 0,
  "match": {
    "platform": ["win32"],
    "gpuVendor": ["amd"],
    "totalMB": { "min": 8192 },
    "accel": ["whpx"]
  },
  "effect": {
    "gpuMode": "swangle",
    "forceTcg": false,
    "emulatorArgs": ["-feature=Vulkan"],
    "configIni": { "hw.gpu.mode": "swangle" },
    "env": { "ANDROID_EMUGL_VERBOSE": "1" },
    "notes": ["If the screen is still black, change gpuMode to software"]
  }
}
```

### 3.1 Top-level fields

| Field | Required | Description |
|---|---|---|
| `format` | ✅ | Always `apkstart-driver/1` |
| `id` | ✅ | Letters, digits and `. _ -`, 3–64 characters; used as the file name on import |
| `name` | ✅ | Name shown in the UI (≤80 characters) |
| `version` | ✅ | Of the form `1.0.0`; remember to bump it when you change the patch |
| `author` / `description` / `homepage` | | For human readers, to help others judge whether they can use it |
| `enabled` | | Default switch state in the file; all built-in examples are `false`. The switch in the UI takes precedence over it |
| `priority` | | `-100~100`, default 0. **The larger the value, the later it is applied** (it overrides those applied earlier) |
| `match` | ✅ | Match conditions, see 3.2 |
| `effect` | ✅ | What to change on a match, see 3.3 |

### 3.2 `match`: whether this machine should use it

All conditions must be met (AND); writing no conditions at all means no match. For "all machines", write `{"any": true}`.

| Key | Value | Description |
|---|---|---|
| `any` | `true` | Matches all machines (suitable as a baseline fallback) |
| `platform` | `win32` / `linux` | |
| `arch` | `x64` / `arm64` | |
| `gpuVendor` | `nvidia` / `amd` / `intel` / `unknown` | Rough classification by graphics card name; may be an array |
| `gpuName` | Regular expression string (≤200 characters) | For example `"radeon\\s+780m"`, case-insensitive |
| `cpuVendor` | String or array | Matches against the CPU model text |
| `accel` | `whpx` / `aehd` / `none` | Current hardware acceleration state; `none` = software emulation only |
| `osBuild` | Number or `{min,max}` | Windows build number, for example 22631 |
| `totalMB` | `{min,max}` | Physical memory (MB) |
| `cores` | `{min,max}` | Number of logical cores |
| `emulatorVersion` | `{min,max}` | Compared numerically, `36.4.9 < 36.4.10` |

On the settings page, every driver shows "Matched: gpu=amd / accel=whpx" or "Does not match this PC",
so you never have to guess why it did not take effect.

### 3.3 `effect`: what to change on a match

| Field | Description |
|---|---|
| `gpuMode` | Fix the rendering backend: `auto` / `host` / `swangle` / `swiftshader` / `swiftshader_indirect` / `software`. `auto` = do not intervene |
| `forceTcg` | `true` = turn off hardware acceleration and use software emulation (equivalent to `-accel off`) |
| `emulatorArgs` | Extra arguments passed to the emulator, in `-flag=value` form; only whitelisted ones are allowed |
| `configIni` | Overrides the AVD's `config.ini`; only whitelisted keys are allowed |
| `env` | Extra environment variables; only the `ANDROID_` / `QEMU_` / `LIBGL_` / `MESA_` / `EMUGL_` prefixes are let through |
| `notes` | Explanatory text, shown in the boot log and on the settings page |

`gpuMode` and `forceTcg` apply to **every** launch attempt (including automatic fallback retries):
if the driver says "this machine can only use swangle", there is no need to first try a backend that has already crashed.

## 4. Whitelist: what can be changed, and why

Driver files can be downloaded from the internet and passed around, so ApkStart restricts their permissions very tightly:

**Executing any code is not allowed.** A driver is pure JSON: there are no script hooks, no `eval`, and it never `require`s a file you wrote.

**`emulatorArgs` accepts only**

| Argument | Allowed values |
|---|---|
| `-gpu` | Known rendering backends (see the table above) |
| `-accel` | `auto` / `off` / `on` / `whpx` / `hax` / `haxm` / `aehd` / `tcg` |
| `-feature` | Letters, digits and `_,.-`, ≤160 characters |
| `-gltransport` | `pipe` / `asgpu` / `virtio` |
| `-qemu` | A single qemu argument, restricted character set, ≤120 characters |
| Switches | `-no-audio` `-no-boot-anim` `-no-metrics` `-no-snapshot` `-no-snapshot-load` `-no-snapshot-save` |

Explicitly rejected: `-wipe-data` (erases apps and saves), `-partition-size`, `-datadir`, `-sysdir`,
`-avd`, `-port`, `-http-proxy`. These either destroy data or break the locations that ApkStart manages itself.

**`configIni` accepts only**: `hw.gpu.mode`, `hw.gpu.enabled`, `hw.gltransport`, `hw.keyboard`,
`hw.audioInput`, `hw.audioOutput`, `hw.camera.back`, `hw.camera.front`, `hw.gps`,
`vm.heapSize`, `hw.lcd.density`.
`disk.dataPartition.size`, `hw.ramSize`, `hw.cpu.ncore` and `image.sysdir.*` are always rejected —
ApkStart writes these itself according to the settings, and mixing changes would only make them fight each other.

**`env`**: `ANDROID_*`, `QEMU_*`, `LIBGL_*`, `MESA_*`, `EMUGL_*`; values are ≤200 characters and cannot contain line breaks.
Things like `PATH`, `SystemRoot` and `NODE_OPTIONS` are rejected outright.

## 5. How to make your own driver

1. Settings → Drivers → **Export local template** (`match` is already filled in for the current machine; it is saved to the driver folder);
2. Open it with Notepad / VS Code and edit `effect`:
   - Black screen / garbled picture → first try `"gpuMode": "swangle"`; if that does not work, change it to `"software"`;
   - Hardware acceleration not enabled on the machine → `"forceTcg": true`;
   - Save when done;
3. Go back to the settings page, click **Refresh**, and check for "Matched / Active";
4. Open an app once to verify, then shut down and open it again to confirm it is stable;
5. To share it: send the JSON to someone else, and they use "Import driver…".

A badly written file will not affect startup: files that fail validation only appear in the error list on the settings page,
and drivers that do not match have no effect at all.

## 6. Troubleshooting

- The boot log (Settings → Diagnostics / `%APPDATA%\apkstart\logs\emulator.log`) records
  `drivers: amd-igpu-swangle@1.0.0`, plus the `-gpu` / `-accel` actually used in each attempt;
- On the settings page, every driver states "matched / not matched / disabled" and which conditions were hit;
- Files that fail to load (JSON syntax error, wrong field, over 256KB) are listed with the specific file and reason;
- To temporarily exclude a driver: turn off its switch in the UI (this is written to the settings; the file is not deleted).

## 7. Built-in examples

There are three examples under `src/drivers/`, **not enabled** by default:

| File | Scenario |
|---|---|
| `example-amd-igpu-swangle.json` | AMD integrated GPU + old driver, crashes after starting with `-gpu host` |
| `example-no-hypervisor-tcg.json` | No hardware acceleration; goes straight to software emulation |
| `example-intel-igpu-software.json` | GLES initialization fails on an old Intel integrated GPU |

They also serve as documentation: change `match` following their pattern and you get a patch that "applies only to my machine".
