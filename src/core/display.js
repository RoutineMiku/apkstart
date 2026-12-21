'use strict';
/**
 * 显示适配的纯计算部分（可单测，不依赖 Electron / adb）。
 *  - 面板规格：有硬件加速默认 FHD（1080x1920 / 横屏 1920x1080），无加速降 540x960；
 *  - 平板密度：按面板短边自适应，保持最短边约 606dp（Android 600dp 平板断点）；
 *  - 窗口 / 全屏：保持竖屏预设，窗口大小由 geometry.fitPanel 按工作区自适应。
 */
function densityFor(w, h, manual) {
  if (manual > 0) return Math.max(120, Math.min(640, Math.round(manual)));
  return Math.max(200, Math.min(480, Math.round(Math.min(w, h) / 2.57)));
}

const FHD_PORTRAIT = { w: 1080, h: 1920, dpi: 420 };
const SD_PORTRAIT = { w: 540, h: 960, dpi: 240 };

/**
 * 屏幕规格（AVD 物理面板）。landscape=true 时返回真正的横屏面板（宽>高）。
 *
 * 为什么必须改面板尺寸而不是运行时 wm size：模拟器的 LCD 是「物理面板」，
 * Qt 按面板尺寸开窗口并把画面贴在左上角。运行时改 wm size 只会改 Android 的
 * 逻辑分辨率，物理面板仍是竖的 —— 结果就是画面躺倒 90°、只占左上角一条、
 * 四周大片黑边、点击坐标错位。只有把 hw.lcd.width/height 真的换成对应方向并重启，
 * 才能得到「正立 + 铺满」的横屏。
 *
 * 有硬件加速且 crisp 时默认给 FHD（1080x1920@420，横屏 1920x1080@420）；
 * 无加速（纯软件模拟）降到 540x960@240，帧率优先。
 */
function lcdFor({ accelOk = true, crisp = true, landscape = false } = {}) {
  const base = accelOk && crisp ? FHD_PORTRAIT : SD_PORTRAIT;
  return landscape ? { w: base.h, h: base.w, dpi: base.dpi } : { ...base };
}

/** 按设置（engine.renderSize + display.landscape）推导 AVD 物理面板，与 doctor.chooseProfile 同源。 */
function lcdForSettings(settings = {}, { accelOk = true } = {}) {
  const wantLandscape = !!(settings && settings.display && settings.display.landscape);
  const wantLcd = String((settings && settings.engine && settings.engine.renderSize) || 'auto');
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(wantLcd);
  if (m) {
    const long = Math.max(Number(m[1]), Number(m[2]));
    const short = Math.min(Number(m[1]), Number(m[2]));
    return {
      w: wantLandscape ? long : short,
      h: wantLandscape ? short : long,
      dpi: short <= 540 ? 240 : (short <= 720 ? 320 : 420),
    };
  }
  return lcdFor({ accelOk, landscape: wantLandscape });
}

/**
 * 平板排版的逻辑密度（随面板短边自适应）。
 *
 * 720 宽 @ 190dpi = 606dp，正好越过 Android 的 600dp 平板断点；换到 FHD（短边 1080）
 * 时如果仍固定 190dpi，最短边会变成 909dp，同一套界面在 FHD 上会缩得过小。
 * 这里保持「最短边约 606dp」，按短边线性换算：
 *   540 → 143、720 → 190、960 → 253、1080 → 285、1440 → 380。
 * 这样不同分辨率下 UI 比例一致，FHD 只是更清晰。
 */
const TABLET_MIN_DP = 606;
function tabletDensity(shortSide) {
  const s = Number(shortSide) > 0 ? Number(shortSide) : 720;
  return Math.max(120, Math.min(640, Math.round((s * 160) / TABLET_MIN_DP)));
}

function portraitSize(str) {
  const m = /^(\d{3,4})x(\d{3,4})$/i.exec(String(str || ''));
  if (!m) return { w: 900, h: 1600 };
  const w = Number(m[1]);
  const h = Number(m[2]);
  return (h > w && w >= 320 && h >= 480) ? { w, h } : { w: 900, h: 1600 };
}

function defaultBounds(area) {
  const h = Math.round((area.h || 1080) * 0.84);
  const w = Math.round(h * 9 / 16);
  return {
    x: Math.round((area.x || 0) + ((area.w || 1920) - w) / 2),
    y: Math.round((area.y || 0) + ((area.h || 1080) - h) / 2),
    w, h,
  };
}

/**
 * 全屏 = 铺满屏幕高度并水平居中。
 * 模拟器窗口的宽高比在开机时被 LCD 锁死（9:16），直接 SW_MAXIMIZE 只会得到
 * 一个贴在左边、宽度不变的窗口；按比例算出高度铺满、再居中，视觉上就是
 * 「应用占满屏幕」，且画面不会变形。
 */
function fullscreenBounds(portrait, area) {
  const p = portraitSize(portrait);
  const ratio = p.w / p.h;
  const h = Math.max(320, Math.round(area.h || 1080));
  const w = Math.max(240, Math.round(h * ratio));
  return {
    x: Math.round((area.x || 0) + ((area.w || 1920) - w) / 2),
    y: Math.round(area.y || 0),
    w, h,
  };
}

/**
 * Android 侧分辨率：两种模式都保持竖屏预设。
 * 原因：模拟器窗口的宽高比在开机时就被 LCD 尺寸锁死了（实测改成 1920x1080 后
 * 窗口仍然只接受 9:16，画面被塞进去会留黑边或变形）。所以「全屏」= 把窗口
 * 最大化铺满屏幕，「窗口」= 竖屏可自由拉伸，两者共用同一份 Android 分辨率，
 * 切换时不需要重启运行时，也不会让应用重新布局。
 */
function sizeFor(mode, portrait, area) {
  return portraitSize(portrait);
}

module.exports = {
  densityFor, lcdFor, lcdForSettings, tabletDensity,
  portraitSize, defaultBounds, fullscreenBounds, sizeFor,
};
