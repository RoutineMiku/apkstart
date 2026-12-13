'use strict';
/**
 * 设备管理器：多台设备的配置档（建 / 改 / 复制 / 删）。
 * 同一时间只有一台在跑；停机与切换由 Runtime.deviceOp 负责，这里只动磁盘。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const store = require('./store');
const resources = require('./resources');
const { avdNameFor } = require('./emulator');

const API_CHOICES = ['34', '36'];
const FPS_CHOICES = [30, 60, 90, 120, 240];
const GPU_CHOICES = ['auto', 'host', 'software', 'swangle', 'swiftshader', 'swiftshader_indirect'];
const ORIENTATIONS = ['auto', 'portrait', 'landscape'];

const preset = (manufacturer, model, renderSize, lcdDensity, fps, orientationMode) => ({
  manufacturer,
  model,
  engine: { autoMemory: false, cores: 4, memoryMB: 4096, dataPartitionGB: 8, gpuMode: 'auto', renderSize, lcdDensity, fps },
  display: { orientationMode, landscape: orientationMode === 'landscape', tabletMode: false },
});

const PRESETS = {
  pixel9pro: preset('Google', 'Pixel 9 Pro', '1280x2856', 480, 120, 'portrait'),
  s24ultra: preset('Samsung', 'Galaxy S24 Ultra', '1440x3120', 500, 120, 'portrait'),
  tablet: preset('Google', 'Pixel Tablet', '1600x2560', 320, 60, 'landscape'),
  custom: preset('', '', '720x1280', 320, 60, 'auto'),
};

const text = (v, max = 40) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
const int = (v) => Math.round(Number(v) || 0);

function oneOf(value, choices, field) {
  if (!choices.includes(value)) throw new Error(`invalid ${field}: ${value}`);
  return value;
}

/** 界面传来的配置：逐项校验/收敛，认不出的值直接报错 */
function sanitizeSpec(engine = {}, display = {}, host = resources.hostProfile()) {
  const e = {};
  const d = {};
  const has = (o, k) => o[k] !== undefined;
  if (has(engine, 'androidApi')) e.androidApi = oneOf(String(engine.androidApi), API_CHOICES, 'androidApi');
  if (has(engine, 'cores')) e.cores = resources.clampCores(engine.cores, host.cores).cores;
  if (has(engine, 'memoryMB')) e.memoryMB = resources.clampMemoryMB(engine.memoryMB, host.totalMB).mb;
  // 两项都是 0 = 自动；填了任意一项就按手动值开机（见 doctor.overridesFromSettings）
  if (has(engine, 'cores') || has(engine, 'memoryMB')) e.autoMemory = !(e.cores || e.memoryMB);
  if (has(engine, 'dataPartitionGB')) e.dataPartitionGB = Math.max(0, Math.min(256, int(engine.dataPartitionGB)));
  if (has(engine, 'gpuMode')) e.gpuMode = oneOf(engine.gpuMode, GPU_CHOICES, 'gpuMode');
  if (has(engine, 'renderSize')) {
    const v = String(engine.renderSize);
    if (v !== 'auto' && !/^\d{3,4}x\d{3,4}$/.test(v)) throw new Error(`invalid renderSize: ${v}`);
    e.renderSize = v;
  }
  if (has(engine, 'lcdDensity')) {
    const v = int(engine.lcdDensity);
    e.lcdDensity = v > 0 ? Math.max(120, Math.min(640, v)) : 0;
  }
  if (has(engine, 'fps')) e.fps = oneOf(Number(engine.fps), FPS_CHOICES, 'fps');
  if (has(display, 'orientationMode')) {
    d.orientationMode = oneOf(display.orientationMode, ORIENTATIONS, 'orientationMode');
    if (d.orientationMode !== 'auto') d.landscape = d.orientationMode === 'landscape';
  }
  if (has(display, 'tabletMode')) d.tabletMode = !!display.tabletMode;
  return { engine: e, display: d };
}

function labels(id) {
  const c = store.readDevice(id) || {};
  return {
    id,
    name: c.name || (id === 'default' ? 'Tigris Droid' : id),
    preset: PRESETS[c.preset] ? c.preset : 'custom',
    manufacturer: c.manufacturer || '',
    model: c.model || '',
  };
}

function exists(id) {
  return id === 'default' || (store.DEVICE_ID.test(String(id)) && !!store.readDevice(id));
}

function requireDevice(id) {
  if (!exists(id)) throw new Error(`unknown device: ${id}`);
}

/** 默认设备永远排第一 */
function list() {
  let ids = [];
  try { ids = fs.readdirSync(store.DEVICES_DIR); } catch (_) { /* 还没建过设备 */ }
  return ['default', ...ids.filter((id) => id !== 'default' && exists(id)).sort()]
    .map((id) => ({ ...labels(id), ...store.getDeviceSpec(id) }));
}

const newId = () => `dev${crypto.randomBytes(4).toString('hex')}`;

function create({ name, preset: key = 'custom' } = {}) {
  const p = PRESETS[oneOf(key, Object.keys(PRESETS), 'preset')];
  const id = newId();
  // 新设备沿用当前的 Android 版本（那套镜像大概率已经下载好）
  const spec = sanitizeSpec({ androidApi: store.getSettings().engine.androidApi, ...p.engine }, p.display);
  store.writeDevice(id, {
    name: text(name) || p.model || 'Android',
    preset: key,
    manufacturer: p.manufacturer,
    model: p.model,
    engine: spec.engine,
    // auto 方向时 sanitize 不写 landscape，但新设备不能继承默认设备当前的横竖屏
    display: { landscape: false, ...spec.display },
  });
  return id;
}

function save(id, input = {}) {
  requireDevice(id);
  const spec = sanitizeSpec(input.engine, input.display);
  const cur = labels(id);
  store.writeDevice(id, {
    ...store.readDevice(id),
    name: text(input.name) || cur.name,
    preset: input.preset === undefined ? cur.preset : oneOf(input.preset, Object.keys(PRESETS), 'preset'),
    manufacturer: input.manufacturer === undefined ? cur.manufacturer : text(input.manufacturer),
    model: input.model === undefined ? cur.model : text(input.model),
  });
  store.setDeviceSpec(id, spec);
}

/** 写进 guest「设备名称」的字符串；只留安全字符，结果可直接放进单引号 */
function guestName(id) {
  const c = labels(id);
  return `${c.manufacturer} ${c.model}`.replace(/[^A-Za-z0-9 ._()+-]/g, '').replace(/\s+/g, ' ').trim();
}

/** 一台设备在磁盘上可能有的 AVD（每个 Android 版本一套） */
const avdNames = (id) => API_CHOICES.map((api) => avdNameFor(api, id));

/** 复制时不带走的东西：快照、锁、按旧路径生成的运行时文件 */
const skipInClone = (name) => /^(snapshots(\.stale-\d+)?|tmpAdbCmds|hardware-qemu\.ini|emu-launch-params\.txt|read-snapshot\.txt|bootcompleted\.ini)$/.test(name)
  || /\.(lock|tmp)$/i.test(name);

function dirBytes(dir) {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skipInClone(e.name)) continue;
    const p = path.join(dir, e.name);
    total += e.isDirectory() ? dirBytes(p) : fs.statSync(p).size;
  }
  return total;
}

const run = (exe, args) => new Promise((resolve, reject) => {
  execFile(exe, args, { windowsHide: true, cwd: path.dirname(exe) },
    (err, out, stderr) => (err ? reject(new Error(String(stderr || err.message).trim())) : resolve(String(out))));
});

/**
 * 差量盘记的底座是相对文件名时，整目录复制即可独立。万一是绝对路径，
 * 副本会写到原机器的底座上，必须改成指向副本自己目录里的同名文件。
 */
async function detachOverlays(dir, qemuImg) {
  for (const f of fs.readdirSync(dir).filter((n) => /\.qcow2$/i.test(n))) {
    const file = path.join(dir, f);
    // eslint-disable-next-line no-await-in-loop
    const info = JSON.parse(await run(qemuImg, ['info', '--output=json', file]));
    const backing = info['backing-filename'];
    if (!backing || !path.isAbsolute(backing)) continue;
    const local = path.basename(backing);
    if (!fs.existsSync(path.join(dir, local))) throw new Error(`${f}: backing file outside the device folder (${backing})`);
    // eslint-disable-next-line no-await-in-loop
    await run(qemuImg, ['rebase', '-u', '-F', info['backing-filename-format'] || 'raw', '-b', local, file]);
  }
}

/**
 * 复制设备（配置 + 数据盘）。源设备必须已停机（调用方保证）。
 * 先复制到 *.partial，全部成功才改名；失败不留半成品。
 * shortcut: 复制途中退出 ApkStart 会留下 *.partial 目录占磁盘；真有人遇到再加开机清扫。
 */
async function clone(id, { name, avdHome, qemuImg, freeMB = 0 } = {}) {
  requireDevice(id);
  const sources = avdNames(id).map((n) => path.join(avdHome, `${n}.avd`));
  const needMB = Math.ceil(sources.filter((d) => fs.existsSync(d))
    .reduce((n, d) => n + dirBytes(d), 0) / 1048576);
  if (freeMB && needMB + 1024 > freeMB) {
    const err = new Error('NOT_ENOUGH_SPACE');
    err.needMB = needMB + 1024;
    err.freeMB = freeMB;
    throw err;
  }
  const copyId = newId();
  const targets = avdNames(copyId).map((n) => path.join(avdHome, `${n}.avd`));
  const made = [];
  try {
    for (let i = 0; i < sources.length; i += 1) {
      if (!fs.existsSync(sources[i])) continue;
      const tmp = `${targets[i]}.partial`;
      made.push([tmp, targets[i]]);
      // eslint-disable-next-line no-await-in-loop
      await fs.promises.cp(sources[i], tmp, {
        recursive: true,
        filter: (src) => src === sources[i] || !skipInClone(path.basename(src)),
      });
      // eslint-disable-next-line no-await-in-loop
      await detachOverlays(tmp, qemuImg);
    }
    for (const [tmp, final] of made) fs.renameSync(tmp, final);
    const src = labels(id);
    store.writeDevice(copyId, {
      ...src,
      name: text(name) || text(`${src.name} (copy)`),
      ...store.getDeviceSpec(id),
    });
  } catch (e) {
    for (const [tmp, final] of made) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(final, { recursive: true, force: true });
    }
    throw e;
  }
  return copyId;
}

/** 删除设备及其数据。默认设备和当前设备不可删。 */
function remove(id, { avdHome } = {}) {
  requireDevice(id);
  if (id === 'default') throw new Error('CANNOT_REMOVE_DEFAULT');
  if (store.getSettings().activeDevice === id) throw new Error('CANNOT_REMOVE_ACTIVE');
  // 数据删不掉（被占用）就抛错，保留配置，用户还能看到这台设备并重试
  for (const n of avdNames(id)) {
    fs.rmSync(path.join(avdHome, `${n}.avd`), { recursive: true, force: true });
    fs.rmSync(path.join(avdHome, `${n}.ini`), { force: true });
  }
  fs.rmSync(path.join(store.DEVICES_DIR, id), { recursive: true, force: true });
}

module.exports = { PRESETS, FPS_CHOICES, sanitizeSpec, list, create, save, clone, remove, guestName };
