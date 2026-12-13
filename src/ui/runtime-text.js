'use strict';
/**
 * 运行时（开机 / 安装 / 故障诊断）消息的翻译。这些句子在主进程里拼出来，
 * 常常是几段套在一起，所以这里按「片段」逐个替换，而不是整句精确匹配。
 * {} = 句子里的可变部分（原样带到译文，里面的中文会被后面的片段继续翻译）。
 */
(function exposeRuntimeText(global) {
  // [中文原文, English, ไทย]
  const ROWS = [
    // ---- 开机流程 ----
    ['启动运行时（第 {}/{} 次：{}）…', 'Starting Android (attempt $1/$2: $3)…', 'กำลังเปิด Android (ครั้งที่ $1/$2: $3)…'],
    ['关闭加速的软件模拟（慢，但兼容性最好）', 'software emulation without acceleration (slow, most compatible)', 'จำลองด้วยซอฟต์แวร์ ปิดการเร่งความเร็ว (ช้าแต่เข้ากันได้ดีที่สุด)'],
    ['保守冷启动（最小内存 + 清快照）', 'safe cold boot (minimum memory, no snapshot)', 'บูตเย็นแบบปลอดภัย (หน่วยความจำต่ำสุด ล้างสแนปช็อต)'],
    ['正在开机…', 'Booting…', 'กำลังบูต…'],
    ['运行时就绪（{}s，{}）', 'Android is ready ($1s, $2)', 'Android พร้อมแล้ว ($1 วินาที, $2)'],
    ['运行时已退出（code={}）', 'Android exited (code=$1)', 'Android ปิดตัวแล้ว (code=$1)'],
    ['上一次的模拟器已经退出，重新开机…', 'The previous emulator has exited, booting again…', 'อีมูเลเตอร์ตัวก่อนปิดไปแล้ว กำลังบูตใหม่…'],
    ['，自动换一组参数重试…', ' — retrying with different settings…', ' — กำลังลองใหม่ด้วยค่าชุดอื่น…'],
    ['开机超时（可能是首次引导较慢或硬件加速未生效）', 'Boot timed out (the first boot may be slow, or hardware acceleration is not working)', 'บูตไม่ทันเวลา (การบูตครั้งแรกอาจช้า หรือการเร่งความเร็วด้วยฮาร์ดแวร์ไม่ทำงาน)'],
    ['磁盘空间不足，已停止重试（不会动你的应用与存档）。', 'Not enough disk space, stopped retrying (your apps and saves are untouched).', 'พื้นที่ดิสก์ไม่พอ หยุดลองใหม่แล้ว (ไม่แตะแอปและข้อมูลของคุณ)'],
    ['清理 {} 个残留模拟器进程', 'Cleaning up $1 leftover emulator process(es)', 'กำลังล้างโปรเซสอีมูเลเตอร์ที่ตกค้าง $1 รายการ'],
    ['未匹配到任何驱动，按默认参数启动', 'No matching driver, starting with default settings', 'ไม่มีไดรเวอร์ที่ตรงกัน เริ่มด้วยค่าเริ่มต้น'],
    ['已应用驱动：', 'Applied drivers: ', 'ใช้ไดรเวอร์แล้ว: '],
    ['驱动加载失败（已忽略，按默认参数启动）：', 'Failed to load drivers (ignored, using defaults): ', 'โหลดไดรเวอร์ไม่สำเร็จ (ข้ามไป ใช้ค่าเริ่มต้น): '],
    ['有 {} 个驱动文件没加载成功（设置 → 驱动 里能看到原因）', '$1 driver file(s) failed to load (see Settings → Drivers)', 'ไฟล์ไดรเวอร์ $1 ไฟล์โหลดไม่สำเร็จ (ดูเหตุผลที่ การตั้งค่า → ไดรเวอร์)'],
    ['驱动把渲染后端固定为 ', 'A driver fixes the renderer to ', 'ไดรเวอร์กำหนดตัวเรนเดอร์เป็น '],
    ['驱动要求关闭硬件加速（走软件模拟）', 'A driver disables hardware acceleration (software emulation)', 'ไดรเวอร์สั่งปิดการเร่งความเร็ว (ใช้การจำลองด้วยซอฟต์แวร์)'],
    ['驱动要求软件模拟', 'software emulation required by driver', 'ไดรเวอร์กำหนดให้จำลองด้วยซอฟต์แวร์'],
    ['上次 host 渲染崩溃疑似 Vulkan 导致，本次以 -feature -Vulkan 重试硬件加速', 'The last host-renderer crash looks Vulkan-related; retrying hardware acceleration without Vulkan', 'การแครชครั้งก่อนน่าจะเกิดจาก Vulkan ครั้งนี้ลองเร่งความเร็วโดยปิด Vulkan'],
    ['上次 {} 渲染后端启动即崩溃，本次改用 {} 先试', 'The $1 renderer crashed last time, trying $2 first', 'ตัวเรนเดอร์ $1 แครชในครั้งก่อน ครั้งนี้ลอง $2 ก่อน'],
    ['未检测到硬件加速：将自动回退软件模拟（首次开机会明显变慢，无需手动设置）', 'No hardware acceleration: falling back to software emulation (the first boot will be much slower)', 'ไม่พบการเร่งความเร็วด้วยฮาร์ดแวร์ จะใช้การจำลองด้วยซอฟต์แวร์แทน (บูตครั้งแรกช้าลงมาก)'],
    ['adb 卡在「允许 USB 调试」授权对话框，正在作废旧快照并冷启动以重新注入公钥…', 'adb is waiting for the "Allow USB debugging" prompt; discarding the old snapshot and cold booting to send the key again…', 'adb ค้างที่การอนุญาตแก้จุดบกพร่อง USB กำลังทิ้งสแนปช็อตเก่าและบูตเย็นเพื่อส่งกุญแจใหม่…'],
    ['adb 连接异常，重启 adb server 后继续等待…', 'adb connection problem, restarting the adb server and waiting…', 'การเชื่อมต่อ adb ผิดปกติ กำลังรีสตาร์ท adb server แล้วรอต่อ…'],
    ['adb 报告设备在线但命令不通（模拟器可能正在重启），重新拉起运行时…', 'adb reports the device online but commands fail, starting Android again…', 'adb บอกว่าอุปกรณ์ออนไลน์แต่สั่งงานไม่ได้ กำลังเปิด Android ใหม่…'],
    ['没有发现上一台运行时，准备冷启动', 'No running instance found, preparing a cold boot', 'ไม่พบเครื่องที่ทำงานค้างอยู่ กำลังเตรียมบูตเย็น'],
    ['发现 {} 台残留运行时（端口 {}），尝试接管', 'Found $1 running instance(s) (port $2), reconnecting', 'พบเครื่องที่ทำงานค้างอยู่ $1 เครื่อง (พอร์ต $2) กำลังเชื่อมต่อ'],
    ['发现上一台运行时（{}）但没就绪，先关掉它再重新开机', 'The previous instance ($1) is not ready, shutting it down and booting again', 'เครื่องก่อนหน้า ($1) ไม่พร้อม จะปิดแล้วบูตใหม่'],
    ['已接管正在运行的运行时（{}）', 'Reconnected to the running instance ($1)', 'เชื่อมต่อกับเครื่องที่ทำงานอยู่แล้ว ($1)'],
    ['检测到卡住的运行时，正在重启…', 'Android is stuck, restarting…', 'พบว่า Android ค้าง กำลังรีสตาร์ท…'],
    ['系统镜像展开失败：', 'Failed to unpack the system image: ', 'แตกไฟล์อิมเมจระบบไม่สำเร็จ: '],
    ['Android 内核已启动，等待系统服务就绪…（{}s）', 'Android kernel started, waiting for system services… ($1s)', 'เคอร์เนล Android ทำงานแล้ว กำลังรอบริการระบบ… ($1 วินาที)'],
    ['Android 已就绪（{}s）', 'Android is ready ($1s)', 'Android พร้อมแล้ว ($1 วินาที)'],
    ['等待 Android 启动…', 'Waiting for Android to start…', 'กำลังรอ Android เริ่มทำงาน…'],
    ['预热：', 'Warm-up: ', 'อุ่นเครื่อง: '],

    // ---- 网络 ----
    ['⚠ 安卓虚拟机暂时没连上网（Wi-Fi 未关联或没拿到地址）。需要联网的应用打开后可能一直黑屏：稍后重开应用即可；若持续无网，可在「设置 → 修复网络」重连（不会删除已装应用）。', '⚠ Android is not online yet. Apps that need the network may stay black: reopen them shortly, or use Settings → Repair network (installed apps are kept).', '⚠ Android ยังไม่ได้ต่อเน็ต แอปที่ต้องใช้เน็ตอาจจอดำ ให้เปิดแอปใหม่ในอีกสักครู่ หรือใช้ การตั้งค่า → ซ่อมเครือข่าย (แอปที่ติดตั้งไม่ถูกลบ)'],
    ['虚拟机网络就绪（{}）', 'Network ready ($1)', 'เครือข่ายพร้อมแล้ว ($1)'],
    ['虚拟机连不上 Wi-Fi，正在尝试重新连接…', 'Wi-Fi is not connected, reconnecting…', 'ต่อ Wi-Fi ไม่ได้ กำลังเชื่อมต่อใหม่…'],
    ['虚拟机网络已恢复（{}）', 'Network restored ($1)', 'เครือข่ายกลับมาแล้ว ($1)'],
    ['自动重连 Wi-Fi 失败：', 'Reconnecting Wi-Fi failed: ', 'เชื่อมต่อ Wi-Fi ใหม่ไม่สำเร็จ: '],
    ['虚拟机网络还没就绪，先启动应用（联网页面可能稍后才加载出来）', 'The network is not ready yet, starting the app anyway (online pages may load later)', 'เครือข่ายยังไม่พร้อม จะเปิดแอปก่อน (หน้าที่ต้องใช้เน็ตอาจโหลดช้า)'],
    ['正在等待安卓虚拟机联网…', 'Waiting for the network…', 'กำลังรอเครือข่าย…'],

    // ---- 安装 / 启动应用 ----
    ['首次安装 ARM 应用：正在下载兼容镜像（约 1.5GB，只需一次）…', 'First ARM app: downloading the compatibility image (about 1.5 GB, once only)…', 'ติดตั้งแอป ARM ครั้งแรก กำลังดาวน์โหลดอิมเมจความเข้ากันได้ (ประมาณ 1.5 GB ครั้งเดียว)…'],
    ['兼容镜像下载失败，请检查网络后重试', 'Downloading the compatibility image failed, check the network and try again', 'ดาวน์โหลดอิมเมจความเข้ากันได้ไม่สำเร็จ ตรวจเครือข่ายแล้วลองใหม่'],
    ['切换兼容镜像后运行时不可用', 'Android is unavailable after switching to the compatibility image', 'Android ใช้งานไม่ได้หลังสลับไปอิมเมจความเข้ากันได้'],
    ['正在切换到兼容镜像并重启运行时…', 'Switching to the compatibility image and restarting…', 'กำลังสลับไปอิมเมจความเข้ากันได้และรีสตาร์ท…'],
    ['正在恢复已装应用 {}…', 'Restoring installed app $1…', 'กำลังกู้คืนแอปที่ติดตั้ง $1…'],
    ['正在解析 APK…', 'Reading the APK…', 'กำลังอ่านไฟล์ APK…'],
    ['解析 APK…', 'Reading the APK…', 'กำลังอ่านไฟล์ APK…'],
    ['已识别 {}（{}）', 'Found $1 ($2)', 'พบแอป $1 ($2)'],
    ['正在准备安卓运行时…', 'Preparing Android…', 'กำลังเตรียม Android…'],
    ['这个应用只有 ARM 库，正在切换到兼容镜像后重装…', 'This app is ARM only, switching to the compatibility image and reinstalling…', 'แอปนี้มีเฉพาะ ARM กำลังสลับอิมเมจแล้วติดตั้งใหม่…'],
    ['这个应用只有 ARM 库，正在切换到兼容镜像…', 'This app is ARM only, switching to the compatibility image…', 'แอปนี้มีเฉพาะ ARM กำลังสลับไปอิมเมจความเข้ากันได้…'],
    ['正在更新应用…', 'Updating the app…', 'กำลังอัปเดตแอป…'],
    ['正在安装应用…', 'Installing the app…', 'กำลังติดตั้งแอป…'],
    ['已切换兼容镜像，正在重新安装…', 'Compatibility image active, reinstalling…', 'สลับอิมเมจแล้ว กำลังติดตั้งใหม่…'],
    ['正在创建桌面快捷方式…', 'Creating the desktop shortcut…', 'กำลังสร้างทางลัดบนเดสก์ท็อป…'],
    ['快捷方式创建失败：', 'Creating the shortcut failed: ', 'สร้างทางลัดไม่สำเร็จ: '],
    ['{} 安装完成', '$1 installed', 'ติดตั้ง $1 เสร็จแล้ว'],
    ['应用文件缺失（快照与数据不一致），正在用本地备份自动重装…', 'App files are missing, reinstalling from the local backup…', 'ไฟล์แอปหายไป กำลังติดตั้งใหม่จากไฟล์สำรองในเครื่อง…'],
    ['自动安装失败：', 'Automatic install failed: ', 'ติดตั้งอัตโนมัติไม่สำเร็จ: '],
    ['应用启动后立即退出，已自动重试并重置应用数据仍未成功', 'The app still exits right after launch, even after retrying and resetting its data', 'แอปปิดทันทีหลังเปิด ลองใหม่และล้างข้อมูลแอปแล้วยังไม่สำเร็จ'],
    ['应用启动后退出（第 {} 次），正在自动重试…', 'The app exited after launch (attempt $1), retrying…', 'แอปปิดหลังเปิด (ครั้งที่ $1) กำลังลองใหม่…'],
    ['应用连续退出，正在重置应用数据后重试…', 'The app keeps exiting, resetting its data and retrying…', 'แอปปิดซ้ำ ๆ กำลังล้างข้อมูลแอปแล้วลองใหม่…'],
    ['当前运行时未启用 ARM 翻译层，正在自动切换兼容镜像后重试…', 'ARM translation is not enabled, switching to the compatibility image and retrying…', 'ยังไม่ได้เปิดตัวแปล ARM กำลังสลับอิมเมจแล้วลองใหม่…'],
    ['显示适配跳过：', 'Skipped display setup: ', 'ข้ามการปรับหน้าจอ: '],
    ['运行时不可用', 'Android is unavailable', 'Android ใช้งานไม่ได้'],
    ['安卓运行时未能启动', 'Android failed to start', 'Android เริ่มทำงานไม่สำเร็จ'],
    ['安卓数据分区不够用：设置 → 性能与资源占用 → 安卓数据分区调大后点「立即扩容」。', 'The Android data partition is full: enlarge it in Settings → Performance & Resources, then "Expand now".', 'พาร์ติชันข้อมูล Android เต็ม ไปที่ การตั้งค่า → ประสิทธิภาพและทรัพยากร เพิ่มขนาดแล้วกด "ขยายเดี๋ยวนี้"'],

    // ---- 多次失败后的汇总 ----
    ['运行时多次尝试仍未能启动（{}）。', 'Android failed to start after several attempts ($1).', 'Android เปิดไม่ขึ้นแม้ลองหลายครั้งแล้ว ($1)'],
    ['已尝试：', 'Tried: ', 'ที่ลองแล้ว: '],
    ['诊断报告：', 'Diagnostic report: ', 'รายงานการวินิจฉัย: '],

    // ---- 诊断标题与建议 ----
    ['安卓调试授权未完成（需要点一次「允许」）', 'Android debugging is not authorized ("Allow" needed)', 'ยังไม่ได้อนุญาตการแก้จุดบกพร่อง (adb) ของ Android'],
    ['模拟器停在「允许 USB 调试？」对话框。请在那个模拟器窗口里点「允许」——勾选「一律允许使用这台计算机进行调试」再点，之后就不会再问。若窗口点不动或一直不出现：设置 → 运行时 → 清空安卓数据后重试（会清掉已装应用，重新安装即可，不会影响 APK 文件）。', 'The emulator is waiting at "Allow USB debugging?". In the emulator window, tick "Always allow from this computer" and press Allow. If the prompt cannot be clicked or never appears: Settings → Runtime → reset Android data and retry (installed apps are removed and can be reinstalled; APK files are kept).', 'อีมูเลเตอร์ค้างที่กล่อง "อนุญาตการแก้จุดบกพร่อง USB ไหม" ให้ติ๊ก "อนุญาตจากคอมพิวเตอร์เครื่องนี้เสมอ" แล้วกดอนุญาตในหน้าต่างอีมูเลเตอร์ ถ้ากดไม่ได้หรือกล่องไม่ขึ้น: การตั้งค่า → รันไทม์ → รีเซ็ตข้อมูล Android แล้วลองใหม่ (แอปที่ติดตั้งจะถูกลบและติดตั้งใหม่ได้ ไฟล์ APK ยังอยู่)'],
    ['渲染后端崩溃（0xC0000005 访问冲突）', 'The renderer crashed (0xC0000005 access violation)', 'ตัวเรนเดอร์แครช (0xC0000005 access violation)'],
    ['已自动改用更保守的渲染后端重试，并记住这个后端下次不再先试。若反复出现，请更新显卡驱动；或在设置 → 性能与资源里把画质调低、关闭远程桌面/虚拟机显卡直通后再试。', 'Retried with a safer renderer and will not try this one first again. If it keeps happening, update the graphics driver, or lower the graphics quality in Settings → Performance & Resources and turn off remote desktop / GPU passthrough.', 'ลองใหม่ด้วยตัวเรนเดอร์ที่ปลอดภัยกว่าแล้ว และจะไม่ลองตัวนี้ก่อนอีก ถ้าเกิดซ้ำให้อัปเดตไดรเวอร์การ์ดจอ หรือลดคุณภาพภาพใน การตั้งค่า → ประสิทธิภาพและทรัพยากร และปิดรีโมตเดสก์ท็อป / GPU passthrough'],
    ['显卡渲染后端初始化失败', 'The graphics renderer failed to initialize', 'ตัวเรนเดอร์การ์ดจอเริ่มทำงานไม่สำเร็จ'],
    ['已自动切换软件渲染重试。若仍失败，请更新显卡驱动，或关闭远程桌面/虚拟机显卡直通后再试。', 'Retried with software rendering. If it still fails, update the graphics driver or turn off remote desktop / GPU passthrough.', 'ลองใหม่ด้วยการเรนเดอร์ซอฟต์แวร์แล้ว ถ้ายังไม่ได้ให้อัปเดตไดรเวอร์การ์ดจอ หรือปิดรีโมตเดสก์ท็อป / GPU passthrough'],
    ['当前运行时不接受该 GPU 模式', 'This emulator does not accept the GPU mode', 'รันไทม์นี้ไม่รองรับโหมด GPU ที่เลือก'],
    ['已自动按运行时版本挑选可用的 GPU 模式重试（老版本用 swiftshader_indirect，新版本用 software）。', 'Retried with a GPU mode supported by this version.', 'ลองใหม่ด้วยโหมด GPU ที่เวอร์ชันนี้รองรับแล้ว'],
    ['硬件加速不可用', 'Hardware acceleration is unavailable', 'ใช้การเร่งความเร็วด้วยฮาร์ดแวร์ไม่ได้'],
    ['已自动回退软件模拟（首次启动会明显变慢）。想要流畅可用，请在「Windows 功能」勾选「虚拟机平台」，或安装 AEHD 驱动后重启。', 'Fell back to software emulation (much slower). Enable "Virtual Machine Platform" in Windows Features, or install the AEHD driver, then restart.', 'เปลี่ยนไปจำลองด้วยซอฟต์แวร์แล้ว (ช้าลงมาก) ให้เปิด "Virtual Machine Platform" ใน Windows Features หรือติดตั้งไดรเวอร์ AEHD แล้วรีสตาร์ท'],
    ['内存分配失败', 'Memory allocation failed', 'จัดสรรหน่วยความจำไม่สำเร็จ'],
    ['已自动下调分配给 Android 的内存与核心数。请关闭占内存的程序后重试。', 'Reduced Android memory and cores. Close memory-hungry programs and try again.', 'ลดหน่วยความจำและคอร์ของ Android แล้ว ปิดโปรแกรมที่กินหน่วยความจำแล้วลองใหม่'],
    ['模拟器端口被占用', 'The emulator port is in use', 'พอร์ตของอีมูเลเตอร์ถูกใช้อยู่'],
    ['已自动换用空闲端口。若反复出现，请退出夜神/MuMu/蓝叠等模拟器，或重启电脑。', 'Switched to a free port. If it keeps happening, close other emulators (Nox, MuMu, BlueStacks) or restart the PC.', 'เปลี่ยนไปใช้พอร์ตว่างแล้ว ถ้าเกิดซ้ำให้ปิดอีมูเลเตอร์อื่น (Nox, MuMu, BlueStacks) หรือรีสตาร์ทเครื่อง'],
    ['上次运行残留了锁文件', 'A lock file was left from the last run', 'มีไฟล์ล็อกค้างจากการทำงานครั้งก่อน'],
    ['已自动清理 AVD 锁文件并重新拉起。', 'Removed the AVD lock files and started again.', 'ลบไฟล์ล็อกของ AVD และเปิดใหม่แล้ว'],
    ['系统镜像缺失或损坏 / 与旧用户数据不兼容', 'The system image is missing, damaged, or incompatible with old user data', 'อิมเมจระบบหายหรือเสีย หรือเข้ากับข้อมูลเดิมไม่ได้'],
    ['已自动用干净的用户数据重新开机。若仍失败，请在「运行时」里删除镜像后重新下载。', 'Booted again with clean user data. If it still fails, delete the image under Runtime and download it again.', 'บูตใหม่ด้วยข้อมูลที่สะอาดแล้ว ถ้ายังไม่ได้ให้ลบอิมเมจในหน้ารันไทม์แล้วดาวน์โหลดใหม่'],
    ['运行时依赖 DLL 加载失败（具体原因待定位）', 'A required DLL failed to load', 'โหลดไฟล์ DLL ที่จำเป็นไม่สำเร็จ'],
    ['常见原因：商店版从只读目录启动子进程的路径限制、VC++ 运行库缺失、杀毒隔离了运行时文件。请打开内置手册 6.8 按步骤定位；不要只凭这一条就重装运行库。', 'Common causes: Store-version path limits, a missing VC++ runtime, or antivirus quarantine. Follow section 6.8 of the built-in guide before reinstalling anything.', 'สาเหตุที่พบบ่อย: ข้อจำกัดเส้นทางของรุ่น Store, ไม่มี VC++ runtime หรือแอนติไวรัสกักไฟล์ ดูหัวข้อ 6.8 ในคู่มือก่อนติดตั้งอะไรใหม่'],
    ['磁盘空间不足，无法启动安卓', 'Not enough disk space to start Android', 'พื้นที่ดิสก์ไม่พอ เปิด Android ไม่ได้'],
    ['请把运行时目录（设置 → 系统集成 → 运行时数据目录）改到空间充足的盘，或在设置里关掉「保留快速启动快照」/ 调小数据分区。安卓数据不会被自动清除。', 'Move the runtime folder to a drive with more space, or turn off the quick-boot snapshot / shrink the data partition in Settings. Android data is not erased automatically.', 'ย้ายโฟลเดอร์รันไทม์ไปไดรฟ์ที่มีพื้นที่พอ หรือปิดสแนปช็อตเริ่มเร็ว / ลดขนาดพาร์ติชันข้อมูลในการตั้งค่า ข้อมูล Android จะไม่ถูกลบเอง'],
    ['安装路径含中文或特殊字符', 'The install path has non-ASCII characters', 'เส้นทางติดตั้งมีอักขระที่ไม่ใช่ภาษาอังกฤษ'],
    ['已自动改用 Windows 短路径。若仍失败，请把 ApkStart 移到纯英文目录（如 C:\\ApkStart）。', 'Switched to the Windows short path. If it still fails, move ApkStart to an English-only folder (such as C:\\ApkStart).', 'เปลี่ยนไปใช้เส้นทางแบบสั้นของ Windows แล้ว ถ้ายังไม่ได้ให้ย้าย ApkStart ไปโฟลเดอร์ภาษาอังกฤษ (เช่น C:\\ApkStart)'],
    ['上一次运行没有正常退出，残留了锁文件', 'The last run did not exit cleanly and left a lock file', 'ครั้งก่อนปิดไม่สมบูรณ์ มีไฟล์ล็อกค้างอยู่'],
    ['ApkStart 会自动清掉残留锁并重试；若反复出现，请检查是否有别的模拟器正在用同一套运行时。', 'ApkStart removes the lock and retries; if it keeps happening, check whether another emulator uses the same runtime.', 'ApkStart จะลบไฟล์ล็อกแล้วลองใหม่ ถ้าเกิดซ้ำให้ตรวจว่ามีอีมูเลเตอร์อื่นใช้รันไทม์ชุดเดียวกันหรือไม่'],
    ['CPU 缺少运行时要求的指令集', 'The CPU lacks an instruction set the emulator needs', 'CPU ไม่มีชุดคำสั่งที่รันไทม์ต้องการ'],
    ['这类提示在部分老 CPU 上只是警告、仍能开机；若确实起不来，请把「运行时」里的引擎更新到较旧兼容版本，或换一台支持 VT-x/AVX 的电脑。', 'On some older CPUs this is only a warning. If Android really cannot start, use an older compatible engine or a PC with VT-x/AVX.', 'ใน CPU รุ่นเก่าบางรุ่นเป็นแค่คำเตือน ถ้าเปิดไม่ได้จริงให้ใช้เอนจินรุ่นเก่ากว่า หรือเครื่องที่รองรับ VT-x/AVX'],
    ['快速启动快照损坏', 'The quick-boot snapshot is damaged', 'สแนปช็อตเริ่มเร็วเสียหาย'],
    ['已自动丢弃旧快照走冷启动；下一次正常退出会重新生成快照。', 'Discarded it and cold booted; a new one is made at the next clean exit.', 'ทิ้งสแนปช็อตเก่าแล้วบูตเย็น จะสร้างใหม่เมื่อปิดสมบูรณ์ครั้งถัดไป'],
    ['运行时未能完成开机', 'Android did not finish booting', 'Android บูตไม่เสร็จ'],
    ['已自动按多种参数组合重试。可点「导出诊断报告」把日志发给作者定位。', 'Retried with several settings. Use "Export diagnostic report" to report it.', 'ลองใหม่ด้วยค่าหลายชุดแล้ว กด "ส่งออกรายงานการวินิจฉัย" เพื่อส่งให้ผู้พัฒนา'],

    // ---- 退出码含义 ----
    ['0xC0000005 访问冲突，渲染后端崩溃', '0xC0000005 access violation, renderer crashed', '0xC0000005 access violation ตัวเรนเดอร์แครช'],
    ['0xC00000FD 栈溢出', '0xC00000FD stack overflow', '0xC00000FD สแตกล้น'],
    ['0xC0000135 依赖 DLL 加载失败（原因待查，见内置手册 6.8）', '0xC0000135 a DLL failed to load (see guide 6.8)', '0xC0000135 โหลด DLL ไม่สำเร็จ (ดูคู่มือ 6.8)'],
    ['0xC0000022 拒绝访问（驱动或权限问题）', '0xC0000022 access denied (driver or permissions)', '0xC0000022 ถูกปฏิเสธการเข้าถึง (ไดรเวอร์หรือสิทธิ์)'],
    ['0xC000007B 镜像位数不匹配或 DLL 损坏', '0xC000007B wrong bitness or damaged DLL', '0xC000007B บิตไม่ตรงหรือ DLL เสียหาย'],
    ['启动参数或环境错误', 'bad launch arguments or environment', 'ค่าการเปิดหรือสภาพแวดล้อมผิดพลาด'],
    ['正常退出', 'normal exit', 'ปิดตามปกติ'],

    // ---- 短词放最后（替换按原文长度从长到短进行） ----
    ['硬件加速', 'hardware acceleration', 'เร่งความเร็วด้วยฮาร์ดแวร์'],
    ['软件模拟', 'software emulation', 'จำลองด้วยซอฟต์แวร์'],
  ];

  const escape = (s) => s.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
  const rules = [...ROWS]
    .sort((a, b) => b[0].replace(/\{\}/g, '').length - a[0].replace(/\{\}/g, '').length)
    .map(([zh, en, th]) => ({ re: new RegExp(zh.split('{}').map(escape).join('([^\\n]*?)'), 'g'), en, th }));

  const PUNCTUATION = { '、': ', ', '，': ', ', '；': '; ', '：': ': ', '。': '. ', '（': ' (', '）': ') ' };

  /** @returns {string|null} 整段都能翻成目标语言时返回译文，否则 null（交给调用方原样处理） */
  function translate(source, language) {
    if (language === 'zh-CN') return null;
    const text = String(source || '');
    const out = rules.reduce((t, r) => t.replace(r.re, language === 'th' ? r.th : r.en), text);
    if (out === text || /[\u3400-\u9fff]/.test(out)) return null;
    return out.replace(/[、，；：。（）]/g, (c) => PUNCTUATION[c]).replace(/ {2,}/g, ' ').replace(/ ([,.;:)])/g, '$1').trim();
  }

  global.apkstartRuntimeText = translate;
  if (typeof module !== 'undefined' && module.exports) module.exports = { translate };
})(typeof window !== 'undefined' ? window : globalThis);
