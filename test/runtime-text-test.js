'use strict';
/**
 * 开机 / 安装 / 诊断消息在泰语和英语界面下不能漏出中文。
 * 运行：node test/runtime-text-test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { translate } = require('../src/ui/runtime-text');
const doctor = require('../src/core/doctor');

const hint = doctor.diagnose(['emulator exit 3221225477']);
const samples = [
  '启动运行时（第 1/4 次：host / 硬件加速）…',
  '启动运行时（第 3/4 次：关闭加速的软件模拟（慢，但兼容性最好））…',
  '启动运行时（第 4/4 次：保守冷启动（最小内存 + 清快照））…',
  '正在开机… 15s',
  '运行时就绪（34s，swangle / 硬件加速）',
  '运行时已退出（code=null）',
  '运行时已退出（code=3221225477，0xC0000005 访问冲突，渲染后端崩溃）',
  'adb 连接异常，重启 adb server 后继续等待…',
  '安卓调试授权未完成（需要点一次「允许」），自动换一组参数重试…',
  `运行时多次尝试仍未能启动（${hint.title}）。\n${hint.hint}\n\n已尝试：host / 硬件加速 → ADB_UNAUTHORIZED；swangle / 硬件加速 → ADB_UNAUTHORIZED\n诊断报告：C:\\logs\\diagnostic.txt`,
  '未匹配到任何驱动，按默认参数启动',
  'Bill Reminder 安装完成',
];
// 源码里的原文：诊断规则的标题/建议、授权对话框说明
const literal = (src) => [...src.matchAll(/^\s*(?:title|hint): ('[^\n]*'),?\n((?:\s*\+ '[^\n]*',?\n)*)/gm)]
  .map((m) => [...(m[1] + m[2]).matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((x) => x[1].replace(/\\\\/g, '\\')).join(''));
for (const file of ['doctor.js', 'engine.js']) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', file), 'utf8').replace(/\r\n/g, '\n');
  samples.push(...literal(src));
}
assert.ok(samples.length > 35, `样本太少：${samples.length}`);

let failed = 0;
for (const s of samples) {
  for (const lang of ['th', 'en']) {
    const out = translate(s, lang);
    if (!out) { failed += 1; console.error(`  ✗ [${lang}] ${s}`); }
  }
}
assert.strictEqual(translate(samples[0], 'zh-CN'), null);
assert.strictEqual(translate('Bill Reminder', 'th'), null, '没有中文规则命中时不改动');
assert.strictEqual(translate(samples[0], 'th'), 'กำลังเปิด Android (ครั้งที่ 1/4: host / เร่งความเร็วด้วยฮาร์ดแวร์)…');
console.log(`\n[运行时消息翻译] ${samples.length} 条 × 2 语言`);
console.log(`结果：${samples.length * 2 - failed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
