'use strict';
/** 从上游 0.6.5/0.6.6 移植的修复。运行：node test/upstream-fixes-test.js */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apkstart-fix-test-'));
process.env.APPDATA = tmp; // 不碰真实数据
const store = require('../src/core/store');
const { cmpVer } = require('../src/core/version');
const { fitWindow } = require('../src/core/geometry');
const { gpuVendorOf } = require('../src/core/doctor');
const { EmulatorEngine } = require('../src/core/emulator');

(async () => {
  assert.strictEqual(cmpVer('0.6.6', '0.6.6-beta'), 1);
  assert.strictEqual(cmpVer('0.6.4', '0.6.4.1'), -1);
  assert.strictEqual(cmpVer('0.6.6-th.10', '0.6.6-th.9'), 1);

  const box = fitWindow({ width: 1140, height: 740 }, { x: 0, y: 0, width: 911, height: 512 }, { minWidth: 900, minHeight: 560, margin: 16 });
  assert(box.width <= 911 && box.height <= 512 && box.minHeight <= box.height);

  assert.strictEqual(gpuVendorOf('インテル UHD Graphics'), 'intel');
  assert.strictEqual(gpuVendorOf('Intel UHD|NVIDIA GeForce RTX 3060'), 'nvidia');

  // rename 一直被占用时，设置仍要写进去，且留有 .bak
  store.saveSettings({ device: 'a' });
  const rename = fs.renameSync;
  fs.renameSync = () => { throw Object.assign(new Error('busy'), { code: 'EPERM' }); };
  try { store.saveSettings({ device: 'b' }); } finally { fs.renameSync = rename; }
  assert.strictEqual(store.getSettings().device, 'b');
  assert(fs.readdirSync(store.DATA_DIR).some((f) => f.endsWith('.bak')));

  // 接管来的实例
  const emu = Object.create(EmulatorEngine.prototype);
  emu.proc = null;
  emu._anyEmulatorPortAlive = async () => true;
  assert.strictEqual(await emu.isAlive(), false);
  emu.markAdopted();
  assert.strictEqual(await emu.isAlive(), true);
  emu._anyEmulatorPortAlive = async () => false;
  assert.strictEqual(await emu.isAlive(), false);
  assert.strictEqual(emu.adopted, false);

  // 旧快照 + emulator 回「成功」但没写盘 => 失败
  const dir = path.join(tmp, 'snap');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'snapshot.pb'), Buffer.alloc(2048));
  emu._snapshotPath = () => dir;
  emu._log = [];
  emu.log = () => {};
  emu.hasSnapshot = () => true;
  emu._saveViaAdb = async () => true;
  assert.strictEqual(await emu.saveSnapshotNow('adb'), false);
  emu._saveViaAdb = async () => { fs.writeFileSync(path.join(dir, 'snapshot.pb'), Buffer.alloc(4096)); return true; };
  assert.strictEqual(await emu.saveSnapshotNow('adb'), true);
  emu._saveViaAdb = async () => {
    fs.writeFileSync(path.join(dir, 'snapshot.pb'), Buffer.alloc(8192));
    emu._lastSnapshotOutput = 'save request is ignored';
    return true;
  };
  assert.strictEqual(await emu.saveSnapshotNow('adb'), false);

  // 设备仍在线时直接复用：也必须打上接管标记
  const { Runtime } = require('../src/core/engine');
  for (const [serial, adopted] of [['emulator-5556', true], ['127.0.0.1:5557', true], ['R58M123ABC', false]]) {
    const rt = new Runtime(tmp);
    rt.client = () => ({ serial, isOnline: async () => true, shell: async () => '1' });
    rt.prepare = async () => {};
    await rt._ensureInner();
    assert.strictEqual(rt.emulator.adopted, adopted, serial);
    if (adopted) assert.strictEqual(rt.emulator.port, 5556);
    rt.dispose();
  }

  // 版本不对的模拟器：只关自己的，版本一致或别人的不动
  for (const [have, ours, stopped] of [['34', true, true], ['36', true, false], ['34', false, false]]) {
    const rt = new Runtime(tmp);
    let stops = 0;
    rt.provisioner.playImageInfo = () => ({ ok: true, api: '36' });
    rt.client = () => ({ devices: async () => [{ serial: 'emulator-5554' }], shell: async () => have });
    rt.emulator.isDeviceRunning = async () => ours;
    rt.emulator._consoleAlive = async () => false;
    rt.stop = async () => { stops += 1; };
    await rt._stopOutdatedEmulator(() => {});
    assert.strictEqual(stops === 1, stopped, `api ${have} ours=${ours}`);
    rt.dispose();
  }

  // 运行时在数据目录里时，手动指定的安卓数据目录也要生效
  const { Provisioner } = require('../src/core/provision');
  const avdDir = path.join(store.DATA_DIR, 'avd');
  store.saveSettings({ runtime: { dir: '', avdDir: '' } });
  assert.strictEqual(new Provisioner(tmp).paths().avdHome, path.join(store.DATA_DIR, 'runtime', 'avd'));
  store.saveSettings({ runtime: { avdDir } });
  assert.strictEqual(new Provisioner(tmp).paths().avdHome, avdDir);

  // 原版版本检查：按 fork 版本的基准号比较（0.6.6-th.1 的基准是 0.6.6）
  const { Updater } = require('../src/core/updater');
  const upd = new Updater({ currentVersion: '0.6.6-th.1', exePath: path.join(tmp, 'x.exe'), dataDir: tmp });
  const stub = (version) => ({ latest: async () => ({ version, tag: `v${version}` }) });
  assert.strictEqual((await upd.checkUpstream(stub('0.6.6'))).hasNews, false);
  assert.strictEqual((await upd.checkUpstream(stub('0.6.7'))).hasNews, true);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('upstream-fixes-test: OK');
})().catch((e) => { console.error(e); process.exit(1); });
