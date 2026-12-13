# Evaluation of Android backend options (v0.5.0 branch)

> Background: v0.4.3 used Google's stock emulator + Qt window, which was then embedded into an Electron window.
> The embedding route has a string of inherent ailments (black borders, coordinate misalignment, not filling the area, fights over the Qt panel orientation).
> This document records the feasibility evaluation of "changing the backend", and what v0.5.0 actually shipped.

## Conclusions at a glance

| Option | Performance | Stability | Distribution/compliance | Effort | Conclusion |
|------|------|--------|-----------|--------|------|
| **A. Existing emulator + detached window mode** | Medium | High | No issues | Small | ✅ **Shipped in v0.5.0** |
| **B. Waydroid + WSL2** | High | Medium | No issues | Large | ⚠️ Doable, but has hard requirements |
| **C. Waydroid + lightweight Linux VM** | High | Medium | No issues | Large | ⚠️ Same as B, and heavier |
| **D. Tencent MyApp (应用宝) for PC** | High | High | ❌ Closed source | — | ❌ Not feasible |
| **E. Microsoft WSA** | High | — | ❌ Support discontinued | — | ❌ Not feasible |
| **F. Switch to FydeOS / PhoenixOS / Bliss OS** | High | Medium | No issues | Huge | ❌ Conflicts with the product positioning |

## A. Detached window mode (shipped)

Instead of cramming the emulator window into our own window with `SetParent`, let the emulator open its own
native window, and we are only responsible for "open the app → put that window in front of the user".

**Why this is better than continuing to fix embedding**: the problems in embedded mode (black borders, coordinate misalignment, clicks not
corresponding, not filling the area) all stem from "we are pushing a Qt/OpenGL window around as if it were an ordinary child window". Fixing
each one leads to the next. In detached window mode, picture rendering, input mapping and size adaptation are all
handled by the emulator itself — these are its strengths to begin with.

**Implemented**:
- The `display.windowEmbed` setting (`embed` / `detached`), selectable in the UI.
- `appwin.openDetached()`: hide the empty shell window → remove the parent-child relationship → show the native window →
  center it according to the panel ratio.
- New `layout` / `detach` / `perf` commands in `agent.ps1`; under `_detachedMode`
  the cleanup logic does only the minimum, and will not hide the window the user is looking at as if it were clutter.
- The size must be **given correctly the first time, according to the panel ratio**: the emulator's native window locks its own aspect ratio, and if you give the wrong ratio it gets
  clamped back (give a width of 1280 and you actually get only 400).

**Measured** (local Ryzen 7 8745HS / Win10 26300 / AEHD):
Hongguo free short dramas fills the `Android Emulator - apkstart:5554` native window,
with the correct orientation and accurate clicks, and no black borders.

**Cost**: one extra taskbar icon, and the look is not fully consistent with the main window.

## B / C. The Waydroid route

Waydroid is an LXC container solution (not a virtual machine). It reuses the host Linux kernel to run the Android
framework directly, and draws graphics straight onto Wayland, so its performance is clearly better than any emulator's.

**Hard requirements** (all are mandatory):

1. **A working Linux kernel is required**, and the kernel must be compiled with binder / ashmem.
   - Microsoft's official WSL2 kernel **removes** binder **by default**; you must compile your own kernel from
     `microsoft/WSL2-Linux-Kernel` with options such as `CONFIG_ANDROID_BINDER_IPC`
     and substitute it in.
2. **A Wayland session is required**. Waydroid does not run on X11.
3. **A `/dev/dri/renderD*` GPU render node is required**, and **the proprietary NVIDIA driver is not supported**.
4. **The Hyper-V / WSL2 infrastructure is required** (if taking the WSL2 route).

**The actual state of this machine**:

| Requirement | Status |
|------|------|
| `HypervisorPresent` | `False` — Hyper-V is not enabled |
| WSL | Only the `wsl.exe` stub exists, **no distribution at all** |
| AEHD | Running (the emulator relies on it for acceleration) |
| GPU | AMD Radeon 780M (qualifies, not NVIDIA) |
| CPU / RAM | 16 threads / 31.3 GB (ample) |

**The key conflict**: ApkStart currently relies on **AEHD** (Android Emulator Hypervisor Driver)
for acceleration. AEHD and Hyper-V are **mutually exclusive** — once Hyper-V is enabled, AEHD stops working. So
Waydroid cannot coexist with the existing emulator backend on the same machine at the same time; it has to be one or the other.

**Option C (lightweight Linux VM) is heavier than B**: it means running an additional full Linux
virtual machine (QEMU/VirtualBox/Hyper-V) on Windows and then installing Waydroid inside it, which amounts to two layers of virtualization +
packaging and distributing an entire Linux distribution. Startup time, disk usage and first-time setup complexity would all far
exceed today's "double-click the APK and it works".

**Waydroid also lacks ARM compatibility**: in an x86 environment it can only run x86 apps; for apps that only have ARM
`libhoudini`/`libndk`, an extra translation layer must be installed, and performance drops after translation. Many Chinese short-drama/
social APKs are arm64-only, and for the positioning of "users can throw in any APK" this is a
fatal weakness.

## D. Tencent MyApp (应用宝) for PC

A closed-source commercial product with no public API; it cannot be embedded, cannot be distributed with us, and long-term availability cannot be guaranteed.
**Not feasible.**

## E. Microsoft WSA

Microsoft ended support in March 2025 and the official distribution channel is closed; it also depends on Hyper-V, which would
conflict with AEHD. Third-party repackaged versions carry compliance risks. **Not feasible.**

## F. Changing the operating system (FydeOS / PhoenixOS / Bliss OS)

These are **complete operating systems**, not components for "running Android apps on Windows". Adopting them amounts to
asking users to reinstall their system — which fundamentally conflicts with the positioning of "double-click an APK on Windows and it works". In addition,
PhoenixOS is essentially no longer maintained. **Not a product direction.**

## Next steps

1. **Short term**: detached window mode (A) has already solved the main experience problems; polish it first and
   watch user feedback. This is the step with the best benefit-to-cost ratio.
2. **Medium term**: the pluggable backend abstraction layer in `src/core/backends/` is already in place (`Backend` +
   `CAPS` capability flags). If Waydroid is to be connected in the future, only a new backend implementation needs to be added,
   without touching the main flow.
3. **If Waydroid really is to be done**, the only pragmatic form is a **separate installer / separate branch** that
   clearly tells users "this version requires Hyper-V to be enabled and cannot coexist with the emulator version", rather than
   aiming for seamless switching with the existing backend.
