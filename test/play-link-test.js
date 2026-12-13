'use strict';
/** Google Play 链接解析 + 深度裁剪不能禁用正在打开的商店。运行：node test/play-link-test.js */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apkstart-play-test-'));
process.env.APPDATA = tmp; // 不碰真实数据
const store = require('../src/core/store');
const { packageFromPlayLink: parse } = require('../src/core/pkgname');
const { buildSessionCommands } = require('../src/core/container');

assert.strictEqual(parse(' https://play.google.com/store/apps/details?id=com.example.app&hl=th '), 'com.example.app');
assert.strictEqual(parse('market://details?id=com.example.app'), 'com.example.app');
for (const bad of [
  '', 'com.example.app', 'https://evil.com/store/apps/details?id=com.example.app',
  'https://play.google.com/store/apps/dev?id=com.example.app',
  'https://play.google.com/store/apps/details',
  'https://play.google.com/store/apps/details?id=a.b%27%3Brm',
]) assert.strictEqual(parse(bad), null, bad);

const plan = buildSessionCommands({ pkg: 'com.android.vending', deep: true });
assert(!plan.disabled.includes('com.android.vending'));
store.upsertApp({ package: 'com.android.vending', permGranted: true });
assert.deepStrictEqual(store.getApps(), []);
store.upsertApp({ package: 'com.example.app', label: 'Example' });
store.upsertApp({ package: 'com.example.app', permGranted: true });
assert.strictEqual(store.getApp('com.example.app').permGranted, true);
fs.rmSync(tmp, { recursive: true, force: true });
console.log('play-link-test: OK');
